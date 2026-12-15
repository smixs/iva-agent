---- MODULE CompactionTranscript ----
\* Что видит пересказчик при свёртке: стенограмма старой части истории и прошлый пересказ
\* (iva-core packages/iva-core/src/compaction.ts, compactMessages -> generateText).
\* Обещание eve (951deb0c): стенограмма сжимается с самых старых сообщений, ни одно не
\* выбрасывается (harness/compaction-prompt.ts:85-126, degradeOversizedTranscript); прошлый
\* пересказ идёт отдельным блоком <previous-checkpoint> целиком (harness/compaction.ts:370-388).
\* Возвращено в T2383 (R286, находки D2 и D4 свода docs/state-machines/FINDINGS.md).
\* Проверка: sh specs/limit-compaction-check.sh; повтор на коде — specs/limit-compaction-replay.ts.
\*
\* Длины — условные единицы: Clip — обрез одного сообщения (4 000 знаков, clipText),
\* Degrade — сжатое сообщение (DEGRADED_TEXT_CHARS = 2 000), Budget — MAX_TRANSCRIPT_CHARS.
\* Одно действие = один шаг цикла кода по одному сообщению. Ссылки — compaction.ts правки T2383:
\*   SplitPrior   splitPreviousCheckpoint: прошлый пересказ (маркер + ответ или сообщение
\*                фоновой свёртки tool-loop.ts:29-64) уходит в блок, стенограмма — без него
\*   Render       formatTranscriptForSummary: каждое сообщение с обрезом clipText(raw, 4 000)
\*   DegradeOldest formatTranscriptForSummary: сверх бюджета сжимает с самых старых, пока
\*                перерасход > 0; бюджет мягкий — ни одно сообщение не выбрасывается
\*   Checkpoint   compactMessages: модель может опустить все пометки. Код переносит их
\*                из прошлого блока и исходных сообщений, даже если стенограмма обрезана.
\*   KeepAnnotations = FALSE — старый путь без блока (#378 п.3).
\* Мутанты — откат правки к коду f97dc6c2:
\*   MutCutAtBudget       compaction.ts:255-258 — стенограмма обрывается на бюджете, поздние
\*                        сообщения старой части выпадают (D2)
\*   MutPriorInTranscript compaction.ts:436-438, :253 — блок "(none)", прошлый пересказ идёт
\*                        сообщением стенограммы и режется до Clip (D4)
EXTENDS Integers

CONSTANTS N, Sizes, PriorSizes, Clip, Degrade, Budget, MutCutAtBudget, MutPriorInTranscript

ASSUME N \in Nat \ {0} /\ Sizes \subseteq Nat \ {0} /\ PriorSizes \subseteq Nat
ASSUME Degrade \in Nat \ {0} /\ Degrade < Clip /\ Budget \in Nat
ASSUME MutCutAtBudget \in BOOLEAN /\ MutPriorInTranscript \in BOOLEAN

Msgs == 1..N
Entries == 0..N \* 0 — прошлый пересказ, если он идёт сообщением стенограммы

VARIABLES size, prior, shown, block, total, excess, i, phase
VARIABLES carried, fresh, pinned
annotations == <<carried, fresh, pinned>>
vars == <<size, prior, shown, block, total, excess, i, phase, annotations>>

KeepAnnotations == TRUE
Notes == {"warning", "may"}
Events == Notes \cup {"finished"}

Len(s, cap) == IF s < cap THEN s ELSE cap
Size(e) == IF e = 0 THEN prior ELSE size[e]
PriorInTranscript == MutPriorInTranscript /\ prior > 0
First == IF PriorInTranscript THEN 0 ELSE 1

RECURSIVE SumDegraded(_)
SumDegraded(k) == IF k > N THEN 0 ELSE Len(size[k], Degrade) + SumDegraded(k + 1)
MinTotal == (IF PriorInTranscript THEN Len(prior, Degrade) ELSE 0) + SumDegraded(1)

TypeOK ==
  /\ size \in [Msgs -> Sizes]
  /\ prior \in PriorSizes
  /\ shown \in [Entries -> 0..Clip]
  /\ block \in PriorSizes
  /\ total \in Nat /\ excess \in Int /\ i \in 0..(N + 1)
  /\ phase \in {"split", "render", "degrade", "checkpoint", "done"}
  /\ carried \subseteq Notes /\ fresh \subseteq Events /\ pinned \subseteq Notes

Init ==
  /\ size \in [Msgs -> Sizes]
  /\ prior \in PriorSizes
  /\ shown = [e \in Entries |-> 0]
  /\ block = 0
  /\ total = 0
  /\ excess = 0
  /\ i = 0
  /\ phase = "split"
  /\ carried = {} /\ fresh = {} /\ pinned = {}

SplitPrior ==
  /\ phase = "split"
  /\ block' = IF MutPriorInTranscript THEN 0 ELSE prior
  /\ i' = First
  /\ phase' = "render"
  /\ UNCHANGED <<size, prior, shown, total, excess>>

Render ==
  /\ phase = "render"
  /\ i <= N
  /\ LET l == Len(Size(i), Clip) IN
       IF MutCutAtBudget /\ total + l > Budget
       THEN /\ phase' = "done"
            /\ UNCHANGED <<shown, total, i>>
       ELSE /\ shown' = [shown EXCEPT ![i] = l]
            /\ total' = total + l
            /\ i' = i + 1
            /\ UNCHANGED phase
  /\ UNCHANGED <<size, prior, block, excess>>

RenderDone ==
  /\ phase = "render"
  /\ i > N
  /\ IF MutCutAtBudget
     THEN /\ phase' = "done"
          /\ UNCHANGED <<excess, i>>
     ELSE /\ phase' = "degrade"
          /\ excess' = total - Budget
          /\ i' = First
  /\ UNCHANGED <<size, prior, shown, block, total>>

DegradeOldest ==
  /\ phase = "degrade"
  /\ i <= N /\ excess > 0
  /\ LET saved == shown[i] - Len(Size(i), Degrade) IN
       /\ shown' = [shown EXCEPT ![i] = Len(Size(i), Degrade)]
       /\ total' = total - saved
       /\ excess' = excess - saved
  /\ i' = i + 1
  /\ UNCHANGED <<size, prior, block, phase>>

DegradeDone ==
  /\ phase = "degrade"
  /\ (i > N \/ excess <= 0)
  /\ phase' = "checkpoint"
  /\ UNCHANGED <<size, prior, shown, block, total, excess, i>>

\* Один помощник: finished — исход после запуска. Пустое множество не добавляет текста.
Checkpoint ==
  /\ phase = "checkpoint"
  /\ carried' \in (IF prior = 0 THEN {{}} ELSE SUBSET Notes)
  /\ fresh' \in SUBSET Events
  /\ pinned' = IF KeepAnnotations
                THEN (carried' \cup fresh') \ (IF "finished" \in fresh' THEN {"finished", "may"} ELSE {})
                ELSE {}
  /\ phase' = "done"
  /\ UNCHANGED <<size, prior, shown, block, total, excess, i>>

Finished == phase = "done" /\ UNCHANGED vars

Next == \/ /\ SplitPrior \/ Render \/ RenderDone \/ DegradeOldest \/ DegradeDone
           /\ UNCHANGED annotations
        \/ Checkpoint
        \/ Finished

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

Done == phase = "done"

\* D2: каждое сообщение, которое свёртка убирает из истории, есть в стенограмме.
EveryOlderMessageSummarized == Done => \A k \in Msgs : shown[k] > 0

\* D4: прошлый пересказ доходит до пересказчика целым, отдельным блоком.
PriorCheckpointWhole == Done /\ prior > 0 => block = prior

\* Сжатие идёт с самых старых: если сжато более новое сообщение, сжаты и все старше него.
OldestFirst ==
  Done => \A j, k \in Msgs :
            j < k /\ shown[k] < Len(size[k], Clip) => shown[j] = Len(size[j], Degrade)

\* Бюджет держится, когда стенограмма в него влезает хотя бы сжатой.
FitsWhenDegradable == Done /\ MinTotal <= Budget => total <= Budget

CheckpointAnnotations ==
  Done => /\ ("warning" \in pinned) = ("warning" \in carried \/ "warning" \in fresh)
          /\ ("may" \in pinned) = (("may" \in carried \/ "may" \in fresh) /\ "finished" \notin fresh)

Terminates == <>Done
====
