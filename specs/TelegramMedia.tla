--------------------------- MODULE TelegramMedia ---------------------------
\* Bounded media download retries inside the poller's direct acceptance window (issue #421).
\*
\* Code:
\*   agent/lib/telegram-acceptance-wire.ts: TELEGRAM_DIRECT_ACCEPTANCE_TIMEOUT_MS (90s -> 9 ticks)
\*   agent/lib/telegram-media.ts: DOWNLOAD_ATTEMPT_TIMEOUT_MS (20s -> 2 ticks),
\*     DOWNLOAD_MAX_ATTEMPTS (3), DOWNLOAD_BUDGET_MS (60s -> 6 ticks),
\*     createTelegramMediaBudget, fetchTelegramFile, processMediaPart
\*   agent/lib/telegram-inbound.ts: runTelegramInbound (shared batch budget across parts/rich_message)
\*   agent/lib/trace.ts: traceInboundMediaFailed (inbound/media.failed)
\*   scripts/poller/deliver.ts & scripts/poller/inbox.ts: direct acceptance POST timeout + inbox replay
\*
\* Time is measured in 10-second ticks:
\*   AcceptDeadline = 9  (90 s direct acceptance timeout in poller)
\*   AttemptTimeout = 2  (20 s per download attempt, covering getFile + file body)
\*   BatchBudget    = 6  (60 s shared download budget across all media items in one update/batch)
\*
\* Switches (production values in TelegramMedia.cfg; each mutant flips one):
\*   BoundGetFile        getFile carries the same attempt AbortSignal (FALSE -> unbounded hang)
\*   ShareBatchBudget    all parts in a batch share BatchBudget (FALSE -> each part gets full budget)
\*   TraceFailures       every failed part writes one inbound/media.failed trace event
\*   FailureToModel      a failed or too-big part becomes a context line of the turn, the turn
\*                       starts and the owner gets no system notice (ADR-0023, ADR-0035);
\*                       FALSE is the code before 0.5.21: one owner notice per batch and no
\*                       turn for a single failed or too-big file
\*   RetryTransientOnly  only transient errors (timeout/5xx/network) retry; permanent (too_big/4xx) do not

EXTENDS Naturals, FiniteSets

CONSTANTS
  NumParts,
  AcceptDeadline,
  AttemptTimeout,
  MaxAttempts,
  BatchBudget,
  BoundGetFile,
  ShareBatchBudget,
  TraceFailures,
  FailureToModel,
  RetryTransientOnly

ASSUME NumParts \in {1, 2}
ASSUME AcceptDeadline \in Nat \ {0}
ASSUME AttemptTimeout \in Nat \ {0}
ASSUME MaxAttempts \in Nat \ {0}
ASSUME BatchBudget \in Nat \ {0}
ASSUME {BoundGetFile, ShareBatchBudget, TraceFailures, FailureToModel,
        RetryTransientOnly} \subseteq BOOLEAN

Parts == 1..NumParts

VARIABLES
  phase,              \* "idle" | "getfile" | "download" | "done"
  partIdx,            \* current part being processed (1..NumParts + 1)
  attempt,            \* attempt number for current part (0..MaxAttempts)
  elapsed,            \* total media download ticks spent in this inbound update
  partElapsed,        \* ticks spent on current part (used when ~ShareBatchBudget)
  partOutcome,        \* [Parts -> "pending" | "ok" | "too_big" | "failed"]
  transientFaults,    \* total transient faults injected so far
  hadPermanent,       \* whether any part failed due to a permanent error (4xx)
  permanentRetried,   \* TRUE if a permanent error triggered another attempt
  posts,              \* number of poller POSTs sent for this update
  pollerTimedOut,     \* TRUE if elapsed reached/exceeded AcceptDeadline before server replied
  inbox,              \* "owned" | "acked"
  turnStarted,        \* TRUE if eve accepted a turn
  modelSees,          \* parts whose failure or too-big fact is a context line of the turn
  ownerFailNotices,   \* count of system media failure notices sent to owner for this batch
  traceMediaFailed    \* count of inbound/media.failed trace events written

vars == <<phase, partIdx, attempt, elapsed, partElapsed, partOutcome,
          transientFaults, hadPermanent, permanentRetried, posts,
          pollerTimedOut, inbox, turnStarted, modelSees, ownerFailNotices,
          traceMediaFailed>>

Min(a, b) == IF a <= b THEN a ELSE b

RemainingBudget ==
  IF ShareBatchBudget
  THEN IF BatchBudget > elapsed THEN BatchBudget - elapsed ELSE 0
  ELSE IF BatchBudget > partElapsed THEN BatchBudget - partElapsed ELSE 0

EffectiveAttemptTicks ==
  IF ShareBatchBudget
  THEN Min(AttemptTimeout, RemainingBudget)
  ELSE AttemptTimeout

Init ==
  /\ phase = "idle"
  /\ partIdx = 1
  /\ attempt = 0
  /\ elapsed = 0
  /\ partElapsed = 0
  /\ partOutcome = [i \in Parts |-> "pending"]
  /\ transientFaults = 0
  /\ hadPermanent = FALSE
  /\ permanentRetried = FALSE
  /\ posts = 0
  /\ pollerTimedOut = FALSE
  /\ inbox = "owned"
  /\ turnStarted = FALSE
  /\ modelSees = {}
  /\ ownerFailNotices = 0
  /\ traceMediaFailed = 0

\* Poller promotes the admitted update from durable inbox and sends POST 1.
PollerPost ==
  /\ phase = "idle"
  /\ posts = 0
  /\ posts' = 1
  /\ phase' = "getfile"
  /\ attempt' = 1
  /\ UNCHANGED <<partIdx, elapsed, partElapsed, partOutcome, transientFaults,
                 hadPermanent, permanentRetried, pollerTimedOut, inbox,
                 turnStarted, modelSees, ownerFailNotices, traceMediaFailed>>

\* Advance to the next part or finish the inbound update and reply to Poller.
FinishPart(outcome, newElapsed, newPartElapsed, newFaults, isPermanentFail, newNotices, newTrace) ==
  LET nextOutcomes == [partOutcome EXCEPT ![partIdx] = outcome]
      nextPart == partIdx + 1
      timedOut == pollerTimedOut \/ (newElapsed >= AcceptDeadline)
      allDone == nextPart > NumParts
      anyOk == \E i \in Parts : nextOutcomes[i] = "ok"
      \* Before 0.5.21 only a batch carried failure lines to the model; a single file did not.
      toModel == outcome # "ok" /\ (FailureToModel \/ NumParts > 1)
  IN /\ partOutcome' = nextOutcomes
     /\ modelSees' = IF toModel THEN modelSees \cup {partIdx} ELSE modelSees
     /\ elapsed' = newElapsed
     /\ transientFaults' = newFaults
     /\ hadPermanent' = (hadPermanent \/ isPermanentFail)
     /\ pollerTimedOut' = timedOut
     /\ posts' = IF timedOut /\ posts = 1 THEN 2 ELSE posts
     /\ ownerFailNotices' = newNotices
     /\ traceMediaFailed' = newTrace
     /\ IF allDone
        THEN /\ phase' = "done"
             /\ partIdx' = nextPart
             /\ attempt' = 0
             /\ partElapsed' = 0
             /\ inbox' = "acked"
             /\ turnStarted' = (anyOk \/ FailureToModel \/ NumParts > 1)
        ELSE /\ phase' = "getfile"
             /\ partIdx' = nextPart
             /\ attempt' = 1
             /\ partElapsed' = 0
             /\ UNCHANGED <<inbox, turnStarted>>

\* Record a failed part: one trace event per failed part; the old code also sent the owner
\* one system notice per batch.
FailCurrentPart(newElapsed, newPartElapsed, newFaults, isPermanentFail) ==
  LET nextNotices ==
        IF ~FailureToModel /\ ownerFailNotices = 0 THEN 1 ELSE ownerFailNotices
      nextTrace ==
        IF TraceFailures THEN traceMediaFailed + 1 ELSE traceMediaFailed
  IN FinishPart("failed", newElapsed, newPartElapsed, newFaults, isPermanentFail, nextNotices, nextTrace)

\* Before calling getFile, if the shared batch budget is already exhausted, fail immediately.
BudgetExhaustedBeforeAttempt ==
  /\ phase = "getfile"
  /\ ShareBatchBudget
  /\ RemainingBudget = 0
  /\ FailCurrentPart(elapsed, partElapsed, transientFaults, FALSE)
  /\ UNCHANGED permanentRetried

\* getFile succeeds quickly and hands off to file body download.
GetFileOk ==
  /\ phase = "getfile"
  /\ (~ShareBatchBudget \/ RemainingBudget > 0)
  /\ phase' = "download"
  /\ UNCHANGED <<partIdx, attempt, elapsed, partElapsed, partOutcome,
                 transientFaults, hadPermanent, permanentRetried, posts,
                 pollerTimedOut, inbox, turnStarted, modelSees, ownerFailNotices, traceMediaFailed>>

\* getFile returns "file is too big" (>20 MB): permanent, never retried.
GetFileTooBig ==
  /\ phase = "getfile"
  /\ (~ShareBatchBudget \/ RemainingBudget > 0)
  /\ IF ~RetryTransientOnly /\ attempt < MaxAttempts
     THEN /\ attempt' = attempt + 1
          /\ hadPermanent' = TRUE
          /\ permanentRetried' = TRUE
          /\ UNCHANGED <<phase, partIdx, elapsed, partElapsed, partOutcome,
                         transientFaults, posts, pollerTimedOut, inbox,
                         turnStarted, modelSees, ownerFailNotices, traceMediaFailed>>
     ELSE /\ FinishPart("too_big", elapsed, partElapsed, transientFaults, FALSE,
                        IF FailureToModel THEN ownerFailNotices
                        ELSE Min(ownerFailNotices + 1, NumParts),
                        traceMediaFailed)
          /\ UNCHANGED permanentRetried

\* getFile returns a permanent 4xx (not 408/429) error: never retried in fixed model.
GetFilePermanentError ==
  /\ phase = "getfile"
  /\ (~ShareBatchBudget \/ RemainingBudget > 0)
  /\ IF ~RetryTransientOnly /\ attempt < MaxAttempts
     THEN /\ attempt' = attempt + 1
          /\ hadPermanent' = TRUE
          /\ permanentRetried' = TRUE
          /\ UNCHANGED <<phase, partIdx, elapsed, partElapsed, partOutcome,
                         transientFaults, posts, pollerTimedOut, inbox,
                         turnStarted, modelSees, ownerFailNotices, traceMediaFailed>>
     ELSE /\ FailCurrentPart(elapsed, partElapsed, transientFaults, TRUE)
          /\ UNCHANGED permanentRetried

\* getFile stalls or hits a transient error (timeout / 5xx / network).
GetFileTransientStall ==
  /\ phase = "getfile"
  /\ (~ShareBatchBudget \/ RemainingBudget > 0)
  /\ LET cost == IF BoundGetFile THEN EffectiveAttemptTicks ELSE AcceptDeadline + 1
         newElapsed == elapsed + cost
         newPartElapsed == partElapsed + cost
         newFaults == transientFaults + 1
         canRetry == BoundGetFile /\ attempt < MaxAttempts /\
                     (~ShareBatchBudget \/ newElapsed < BatchBudget)
     IN IF canRetry
        THEN /\ attempt' = attempt + 1
             /\ elapsed' = newElapsed
             /\ partElapsed' = newPartElapsed
             /\ transientFaults' = newFaults
             /\ pollerTimedOut' = (pollerTimedOut \/ newElapsed >= AcceptDeadline)
             /\ posts' = IF (pollerTimedOut \/ newElapsed >= AcceptDeadline) /\ posts = 1
                         THEN 2 ELSE posts
             /\ UNCHANGED <<phase, partIdx, partOutcome, hadPermanent, permanentRetried,
                            inbox, turnStarted, modelSees, ownerFailNotices, traceMediaFailed>>
        ELSE /\ FailCurrentPart(newElapsed, newPartElapsed, newFaults, FALSE)
             /\ UNCHANGED permanentRetried

\* File download (/file/bot...) succeeds.
DownloadOk ==
  /\ phase = "download"
  /\ FinishPart("ok", elapsed, partElapsed, transientFaults, FALSE,
                ownerFailNotices, traceMediaFailed)
  /\ UNCHANGED permanentRetried

\* File download returns permanent 4xx (e.g. 404): never retried in fixed model.
DownloadPermanentError ==
  /\ phase = "download"
  /\ IF ~RetryTransientOnly /\ attempt < MaxAttempts
     THEN /\ phase' = "getfile"
          /\ attempt' = attempt + 1
          /\ hadPermanent' = TRUE
          /\ permanentRetried' = TRUE
          /\ UNCHANGED <<partIdx, elapsed, partElapsed, partOutcome,
                         transientFaults, posts, pollerTimedOut, inbox,
                         turnStarted, modelSees, ownerFailNotices, traceMediaFailed>>
     ELSE /\ FailCurrentPart(elapsed, partElapsed, transientFaults, TRUE)
          /\ UNCHANGED permanentRetried

\* File download stalls (headers or body) or returns transient 5xx/429/network error.
DownloadTransientStall ==
  /\ phase = "download"
  /\ LET cost == EffectiveAttemptTicks
         newElapsed == elapsed + cost
         newPartElapsed == partElapsed + cost
         newFaults == transientFaults + 1
         canRetry == attempt < MaxAttempts /\
                     (~ShareBatchBudget \/ newElapsed < BatchBudget)
     IN IF canRetry
        THEN /\ phase' = "getfile"
             /\ attempt' = attempt + 1
             /\ elapsed' = newElapsed
             /\ partElapsed' = newPartElapsed
             /\ transientFaults' = newFaults
             /\ pollerTimedOut' = (pollerTimedOut \/ newElapsed >= AcceptDeadline)
             /\ posts' = IF (pollerTimedOut \/ newElapsed >= AcceptDeadline) /\ posts = 1
                         THEN 2 ELSE posts
             /\ UNCHANGED <<partIdx, partOutcome, hadPermanent, permanentRetried,
                            inbox, turnStarted, modelSees, ownerFailNotices, traceMediaFailed>>
        ELSE /\ FailCurrentPart(newElapsed, newPartElapsed, newFaults, FALSE)
             /\ UNCHANGED permanentRetried

Done ==
  /\ phase = "done"
  /\ UNCHANGED vars

Next ==
  \/ PollerPost
  \/ BudgetExhaustedBeforeAttempt
  \/ GetFileOk
  \/ GetFileTooBig
  \/ GetFilePermanentError
  \/ GetFileTransientStall
  \/ DownloadOk
  \/ DownloadPermanentError
  \/ DownloadTransientStall
  \/ Done

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
\* Invariants

TypeOK ==
  /\ phase \in {"idle", "getfile", "download", "done"}
  /\ partIdx \in 1..(NumParts + 1)
  /\ attempt \in 0..MaxAttempts
  /\ elapsed \in Nat
  /\ partElapsed \in Nat
  /\ partOutcome \in [Parts -> {"pending", "ok", "too_big", "failed"}]
  /\ transientFaults \in Nat
  /\ hadPermanent \in BOOLEAN
  /\ permanentRetried \in BOOLEAN
  /\ posts \in 0..2
  /\ pollerTimedOut \in BOOLEAN
  /\ inbox \in {"owned", "acked"}
  /\ turnStarted \in BOOLEAN
  /\ modelSees \subseteq Parts
  /\ ownerFailNotices \in 0..NumParts
  /\ traceMediaFailed \in 0..NumParts

\* (1) Media downloads across the entire message/batch always finish strictly inside the
\* poller's direct acceptance timeout (90 s), so poller never times out or double-POSTs.
DownloadFitsAcceptanceWindow ==
  /\ elapsed < AcceptDeadline
  /\ ~pollerTimedOut
  /\ posts <= 1

\* (2) A single transient blink on a single-file message never drops the message:
\* if the update finished with failed solely from transient faults (no permanent error),
\* at least MaxAttempts (>= 2) transient faults must have occurred.
SingleTransientBlinkCannotExhaust ==
  (phase = "done" /\ NumParts = 1 /\ partOutcome[1] = "failed" /\ ~hadPermanent)
    => transientFaults >= 2

\* (3) No silent media failure: trace records every failed part.
NoSilentMediaLoss ==
  LET failedCount == Cardinality({i \in Parts : partOutcome[i] = "failed"})
  IN phase = "done" => traceMediaFailed = failedCount

\* (3a) The error goes to the model, not to the owner (ADR-0023, ADR-0035): once done, the turn
\* has started, every failed or too-big part is a context line of it, and the system sent the
\* owner no notice of its own.
ErrorReachesModel ==
  phase = "done" =>
    /\ turnStarted
    /\ \A i \in Parts : partOutcome[i] \in {"failed", "too_big"} => i \in modelSees
    /\ ownerFailNotices = 0

\* (4) Permanent errors (too_big, non-retryable 4xx) are never retried.
NoRetryOnPermanentError == ~permanentRetried

\* (5) Once done, inbox ownership is always settled (no leaked owned update).
InboxSettled == phase = "done" => inbox = "acked"

=============================================================================
