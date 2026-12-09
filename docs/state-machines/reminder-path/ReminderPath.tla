---- MODULE ReminderPath ----
\* Сценарий 2: напоминание -> итог в чат. Расписание будит Иву, ход идёт на сервере,
\* читатель напоминания читает поток событий хода и по концу потока решает, что уйдёт в чат.
\* Схема T2364 (три дорожки) и находки R280-B в дорожке «сейчас» (T2343).
\* engine выбирает сервер хода; читатель один и тот же на всех трёх коммитах:
\*   scripts/lib/reminder-turn.ts:411 (поток кончился), :466-469 (нет границы хода - ошибка),
\*   scripts/reminders/fire.ts:456-459 и :321-333 (ошибка - «Не выполнено: ход не дал ответа»).
\* "eve"    - eve на 951deb0c: сервер пишет «ход закончен», потом «жду следующего»
\*            (eve/packages/eve/src/harness/emission.ts:220-229); граница хода - только
\*            session.* (eve/packages/eve/src/protocol/message.ts:798-803).
\* "ivaBefore" - iva-core на af63e4d7: поток закрывается уже на «ход закончен»
\*            (packages/iva-core/src/server.ts:1035-1036, 1048-1050), а «жду следующего»
\*            (:597) уходит в закрытый поток.
\* "ivaFixed" - iva-core на origin/beta (0a433f65, после T2334, T2385, T2392, T2455, T2487):
\*            поток закрывается только на session.* (packages/iva-core/src/server.ts:1235-1260);
\*            терминальное событие хода несёт единый итог outcome (server.ts:685-698,
\*            scripts/lib/reminder-turn.ts:267-280, :492-511, scripts/reminders/fire.ts:372-385);
\*            сторож тишины I-93 снят в T2455 (scripts/lib/reminder-turn.ts:300-319), начатый
\*            ответ при обрыве сохраняется в T2487 (scripts/reminders/fire.ts:400-408).
\* Сверка находок в дорожке ivaFixed на origin/beta:
\*   LimitTurnEndsWithText  limit-compaction 4 / D5 / I-03: починено в T2385 (50227d34).
\*            Последний шаг идёт без инструментов с stepLimitNote (packages/iva-core/src/tool-loop.ts:571-577,
\*            :850-859), turn.completed несёт reason: "step-limit" и outcome (server.ts:685-698).
\*   OneTextPerFiring  schedules S1 / I-64 (2/10, открыто в ISSUES.md): specs/ScheduleHost.tla,
\*            ScheduleHost-core-twotexts.cfg; повтор - docs/state-machines/findings/schedules.md, S1.
\*            croner запускает sched.run на каждом тике без слияния (packages/iva-core/src/server.ts:1347-1359,
\*            agent/schedules/reminders.ts:22); если процесс стоял дольше 30 минут между взятием
\*            строки (agent/lib/reminder-tick.ts:383) и запуском хода (:426-429), следующий тик
\*            закрывает взятое срабатывание (agent/lib/reminder-store.ts:1203-1221) и запускает ход
\*            повтора рядом с обычным; оба шлют текст (scripts/reminders/fire.ts:595, :740-755).
\*            eve: тик не начинался, пока прошлый не вернулся (Nitro task.mjs:16-18).
\* Предел шагов не рисуется в дорожке до T2334: там любой ход и так кончался «Не выполнено».
\* Вне модели: отказ модели и пустой ответ, отмена /stop, лимит сессии, сторож тишины,
\* бросок до try (session-turn F11), подключение читателя к уже законченному ходу, доставка в Telegram.
EXTENDS Naturals

VARIABLES engine, server, stream, heard, chat, text, dup
vars == <<engine, server, stream, heard, chat, text, dup>>

Engines == {"eve", "ivaBefore", "ivaFixed"}

\* server: "woke" -> "thinking" <-> "tool" -> "turnDone" -> "waiting"
\*   "turnDone" - сервер записал «ход закончен» (turn.completed);
\*   "waiting"  - сервер записал «жду следующего» (session.waiting): граница хода.
\* stream: поток событий хода к читателю: "none", "open", "closed".
\* heard: читатель прочёл границу хода из потока.
\* chat: "none", "answer" (ответ Ивы), "notDone" («Не выполнено: ход не дал ответа»),
\*       "twice" (на одно срабатывание в чат ушли два текста).
\* text: модель написала итог хода. dup: срабатывание взял и второй тик (S1).

TypeOK == /\ engine \in Engines
          /\ server \in {"woke", "thinking", "tool", "turnDone", "waiting"}
          /\ stream \in {"none", "open", "closed"}
          /\ heard \in BOOLEAN
          /\ chat \in {"none", "answer", "notDone", "twice"}
          /\ text \in BOOLEAN
          /\ dup \in BOOLEAN

Init == /\ engine \in Engines
        /\ server = "woke" /\ stream = "none" /\ heard = FALSE /\ chat = "none"
        /\ text = FALSE /\ dup = FALSE

\* Процесс стоял дольше 30 минут между взятием срабатывания и запуском хода; следующий тик
\* закрыл взятое срабатывание и запустит ход повтора (S1). Только iva-core сейчас.
SecondTick == /\ engine = "ivaFixed" /\ server = "woke" /\ ~dup
              /\ dup' = TRUE
              /\ UNCHANGED <<engine, server, stream, heard, chat, text>>

\* Напоминание создаёт ход; читатель подписан на поток с начала хода.
StartTurn == /\ server = "woke" /\ server' = "thinking" /\ stream' = "open"
             /\ UNCHANGED <<engine, heard, chat, text, dup>>

CallTool == /\ server = "thinking" /\ server' = "tool"
            /\ UNCHANGED <<engine, stream, heard, chat, text, dup>>

ToolReturns == /\ server = "tool" /\ server' = "thinking"
               /\ UNCHANGED <<engine, stream, heard, chat, text, dup>>

\* Модель написала ответ, сервер пишет «ход закончен». iva-core до T2334 тут же закрывал поток.
Answer == /\ server = "thinking" /\ server' = "turnDone" /\ text' = TRUE
          /\ stream' = IF engine = "ivaBefore" THEN "closed" ELSE stream
          /\ UNCHANGED <<engine, heard, chat, dup>>

\* Модель зовёт инструменты до предела шагов. У eve и у iva-core сейчас (T2385, D5):
\* последний шаг без инструментов, модель пишет итог.
HitLimit == /\ engine # "ivaBefore" /\ server = "tool"
            /\ server' = "turnDone" /\ text' = TRUE
            /\ UNCHANGED <<engine, stream, heard, chat, dup>>

\* Сервер пишет «жду следующего». Читатель его слышит, только если поток ещё открыт;
\* после границы поток закрывают все три сервера.
Boundary == /\ server = "turnDone" /\ server' = "waiting"
            /\ heard' = (stream = "open")
            /\ stream' = "closed"
            /\ UNCHANGED <<engine, chat, text, dup>>

\* Поток кончился: с границей хода и итогом в чат уходит ответ, иначе - «Не выполнено».
ReaderEnds == /\ stream = "closed" /\ chat = "none"
              /\ chat' = IF heard /\ text THEN "answer" ELSE "notDone"
              /\ UNCHANGED <<engine, server, stream, heard, text, dup>>

\* Ход повтора того же срабатывания шлёт свой текст (S1).
SecondText == /\ dup /\ chat = "answer"
              /\ chat' = "twice"
              /\ UNCHANGED <<engine, server, stream, heard, text, dup>>

Done == /\ server = "waiting" /\ chat # "none"
        /\ UNCHANGED vars

Next == SecondTick \/ StartTurn \/ CallTool \/ ToolReturns \/ Answer \/ HitLimit
        \/ Boundary \/ ReaderEnds \/ SecondText \/ Done
Spec == Init /\ [][Next]_vars

\* Слова Сергея: Ива ответила - в чат уходит её ответ, а не «Не выполнено».
AnswerReachesChat == chat = "notDone" => ~text

\* Причина: поток хода не кончается раньше границы хода («жду следующего»).
StreamWaitsForBoundary == stream = "closed" => heard

\* Ход, упёршийся в предел шагов, кончается итогом. В модели ход без итога бывает только так.
LimitTurnEndsWithText == server \in {"turnDone", "waiting"} => text

\* Одно напоминание - один текст в чате.
OneTextPerFiring == chat # "twice"
====
