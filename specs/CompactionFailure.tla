---- MODULE CompactionFailure ----
\* Сбой модели-пересказчика или «Стоп» во время свёртки истории в iva-core
\* (packages/iva-core/src/compaction.ts, tool-loop.ts, server.ts).
\* Обещание eve (951deb0c, harness/tool-loop.ts:3620-3626): неудачный пересказ
\* отклоняется, история остаётся и автоматическая свёртка ждёт роста истории;
\* отмена хода («Стоп») не применяет свёртку.
\* Возвращено в T2386 (R286-B5, находка D6 свода docs/state-machines/FINDINGS.md).
\* Проверка: sh specs/limit-compaction-check.sh;
\* повтор на настоящем коде: node docs/state-machines/findings/repro/compaction-fallback.mjs.
\*
\* Одно действие = один шаг кода на границе await (ссылки — код после T2386):
\*   StartPreStep           tool-loop.ts runToolLoop pre-step shouldCompact + failedAttemptInputTokens
\*   OwnerCancelPreStep     abortController.abort() во время generateText пересказчика
\*   PreStepSummarizerOk    compaction.ts compactMessages (generateText вернул короткий пересказ),
\*                          проверка abortSignal.aborted до записи messages
\*   PreStepSummarizerFail  compaction.ts compactMessages (429/529/таймаут/пустой ответ/abort),
\*                          tool-loop.ts catch: при abort -> cancelled без правки messages,
\*                          иначе история остаётся и пишется failedAttemptInputTokens
\*   PreStepSummarizerTooLong compaction.ts compactMessages (пересказ не короче older -> 0),
\*                          история остаётся и пишется failedAttemptInputTokens
\*   FinishStepOnly / FinishStepStartBg
\*                          tool-loop.ts конец шага: после провала pre-step в том же ходе
\*                          фоновая свёртка не запускается (preStepCompactionFailed)
\*   BgSummarizerOk / BgSummarizerFail
\*                          tool-loop.ts фоновая свёртка с allowFallback: false; сбой не кладёт
\*                          выжимку в pendingSummary и пишет failedAttemptInputTokens
\*   ApplyPending           tool-loop.ts applyPendingBackgroundCheckpoint
\*   ManualCompactOk / ManualCompactFail
\*                          server.ts compactSessionNow (/compact, allowFallback: false)
\*
\* Мутанты — откат правки T2386:
\*   MutAllowFallback       allowFallback по умолчанию TRUE (код до T2386: compaction.ts:374,
\*                          tool-loop.ts:288, :502) -> SummarizerFailureKeepsHistory
\*   MutApplyOnCancel       нет проверки abortSignal после await compactMessages
\*                          -> CancelDuringCompactionKeepsHistory
\*   MutRetryWithoutGrowth  shouldCompact не ждёт роста после failedAttemptInputTokens
\*                          -> NoRetryWithoutGrowth
EXTENDS Naturals

CONSTANTS MaxGrow, MaxEpoch, MutAllowFallback, MutApplyOnCancel, MutRetryWithoutGrowth

ASSUME MaxGrow \in Nat \ {0}
ASSUME MaxEpoch \in Nat \ {0}
ASSUME MutAllowFallback \in BOOLEAN
ASSUME MutApplyOnCancel \in BOOLEAN
ASSUME MutRetryWithoutGrowth \in BOOLEAN

MaxSize == MaxGrow + 1

VARIABLES
  history,
  epoch,
  size,
  failedSize,
  pending,
  phase,
  cancelled,
  preStepFailed,
  appliedOnCancel,
  retriedWithoutGrowth

vars == <<
  history, epoch, size, failedSize, pending, phase,
  cancelled, preStepFailed, appliedOnCancel, retriedWithoutGrowth
>>

TypeOK ==
  /\ history \in {"full", "summary", "fallback"}
  /\ epoch \in 0..MaxEpoch
  /\ size \in 1..MaxSize
  /\ failedSize \in 0..MaxSize
  /\ pending \in {"none", "summary", "fallback"}
  /\ phase \in {"idle", "pre_step", "step", "bg"}
  /\ cancelled \in BOOLEAN
  /\ preStepFailed \in BOOLEAN
  /\ appliedOnCancel \in BOOLEAN
  /\ retriedWithoutGrowth \in BOOLEAN

Init ==
  /\ history = "full"
  /\ epoch = 0
  /\ size = 1
  /\ failedSize = 0
  /\ pending = "none"
  /\ phase = "idle"
  /\ cancelled = FALSE
  /\ preStepFailed = FALSE
  /\ appliedOnCancel = FALSE
  /\ retriedWithoutGrowth = FALSE

CanAutoCompact(s) == failedSize = 0 \/ s > failedSize

StartPreStep ==
  /\ phase = "idle"
  /\ epoch < MaxEpoch
  /\ (CanAutoCompact(size) \/ MutRetryWithoutGrowth)
  /\ phase' = "pre_step"
  /\ cancelled' = FALSE
  /\ preStepFailed' = FALSE
  /\ retriedWithoutGrowth' = (retriedWithoutGrowth \/ ~CanAutoCompact(size))
  /\ UNCHANGED <<history, epoch, size, failedSize, pending, appliedOnCancel>>

OwnerCancelPreStep ==
  /\ phase = "pre_step"
  /\ ~cancelled
  /\ cancelled' = TRUE
  /\ UNCHANGED <<history, epoch, size, failedSize, pending, phase,
                 preStepFailed, appliedOnCancel, retriedWithoutGrowth>>

PreStepSummarizerOk ==
  /\ phase = "pre_step"
  /\ IF cancelled /\ ~MutApplyOnCancel
     THEN /\ phase' = "idle"
          /\ cancelled' = FALSE
          /\ UNCHANGED <<history, epoch, failedSize, pending, appliedOnCancel>>
     ELSE /\ history' = "summary"
          /\ epoch' = epoch + 1
          /\ pending' = "none"
          /\ failedSize' = 0
          /\ appliedOnCancel' = (appliedOnCancel \/ cancelled)
          /\ phase' = IF cancelled THEN "idle" ELSE "step"
          /\ cancelled' = FALSE
  /\ UNCHANGED <<size, preStepFailed, retriedWithoutGrowth>>

PreStepSummarizerFail ==
  /\ phase = "pre_step"
  /\ IF cancelled
     THEN /\ IF MutAllowFallback
             THEN /\ history' = "fallback"
                  /\ epoch' = epoch + 1
                  /\ pending' = "none"
                  /\ appliedOnCancel' = TRUE
                  /\ UNCHANGED <<failedSize, preStepFailed>>
             ELSE /\ UNCHANGED <<history, epoch, pending, failedSize,
                                 preStepFailed, appliedOnCancel>>
          /\ phase' = "idle"
          /\ cancelled' = FALSE
     ELSE /\ IF MutAllowFallback
             THEN /\ history' = "fallback"
                  /\ epoch' = epoch + 1
                  /\ pending' = "none"
                  /\ failedSize' = 0
                  /\ preStepFailed' = FALSE
             ELSE /\ failedSize' = size
                  /\ preStepFailed' = TRUE
                  /\ UNCHANGED <<history, epoch, pending>>
          /\ phase' = "step"
          /\ UNCHANGED <<cancelled, appliedOnCancel>>
  /\ UNCHANGED <<size, retriedWithoutGrowth>>

PreStepSummarizerTooLong ==
  /\ phase = "pre_step"
  /\ ~cancelled
  /\ failedSize' = size
  /\ preStepFailed' = TRUE
  /\ phase' = "step"
  /\ UNCHANGED <<history, epoch, size, pending, cancelled,
                 appliedOnCancel, retriedWithoutGrowth>>

FinishStepOnly ==
  /\ phase = "step"
  /\ \E nextSize \in {size, IF size < MaxSize THEN size + 1 ELSE size} :
       size' = nextSize
  /\ phase' = "idle"
  /\ preStepFailed' = FALSE
  /\ UNCHANGED <<history, epoch, failedSize, pending, cancelled,
                 appliedOnCancel, retriedWithoutGrowth>>

FinishStepStartBg ==
  /\ phase = "step"
  /\ ~preStepFailed
  /\ pending = "none"
  /\ epoch < MaxEpoch
  /\ \E nextSize \in {size, IF size < MaxSize THEN size + 1 ELSE size} :
       /\ (CanAutoCompact(nextSize) \/ MutRetryWithoutGrowth)
       /\ size' = nextSize
       /\ retriedWithoutGrowth' = (retriedWithoutGrowth \/ ~CanAutoCompact(nextSize))
  /\ phase' = "bg"
  /\ preStepFailed' = FALSE
  /\ UNCHANGED <<history, epoch, failedSize, pending, cancelled, appliedOnCancel>>

BgSummarizerOk ==
  /\ phase = "bg"
  /\ pending' = "summary"
  /\ failedSize' = 0
  /\ phase' = "idle"
  /\ UNCHANGED <<history, epoch, size, cancelled, preStepFailed,
                 appliedOnCancel, retriedWithoutGrowth>>

BgSummarizerFail ==
  /\ phase = "bg"
  /\ IF MutAllowFallback
     THEN /\ pending' = "fallback"
          /\ UNCHANGED failedSize
     ELSE /\ failedSize' = size
          /\ UNCHANGED pending
  /\ phase' = "idle"
  /\ UNCHANGED <<history, epoch, size, cancelled, preStepFailed,
                 appliedOnCancel, retriedWithoutGrowth>>

ApplyPending ==
  /\ phase = "idle"
  /\ pending # "none"
  /\ epoch < MaxEpoch
  /\ history' = pending
  /\ epoch' = epoch + 1
  /\ pending' = "none"
  /\ failedSize' = 0
  /\ UNCHANGED <<size, phase, cancelled, preStepFailed,
                 appliedOnCancel, retriedWithoutGrowth>>

\* /compact (server.ts:856): всегда allowFallback: false, при успехе сбрасывает failedAttemptInputTokens.
ManualCompactOk ==
  /\ phase = "idle"
  /\ epoch < MaxEpoch
  /\ history' = "summary"
  /\ epoch' = epoch + 1
  /\ pending' = "none"
  /\ failedSize' = 0
  /\ UNCHANGED <<size, phase, cancelled, preStepFailed,
                 appliedOnCancel, retriedWithoutGrowth>>

ManualCompactFail ==
  /\ phase = "idle"
  /\ UNCHANGED vars

GrowHistory ==
  /\ phase = "idle"
  /\ size < MaxSize
  /\ size' = size + 1
  /\ history' = "full"
  /\ UNCHANGED <<epoch, failedSize, pending, phase, cancelled,
                 preStepFailed, appliedOnCancel, retriedWithoutGrowth>>

Next ==
  \/ StartPreStep
  \/ OwnerCancelPreStep
  \/ PreStepSummarizerOk
  \/ PreStepSummarizerFail
  \/ PreStepSummarizerTooLong
  \/ FinishStepOnly
  \/ FinishStepStartBg
  \/ BgSummarizerOk
  \/ BgSummarizerFail
  \/ ApplyPending
  \/ ManualCompactOk
  \/ ManualCompactFail
  \/ GrowHistory

Fairness ==
  /\ WF_vars(PreStepSummarizerOk \/ PreStepSummarizerFail \/ PreStepSummarizerTooLong)
  /\ WF_vars(FinishStepOnly \/ FinishStepStartBg)
  /\ WF_vars(BgSummarizerOk \/ BgSummarizerFail)

Spec == Init /\ [][Next]_vars /\ Fairness

\* D6a: сбой пересказчика никогда не подменяет историю или pendingSummary выжимкой.
SummarizerFailureKeepsHistory ==
  history # "fallback" /\ pending # "fallback"

\* D6b: «Стоп» во время свёртки никогда не применяет свёртку к истории.
CancelDuringCompactionKeepsHistory ==
  ~appliedOnCancel

\* Обещание eve (tool-loop.ts:3620-3626): после неудачного пересказа автосвёртка ждёт роста истории.
NoRetryWithoutGrowth ==
  ~retriedWithoutGrowth

\* Живость: начатая свёртка или шаг всегда возвращают сессию в idle.
CompactionSettles ==
  (phase # "idle") ~> (phase = "idle")
====
