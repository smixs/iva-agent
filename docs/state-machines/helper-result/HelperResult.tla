---- MODULE HelperResult ----
\* Сценарий 5: фоновая работа помощника -> итог Сергею. Путь словами владельца:
\* Ива поручила работу помощнику (строка helper-store), тик помощника раз в минуту
\* (agent/schedules/reminders.ts:30) берёт строку и ведёт его сессию в ядре
\* (agent/lib/helper-tick.ts:24-120), конец хода помощника - итог строки (finish, :45-91);
\* Bridge будит Иву системным сообщением «помощник закончил» (scripts/poller/helper-outcomes.ts:4-30),
\* Ива читает итог (agent/instructions/41-helper-outcomes.ts) и рассказывает, итог отмечается
\* доставленным (agent/channels/telegram.ts:699-702, :879-902; agent/lib/helper-outcome.ts).
\* Жизнь строки и одного писателя исхода - specs/HelperRun.tla, чтение и отметку исхода -
\* specs/HelperOutcome.tla; их правила держатся, здесь не повторяются.
\* engine "eve" - eve на 951deb0c; "iva" - iva-core на origin/beta (0a433f65, после R286 и R290).
\* Сверка находок в дорожке iva-core на origin/beta:
\*   HelperMarkedAfterReply  delivery F1 / D1 (8/10): починено в T2382 (4c0ef347). Очередь
\*       доставки deliveries (packages/iva-core/src/server.ts:471-492) ждёт обработчик
\*       message.completed (agent/channels/telegram.ts:879-903, Outbox + noteHelperReply) до
\*       запуска обработчика turn.completed (telegram.ts:693-702, finishHelperOutcomes).
\*   LimitTurnEndsWithText  limit-compaction 4 / D5 (7/10) и I-03: починено в T2385 (50227d34).
\*       Последний шаг идёт без инструментов с stepLimitNote (packages/iva-core/src/tool-loop.ts:571-577,
\*       :850-859), turn.completed несёт reason: "step-limit" (server.ts:696), итог помощника
\*       пишется со статусом ceiling (agent/lib/helper-snapshot.ts:79-82, helper-tick.ts:48-75).
\*   BoundaryEndsEveryTurn  session-turn F11 / I-05 (4/10, открыто в ISSUES.md):
\*       SessionTurn-find-F11-start-throws.cfg; node --test docs/state-machines/findings/session-turn.repro.test.ts.
\*       Между beginTurn (packages/iva-core/src/server.ts:551) и try (server.ts:640) без защиты
\*       стоят sessions.save (:571, :609), синхронный вызов динамического скилла (:595) и
\*       resolveTurnInstructions (:606, :194): бросок уходит мимо finally (:770-773) в .catch
\*       очереди (:815-817), ход остаётся running, пока не истечёт срок помощника.
\* eve: последний шаг на пределе - без инструментов, с итогом; каждый ход кончается границей
\* session.*; обработчики канала идут по одному (eve/packages/eve/src/execution/workflow-steps.ts:395-407).
\* Вне модели: остановка помощника, предел работы (ceiling), рестарт процесса, сбой модели,
\* вытеснение строк, несколько помощников.
EXTENDS Naturals

VARIABLES engine, phase, result
vars == <<engine, phase, result>>

\* phase: "asked" (Ива поручила, строка ждёт) | "running" (помощник работает) | "hung" (ход
\*   помощника без конца) | "finished" (итог строки записан) | "woken" (Bridge разбудил Иву)
\*   | "told" (итог рассказан и отмечен) | "unmarked" (рассказан, не отмечен)
\*   | "retold" (Ива снова рассказывает тот же итог).
\* result: "none" | "text" (итог с текстом) | "empty" (итога нет) | "deadline" (закрыт по сроку).
TypeOK == /\ engine \in {"eve", "iva"}
          /\ phase \in {"asked", "running", "hung", "finished", "woken", "told", "unmarked", "retold"}
          /\ result \in {"none", "text", "empty", "deadline"}

Init == engine \in {"eve", "iva"} /\ phase = "asked" /\ result = "none"

Claim == /\ phase = "asked" /\ phase' = "running"
         /\ UNCHANGED <<engine, result>>

Work == /\ phase = "running" /\ phase' = "finished" /\ result' = "text"
        /\ UNCHANGED engine

\* Помощник зовёт инструменты до предела шагов. У eve и у iva-core (T2385, D5): последний
\* шаг без инструментов пишет итог.
HitLimit == /\ phase = "running" /\ phase' = "finished"
            /\ result' = "text"
            /\ UNCHANGED engine

\* iva-core: бросок до try, у хода помощника нет конца (session-turn F11, I-05).
Hang == /\ engine = "iva" /\ phase = "running" /\ phase' = "hung"
        /\ UNCHANGED <<engine, result>>

Deadline == /\ phase = "hung" /\ phase' = "finished" /\ result' = "deadline"
            /\ UNCHANGED engine

Wake == /\ phase = "finished" /\ phase' = "woken"
        /\ UNCHANGED <<engine, result>>

\* Ива рассказала итог. У eve и у iva-core (T2382, D1): ответ ушёл раньше конца хода, отметка есть.
Tell == /\ phase = "woken"
        /\ phase' = "told"
        /\ UNCHANGED <<engine, result>>

Done == phase = "told" /\ UNCHANGED vars

Next == Claim \/ Work \/ HitLimit \/ Hang \/ Deadline \/ Wake \/ Tell \/ Done
Spec == Init /\ [][Next]_vars

\* Слова владельца: рассказанный итог помощника отмечен, Ива не пересказывает его снова.
HelperMarkedAfterReply == phase \notin {"unmarked", "retold"}

\* Помощник, упёршийся в предел шагов, кончает итогом.
LimitTurnEndsWithText == ~(phase = "finished" /\ result = "empty")

\* Каждый начатый ход помощника кончается.
BoundaryEndsEveryTurn == phase # "hung"
====
