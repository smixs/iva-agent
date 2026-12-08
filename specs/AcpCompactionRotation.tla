---- MODULE AcpCompactionRotation ----
\* Auto-compaction, durable ACP session rotation (`data/acp-sessions.json`),
\* and crash/restart recovery across Iva Core (`packages/iva-core/src/`) and
\* Antigravity ACP (`agent/lib/antigravity-acp.ts`, `agent/provider.ts`).
\*
\* Model actions -> code:
\*   RequestManualCompact      packages/iva-core/src/sessions.ts:SessionManager.requestCompaction
\*   StartTurn                 packages/iva-core/src/sessions.ts:SessionManager.beginTurn
\*                             packages/iva-core/src/server.ts:runSessionTurn
\*   ApplyPendingSummary       packages/iva-core/src/tool-loop.ts:runToolLoop (apply pendingSummary)
\*   PreStepStartCompact       packages/iva-core/src/tool-loop.ts:runToolLoop (pre-step guard)
\*                             packages/iva-core/src/compaction.ts:shouldCompact
\*   PreStepSkipCompact        packages/iva-core/src/tool-loop.ts:runToolLoop (below threshold or bg active)
\*   PreStepCompactDoneAcp     packages/iva-core/src/compaction.ts:compactMessages (LLM summary via ACP)
\*                             agent/lib/antigravity-acp.ts:runAcpTurn (isCompactionCheckpoint persist)
\*   PreStepCompactDoneFallback packages/iva-core/src/compaction.ts:deterministicFallbackSummary
\*   AcquireAcpLockAndDecide   agent/lib/antigravity-acp.ts:acquireSessionTurnLock, runAcpTurn
\*                             (rotateForDurableCompaction, epochChanged, contextOverThreshold)
\*                             agent/provider.ts:makeAntigravityModel (lazy compactionEpoch)
\*   AcpSessionNew             agent/lib/antigravity-acp.ts:runAcpTurn (createNewSession / session/new)
\*   AcpSessionResumeOk        agent/lib/antigravity-acp.ts:runAcpTurn (session/resume + updated_turn_context)
\*   AcpSessionResumeFallback  agent/lib/antigravity-acp.ts:runAcpTurn (isRecoverableResumeError -> session/new)
\*   AcpSessionPromptComplete  agent/lib/antigravity-acp.ts:runAcpTurn (session/prompt)
\*   AcpStoreWriteCommit       agent/lib/antigravity-acp.ts:AcpSessionStore.set, saveDurableRecord
\*                             agent/lib/fs-atomic.ts:writeFileAtomicSync
\*   FinishTurn                packages/iva-core/src/sessions.ts:SessionManager.endTurn
\*                             packages/iva-core/src/tool-loop.ts:runToolLoop (schedule background compaction)
\*   BgAcpWriteStart           packages/iva-core/src/tool-loop.ts:runToolLoop (background compactMessages)
\*                             agent/lib/antigravity-acp.ts:runAcpTurn (isCompactionCheckpoint)
\*   BgAcpWriteCommit          agent/lib/antigravity-acp.ts:AcpSessionStore.set (pendingCheckpointSummary)
\*   BgCompactionFail          packages/iva-core/src/tool-loop.ts:runToolLoop (background .catch/.finally)
\*   BgRecordSession           packages/iva-core/src/tool-loop.ts:runToolLoop (background .then/.finally)
\*                             packages/iva-core/src/sessions.ts:SessionManager.save
\*   Crash                     SIGKILL / process crash at any boundary (wipes volatile memory)
\*   Restart                   packages/iva-core/src/sessions.ts:SessionManager.get (cold load from disk)
\*                             agent/lib/antigravity-acp.ts:AcpSessionStore.get (cold load from disk)
\*
\* Fault-injection switches (all FALSE in the passing config; each mutant flips
\* exactly one switch to TRUE and must produce a counterexample):
\*   MutNoAtomicStore            non-atomic AcpSessionStore write -> violates StoreNeverCorrupt
\*   MutNoBgInFlightGuard        bypass backgroundInFlight guard -> violates SingleCompactionPerSession
\*   MutEraseSummaryBeforeNew    erase pendingCheckpointSummary before session/new+prompt finishes
\*                               -> violates PendingSummaryDurableUntilDelivered
\*   MutInterveningWipesSummary  non-rotating saveDurableRecord drops on-disk pendingCheckpointSummary
\*                               -> violates PendingSummaryDurableUntilDelivered
\*   MutPersistBgFlag            persist backgroundInFlight to disk & reload after crash
\*                               -> violates NoZombieBgInFlight
\*   MutNoEpochSync              compactionEpoch not propagated to ACP -> violates RotationAfterCompactionOrThreshold
\*   MutNoThresholdRotation      ignore lastPeakInputTokens >= threshold -> violates RotationAfterCompactionOrThreshold
\*   MutStaleLockAfterRestart    status="running" not cleared on restart -> violates PostRestartTurnCompletes

EXTENDS Naturals

CONSTANTS
  MaxTurns,
  MaxRestarts,
  MaxEpochs,
  MutNoAtomicStore,
  MutNoBgInFlightGuard,
  MutEraseSummaryBeforeNew,
  MutInterveningWipesSummary,
  MutPersistBgFlag,
  MutNoEpochSync,
  MutNoThresholdRotation,
  MutStaleLockAfterRestart

ASSUME MaxTurns \in Nat /\ MaxTurns >= 1
ASSUME MaxRestarts \in Nat
ASSUME MaxEpochs \in Nat /\ MaxEpochs >= 1
ASSUME {
  MutNoAtomicStore,
  MutNoBgInFlightGuard,
  MutEraseSummaryBeforeNew,
  MutInterveningWipesSummary,
  MutPersistBgFlag,
  MutNoEpochSync,
  MutNoThresholdRotation,
  MutStaleLockAfterRestart
} \subseteq BOOLEAN

MaxAcpSessions == MaxTurns + MaxRestarts + 3

VARIABLES
  \* Process & bounded progress
  proc,                 \* "up" | "down"
  restarts,             \* 0..MaxRestarts
  turnsCompleted,       \* 0..(MaxTurns + MaxRestarts)
  postRestartPending,   \* BOOLEAN: a turn must complete after restart

  \* Durable Iva session state on disk (sessions/<id>.json)
  sessEpoch,            \* 0..MaxEpochs
  sessHistory,          \* "full" | "compacted"
  sessHistorySum,       \* 0..MaxEpochs (summary generation baked into messages)
  sessPendingSum,       \* 0..MaxEpochs (background summary saved to session record)
  sessManualReq,        \* BOOLEAN (/compact requested)
  sessDiskBgFlag,       \* BOOLEAN (only TRUE under MutPersistBgFlag)
  sessStatus,           \* "idle" | "running"

  \* Durable AcpSessionStore on disk (data/acp-sessions.json)
  acpSess,              \* 0..MaxAcpSessions (0 = none)
  acpEpoch,             \* 0..MaxEpochs
  acpPendingSum,        \* 0..MaxEpochs (pendingCheckpointSummary on disk)
  acpPeakOver,          \* BOOLEAN (lastPeakInputTokens >= compactionThresholdTokens)
  acpPromptHash,        \* "h1" | "h2"
  acpCorrupt,           \* BOOLEAN (torn write under MutNoAtomicStore)
  acpGeneratedSum,      \* 0..MaxEpochs (ghost: latest summary generation written via ACP)
  acpDeliveredSum,      \* 0..MaxEpochs (ghost: latest summary generation delivered via session/new+prompt)

  \* Volatile in-memory state (wiped on Crash)
  turnPhase,            \* "idle" | "pre_check" | "pre_compact" | "acp_lock"
                        \* | "acp_new" | "acp_resume" | "acp_prompt"
                        \* | "acp_store_write" | "finish_turn"
  turnLock,             \* BOOLEAN (acquireSessionTurnLock)
  turnRotating,         \* BOOLEAN (rotateForDurableCompaction)
  turnConsumedSum,      \* 0..MaxEpochs (durablePendingSummary actually delivered by this turn)
  turnMustRotate,       \* BOOLEAN (ghost: rotation was required by epoch/threshold/checkpoint)
  turnDidNew,           \* BOOLEAN (whether this turn called session/new)
  turnDeliveredCtx,     \* "none" | "full" | "summary" | "lost"
  turnPromptHash,       \* "h1" | "h2"
  turnFreshCtxSent,     \* BOOLEAN (latest systemPrompt or <updated_turn_context> delivered)
  turnObservedPeakOver, \* BOOLEAN (usage_update crossed threshold on this turn)
  acpServerValid,       \* BOOLEAN (whether current acpSess is resumable on agy)

  bgPhase,              \* "idle" | "running" | "acp_store_write" | "acp_done"
  bgStartedEpoch,       \* 0..MaxEpochs
  bgSumGen,             \* 0..MaxEpochs
  bgInFlight,           \* BOOLEAN (compaction.backgroundInFlight in memory)
  memPendingSum,        \* 0..MaxEpochs (pendingCompactionCheckpoints in memory)
  activeCompactions     \* 0..2 (concurrent compactMessages calls on this session)

vars == <<
  proc, restarts, turnsCompleted, postRestartPending,
  sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq, sessDiskBgFlag, sessStatus,
  acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
  turnPhase, turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
  turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
  bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum, activeCompactions
>>

NextEpoch == IF sessEpoch < MaxEpochs THEN sessEpoch + 1 ELSE MaxEpochs

Init ==
  /\ proc = "up"
  /\ restarts = 0
  /\ turnsCompleted = 0
  /\ postRestartPending = FALSE
  /\ sessEpoch = 0
  /\ sessHistory = "full"
  /\ sessHistorySum = 0
  /\ sessPendingSum = 0
  /\ sessManualReq = FALSE
  /\ sessDiskBgFlag = FALSE
  /\ sessStatus = "idle"
  /\ acpSess = 0
  /\ acpEpoch = 0
  /\ acpPendingSum = 0
  /\ acpPeakOver = FALSE
  /\ acpPromptHash = "h1"
  /\ acpCorrupt = FALSE
  /\ acpGeneratedSum = 0
  /\ acpDeliveredSum = 0
  /\ turnPhase = "idle"
  /\ turnLock = FALSE
  /\ turnRotating = FALSE
  /\ turnConsumedSum = 0
  /\ turnMustRotate = FALSE
  /\ turnDidNew = FALSE
  /\ turnDeliveredCtx = "none"
  /\ turnPromptHash = "h1"
  /\ turnFreshCtxSent = TRUE
  /\ turnObservedPeakOver = FALSE
  /\ acpServerValid = FALSE
  /\ bgPhase = "idle"
  /\ bgStartedEpoch = 0
  /\ bgSumGen = 0
  /\ bgInFlight = FALSE
  /\ memPendingSum = 0
  /\ activeCompactions = 0

\* User triggers /compact (SessionManager.requestCompaction)
RequestManualCompact ==
  /\ proc = "up"
  /\ ~sessManualReq
  /\ sessEpoch < MaxEpochs
  /\ turnsCompleted < MaxTurns
  /\ sessManualReq' = TRUE
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessDiskBgFlag, sessStatus,
       acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
       turnPhase, turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
       bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum, activeCompactions
     >>

\* Begin a durable user turn (SessionManager.beginTurn -> runSessionTurn)
StartTurn ==
  /\ proc = "up"
  /\ turnPhase = "idle"
  /\ ~turnLock
  /\ sessStatus = "idle"
  /\ (turnsCompleted < MaxTurns \/ postRestartPending)
  /\ \E h \in {"h1", "h2"} :
       /\ sessStatus' = "running"
       /\ turnPhase' = "pre_check"
       /\ turnPromptHash' = h
       /\ turnRotating' = FALSE
       /\ turnConsumedSum' = 0
       /\ turnMustRotate' = FALSE
       /\ turnDidNew' = FALSE
       /\ turnDeliveredCtx' = "none"
       /\ turnFreshCtxSent' = FALSE
       /\ turnObservedPeakOver' = FALSE
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq, sessDiskBgFlag,
       acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
       turnLock, acpServerValid,
       bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum, activeCompactions
     >>

\* Apply precomputed background checkpoint before step 0 (tool-loop.ts:168-195)
ApplyPendingSummary ==
  /\ proc = "up"
  /\ turnPhase = "pre_check"
  /\ sessPendingSum > 0
  /\ sessEpoch' = IF sessEpoch < MaxEpochs THEN sessEpoch + 1 ELSE sessEpoch
  /\ sessHistory' = "compacted"
  /\ sessHistorySum' = sessPendingSum
  /\ sessPendingSum' = 0
  /\ sessManualReq' = FALSE
  /\ turnPhase' = "acp_lock"
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessDiskBgFlag, sessStatus,
       acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
       turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
       bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum, activeCompactions
     >>

\* Pre-step compaction starts (tool-loop.ts:224-239).
\* Fixed code NEVER starts a second compaction while bgInFlight is TRUE
\* (when manualRequested is TRUE it waits for bgPhase = "idle" first).
PreStepStartCompact ==
  /\ proc = "up"
  /\ turnPhase = "pre_check"
  /\ sessPendingSum = 0
  /\ sessEpoch < MaxEpochs
  /\ activeCompactions < 2
  /\ IF MutNoBgInFlightGuard
     THEN (~bgInFlight \/ sessManualReq)
     ELSE ~bgInFlight
  /\ turnPhase' = "pre_compact"
  /\ activeCompactions' = activeCompactions + 1
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq, sessDiskBgFlag, sessStatus,
       acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
       turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
       bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum
     >>

\* Pre-step compaction skipped (prompt below threshold, or bgInFlight active and non-manual)
PreStepSkipCompact ==
  /\ proc = "up"
  /\ turnPhase = "pre_check"
  /\ sessPendingSum = 0
  /\ (~sessManualReq \/ sessEpoch = MaxEpochs)
  /\ turnPhase' = "acp_lock"
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq, sessDiskBgFlag, sessStatus,
       acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
       turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
       bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum, activeCompactions
     >>

\* Pre-step compaction completes via ACP summarizer (persists pendingCheckpointSummary)
PreStepCompactDoneAcp ==
  /\ proc = "up"
  /\ turnPhase = "pre_compact"
  /\ activeCompactions > 0
  /\ LET g == NextEpoch IN
     /\ sessEpoch' = g
     /\ sessHistory' = "compacted"
     /\ sessHistorySum' = g
     /\ sessManualReq' = FALSE
     /\ activeCompactions' = activeCompactions - 1
     /\ turnPhase' = "acp_lock"
     /\ IF acpSess > 0 /\ ~acpCorrupt
        THEN /\ acpPendingSum' = g
             /\ memPendingSum' = g
             /\ acpGeneratedSum' = g
        ELSE UNCHANGED <<acpPendingSum, memPendingSum, acpGeneratedSum>>
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessPendingSum, sessDiskBgFlag, sessStatus,
       acpSess, acpEpoch, acpPeakOver, acpPromptHash, acpCorrupt, acpDeliveredSum,
       turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
       bgPhase, bgStartedEpoch, bgSumGen, bgInFlight
     >>

\* Pre-step compaction completes via deterministicFallbackSummary (no ACP call, epoch still bumps)
PreStepCompactDoneFallback ==
  /\ proc = "up"
  /\ turnPhase = "pre_compact"
  /\ activeCompactions > 0
  /\ LET g == NextEpoch IN
     /\ sessEpoch' = g
     /\ sessHistory' = "compacted"
     /\ sessHistorySum' = g
     /\ sessManualReq' = FALSE
     /\ activeCompactions' = activeCompactions - 1
     /\ turnPhase' = "acp_lock"
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessPendingSum, sessDiskBgFlag, sessStatus,
       acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
       turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
       bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum
     >>

\* Acquire per-session lock & decide session/new vs session/resume (antigravity-acp.ts:2040, 2227-2252)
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
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq, sessDiskBgFlag, sessStatus,
       acpSess, acpEpoch, acpPeakOver, acpPromptHash, acpCorrupt, acpDeliveredSum, acpGeneratedSum,
       turnDidNew, turnDeliveredCtx, turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
       bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, activeCompactions
     >>

\* Execute session/new (createNewSession with checkpoint systemPrompt or full history)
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
  /\ turnPhase' = "acp_prompt"
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq, sessDiskBgFlag, sessStatus,
       acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
       turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnPromptHash, turnObservedPeakOver, acpServerValid,
       bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum, activeCompactions
     >>

\* Execute session/resume on a valid existing ACP session (antigravity-acp.ts:2276-2288, 2376-2416)
AcpSessionResumeOk ==
  /\ proc = "up"
  /\ turnPhase = "acp_resume"
  /\ turnLock
  /\ acpSess > 0
  /\ acpServerValid
  /\ turnDidNew' = FALSE
  /\ turnFreshCtxSent' = TRUE  \* updated_turn_context prepended when hash changed
  /\ turnDeliveredCtx' = IF acpCorrupt THEN "lost"
                         ELSE IF sessHistory = "compacted" THEN "summary" ELSE "full"
  /\ turnPhase' = "acp_prompt"
  \* Line 2376: saveDurableRecord on !rotateForDurableCompaction
  /\ IF MutInterveningWipesSummary
     THEN acpPendingSum' = 0
     ELSE UNCHANGED acpPendingSum
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq, sessDiskBgFlag, sessStatus,
       acpSess, acpEpoch, acpPeakOver, acpPromptHash, acpCorrupt, acpDeliveredSum, acpGeneratedSum,
       turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnPromptHash, turnObservedPeakOver, acpServerValid,
       bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum, activeCompactions
     >>

\* Stale session/resume falls back cleanly to session/new (antigravity-acp.ts:2289-2297)
AcpSessionResumeFallback ==
  /\ proc = "up"
  /\ turnPhase = "acp_resume"
  /\ turnLock
  /\ ~acpServerValid
  /\ turnPhase' = "acp_new"
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq, sessDiskBgFlag, sessStatus,
       acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
       turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
       bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum, activeCompactions
     >>

\* Execute session/prompt and observe peak input tokens (antigravity-acp.ts:2421-2493)
AcpSessionPromptComplete ==
  /\ proc = "up"
  /\ turnPhase = "acp_prompt"
  /\ turnLock
  /\ \E peakOver \in {FALSE, TRUE} :
       /\ turnObservedPeakOver' = IF turnRotating THEN FALSE ELSE peakOver
       /\ turnPhase' = "acp_store_write"
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq, sessDiskBgFlag, sessStatus,
       acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
       turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, acpServerValid,
       bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, memPendingSum, activeCompactions
     >>

\* Persist AcpSessionStore after session/prompt succeeds (antigravity-acp.ts:2495-2510)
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
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq, sessDiskBgFlag, sessStatus,
       acpCorrupt, acpGeneratedSum,
       turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, turnObservedPeakOver,
       bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, activeCompactions
     >>

\* Finish turn, release lock, optionally schedule non-blocking background compaction (tool-loop.ts:428-445)
FinishTurn ==
  /\ proc = "up"
  /\ turnPhase = "finish_turn"
  /\ turnLock
  /\ turnLock' = FALSE
  /\ sessStatus' = "idle"
  /\ turnPhase' = "idle"
  /\ turnsCompleted' = IF turnsCompleted < MaxTurns + MaxRestarts
                       THEN turnsCompleted + 1 ELSE turnsCompleted
  /\ postRestartPending' = FALSE
  /\ \E startBg \in {FALSE, TRUE} :
       LET canBg == /\ sessPendingSum = 0
                    /\ sessEpoch < MaxEpochs
                    /\ activeCompactions < 2
                    /\ IF MutNoBgInFlightGuard THEN TRUE ELSE ~bgInFlight
       IN
       IF startBg /\ canBg
       THEN /\ bgPhase' = "running"
            /\ bgStartedEpoch' = sessEpoch
            /\ bgSumGen' = 0
            /\ bgInFlight' = TRUE
            /\ sessDiskBgFlag' = MutPersistBgFlag
            /\ activeCompactions' = activeCompactions + 1
       ELSE UNCHANGED <<bgPhase, bgStartedEpoch, bgSumGen, bgInFlight, sessDiskBgFlag, activeCompactions>>
  /\ UNCHANGED <<
       proc, restarts,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq,
       acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
       turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
       memPendingSum
     >>

\* Background compaction runs ephemeral ACP call (no turnLock!) -> begins writing AcpSessionStore
BgAcpWriteStart ==
  /\ proc = "up"
  /\ bgPhase = "running"
  /\ bgPhase' = "acp_store_write"
  /\ bgSumGen' = IF bgStartedEpoch < MaxEpochs THEN bgStartedEpoch + 1 ELSE MaxEpochs
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq, sessDiskBgFlag, sessStatus,
       acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
       turnPhase, turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
       bgStartedEpoch, bgInFlight, memPendingSum, activeCompactions
     >>

\* Background compaction commits pendingCheckpointSummary to AcpSessionStore (antigravity-acp.ts:2476-2482)
BgAcpWriteCommit ==
  /\ proc = "up"
  /\ bgPhase = "acp_store_write"
  /\ bgPhase' = "acp_done"
  /\ IF acpSess > 0 /\ ~acpCorrupt
     THEN /\ acpPendingSum' = bgSumGen
          /\ memPendingSum' = bgSumGen
          /\ acpGeneratedSum' = bgSumGen
     ELSE UNCHANGED <<acpPendingSum, memPendingSum, acpGeneratedSum>>
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq, sessDiskBgFlag, sessStatus,
       acpSess, acpEpoch, acpPeakOver, acpPromptHash, acpCorrupt, acpDeliveredSum,
       turnPhase, turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
       bgStartedEpoch, bgSumGen, bgInFlight, activeCompactions
     >>

\* Background compaction fails cleanly and clears backgroundInFlight (tool-loop.ts:469-472)
BgCompactionFail ==
  /\ proc = "up"
  /\ bgPhase = "running"
  /\ activeCompactions > 0
  /\ bgPhase' = "idle"
  /\ bgSumGen' = 0
  /\ bgInFlight' = FALSE
  /\ sessDiskBgFlag' = FALSE
  /\ activeCompactions' = activeCompactions - 1
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq, sessStatus,
       acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
       turnPhase, turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
       bgStartedEpoch, memPendingSum
     >>

\* Background compaction .then() records pendingSummary in sessions/<id>.json (tool-loop.ts:450-472)
BgRecordSession ==
  /\ proc = "up"
  /\ bgPhase = "acp_done"
  /\ activeCompactions > 0
  /\ bgPhase' = "idle"
  /\ bgInFlight' = FALSE
  /\ sessDiskBgFlag' = FALSE
  /\ activeCompactions' = activeCompactions - 1
  /\ IF sessEpoch = bgStartedEpoch
     THEN sessPendingSum' = bgSumGen
     ELSE UNCHANGED sessPendingSum
  /\ UNCHANGED <<
       proc, restarts, turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessManualReq, sessStatus,
       acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
       turnPhase, turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
       bgStartedEpoch, bgSumGen, memPendingSum
     >>

\* Unexpected crash (SIGKILL / restart) at ANY point in the lifecycle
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
  /\ \E valid \in {FALSE, TRUE} :
       acpServerValid' = IF acpSess > 0 THEN valid ELSE FALSE
  /\ UNCHANGED <<
       turnsCompleted, postRestartPending,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq, sessDiskBgFlag, sessStatus,
       acpSess, acpEpoch, acpPromptHash, acpGeneratedSum, acpDeliveredSum, turnPromptHash
     >>

\* Cold restart loads persisted sessions/<id>.json and data/acp-sessions.json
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
  /\ UNCHANGED <<
       restarts, turnsCompleted,
       sessEpoch, sessHistory, sessHistorySum, sessPendingSum, sessManualReq,
       acpSess, acpEpoch, acpPendingSum, acpPeakOver, acpPromptHash, acpCorrupt, acpGeneratedSum, acpDeliveredSum,
       turnPhase, turnLock, turnRotating, turnConsumedSum, turnMustRotate, turnDidNew, turnDeliveredCtx,
       turnPromptHash, turnFreshCtxSent, turnObservedPeakOver, acpServerValid,
       bgPhase, bgStartedEpoch, bgSumGen, memPendingSum, activeCompactions
     >>

\* Explicit quiescent self-loop ONLY once all bounded turns and background work are cleanly settled.
\* Enables running TLC WITHOUT -deadlock to prove genuine deadlock freedom on every active state.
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
  \/ RequestManualCompact
  \/ StartTurn
  \/ ApplyPendingSummary
  \/ PreStepStartCompact
  \/ PreStepSkipCompact
  \/ PreStepCompactDoneAcp
  \/ PreStepCompactDoneFallback
  \/ AcquireAcpLockAndDecide
  \/ AcpSessionNew
  \/ AcpSessionResumeOk
  \/ AcpSessionResumeFallback
  \/ AcpSessionPromptComplete
  \/ AcpStoreWriteCommit
  \/ FinishTurn
  \/ BgAcpWriteStart
  \/ BgAcpWriteCommit
  \/ BgCompactionFail
  \/ BgRecordSession
  \/ Crash
  \/ Restart
  \/ Quiescent

Fairness ==
  /\ WF_vars(Restart)
  /\ WF_vars(StartTurn)
  /\ WF_vars(ApplyPendingSummary)
  /\ WF_vars(PreStepStartCompact)
  /\ WF_vars(PreStepSkipCompact)
  /\ WF_vars(PreStepCompactDoneAcp)
  /\ WF_vars(PreStepCompactDoneFallback)
  /\ WF_vars(AcquireAcpLockAndDecide)
  /\ WF_vars(AcpSessionNew)
  /\ WF_vars(AcpSessionResumeOk)
  /\ WF_vars(AcpSessionResumeFallback)
  /\ WF_vars(AcpSessionPromptComplete)
  /\ WF_vars(AcpStoreWriteCommit)
  /\ WF_vars(FinishTurn)
  /\ WF_vars(BgAcpWriteStart)
  /\ WF_vars(BgAcpWriteCommit)
  /\ WF_vars(BgRecordSession)

Spec == Init /\ [][Next]_vars /\ Fairness

\* ─── Safety Invariants ───────────────────────────────────────────────────────

TypeOK ==
  /\ proc \in {"up", "down"}
  /\ restarts \in 0..MaxRestarts
  /\ turnsCompleted \in 0..(MaxTurns + MaxRestarts)
  /\ postRestartPending \in BOOLEAN
  /\ sessEpoch \in 0..MaxEpochs
  /\ sessHistory \in {"full", "compacted"}
  /\ sessHistorySum \in 0..MaxEpochs
  /\ sessPendingSum \in 0..MaxEpochs
  /\ sessManualReq \in BOOLEAN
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
       "idle", "pre_check", "pre_compact", "acp_lock",
       "acp_new", "acp_resume", "acp_prompt", "acp_store_write", "finish_turn"
     }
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

\* 1. At most one compaction in flight per logical session at any time
SingleCompactionPerSession ==
  activeCompactions <= 1

\* 2. No zombie backgroundInFlight flag without an active background compaction
NoZombieBgInFlight ==
  bgInFlight => (bgPhase # "idle")

\* 3. Atomic AcpSessionStore writes never corrupt data/acp-sessions.json on crash
StoreNeverCorrupt ==
  ~acpCorrupt

\* 4. Pending checkpoint summary generated by ACP stays durable on disk until
\*    delivered via session/new + session/prompt (never wiped early or by an intervening turn)
PendingSummaryDurableUntilDelivered ==
  /\ (acpSess > 0 /\ sessPendingSum > 0 /\ acpGeneratedSum = sessPendingSum
      /\ acpDeliveredSum < sessPendingSum)
       => (acpPendingSum = sessPendingSum)
  /\ (acpSess > 0 /\ sessHistory = "compacted" /\ sessHistorySum > 0
      /\ acpGeneratedSum = sessHistorySum /\ acpDeliveredSum < sessHistorySum
      /\ acpEpoch < sessEpoch /\ turnPhase # "finish_turn")
       => (acpPendingSum = sessHistorySum)

\* 5. No context loss: every session/prompt runs on a valid session carrying either
\*    full history or the latest checkpoint summary, never a lost/corrupt state
NoContextLoss ==
  /\ ~acpCorrupt
  /\ (turnPhase \in {"acp_prompt", "acp_store_write", "finish_turn"})
       => (turnDeliveredCtx \in {"full", "summary"})

\* 6. Rotation guarantee: if compactionEpoch advanced, threshold was crossed, or an
\*    applied checkpoint was pending, the turn MUST rotate via session/new (never resume)
RotationAfterCompactionOrThreshold ==
  (turnPhase \in {"acp_prompt", "acp_store_write", "finish_turn"} /\ turnMustRotate)
    => turnDidNew

\* 7. Dynamic system prompt freshness: every prompt carries the latest systemPromptHash
FreshSystemPromptContext ==
  (turnPhase \in {"acp_prompt", "acp_store_write", "finish_turn"})
    => turnFreshCtxSent

\* ─── Liveness Properties ─────────────────────────────────────────────────────

\* Every active turn eventually finishes cleanly (no permanent hang)
TurnAlwaysCompletes ==
  (turnPhase # "idle") ~> (turnPhase = "idle")

\* After any crash/restart, a new turn ALWAYS runs and completes (no wedged chat lock)
PostRestartTurnCompletes ==
  postRestartPending ~> ~postRestartPending

====
