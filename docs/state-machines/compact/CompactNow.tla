---- MODULE CompactNow ----
\* Сценарий 4: Сергей шлёт /compact -> разговор свёрнут. Путь словами владельца:
\* Bridge отдаёт /compact (scripts/poller/control.ts:1388-1420) роуту Ивы
\* (agent/lib/telegram-compact-route.ts), тот - ядру.
\* engine "eve" - eve на 951deb0c; "iva" - iva-core на origin/beta (0a433f65, после R286 и R290).
\*   eve: /compact ставит пометку (sessions.requestCompaction), Ива отвечает «Сожму разговор
\*     перед следующим ответом» (telegram-compact-route.ts, статус accepted); свёртка идёт
\*     перед первым шагом следующего хода и ждёт фоновую, если та ещё идёт
\*     (packages/iva-core/src/tool-loop.ts:480-489 - этот код из eve остался, но пометку
\*     никто не ставит). Стенограмма ужимается с самых старых сообщений
\*     (eve/packages/eve/src/harness/compaction-prompt.ts:85-126), прошлый пересказ идёт
\*     целым блоком <previous-checkpoint> (eve harness/compaction.ts:370-388).
\*   iva-core: compactSessionNow сворачивает сразу в очереди сессии
\*     (packages/iva-core/src/server.ts:875-1027), ответ - «Сжала разговор: было -> стало».
\* Сверка находок (docs/state-machines/findings/limit-compaction.md, T2340;
\* specs/AcpCompactionRotation.tla, specs/CompactionTranscript.tla):
\*   EveryOlderMessageSummarized  limit-compaction 1 / D2 (8/10): починено в T2383 (745f6770).
\*       formatTranscriptForSummary (packages/iva-core/src/compaction.ts:259-274) ужимает
\*       старейшие сообщения сверх 180 000 знаков, ни одно не выпадает.
\*   PriorCheckpointWhole  limit-compaction 3 / D4 (7/10; единый маркер - T2434, I-72):
\*       починено в T2383 (745f6770). splitPreviousCheckpoint (compaction.ts:292-305) вынимает
\*       прошлый пересказ и отдаёт его целиком в блок <previous-checkpoint> (compaction.ts:467-492).
\*   SingleCompactionPerSession  limit-compaction 5 / I-20 (3/10, открыто в ISSUES.md):
\*       specs/AcpCompactionRotation-finding-compact-overlap.cfg. compactSessionNow
\*       (packages/iva-core/src/server.ts:875-964) не видит activeBackgroundCompactions
\*       (packages/iva-core/src/tool-loop.ts:28) и не ждёт фоновую свёртку; у Antigravity ACP
\*       обе пишут pendingCheckpointSummary (agent/lib/antigravity-acp.ts:2364-2399, :2535).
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

\* Пересказ готов. У eve и у iva-core после T2383 (D2, D4): всё старое доходит до
\* пересказчика (старейшие ужимаются), прошлый пересказ идёт целым блоком <previous-checkpoint>.
Summarize == /\ phase = "summarizing"
             /\ phase' = "done"
             /\ summary' = "whole"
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
