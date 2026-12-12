---- MODULE MessageReply ----
\* Сценарий 1: Сергей пишет Иве -> ответ в чате. Путь одного сообщения словами владельца:
\* Bridge отдал сообщение, ход занимает чат и открывает черновик, модель думает и зовёт
\* инструменты, ответ уходит в Telegram, ход кончается, чат свободен.
\* engine "eve" - eve на 951deb0c; "iva" - iva-core на origin/beta (0a433f65, после R286, R290 и T2468).
\*
\* Все четыре находки R280-B, которые раньше расходились с eve в этом сценарии, починены на коде:
\*   NoLoss                 inbox F1 / I-11 (6/10): починено в T2468 (8af3a24b). Сообщение,
\*                          принятое за идущим ходом, пишется в record.pendingTurns до ответа
\*                          accepted (packages/iva-core/src/server.ts:831-841, sessions.ts:259-275),
\*                          снимается атомарно в прологе хода (server.ts:570-571) и доигрывается
\*                          после перезапуска в resumePendingTurns (server.ts:845-865, :1339).
\*   LiveTurnClaimed        delivery F2 / D8 (6/10): починено в T2382 (4c0ef347). События сессии
\*                          идут по одной FIFO-очереди deliveries (server.ts:471-492), новый ход
\*                          ждёт завершения обработчиков прошлого хода и своего turn.started
\*                          (server.ts:586-588), CAS чата проверяет turnId (agent/lib/telegram-draft.ts:822-831).
\*   LimitTurnEndsWithText  limit-compaction 4 / D5 (7/10) и I-03: починено в T2385 (50227d34).
\*                          Последний шаг цикла идёт без инструментов с stepLimitNote
\*                          (packages/iva-core/src/tool-loop.ts:571-577, :850-859), turn.completed
\*                          несёт reason: "step-limit" (server.ts:696).
\*   ReplyBeforeIdle        delivery F4 / I-30 (4/10): починено в T2382 (4c0ef347). session.waiting
\*                          идёт в той же очереди deliveries после обработчика message.completed,
\*                          который ждёт Outbox (server.ts:471-492, :685-703; agent/channels/telegram.ts:879-903).
\* eve: обработчики канала идут по одному с await
\* (eve/packages/eve/src/execution/workflow-steps.ts:395-407, :411-430), ящик сессии durable,
\* последний шаг на пределе - без инструментов, с итогом (Ивин патч harness/tool-loop.ts:1361-1363).
\* Вне модели: отмена /stop, сбой модели (session-turn F1-F3), склейка и steer (inbox F2-F4),
\* начало хода после его конца (delivery F3, закрыто T2382), лимит сессии и свёртка (сценарий 4).
EXTENDS Naturals

VARIABLES engine, msg, turn, chat, reply
vars == <<engine, msg, turn, chat, reply>>

\* msg:   "queued" - ждёт за прошлым ходом; "taken" - ход взял его; "lost" - пропало.
\* turn:  "none" | "thinking" (модель думает и зовёт инструменты) | "answered" (ответ написан)
\*        | "ended" (ход кончился: turn.completed и «жду следующего» отработали).
\* chat:  запись чата: "busy" - занята этим ходом, «печатает»; "free" - свободна.
\* reply: "none" | "sending" (Outbox шлёт) | "delivered" (ответ в чате).
TypeOK == /\ engine \in {"eve", "iva"}
          /\ msg \in {"queued", "taken", "lost"}
          /\ turn \in {"none", "thinking", "answered", "ended"}
          /\ chat \in {"busy", "free"}
          /\ reply \in {"none", "sending", "delivered"}

\* Два начала: Ива свободна, или Сергей пишет, пока Ива ещё отвечает на прошлое.
Init == /\ engine \in {"eve", "iva"}
        /\ msg \in {"queued", "taken"}
        /\ turn = "none" /\ chat = "free" /\ reply = "none"

\* Ива свободна: ход сразу занимает чат и открывает черновик.
TurnStarts == /\ msg = "taken" /\ turn = "none"
              /\ turn' = "thinking" /\ chat' = "busy"
              /\ UNCHANGED <<engine, msg, reply>>

\* Прошлый ход кончился, его «жду следующего» отработал (deliveries FIFO, T2382), новый ход занял чат.
PrevEndsClean == /\ msg = "queued"
                 /\ msg' = "taken" /\ turn' = "thinking" /\ chat' = "busy"
                 /\ UNCHANGED <<engine, reply>>

\* Перезапуск процесса, пока сообщение ждёт. У eve и у iva-core (pendingTurns, T2468, I-11)
\* ящик durable: сообщение дождётся хода (шаг ничего не меняет и не рисуется).
Restart == /\ msg = "queued"
           /\ UNCHANGED vars

Answer == /\ turn = "thinking"
          /\ turn' = "answered" /\ reply' = "sending"
          /\ UNCHANGED <<engine, msg, chat>>

\* Модель зовёт инструменты до предела шагов. У eve и у iva-core (T2385, D5): последний шаг
\* без инструментов, модель пишет итог и называет предел.
HitLimit == /\ turn = "thinking"
            /\ turn' = "answered" /\ reply' = "sending"
            /\ UNCHANGED <<engine, msg, chat>>

Deliver == /\ reply = "sending"
           /\ reply' = "delivered"
           /\ UNCHANGED <<engine, msg, turn, chat>>

\* Конец хода: turn.completed и «жду следующего» освобождают чат после обработчика ответа
\* (у eve и у iva-core после T2382, I-30).
TurnEnds == /\ turn = "answered"
            /\ reply = "delivered"
            /\ turn' = "ended" /\ chat' = "free"
            /\ UNCHANGED <<engine, msg, reply>>

Done == /\ \/ msg = "lost"
           \/ turn = "ended" /\ reply # "sending"
        /\ UNCHANGED vars

Next == TurnStarts \/ PrevEndsClean \/ Restart \/ Answer \/ HitLimit
        \/ Deliver \/ TurnEnds \/ Done
Spec == Init /\ [][Next]_vars

\* Слова владельца: сообщение, которое Ива приняла, не пропадает.
NoLoss == msg # "lost"

\* Пока Ива отвечает, чат занят её ходом: Bridge копит новые сообщения, черновик «печатает».
LiveTurnClaimed == turn \in {"thinking", "answered"} => chat = "busy"

\* Ход кончается ответом, даже если упёрся в предел шагов.
LimitTurnEndsWithText == turn = "ended" => reply # "none"

\* Чат свободен только после того, как ответ ушёл.
ReplyBeforeIdle == chat = "free" /\ turn = "ended" => reply # "sending"
====
