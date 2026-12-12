---- MODULE AcpCompactionRotation ----
\* Свёртка, предел шагов и ротация ACP-сессии: iva-core (`packages/iva-core/src/`)
\* и Antigravity ACP (`agent/lib/antigravity-acp.ts`, `agent/provider.ts`).
\* Код сверен на коммите 75548b70 (origin/beta), сброс пересказа свёрткой перед шагом — T2384,
\* единый маркер чекпоинта фонового и ручного путей — T2434 (I-72);
\* обещания eve — на 951deb0c.
\* Скилл проверки: specs/skills/iva-verify-limit-compaction/SKILL.md.
\*
\* Одно действие модели = один шаг кода, который не прерывается другим шагом той же
\* сессии (await в коде = граница действий). Ссылки — файл:строка на 75548b70.
\*
\*   StartTurn                  server.ts:470 (sessions.beginTurn, sessions.ts:196-208),
\*                              server.ts:487-489 (сообщение в историю), tool-loop.ts:222
\*   ApplyPendingSummary        tool-loop.ts:228 -> :29-64 (готовый фоновый пересказ
\*                              применяется, если pendingCompactedCount < messages.length;
\*                              эпоху и префикс истории не сверяет)
\*   ApplyPendingSkip           tool-loop.ts:34-41 (пересказа нет или
\*                              pendingCompactedCount >= messages.length: пересказ остаётся)
\*   PreStepStartCompact        tool-loop.ts:270-293 (guard !bgActive :271-275,
\*                              shouldCompact compaction.ts:164-171)
\*   PreStepSkipCompact         tool-loop.ts:273-282, ложная ветка
\*   PreStepCompactDoneAcp      tool-loop.ts:294-304 (эпоха +1; готовый pendingSummary
\*                              сбрасывается, как в /compact — правка T2384),
\*                              compaction.ts:429-452 (пересказ моделью),
\*                              antigravity-acp.ts:2480-2508 (ACP пишет pendingCheckpointSummary)
\*   PreStepCompactDoneFallback tool-loop.ts:294-304, compaction.ts:454-457
\*                              (deterministicFallbackSummary, без ACP)
\*   PreStepCompactNothing      tool-loop.ts:313-315 (compactedMessageCount = 0),
\*                              compaction.ts:415-423
\*   AcquireAcpLockAndDecide    antigravity-acp.ts:2041 (acquireSessionTurnLock),
\*                              :2227-2256 (epochChanged, contextOverThreshold, rotate…),
\*                              provider.ts:1078 (compactionEpoch из activeBroker),
\*                              tool-loop.ts:345-353 (эпоха уходит в шаг)
\*   AcpSessionNew              antigravity-acp.ts:2306-2314 (createNewSession)
\*   AcpSessionResumeOk         antigravity-acp.ts:2276-2296, :2401-2405, :2428-2440
\*   AcpSessionResumeFallback   antigravity-acp.ts:2297-2303 (isRecoverableResumeError)
\*   AcpSessionPromptComplete   antigravity-acp.ts:2448 (session/prompt),
\*                              tool-loop.ts:399-404 (finishReason шага)
\*   AcpStoreWriteCommit        antigravity-acp.ts:2513-2545 (saveDurableRecord),
\*                              agent/lib/fs-atomic.ts:writeFileAtomicSync,
\*                              tool-loop.ts:435-452 (история и lastKnown* шага)
\*   StepContinue               tool-loop.ts:480-481 (finishReason = tool-calls -> следующий шаг),
\*                              tool-loop.ts:230 (stepIndex < maxSteps)
\*   FinishTurn                 tool-loop.ts:481-536 (фоновая свёртка только при
\*                              finishReason != tool-calls; guard :484-493), tool-loop.ts:540,
\*                              server.ts:583-584, :656-658 (endTurn, sessions.ts:210-220)
\*   CompactNowStart            server.ts:703-712 (enqueueSessionOp: в очереди с ходами,
\*                              но не с фоновой свёрткой), server.ts:783-790 (compactMessages
\*                              без ожидания activeBackgroundCompactions)
\*   CompactNowDone             server.ts:827-835 (эпоха +1, pending сброшен)
\*   CompactNowNothing          server.ts:718-732, :791-798, :812-825 (nothing_to_compact/failed)
\*   BgAcpWriteStart            tool-loop.ts:494-506 (снимок истории, compactMessages),
\*                              antigravity-acp.ts:2032-2034 (isCompactionCheckpoint)
\*   BgAcpWriteCommit           antigravity-acp.ts:2480-2508
\*   BgCompactionFail           tool-loop.ts:527-533 (.catch/.finally)
\*   BgRecordSession            tool-loop.ts:507-513 (сверка эпохи :508), :528-533,
\*                              server.ts:574 (onSaveState -> sessions.save, sessions.ts:148-159)
\*   Crash                      гибель процесса на любой границе (память стирается)
\*   Restart                    sessions.ts:76-95 (холодная загрузка: running -> idle :86-88,
\*                              backgroundInFlight = false :92), antigravity-acp.ts:873
\*
\* /compact в коде идёт через compactSessionNow (server.ts:703-860). Флаг
\* manualRequested ставит только SessionManager.requestCompaction (sessions.ts:235-241),
\* который на 75548b70 никто не зовёт; ветка ожидания tool-loop.ts:259-268 в модель
\* не входит.
\*
\* Ключи «как обещал eve / как обещает сам код» (FALSE = код iva-core как есть):
\*   EvePrefixCheck       фоновый пересказ применяется, только если его снимок — всё ещё
\*                        префикс истории (eve tool-loop.ts:3604-3610, background-compaction.ts:129-134)
\*   CompactNowWaitsBg    /compact ждёт фоновую свёртку (обещание tool-loop.ts:256-258)
\*   EveLastStepNoTools   финальный шаг страховки без инструментов, модель пишет итог
\*                        (eve tool-loop.ts:1361-1363, :1371, :1429); в коде с T2385,
\*                        с T2913 — только шаг страховки: TRUE в рабочем конфиге
\*
\* Мутанты (FALSE в рабочем конфиге; каждый ломает одну защиту кода):
\*   MutNoAtomicStore            запись AcpSessionStore не атомарна -> NoContextLoss
\*   MutNoBgInFlightGuard        свёртка перед шагом не смотрит bgActive (tool-loop.ts:275)
\*                               -> SingleCompactionPerSession
\*   MutEraseSummaryBeforeNew    pendingCheckpointSummary стирается до session/new+prompt
\*                               -> PendingSummaryDurableUntilDelivered
\*   MutInterveningWipesSummary  ход без ротации стирает pendingCheckpointSummary на диске
\*                               -> PendingSummaryDurableUntilDelivered
\*   MutPersistBgFlag            backgroundInFlight пишется на диск (вопреки sessions.ts:153-154)
\*                               -> NoZombieBgInFlight
\*   MutNoEpochSync              эпоха не доходит до ACP -> RotationAfterCompactionOrThreshold
\*   MutNoThresholdRotation      lastPeakInputTokens не смотрится -> RotationAfterCompactionOrThreshold
\*   MutStaleLockAfterRestart    status = running не снимается (sessions.ts:86-88)
\*                               -> PostRestartTurnCompletes
\*   MutPreStepKeepsPending      свёртка перед шагом не сбрасывает готовый фоновый пересказ
\*                               (код до T2384, tool-loop.ts:294-300 на 1769793c)
\*                               -> CoreKeepsNewestCheckpoint
\*   MutSplitCheckpointMarker    фоновый пересказ пишется с маркером <!-- eve:compaction-checkpoint -->
\*                               вместо COMPACTION_CHECKPOINT_MARKER (код до T2434, I-72)
\*                               -> UnifiedCheckpointMarker

EXTENDS Naturals

CONSTANTS
  MaxTurns,
  MaxRestarts,
  MaxEpochs,
  MaxSteps,
  EvePrefixCheck,
  CompactNowWaitsBg,
  EveLastStepNoTools,
  MutNoAtomicStore,
  MutNoBgInFlightGuard,
  MutEraseSummaryBeforeNew,
  MutInterveningWipesSummary,
  MutPersistBgFlag,
  MutNoEpochSync,
  MutNoThresholdRotation,
  MutStaleLockAfterRestart,
  MutPreStepKeepsPending,
  MutSplitCheckpointMarker

ASSUME MaxTurns \in Nat /\ MaxTurns >= 1
ASSUME MaxRestarts \in Nat
ASSUME MaxEpochs \in Nat /\ MaxEpochs >= 1
ASSUME MaxSteps \in Nat /\ MaxSteps >= 1
ASSUME {
  EvePrefixCheck,
  CompactNowWaitsBg,
  EveLastStepNoTools,
  MutNoAtomicStore,
  MutNoBgInFlightGuard,
  MutEraseSummaryBeforeNew,
  MutInterveningWipesSummary,
  MutPersistBgFlag,
  MutNoEpochSync,
  MutNoThresholdRotation,
  MutStaleLockAfterRestart,
  MutPreStepKeepsPending,
  MutSplitCheckpointMarker
} \subseteq BOOLEAN

MaxAcpSessions == MaxTurns * MaxSteps + MaxRestarts + 3

VARIABLES
  \* Процесс и счётчики
  proc,                 \* "up" | "down"
  restarts,             \* 0..MaxRestarts
  turnsCompleted,       \* 0..(MaxTurns + MaxRestarts)
  postRestartPending,   \* после рестарта обязан пройти ход

  \* Запись сессии iva-core на диске (sessions/<id>.json, sessions.ts:14-26)
  sessEpoch,            \* compaction.compactionEpoch
  sessHistory,          \* "full" | "compacted"
  sessHistorySum,       \* поколение пересказа, вшитого в messages
  sessMarker,           \* "none" | "unified" | "legacy" — формат маркера чекпоинта в messages
  sessPendingSum,       \* compaction.pendingSummary (0 = нет)
  sessPendingBase,      \* эпоха истории, с которой снят снимок для pendingSummary
  sessDiskBgFlag,       \* TRUE только под MutPersistBgFlag
  sessStatus,           \* "idle" | "running"

  \* AcpSessionStore на диске (data/acp-sessions.json)
  acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt,
  acpGeneratedSum,      \* призрак: последнее поколение, записанное ACP
  acpDeliveredSum,      \* призрак: последнее поколение, доставленное session/new+prompt

  \* Память процесса (стирается Crash)
  turnPhase,            \* "idle" | "pre_apply" | "pre_check" | "pre_compact" | "acp_lock"
                        \* | "acp_new" | "acp_resume" | "acp_prompt" | "acp_store_write"
                        \* | "finish_turn" | "compact_now"
  stepIdx,              \* stepIndex цикла tool-loop.ts:230
  stepFinish,           \* finishReason шага: "none" | "stop" | "tool-calls"
  turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
  turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
  bgPhase,              \* "idle" | "running" | "acp_store_write" | "acp_done"
  bgStartedEpoch, bgSumGen,
  bgInFlight,           \* compaction.backgroundInFlight / activeBackgroundCompactions
  memPendingSum,        \* pendingCompactionCheckpoints в памяти ACP
  activeCompactions,    \* сколько compactMessages идёт по сессии сейчас

  \* Призраки обещаний eve
  coreCtxLost,          \* применён пересказ старой истории поверх более новой свёртки
  turnEndedAtLimit,     \* ход кончился на пределе шагов с finishReason tool-calls
  checkpointMismatch    \* потребитель (ACP rotation / /compact) не узнал маркер чекпоинта

procVars  == <<proc, restarts, turnsCompleted, postRestartPending>>
sessVars  == <<sessEpoch, sessHistory, sessHistorySum, sessMarker, sessPendingSum, sessPendingBase,
               sessDiskBgFlag, sessStatus>>
acpVars   == <<acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt,
               acpGeneratedSum, acpDeliveredSum>>
stepVars  == <<turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew,
               turnDeliveredCtx, turnPromptHash, turnFreshCtxSent, turnObservedPeakOver,
               acpServerValid>>
bgVars    == <<bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum, activeCompactions>>
ghostVars == <<coreCtxLost, turnEndedAtLimit, checkpointMismatch>>

vars == <<procVars, sessVars, acpVars, turnPhase, stepIdx, stepFinish, stepVars, bgVars, ghostVars>>

NextEpoch == IF sessEpoch < MaxEpochs THEN sessEpoch + 1 ELSE MaxEpochs

Init ==
  /\ proc = "up" /\ restarts = 0 /\ turnsCompleted = 0 /\ postRestartPending = FALSE
  /\ sessEpoch = 0 /\ sessHistory = "full" /\ sessHistorySum = 0 /\ sessMarker = "none"
  /\ sessPendingSum = 0 /\ sessPendingBase = 0 /\ sessDiskBgFlag = FALSE /\ sessStatus = "idle"
  /\ acpSess = 0 /\ acpEpoch = 0 /\ acpPendingSum = 0 /\ acpPeakOver = FALSE
  /\ acpPromptHash = "h1" /\ acpCorrupt = FALSE /\ acpGeneratedSum = 0 /\ acpDeliveredSum = 0
  /\ turnPhase = "idle" /\ stepIdx = 0 /\ stepFinish = "none"
  /\ turnLock = FALSE /\ turnRotating = FALSE /\ turnConsumedSum = 0 /\ turnMustRotate = FALSE
  /\ turnDidNew = FALSE /\ turnDeliveredCtx = "none" /\ turnPromptHash = "h1"
  /\ turnFreshCtxSent = TRUE /\ turnObservedPeakOver = FALSE /\ acpServerValid = FALSE
  /\ bgPhase = "idle" /\ bgStartedEpoch = 0 /\ bgSumGen = 0 /\ bgInFlight = FALSE
  /\ memPendingSum = 0 /\ activeCompactions = 0
  /\ coreCtxLost = FALSE /\ turnEndedAtLimit = FALSE /\ checkpointMismatch = FALSE

\* Новый шаг: призраки шага ACP в исходное (tool-loop.ts:230, :327-336).
FreshStep ==
  /\ turnRotating' = FALSE
  /\ turnConsumedSum' = 0
  /\ turnMustRotate' = FALSE
  /\ turnDidNew' = FALSE
  /\ turnDeliveredCtx' = "none"
  /\ turnFreshCtxSent' = FALSE
  /\ turnObservedPeakOver' = FALSE

\* server.ts:470 beginTurn; server.ts:487-489 сообщение в историю; tool-loop.ts:222.
StartTurn ==
  /\ proc = "up"
  /\ turnPhase = "idle"
  /\ ~turnLock
  /\ sessStatus = "idle"
  /\ (turnsCompleted < MaxTurns \/ postRestartPending)
  /\ \E h \in {"h1", "h2"} : turnPromptHash' = h
  /\ sessStatus' = "running"
  /\ turnPhase' = "pre_apply"
  /\ stepIdx' = 0
  /\ stepFinish' = "none"
  /\ FreshStep
  /\ UNCHANGED <<procVars, sessEpoch, sessHistory, sessHistorySum, sessMarker, sessPendingSum,
                 sessPendingBase, sessDiskBgFlag, acpVars, turnLock, acpServerValid,
                 bgVars, ghostVars>>

\* Пересказ «свежий»: снят с истории текущей эпохи. Тогда история с тех пор только
\* росла, и pendingCompactedCount < messages.length.
PendingFresh == sessPendingBase = sessEpoch

\* tool-loop.ts:228 -> :29-64. Применяется по одной длине, без сверки эпохи.
\* Устаревший пересказ (после более новой свёртки) применяется, когда история снова
\* стала длиннее pendingCompactedCount, — модель выбирает этот исход недетерминированно.
ApplyPendingSummary ==
  /\ proc = "up"
  /\ turnPhase = "pre_apply"
  /\ sessPendingSum > 0
  /\ (PendingFresh \/ ~EvePrefixCheck)
  /\ sessEpoch' = NextEpoch
  /\ sessHistory' = "compacted"
  /\ sessHistorySum' = sessPendingSum
  /\ sessMarker' = IF MutSplitCheckpointMarker THEN "legacy" ELSE "unified"
  /\ sessPendingSum' = 0
  /\ sessPendingBase' = 0
  /\ coreCtxLost' = (coreCtxLost \/ ~PendingFresh)
  /\ turnPhase' = "pre_check"
  /\ UNCHANGED <<procVars, sessDiskBgFlag, sessStatus, acpVars, stepIdx, stepFinish,
                 stepVars, bgVars, turnEndedAtLimit, checkpointMismatch>>

\* tool-loop.ts:34-41: пересказа нет, или устаревший пересказ длиннее истории — остаётся.
\* Под EvePrefixCheck несовпавший пересказ выбрасывается (eve tool-loop.ts:3608-3610).
ApplyPendingSkip ==
  /\ proc = "up"
  /\ turnPhase = "pre_apply"
  /\ \/ /\ sessPendingSum = 0
        /\ UNCHANGED <<sessPendingSum, sessPendingBase>>
     \/ /\ sessPendingSum > 0 /\ ~PendingFresh
        /\ IF EvePrefixCheck
           THEN sessPendingSum' = 0 /\ sessPendingBase' = 0
           ELSE UNCHANGED <<sessPendingSum, sessPendingBase>>
  /\ turnPhase' = "pre_check"
  /\ UNCHANGED <<procVars, sessEpoch, sessHistory, sessHistorySum, sessMarker, sessDiskBgFlag, sessStatus,
                 acpVars, stepIdx, stepFinish, stepVars, bgVars, ghostVars>>

\* tool-loop.ts:270-293. Guard кода: !bgActive (:271-275). pendingSummary guard не смотрит.
PreStepStartCompact ==
  /\ proc = "up"
  /\ turnPhase = "pre_check"
  /\ sessEpoch < MaxEpochs
  /\ activeCompactions < 2
  /\ (~bgInFlight \/ MutNoBgInFlightGuard)
  /\ turnPhase' = "pre_compact"
  /\ activeCompactions' = activeCompactions + 1
  /\ UNCHANGED <<procVars, sessVars, acpVars, stepIdx, stepFinish, stepVars,
                 bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum, ghostVars>>

\* tool-loop.ts:273-282, ложная ветка (ниже порога или bgActive).
PreStepSkipCompact ==
  /\ proc = "up"
  /\ turnPhase = "pre_check"
  /\ turnPhase' = "acp_lock"
  /\ UNCHANGED <<procVars, sessVars, acpVars, stepIdx, stepFinish, stepVars, bgVars, ghostVars>>

\* Готовый фоновый пересказ снят с истории до этой свёртки — сбрасывается (tool-loop.ts:298-301,
\* T2384), как в /compact (server.ts:853-855). Под MutPreStepKeepsPending — код до T2384.
DropPendingOnPreStep ==
  IF MutPreStepKeepsPending
  THEN UNCHANGED <<sessPendingSum, sessPendingBase>>
  ELSE sessPendingSum' = 0 /\ sessPendingBase' = 0

\* tool-loop.ts:294-304 + compaction.ts:429-452 через ACP (antigravity-acp.ts:2480-2508).
PreStepCompactDoneAcp ==
  /\ proc = "up"
  /\ turnPhase = "pre_compact"
  /\ activeCompactions > 0
  /\ LET g == NextEpoch IN
     /\ sessEpoch' = g
     /\ sessHistory' = "compacted"
     /\ sessHistorySum' = g
     /\ sessMarker' = "unified"
     /\ activeCompactions' = activeCompactions - 1
     /\ turnPhase' = "acp_lock"
     /\ IF acpSess > 0 /\ ~acpCorrupt
        THEN /\ acpPendingSum' = g
             /\ memPendingSum' = g
             /\ acpGeneratedSum' = g
        ELSE UNCHANGED <<acpPendingSum, memPendingSum, acpGeneratedSum>>
  /\ DropPendingOnPreStep
  /\ UNCHANGED <<procVars, sessDiskBgFlag, sessStatus,
                 acpSess, acpEpoch, acpPeakOver, acpPromptHash, acpCorrupt, acpDeliveredSum,
                 stepIdx, stepFinish, stepVars, bgPhase, bgStartedEpoch, bgSumGen, bgInFlight,
                 ghostVars>>

\* tool-loop.ts:294-304 + compaction.ts:454-457 (deterministicFallbackSummary, без ACP).
PreStepCompactDoneFallback ==
  /\ proc = "up"
  /\ turnPhase = "pre_compact"
  /\ activeCompactions > 0
  /\ LET g == NextEpoch IN
     /\ sessEpoch' = g
     /\ sessHistory' = "compacted"
     /\ sessHistorySum' = g
     /\ sessMarker' = "unified"
     /\ activeCompactions' = activeCompactions - 1
     /\ turnPhase' = "acp_lock"
  /\ DropPendingOnPreStep
  /\ UNCHANGED <<procVars, sessDiskBgFlag, sessStatus, acpVars,
                 stepIdx, stepFinish, stepVars, bgPhase, bgStartedEpoch, bgSumGen, bgInFlight,
                 memPendingSum, ghostVars>>

\* tool-loop.ts:313-315: compactedMessageCount = 0 (compaction.ts:415-423), история как была.
PreStepCompactNothing ==
  /\ proc = "up"
  /\ turnPhase = "pre_compact"
  /\ activeCompactions > 0
  /\ activeCompactions' = activeCompactions - 1
  /\ turnPhase' = "acp_lock"
  /\ UNCHANGED <<procVars, sessVars, acpVars, stepIdx, stepFinish, stepVars,
                 bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum, ghostVars>>

\* antigravity-acp.ts:2041 (замок), :2227-2256 (решение new/resume).
AcquireAcpLockAndDecide ==
  /\ proc = "up"
  /\ turnPhase = "acp_lock"
  /\ ~turnLock
  /\ LET
       trueEpochChanged == (acpSess > 0) /\ (sessEpoch > acpEpoch)
       truePeakOver     == (acpSess > 0) /\ acpPeakOver
       trueAppliedSum   == (acpSess > 0) /\ (sessHistory = "compacted")
                           /\ (sessHistorySum > 0)
                           /\ ((memPendingSum = sessHistorySum) \/ (acpPendingSum = sessHistorySum))
       mustRotate       == trueEpochChanged \/ truePeakOver \/ trueAppliedSum
       seenEpochChanged == (~MutNoEpochSync) /\ trueEpochChanged
       seenPeakOver     == (~MutNoThresholdRotation) /\ truePeakOver
       doRotate         == seenEpochChanged \/ seenPeakOver \/ trueAppliedSum
       needNew          == (acpSess = 0) \/ acpCorrupt \/ doRotate
       consumedSum      == IF doRotate
                           THEN IF memPendingSum > 0 THEN memPendingSum ELSE acpPendingSum
                           ELSE 0
     IN
     /\ turnLock' = TRUE
     /\ turnMustRotate' = mustRotate
     /\ turnRotating' = doRotate
     /\ turnConsumedSum' = consumedSum
     /\ turnPhase' = IF needNew THEN "acp_new" ELSE "acp_resume"
     /\ IF needNew /\ doRotate /\ MutEraseSummaryBeforeNew
        THEN /\ acpPendingSum' = 0
             /\ memPendingSum' = 0
        ELSE UNCHANGED <<acpPendingSum, memPendingSum>>
  /\ UNCHANGED <<procVars, sessVars, acpSess, acpEpoch, acpPeakOver, acpPromptHash, acpCorrupt,
                 acpGeneratedSum, acpDeliveredSum, stepIdx, stepFinish,
                 turnDidNew, turnDeliveredCtx, turnPromptHash, turnFreshCtxSent,
                 turnObservedPeakOver, acpServerValid,
                 bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, activeCompactions, ghostVars>>

\* antigravity-acp.ts:2306-2314 (createNewSession с пересказом или полной историей).
AcpSessionNew ==
  /\ proc = "up"
  /\ turnPhase = "acp_new"
  /\ turnLock
  /\ turnDidNew' = TRUE
  /\ turnFreshCtxSent' = TRUE
  /\ turnDeliveredCtx' =
       IF acpCorrupt
       THEN "lost"
       ELSE IF sessHistory = "compacted"
            THEN IF (acpGeneratedSum = sessHistorySum /\ acpGeneratedSum > 0
                     /\ acpDeliveredSum < sessHistorySum
                     /\ memPendingSum # sessHistorySum /\ acpPendingSum # sessHistorySum)
                 THEN "lost"
                 ELSE "summary"
            ELSE "full"
  /\ checkpointMismatch' =
       (checkpointMismatch \/
        (turnRotating /\ turnConsumedSum > 0 /\ sessHistory = "compacted"
         /\ sessHistorySum = turnConsumedSum /\ sessMarker # "unified"))
  /\ turnPhase' = "acp_prompt"
  /\ UNCHANGED <<procVars, sessVars, acpVars, stepIdx, stepFinish,
                 turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnPromptHash,
                 turnObservedPeakOver, acpServerValid, bgVars, coreCtxLost, turnEndedAtLimit>>

\* antigravity-acp.ts:2276-2296 (session/resume), :2401-2405 (saveDurableRecord без ротации),
\* :2428-2440 (<updated_turn_context>).
AcpSessionResumeOk ==
  /\ proc = "up"
  /\ turnPhase = "acp_resume"
  /\ turnLock
  /\ acpSess > 0
  /\ acpServerValid
  /\ turnDidNew' = FALSE
  /\ turnFreshCtxSent' = TRUE
  /\ turnDeliveredCtx' = IF acpCorrupt THEN "lost"
                         ELSE IF sessHistory = "compacted" THEN "summary" ELSE "full"
  /\ turnPhase' = "acp_prompt"
  /\ IF MutInterveningWipesSummary
     THEN acpPendingSum' = 0
     ELSE UNCHANGED acpPendingSum
  /\ UNCHANGED <<procVars, sessVars, acpSess, acpEpoch, acpPeakOver, acpPromptHash, acpCorrupt,
                 acpGeneratedSum, acpDeliveredSum, stepIdx, stepFinish,
                 turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnPromptHash,
                 turnObservedPeakOver, acpServerValid, bgVars, ghostVars>>

\* antigravity-acp.ts:2297-2303: протухший resume -> session/new.
AcpSessionResumeFallback ==
  /\ proc = "up"
  /\ turnPhase = "acp_resume"
  /\ turnLock
  /\ ~acpServerValid
  /\ turnPhase' = "acp_new"
  /\ UNCHANGED <<procVars, sessVars, acpVars, stepIdx, stepFinish, stepVars, bgVars, ghostVars>>

\* antigravity-acp.ts:2448 (session/prompt, usage_update); tool-loop.ts:399-404 (finishReason).
\* Под EveLastStepNoTools финальный шаг страховки идёт без инструментов и кончается текстом.
AcpSessionPromptComplete ==
  /\ proc = "up"
  /\ turnPhase = "acp_prompt"
  /\ turnLock
  /\ \E peakOver \in BOOLEAN :
       turnObservedPeakOver' = IF turnRotating THEN FALSE ELSE peakOver
  /\ \E fin \in {"stop", "tool-calls"} :
       /\ (EveLastStepNoTools /\ stepIdx = MaxSteps - 1) => fin = "stop"
       /\ stepFinish' = fin
  /\ turnPhase' = "acp_store_write"
  /\ UNCHANGED <<procVars, sessVars, acpVars, stepIdx,
                 turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew,
                 turnDeliveredCtx, turnPromptHash, turnFreshCtxSent, acpServerValid,
                 bgVars, ghostVars>>

\* antigravity-acp.ts:2513-2545 (saveDurableRecord); tool-loop.ts:435-452.
AcpStoreWriteCommit ==
  /\ proc = "up"
  /\ turnPhase = "acp_store_write"
  /\ turnLock
  /\ acpSess' = IF turnDidNew /\ acpSess < MaxAcpSessions THEN acpSess + 1 ELSE acpSess
  /\ acpServerValid' = TRUE
  /\ acpEpoch' = IF MutNoEpochSync THEN acpEpoch ELSE sessEpoch
  /\ acpPromptHash' = turnPromptHash
  /\ acpPeakOver' = IF turnRotating THEN FALSE ELSE (acpPeakOver \/ turnObservedPeakOver)
  /\ IF turnRotating
     THEN /\ acpPendingSum' =
               IF MutInterveningWipesSummary
               THEN 0
               ELSE IF turnConsumedSum > 0 /\ acpPendingSum = turnConsumedSum
                    THEN 0
                    ELSE acpPendingSum
          /\ memPendingSum' =
               IF MutInterveningWipesSummary
               THEN 0
               ELSE IF turnConsumedSum > 0 /\ memPendingSum = turnConsumedSum
                    THEN 0
                    ELSE memPendingSum
     ELSE /\ acpPendingSum' = IF MutInterveningWipesSummary THEN 0 ELSE acpPendingSum
          /\ UNCHANGED memPendingSum
  /\ IF turnRotating /\ turnConsumedSum > acpDeliveredSum
     THEN acpDeliveredSum' = turnConsumedSum
     ELSE UNCHANGED acpDeliveredSum
  /\ turnPhase' = "finish_turn"
  /\ UNCHANGED <<procVars, sessVars, acpCorrupt, acpGeneratedSum, stepIdx, stepFinish,
                 turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew,
                 turnDeliveredCtx, turnPromptHash, turnFreshCtxSent, turnObservedPeakOver,
                 bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, activeCompactions, ghostVars>>

\* tool-loop.ts:480-481 и :230: шаг вернул tool-calls и предел не достигнут -> следующий шаг.
\* Замок ACP держится на один вызов модели (antigravity-acp.ts:2041).
StepContinue ==
  /\ proc = "up"
  /\ turnPhase = "finish_turn"
  /\ turnLock
  /\ stepFinish = "tool-calls"
  /\ stepIdx < MaxSteps - 1
  /\ stepIdx' = stepIdx + 1
  /\ stepFinish' = "none"
  /\ turnLock' = FALSE
  /\ turnPhase' = "pre_check"
  /\ FreshStep
  /\ UNCHANGED <<procVars, sessVars, acpVars, turnPromptHash, acpServerValid, bgVars, ghostVars>>

\* Конец хода: finishReason != tool-calls (tool-loop.ts:481) или предел maxSteps (:230).
\* Фоновая свёртка ставится только в первой ветке (tool-loop.ts:481-535).
FinishTurn ==
  /\ proc = "up"
  /\ turnPhase = "finish_turn"
  /\ turnLock
  /\ (stepFinish = "stop" \/ stepIdx = MaxSteps - 1)
  /\ turnLock' = FALSE
  /\ sessStatus' = "idle"
  /\ turnPhase' = "idle"
  /\ stepIdx' = 0
  /\ stepFinish' = "none"
  /\ turnsCompleted' = IF turnsCompleted < MaxTurns + MaxRestarts
                       THEN turnsCompleted + 1 ELSE turnsCompleted
  /\ postRestartPending' = FALSE
  /\ turnEndedAtLimit' = (turnEndedAtLimit \/ stepFinish = "tool-calls")
  /\ \E startBg \in BOOLEAN :
       LET canBg == /\ stepFinish = "stop"
                    /\ sessPendingSum = 0
                    /\ sessEpoch < MaxEpochs
                    /\ activeCompactions < 2
                    /\ ~bgInFlight
       IN
       IF startBg /\ canBg
       THEN /\ bgPhase' = "running"
            /\ bgStartedEpoch' = sessEpoch
            /\ bgSumGen' = 0
            /\ bgInFlight' = TRUE
            /\ sessDiskBgFlag' = MutPersistBgFlag
            /\ activeCompactions' = activeCompactions + 1
       ELSE UNCHANGED <<bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, sessDiskBgFlag,
                        activeCompactions>>
  /\ UNCHANGED <<proc, restarts, sessEpoch, sessHistory, sessHistorySum, sessMarker, sessPendingSum,
                 sessPendingBase, acpVars, turnRotating, turnConsumedSum, turnMustRotate,
                 turnDidNew, turnDeliveredCtx, turnPromptHash, turnFreshCtxSent,
                 turnObservedPeakOver, acpServerValid, memPendingSum, coreCtxLost,
                 checkpointMismatch>>

\* server.ts:703-712, :783-790: /compact в очереди сессии (после хода), но фоновую свёртку
\* не ждёт. Под CompactNowWaitsBg — ждёт, как обещает tool-loop.ts:256-258.
CompactNowStart ==
  /\ proc = "up"
  /\ turnPhase = "idle"
  /\ ~turnLock
  /\ turnsCompleted < MaxTurns
  /\ sessEpoch < MaxEpochs
  /\ activeCompactions < 2
  /\ (~bgInFlight \/ ~CompactNowWaitsBg)
  /\ turnPhase' = "compact_now"
  /\ activeCompactions' = activeCompactions + 1
  /\ UNCHANGED <<procVars, sessVars, acpVars, stepIdx, stepFinish, stepVars,
                 bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum, ghostVars>>

\* server.ts:827-835: эпоха +1, история свёрнута, pendingSummary сброшен.
\* Пересказ модели через ACP пишет pendingCheckpointSummary (antigravity-acp.ts:2480-2508).
CompactNowDone ==
  /\ proc = "up"
  /\ turnPhase = "compact_now"
  /\ activeCompactions > 0
  /\ LET g == NextEpoch IN
     /\ sessEpoch' = g
     /\ sessHistory' = "compacted"
     /\ sessHistorySum' = g
     /\ sessMarker' = "unified"
     /\ sessPendingSum' = 0
     /\ sessPendingBase' = 0
     /\ checkpointMismatch' =
          (checkpointMismatch \/ (sessHistory = "compacted" /\ sessMarker # "unified"))
     /\ IF acpSess > 0 /\ ~acpCorrupt
        THEN /\ acpPendingSum' = g
             /\ memPendingSum' = g
             /\ acpGeneratedSum' = g
        ELSE UNCHANGED <<acpPendingSum, memPendingSum, acpGeneratedSum>>
  /\ activeCompactions' = activeCompactions - 1
  /\ turnPhase' = "idle"
  /\ UNCHANGED <<procVars, sessDiskBgFlag, sessStatus, acpSess, acpEpoch, acpPeakOver,
                 acpPromptHash, acpCorrupt, acpDeliveredSum, stepIdx, stepFinish, stepVars,
                 bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, coreCtxLost, turnEndedAtLimit>>

\* server.ts:718-732, :791-798, :812-825: nothing_to_compact или failed, история как была.
CompactNowNothing ==
  /\ proc = "up"
  /\ turnPhase = "compact_now"
  /\ activeCompactions > 0
  /\ activeCompactions' = activeCompactions - 1
  /\ turnPhase' = "idle"
  /\ UNCHANGED <<procVars, sessVars, acpVars, stepIdx, stepFinish, stepVars,
                 bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum, ghostVars>>

\* tool-loop.ts:494-506: фоновая compactMessages по снимку; ACP-вызов без замка хода.
BgAcpWriteStart ==
  /\ proc = "up"
  /\ bgPhase = "running"
  /\ bgPhase' = "acp_store_write"
  /\ bgSumGen' = IF bgStartedEpoch < MaxEpochs THEN bgStartedEpoch + 1 ELSE MaxEpochs
  /\ UNCHANGED <<procVars, sessVars, acpVars, turnPhase, stepIdx, stepFinish, stepVars,
                 bgStartedEpoch, bgInFlight, memPendingSum, activeCompactions, ghostVars>>

\* antigravity-acp.ts:2480-2508: ACP пишет pendingCheckpointSummary фонового пересказа.
BgAcpWriteCommit ==
  /\ proc = "up"
  /\ bgPhase = "acp_store_write"
  /\ bgPhase' = "acp_done"
  /\ IF acpSess > 0 /\ ~acpCorrupt
     THEN /\ acpPendingSum' = bgSumGen
          /\ memPendingSum' = bgSumGen
          /\ acpGeneratedSum' = bgSumGen
     ELSE UNCHANGED <<acpPendingSum, memPendingSum, acpGeneratedSum>>
  /\ UNCHANGED <<procVars, sessVars, acpSess, acpEpoch, acpPeakOver, acpPromptHash, acpCorrupt,
                 acpDeliveredSum, turnPhase, stepIdx, stepFinish, stepVars,
                 bgStartedEpoch, bgSumGen, bgInFlight, activeCompactions, ghostVars>>

\* tool-loop.ts:527-533: ошибка или пустой пересказ, флаг снимается.
BgCompactionFail ==
  /\ proc = "up"
  /\ bgPhase = "running"
  /\ activeCompactions > 0
  /\ bgPhase' = "idle"
  /\ bgSumGen' = 0
  /\ bgInFlight' = FALSE
  /\ sessDiskBgFlag' = FALSE
  /\ activeCompactions' = activeCompactions - 1
  /\ UNCHANGED <<procVars, sessEpoch, sessHistory, sessHistorySum, sessMarker, sessPendingSum,
                 sessPendingBase, sessStatus, acpVars, turnPhase, stepIdx, stepFinish, stepVars,
                 bgStartedEpoch, memPendingSum, ghostVars>>

\* tool-loop.ts:507-513 (.then, сверка эпохи :508) и :528-533 (.finally).
BgRecordSession ==
  /\ proc = "up"
  /\ bgPhase = "acp_done"
  /\ activeCompactions > 0
  /\ bgPhase' = "idle"
  /\ bgInFlight' = FALSE
  /\ sessDiskBgFlag' = FALSE
  /\ activeCompactions' = activeCompactions - 1
  /\ IF sessEpoch = bgStartedEpoch
     THEN /\ sessPendingSum' = bgSumGen
          /\ sessPendingBase' = bgStartedEpoch
     ELSE UNCHANGED <<sessPendingSum, sessPendingBase>>
  /\ UNCHANGED <<procVars, sessEpoch, sessHistory, sessHistorySum, sessMarker, sessStatus, acpVars,
                 turnPhase, stepIdx, stepFinish, stepVars, bgStartedEpoch, bgSumGen,
                 memPendingSum, ghostVars>>

\* Гибель процесса на любой границе.
Crash ==
  /\ proc = "up"
  /\ restarts < MaxRestarts
  /\ (turnsCompleted < MaxTurns \/ turnPhase # "idle" \/ bgPhase # "idle"
      \/ sessPendingSum > 0 \/ acpPendingSum > 0 \/ acpPeakOver)
  /\ proc' = "down"
  /\ restarts' = restarts + 1
  /\ IF MutNoAtomicStore /\ (turnPhase = "acp_store_write" \/ bgPhase = "acp_store_write")
     THEN /\ acpCorrupt' = TRUE
          /\ acpPendingSum' = 0
          /\ acpPeakOver' = FALSE
     ELSE UNCHANGED <<acpCorrupt, acpPendingSum, acpPeakOver>>
  /\ turnPhase' = "idle"
  /\ stepIdx' = 0
  /\ stepFinish' = "none"
  /\ turnLock' = FALSE
  /\ turnRotating' = FALSE
  /\ turnConsumedSum' = 0
  /\ turnMustRotate' = FALSE
  /\ turnDidNew' = FALSE
  /\ turnDeliveredCtx' = "none"
  /\ turnFreshCtxSent' = TRUE
  /\ turnObservedPeakOver' = FALSE
  /\ bgPhase' = "idle"
  /\ bgStartedEpoch' = 0
  /\ bgSumGen' = 0
  /\ bgInFlight' = FALSE
  /\ memPendingSum' = 0
  /\ activeCompactions' = 0
  /\ \E valid \in BOOLEAN :
       acpServerValid' = IF acpSess > 0 THEN valid ELSE FALSE
  /\ UNCHANGED <<turnsCompleted, postRestartPending, sessVars, acpSess, acpEpoch,
                 acpPromptHash, acpGeneratedSum, acpDeliveredSum, turnPromptHash, ghostVars>>

\* sessions.ts:76-95 (холодная загрузка), antigravity-acp.ts:873 (store.get).
Restart ==
  /\ proc = "down"
  /\ proc' = "up"
  /\ postRestartPending' = TRUE
  /\ IF MutPersistBgFlag
     THEN /\ bgInFlight' = sessDiskBgFlag
          /\ UNCHANGED sessDiskBgFlag
     ELSE /\ bgInFlight' = FALSE
          /\ sessDiskBgFlag' = FALSE
  /\ IF MutStaleLockAfterRestart
     THEN UNCHANGED sessStatus
     ELSE sessStatus' = "idle"
  /\ UNCHANGED <<restarts, turnsCompleted, sessEpoch, sessHistory, sessHistorySum, sessMarker,
                 sessPendingSum, sessPendingBase, acpVars, turnPhase, stepIdx, stepFinish,
                 stepVars, bgPhase, bgStartedEpoch, bgSumGen, memPendingSum, activeCompactions,
                 ghostVars>>

\* Явная петля покоя: все ходы прошли, фоновой работы нет. Даёт проверку deadlock без -deadlock.
Quiescent ==
  /\ proc = "up"
  /\ turnPhase = "idle"
  /\ bgPhase = "idle"
  /\ ~turnLock
  /\ ~bgInFlight
  /\ sessStatus = "idle"
  /\ ~postRestartPending
  /\ turnsCompleted >= MaxTurns
  /\ UNCHANGED vars

Next ==
  \/ StartTurn
  \/ ApplyPendingSummary
  \/ ApplyPendingSkip
  \/ PreStepStartCompact
  \/ PreStepSkipCompact
  \/ PreStepCompactDoneAcp
  \/ PreStepCompactDoneFallback
  \/ PreStepCompactNothing
  \/ AcquireAcpLockAndDecide
  \/ AcpSessionNew
  \/ AcpSessionResumeOk
  \/ AcpSessionResumeFallback
  \/ AcpSessionPromptComplete
  \/ AcpStoreWriteCommit
  \/ StepContinue
  \/ FinishTurn
  \/ CompactNowStart
  \/ CompactNowDone
  \/ CompactNowNothing
  \/ BgAcpWriteStart
  \/ BgAcpWriteCommit
  \/ BgCompactionFail
  \/ BgRecordSession
  \/ Crash
  \/ Restart
  \/ Quiescent

Fairness ==
  /\ WF_vars(Restart)
  \* Очередь сессии FIFO (server.ts:664-679): ход, стоящий за /compact, рано или поздно идёт.
  /\ SF_vars(StartTurn)
  /\ WF_vars(ApplyPendingSummary \/ ApplyPendingSkip)
  /\ WF_vars(PreStepStartCompact)
  /\ WF_vars(PreStepSkipCompact)
  /\ WF_vars(PreStepCompactDoneAcp \/ PreStepCompactDoneFallback \/ PreStepCompactNothing)
  /\ WF_vars(AcquireAcpLockAndDecide)
  /\ WF_vars(AcpSessionNew)
  /\ WF_vars(AcpSessionResumeOk)
  /\ WF_vars(AcpSessionResumeFallback)
  /\ WF_vars(AcpSessionPromptComplete)
  /\ WF_vars(AcpStoreWriteCommit)
  /\ WF_vars(StepContinue \/ FinishTurn)
  /\ WF_vars(CompactNowDone \/ CompactNowNothing)
  /\ WF_vars(BgAcpWriteStart)
  /\ WF_vars(BgAcpWriteCommit)
  /\ WF_vars(BgRecordSession)

Spec == Init /\ [][Next]_vars /\ Fairness

\* ─── Инварианты ─────────────────────────────────────────────────────────────

TypeOK ==
  /\ proc \in {"up", "down"}
  /\ restarts \in 0..MaxRestarts
  /\ turnsCompleted \in 0..(MaxTurns + MaxRestarts)
  /\ postRestartPending \in BOOLEAN
  /\ sessEpoch \in 0..MaxEpochs
  /\ sessHistory \in {"full", "compacted"}
  /\ sessHistorySum \in 0..MaxEpochs
  /\ sessMarker \in {"none", "unified", "legacy"}
  /\ sessPendingSum \in 0..MaxEpochs
  /\ sessPendingBase \in 0..MaxEpochs
  /\ sessDiskBgFlag \in BOOLEAN
  /\ sessStatus \in {"idle", "running"}
  /\ acpSess \in 0..MaxAcpSessions
  /\ acpEpoch \in 0..MaxEpochs
  /\ acpPendingSum \in 0..MaxEpochs
  /\ acpPeakOver \in BOOLEAN
  /\ acpPromptHash \in {"h1", "h2"}
  /\ acpCorrupt \in BOOLEAN
  /\ acpGeneratedSum \in 0..MaxEpochs
  /\ acpDeliveredSum \in 0..MaxEpochs
  /\ turnPhase \in {
       "idle", "pre_apply", "pre_check", "pre_compact", "acp_lock", "acp_new", "acp_resume",
       "acp_prompt", "acp_store_write", "finish_turn", "compact_now"
     }
  /\ stepIdx \in 0..(MaxSteps - 1)
  /\ stepFinish \in {"none", "stop", "tool-calls"}
  /\ turnLock \in BOOLEAN
  /\ turnRotating \in BOOLEAN
  /\ turnConsumedSum \in 0..MaxEpochs
  /\ turnMustRotate \in BOOLEAN
  /\ turnDidNew \in BOOLEAN
  /\ turnDeliveredCtx \in {"none", "full", "summary", "lost"}
  /\ turnPromptHash \in {"h1", "h2"}
  /\ turnFreshCtxSent \in BOOLEAN
  /\ turnObservedPeakOver \in BOOLEAN
  /\ acpServerValid \in BOOLEAN
  /\ bgPhase \in {"idle", "running", "acp_store_write", "acp_done"}
  /\ bgStartedEpoch \in 0..MaxEpochs
  /\ bgSumGen \in 0..MaxEpochs
  /\ bgInFlight \in BOOLEAN
  /\ memPendingSum \in 0..MaxEpochs
  /\ activeCompactions \in 0..2
  /\ coreCtxLost \in BOOLEAN
  /\ turnEndedAtLimit \in BOOLEAN
  /\ checkpointMismatch \in BOOLEAN

\* 1. По сессии идёт не больше одной свёртки (обещание tool-loop.ts:256-258).
SingleCompactionPerSession ==
  activeCompactions <= 1

\* 2. Нет флага backgroundInFlight без живой фоновой свёртки.
NoZombieBgInFlight ==
  bgInFlight => (bgPhase # "idle")

\* 3. Атомарная запись AcpSessionStore не рвёт data/acp-sessions.json при падении.
StoreNeverCorrupt ==
  ~acpCorrupt

\* 4. Пересказ, записанный ACP, живёт на диске, пока его не доставят session/new + prompt.
PendingSummaryDurableUntilDelivered ==
  /\ (acpSess > 0 /\ sessPendingSum > 0 /\ acpGeneratedSum = sessPendingSum
      /\ acpDeliveredSum < sessPendingSum)
       => (acpPendingSum = sessPendingSum)
  /\ (acpSess > 0 /\ sessHistory = "compacted" /\ sessHistorySum > 0
      /\ acpGeneratedSum = sessHistorySum /\ acpDeliveredSum < sessHistorySum
      /\ acpEpoch < sessEpoch /\ turnPhase # "finish_turn")
       => (acpPendingSum = sessHistorySum)

\* 5. Каждый session/prompt идёт по целой сессии с полной историей или свежим пересказом.
NoContextLoss ==
  /\ ~acpCorrupt
  /\ (turnPhase \in {"acp_prompt", "acp_store_write", "finish_turn"})
       => (turnDeliveredCtx \in {"full", "summary"})

\* 6. После смены эпохи, порога или применённого пересказа ход ротирует через session/new.
RotationAfterCompactionOrThreshold ==
  (turnPhase \in {"acp_prompt", "acp_store_write", "finish_turn"} /\ turnMustRotate)
    => turnDidNew

\* 7. Каждый prompt несёт текущий системный промпт.
FreshSystemPromptContext ==
  (turnPhase \in {"acp_prompt", "acp_store_write", "finish_turn"})
    => turnFreshCtxSent

\* 8. Обещание eve: фоновый пересказ заменяет только тот префикс, с которого снят
\*    (eve background-compaction.ts:129-134, tool-loop.ts:3604-3610). Пересказ старой
\*    истории никогда не ложится поверх более новой свёртки.
CoreKeepsNewestCheckpoint ==
  ~coreCtxLost

\* 9. Обещание eve: ход, упёршийся в предел шагов, кончается итогом без инструментов
\*    (eve tool-loop.ts:1361-1363, :1371, :1429; определение Ceiling в CONTEXT.md).
LimitTurnEndsWithText ==
  ~turnEndedAtLimit

\* 10. Обещание eve (harness/compaction-prompt.ts:5-27, I-72, вернули в T2434):
\*     фоновый и ручной чекпоинты используют один маркер COMPACTION_CHECKPOINT_MARKER —
\*     ротация ACP вырезает чекпоинт из history (пересказ не уходит дважды), а /compact
\*     узнаёт чекпоинт после фоновой свёртки.
UnifiedCheckpointMarker ==
  ~checkpointMismatch

\* ─── Живость ────────────────────────────────────────────────────────────────

TurnAlwaysCompletes ==
  (turnPhase # "idle") ~> (turnPhase = "idle")

PostRestartTurnCompletes ==
  postRestartPending ~> ~postRestartPending

====
