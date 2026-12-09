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
\* engine "eve" - eve на 951deb0c; "iva" - iva-core на 1769793c (база T2343).
\* Находки R280-B в дорожке iva-core (модель, конфиг и повтор на коде - там):
\*   HelperMarkedAfterReply  delivery F1 (8/10): specs/ChannelDelivery.tla, ChannelDelivery-helper-mark.cfg;
\*       node docs/state-machines/delivery-auth-hooks/replay-helper-mark.ts. Обработчик
\*       turn.completed зовёт finishHelperOutcomes раньше, чем ответ ушёл и noteHelperReply
\*       отметил его (ядро не ждёт обработчиков, packages/iva-core/src/server.ts:519-525);
\*       deliveredAt остаётся null, инструкция каждого хода снова просит рассказать итог.
\*   LimitTurnEndsWithText  limit-compaction 4 и session-turn F4: specs/AcpCompactionRotation-limit-tools-last-step.cfg,
\*       specs/SessionTurn-mut-no-limit-summary.cfg (вернули в T2385). Ход помощника на пределе шагов кончается
\*       без итога (packages/iva-core/src/tool-loop.ts:230); step.failed нет (session-turn F1),
\*       stepLimitNotice молчит (agent/lib/model-response.ts:10-21) - итог «пустой».
\*   BoundaryEndsEveryTurn  session-turn F11 (4/10): SessionTurn-find-F11-start-throws.cfg;
\*       node --test docs/state-machines/findings/session-turn.repro.test.mjs. Бросок между
\*       beginTurn и try оставляет ход без конца: снимок помощника отвечает running,
\*       пока не истечёт срок помощника.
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

\* Помощник зовёт инструменты до предела шагов. eve: последний шаг пишет итог.
\* iva-core: ход кончается без итога (limit-compaction 4).
HitLimit == /\ phase = "running" /\ phase' = "finished"
            /\ result' = IF engine = "eve" THEN "text" ELSE "empty"
            /\ UNCHANGED engine

\* iva-core: бросок до try, у хода помощника нет конца (session-turn F11).
Hang == /\ engine = "iva" /\ phase = "running" /\ phase' = "hung"
        /\ UNCHANGED <<engine, result>>

Deadline == /\ phase = "hung" /\ phase' = "finished" /\ result' = "deadline"
            /\ UNCHANGED engine

Wake == /\ phase = "finished" /\ phase' = "woken"
        /\ UNCHANGED <<engine, result>>

\* Ива рассказала итог. eve: ответ ушёл раньше конца хода, отметка есть. iva-core: конец
\* хода снимает запись чтения раньше, чем ответ ушёл, отметки нет (delivery F1).
Tell == /\ phase = "woken"
        /\ phase' = IF engine = "eve" THEN "told" ELSE "unmarked"
        /\ UNCHANGED <<engine, result>>

\* Сергей пишет о другом; инструкция хода снова просит рассказать неотмеченный итог.
Retell == /\ phase = "unmarked" /\ phase' = "retold"
          /\ UNCHANGED <<engine, result>>

RetoldEnds == /\ phase = "retold" /\ phase' = "unmarked"
              /\ UNCHANGED <<engine, result>>

Done == phase = "told" /\ UNCHANGED vars

Next == Claim \/ Work \/ HitLimit \/ Hang \/ Deadline \/ Wake \/ Tell \/ Retell \/ RetoldEnds
        \/ Done
Spec == Init /\ [][Next]_vars

\* Слова владельца: рассказанный итог помощника отмечен, Ива не пересказывает его снова.
HelperMarkedAfterReply == phase \notin {"unmarked", "retold"}

\* Помощник, упёршийся в предел шагов, кончает итогом.
LimitTurnEndsWithText == ~(phase = "finished" /\ result = "empty")

\* Каждый начатый ход помощника кончается.
BoundaryEndsEveryTurn == phase # "hung"
====
