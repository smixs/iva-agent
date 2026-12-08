---- MODULE ReminderPath ----
\* Путь одного напоминания: расписание будит Иву, ход идёт на сервере, читатель напоминания
\* читает поток событий хода и по концу потока решает, что уйдёт в чат.
\* engine выбирает сервер хода; читатель один и тот же на всех трёх коммитах:
\*   scripts/lib/reminder-turn.ts:411 (поток кончился), :466-469 (нет границы хода - ошибка),
\*   scripts/reminders/fire.ts:456-459 и :321-333 (ошибка - «Не выполнено: ход не дал ответа»).
\* "eve"    - eve на 951deb0c: сервер пишет «ход закончен», потом «жду следующего»
\*            (eve/packages/eve/src/harness/emission.ts:220-229); граница хода - только
\*            session.* (eve/packages/eve/src/protocol/message.ts:798-803).
\* "ivaBefore" - iva-core на af63e4d7: поток закрывается уже на «ход закончен»
\*            (packages/iva-core/src/server.ts:1035-1036, 1048-1050), а «жду следующего»
\*            (:597) уходит в закрытый поток.
\* "ivaFixed" - iva-core после cc10e9d8 (T2334): поток закрывается только на session.*
\*            (packages/iva-core/src/server.ts:1068-1069, 1090-1091), порядок (:598-611).
\* Вне модели: отказ модели и пустой ответ, отмена /stop, лимит сессии, сторож тишины,
\* подключение читателя к уже законченному ходу, доставка в Telegram.
EXTENDS Naturals

VARIABLES engine, server, stream, heard, chat
vars == <<engine, server, stream, heard, chat>>

Engines == {"eve", "ivaBefore", "ivaFixed"}

\* server: "woke" -> "thinking" <-> "tool" -> "turnDone" -> "waiting"
\*   "turnDone" - сервер записал «ход закончен» (turn.completed) после ответа модели;
\*   "waiting"  - сервер записал «жду следующего» (session.waiting): граница хода.
\* stream: поток событий хода к читателю: "none", "open", "closed".
\* heard: читатель прочёл границу хода из потока.
\* chat: "none", "answer" (ответ Ивы), "notDone" («Не выполнено: ход не дал ответа»).

TypeOK == /\ engine \in Engines
          /\ server \in {"woke", "thinking", "tool", "turnDone", "waiting"}
          /\ stream \in {"none", "open", "closed"}
          /\ heard \in BOOLEAN
          /\ chat \in {"none", "answer", "notDone"}

Init == /\ engine \in Engines
        /\ server = "woke" /\ stream = "none" /\ heard = FALSE /\ chat = "none"

\* Напоминание создаёт ход; читатель подписан на поток с начала хода.
StartTurn == /\ server = "woke" /\ server' = "thinking" /\ stream' = "open"
             /\ UNCHANGED <<engine, heard, chat>>

CallTool == /\ server = "thinking" /\ server' = "tool"
            /\ UNCHANGED <<engine, stream, heard, chat>>

ToolReturns == /\ server = "tool" /\ server' = "thinking"
               /\ UNCHANGED <<engine, stream, heard, chat>>

\* Модель написала ответ, сервер пишет «ход закончен». iva-core до T2334 тут же закрывал поток.
Answer == /\ server = "thinking" /\ server' = "turnDone"
          /\ stream' = IF engine = "ivaBefore" THEN "closed" ELSE stream
          /\ UNCHANGED <<engine, heard, chat>>

\* Сервер пишет «жду следующего». Читатель его слышит, только если поток ещё открыт;
\* после границы поток закрывают все три сервера.
Boundary == /\ server = "turnDone" /\ server' = "waiting"
            /\ heard' = (stream = "open")
            /\ stream' = "closed"
            /\ UNCHANGED <<engine, chat>>

\* Поток кончился: с границей хода в чат уходит ответ, без неё - «Не выполнено».
ReaderEnds == /\ stream = "closed" /\ chat = "none"
              /\ chat' = IF heard THEN "answer" ELSE "notDone"
              /\ UNCHANGED <<engine, server, stream, heard>>

Done == /\ server = "waiting" /\ chat # "none"
        /\ UNCHANGED vars

Next == StartTurn \/ CallTool \/ ToolReturns \/ Answer \/ Boundary \/ ReaderEnds \/ Done
Spec == Init /\ [][Next]_vars

Answered == server \in {"turnDone", "waiting"}

\* Слова Сергея: Ива ответила - в чат уходит её ответ, а не «Не выполнено».
AnswerReachesChat == chat = "notDone" => ~Answered

\* Причина: поток хода не кончается раньше границы хода («жду следующего»).
StreamWaitsForBoundary == stream = "closed" => heard
====
