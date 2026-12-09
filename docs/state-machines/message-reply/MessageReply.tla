---- MODULE MessageReply ----
\* Сценарий 1: Сергей пишет Иве -> ответ в чате. Путь одного сообщения словами владельца:
\* Bridge отдал сообщение, ход занимает чат и открывает черновик, модель думает и зовёт
\* инструменты, ответ уходит в Telegram, ход кончается, чат свободен.
\* engine "eve" - eve на 951deb0c; "iva" - iva-core на 1769793c (база T2343).
\*
\* Каждая развилка, где iva-core расходится с eve, - находка R280-B; модель, конфиг и повтор
\* на коде - там, здесь не повторяются:
\*   NoLoss                 inbox F1 (5/10): specs/SessionInbox.tla, SessionInbox-crash.cfg;
\*                          node specs/repro/session-inbox-repro.mjs F1. Ждущее за ходом
\*                          сообщение живёт в цепочке sessionQueues в памяти
\*                          (packages/iva-core/src/server.ts:687-716), а Bridge уже снял его
\*                          со своего хранения (agent/lib/telegram-acceptance.ts:792-828).
\*   LiveTurnClaimed        delivery F2 (6/10): specs/ChannelDelivery.tla,
\*                          ChannelDelivery-live-claim.cfg; replay-next-turn-claim.ts.
\*                          Следующий ход стартует сразу после finally прошлого
\*                          (server.ts:687-716), обработчик «жду следующего» прошлого хода
\*                          ставит чату idle поверх заявки нового (agent/lib/telegram-draft.ts:820-831).
\*   LimitTurnEndsWithText  limit-compaction 4 (6/10) и session-turn F4 (7/10):
\*                          specs/AcpCompactionRotation-limit-tools-last-step.cfg,
\*                          specs/SessionTurn-mut-no-limit-summary.cfg (вернули в T2385); node specs/limit-compaction-replay.mjs.
\*                          Цикл кончается на maxSteps (packages/iva-core/src/tool-loop.ts:230),
\*                          последний шаг с инструментами, итога нет (server.ts:575-579 - 60 шагов).
\*   ReplyBeforeIdle        delivery F4 (4/10): ChannelDelivery-reply-before-idle.cfg;
\*                          replay-helper-mark.ts, строки 3-5. «Жду следующего» снимает статус
\*                          чата, пока Outbox ещё шлёт ответ.
\* eve: обработчики канала идут по одному с await
\* (eve/packages/eve/src/execution/workflow-steps.ts:395-407, :411-430), ящик сессии durable,
\* последний шаг на пределе - без инструментов, с итогом (Ивин патч harness/tool-loop.ts:1361-1363).
\* Вне модели: отмена /stop, сбой модели (session-turn F1-F3), склейка и steer (inbox F2-F4),
\* начало хода после его конца (delivery F3), лимит сессии и свёртка (сценарий 4).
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

\* Прошлый ход кончился, его «жду следующего» отработал, новый ход занял чат.
PrevEndsClean == /\ msg = "queued"
                 /\ msg' = "taken" /\ turn' = "thinking" /\ chat' = "busy"
                 /\ UNCHANGED <<engine, reply>>

\* iva-core: новый ход стартовал, пока обработчик «жду следующего» прошлого ещё ждёт черновик;
\* он закрывает черновик нового хода и ставит чату idle (delivery F2).
PrevEndsRace == /\ engine = "iva" /\ msg = "queued"
                /\ msg' = "taken" /\ turn' = "thinking" /\ chat' = "free"
                /\ UNCHANGED <<engine, reply>>

\* Перезапуск процесса, пока сообщение ждёт. eve: ящик durable, сообщение дождётся хода
\* (шаг ничего не меняет и не рисуется). iva-core: цепочка в памяти пропала (inbox F1).
Restart == /\ msg = "queued"
           /\ msg' = IF engine = "iva" THEN "lost" ELSE msg
           /\ UNCHANGED <<engine, turn, chat, reply>>

Answer == /\ turn = "thinking"
          /\ turn' = "answered" /\ reply' = "sending"
          /\ UNCHANGED <<engine, msg, chat>>

\* Модель зовёт инструменты до предела шагов. eve: последний шаг без инструментов, модель
\* пишет итог и называет предел. iva-core: ход кончается без итога (limit-compaction 4).
HitLimit == /\ turn = "thinking"
            /\ IF engine = "eve"
                 THEN turn' = "answered" /\ reply' = "sending" /\ UNCHANGED chat
                 ELSE turn' = "ended" /\ chat' = "free" /\ UNCHANGED reply
            /\ UNCHANGED <<engine, msg>>

Deliver == /\ reply = "sending"
           /\ reply' = "delivered"
           /\ UNCHANGED <<engine, msg, turn, chat>>

\* Конец хода: turn.completed и «жду следующего» освобождают чат. eve ждёт обработчик ответа,
\* iva-core - нет (delivery F4).
TurnEnds == /\ turn = "answered"
            /\ engine = "eve" => reply = "delivered"
            /\ turn' = "ended" /\ chat' = "free"
            /\ UNCHANGED <<engine, msg, reply>>

Done == /\ \/ msg = "lost"
           \/ turn = "ended" /\ reply # "sending"
        /\ UNCHANGED vars

Next == TurnStarts \/ PrevEndsClean \/ PrevEndsRace \/ Restart \/ Answer \/ HitLimit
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
