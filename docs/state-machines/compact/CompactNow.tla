---- MODULE CompactNow ----
\* Сценарий 4: Сергей шлёт /compact -> разговор свёрнут. Путь словами владельца:
\* Bridge отдаёт /compact (scripts/poller/control.ts:1388-1420) роуту Ивы
\* (agent/lib/telegram-compact-route.ts), тот - ядру.
\* engine "eve" - eve на 951deb0c; "iva" - iva-core на 1769793c (база T2343).
\*   eve: /compact ставит пометку (sessions.requestCompaction), Ива отвечает «Сожму разговор
\*     перед следующим ответом» (telegram-compact-route.ts, статус accepted); свёртка идёт
\*     перед первым шагом следующего хода и ждёт фоновую, если та ещё идёт
\*     (packages/iva-core/src/tool-loop.ts:255-267 - этот код из eve остался, но пометку
\*     никто не ставит). Стенограмма ужимается с самых старых сообщений
\*     (eve/packages/eve/src/harness/compaction-prompt.ts:85-126), прошлый пересказ идёт
\*     целым блоком <previous-checkpoint> (eve harness/compaction.ts:370-388).
\*   iva-core: compactSessionNow сворачивает сразу в очереди сессии
\*     (packages/iva-core/src/server.ts:726-883), ответ - «Сжала разговор: было -> стало».
\* Находки R280-B (docs/state-machines/findings/limit-compaction.md, T2340; модель
\* specs/AcpCompactionRotation.tla, повтор node specs/limit-compaction-replay.mjs):
\*   EveryOlderMessageSummarized  находка 1 (8/10), повтор на коде: стенограмма обрывается на
\*       180 000 знаках (packages/iva-core/src/compaction.ts:18, :247-263); выпадают поздние
\*       сообщения старой части - их нет ни в пересказе, ни в хвосте.
\*   PriorCheckpointWhole  находка 3 (7/10), повтор на коде: <previous-checkpoint> всегда
\*       (none) (compaction.ts:436-438), прошлый пересказ - обычное сообщение, длиннее 4 000
\*       знаков режется до 3 200 + 600 (compaction.ts:253).
\*   SingleCompactionPerSession  находка 5 (3/10): specs/AcpCompactionRotation-finding-compact-overlap.cfg.
\*       compactSessionNow не видит фоновую свёртку (tool-loop.ts:23); у Antigravity ACP обе
\*       пишут pendingCheckpointSummary, побеждает поздняя (agent/lib/antigravity-acp.ts:2480-2508).
\* Вне модели: /compact во время хода (обе стороны ставят его после хода), «сжимать нечего»,
\* сбой пересказчика, сброс сессии посреди свёртки, фоновый пересказ поверх новой свёртки
\* (находка 2, путь без /compact).
EXTENDS Naturals

VARIABLES engine, phase, bg, two, summary
vars == <<engine, phase, bg, two, summary>>

\* phase: "sent" (Сергей шлёт /compact) | "marked" (eve: пометка стоит) | "summarizing"
\*        (пересказчик читает старую историю) | "overlap" (две свёртки сессии идут разом)
\*        | "done" (история - пересказ и свежий хвост).
\* bg: после прошлого хода ещё идёт фоновая свёртка. two: две свёртки шли разом.
\* summary: "none" | "whole" | "noTail" (новейшая часть старой истории пропала)
\*          | "noPrior" (середина прошлого пересказа пропала).
TypeOK == /\ engine \in {"eve", "iva"}
          /\ phase \in {"sent", "marked", "summarizing", "overlap", "done"}
          /\ bg \in BOOLEAN /\ two \in BOOLEAN
          /\ summary \in {"none", "whole", "noTail", "noPrior"}

Init == /\ engine \in {"eve", "iva"} /\ phase = "sent" /\ bg \in BOOLEAN
        /\ two = FALSE /\ summary = "none"

\* eve: /compact ставит пометку, Ива обещает свернуть перед следующим ответом.
Mark == /\ engine = "eve" /\ phase = "sent"
        /\ phase' = "marked"
        /\ UNCHANGED <<engine, bg, two, summary>>

\* eve: Сергей пишет, перед первым шагом свёртка ждёт фоновую и идёт одна.
NextMessage == /\ phase = "marked"
               /\ phase' = "summarizing" /\ bg' = FALSE
               /\ UNCHANGED <<engine, two, summary>>

\* iva-core: свёртка сразу. Фоновую ядро не видит: если она идёт, свёрток две (находка 5).
CompactNow == /\ engine = "iva" /\ phase = "sent"
              /\ phase' = IF bg THEN "overlap" ELSE "summarizing"
              /\ two' = bg
              /\ UNCHANGED <<engine, bg, summary>>

\* Обе свёртки кончились; у ACP пересказ, записанный позже, затирает другой.
BothFinish == /\ phase = "overlap"
              /\ phase' = "done" /\ bg' = FALSE /\ summary' = "whole"
              /\ UNCHANGED <<engine, two>>

\* Пересказ готов. eve: всё старое доходит до пересказчика. iva-core: длинная история или
\* длинный прошлый пересказ теряют часть (находки 1 и 3).
Summarize == /\ phase = "summarizing"
             /\ phase' = "done"
             /\ summary' \in IF engine = "eve" THEN {"whole"} ELSE {"whole", "noTail", "noPrior"}
             /\ UNCHANGED <<engine, bg, two>>

Done == phase = "done" /\ UNCHANGED vars

Next == Mark \/ NextMessage \/ CompactNow \/ BothFinish \/ Summarize \/ Done
Spec == Init /\ [][Next]_vars

\* Слова владельца: всё, что свёртка убрала из истории, есть в пересказе.
EveryOlderMessageSummarized == summary # "noTail"

\* Прошлый пересказ доходит до пересказчика целым.
PriorCheckpointWhole == summary # "noPrior"

\* По одной сессии идёт не больше одной свёртки.
SingleCompactionPerSession == ~two
====
