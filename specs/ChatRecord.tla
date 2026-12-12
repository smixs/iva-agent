---------------------------- MODULE ChatRecord ----------------------------
\* The chat record: one file data/run-status.d/<chat>.json, written by two processes.
\* The agent process (Channel, draft, hooks), the Bridge and a Reminder turn all write it
\* under one lock with compare-and-set; a restart forgets every process memory and
\* keeps the file. 0 denotes an absent field.
\*
\* Record fields -> agent/lib/run-status.ts (fieldChecks, rowRules). Marks kept here:
\* stale (updatedAt older than RUN_STALE_MS, or 0 after recovery), reset (resetAt),
\* retry (restartRetryData), retire (retireAfterTurn), pending (pendingInput*),
\* q (turnQuestion: the last accepted owner message, a mark that outlives its turn).
\* Question ids: accept n is question n; a turn of a message the Channel accepted while the
\* chat was busy (iva-core queue) has its own id MaxAccepts + its turn number.
\*
\* Accept/Abandon   -> telegram-turn-start.ts publishTelegramEarlyStatus,
\*                     abandonTelegramEarlyStatus; telegram.ts rememberAccepted (q).
\* TurnStart        -> publishTelegramTurnStarted. Beat -> markTelegramTurnAlive.
\* TurnEnd, Release -> the terminal handler of one turn: it starts when the turn
\*                     ends and writes later (telegram-draft.ts finishTelegramStatus
\*                     waits for the draft first).
\* SessionFails     -> session.failed: finishTelegramStatus without a turn.
\* MarkRetire, AskOwner, OwnerAnswers -> run-status.ts
\*                     markTelegramSessionForRetirement,
\*                     updateTelegramPendingInputRequests (hooks/trace.ts).
\* RemClaim/Release -> scripts/reminders/fire.ts claimChat, releaseChat and
\*                     reminder-tick.ts releaseReminderStatus (same CAS).
\* Reap, Retire, Reset, DeliveryFailed -> scripts/poller/queue.ts reapStaleRuns,
\*                     retireSettledSessions, completeScopedResetState,
\*                     clearFailedDirectIngress.
\* Restart          -> systemd stops iva.service (iva update, restart): SIGTERM reaches the
\*                     agent process and the Reminder child alike (KillMode=control-group).
\*                     The child releases its claim on that signal (fire.ts releaseOnStop,
\*                     R284). scripts/lib/wf-store.ts rewriteRunStatusesForUpdate may then
\*                     mark the record or fail.
\*
\* Mutant "reminder-dies-on-stop" is the code before R284: Node dies on SIGTERM without
\* reaching the finally of the turn, the record stays the Reminder's, and the reaper offers
\* «Повторить» on the question of the owner turn that answered before it.
\* Mutant "never-offer": the reaper closes an interrupted turn silently.
\*
\* Outside the model: the queued sign (queued*), the Stop mark (wasCancelled), latency
\* stamps, the Bridge queue and its in-flight phases, the two awaits inside one session
\* retirement, wall-clock values and the file lock (specs/FileLock.tla). eve handles events
\* of one session in order: a session-level release never overlaps a turn of the same
\* session. A hard stop without SIGTERM (power loss, SIGKILL of the group) and a living
\* Reminder turn silent for 30 minutes on one long tool still hand the Reminder's record to
\* the reaper; the reply sent before the terminal CAS (ChannelDelivery.tla ReplyBeforeIdle)
\* leaves a short window where a restart still offers an answered turn.
EXTENDS Naturals, FiniteSets
CONSTANTS Mutant, MaxTurns, MaxAccepts, MaxRestarts, MaxBridgeCrashes
VARIABLES rec, acc, core, closing, rem, bridgeUp,
          started, accepts, restarts, crashes, foreign,
          answered, falseOffer, cutAsk
vars == <<rec, acc, core, closing, rem, bridgeUp,
          started, accepts, restarts, crashes, foreign,
          answered, falseOffer, cutAsk>>
ghosts == <<answered, falseOffer, cutAsk>>

Sessions == 1..2      \* dialogue sessions of the chat
ReminderSession == 3  \* the session of one Reminder turn
Questions == 0..(MaxAccepts + MaxTurns)
\* cut is a ghost: a restart left this record running, so the reaper's notice is a restart
\* notice. q and cut are not turn fields: q stays with every patch but Accept and TurnStart.
Empty == [status |-> "idle", ingress |-> 0, session |-> 0, turn |-> 0,
  stale |-> FALSE, reset |-> FALSE, retry |-> FALSE,
  retire |-> FALSE, pending |-> FALSE, pm |-> FALSE, pmSet |-> FALSE,
  q |-> 0, cut |-> FALSE]
CoreIdle == [phase |-> "idle", session |-> 0, turn |-> 0, ask |-> 0]

Live(r) == r.status = "running" /\ ~r.stale
\* chatTakeOverPatch: a claim names its owner and drops what the previous one left. The
\* turn question is a mark: a claim keeps it.
Claimed(r, ingress, session) == [r EXCEPT !.status = "running",
  !.ingress = ingress, !.session = session, !.turn = 0,
  !.stale = FALSE, !.reset = FALSE, !.retry = FALSE, !.cut = FALSE]
\* The terminal patch: every turn field goes with the status. pm (progressMessageId)
\* is a mark, not a turn field: it stays (specs/ProgressMessage.tla). The mutant makes it
\* a turn field.
Freed(r) == [r EXCEPT !.status = "idle", !.ingress = 0, !.session = 0, !.turn = 0,
  !.stale = FALSE, !.cut = FALSE,
  !.pm = IF Mutant = "mark-as-turn-field" THEN FALSE ELSE r.pm]
Tombstone(r) == [Freed(r) EXCEPT !.reset = TRUE, !.retry = FALSE]

Init ==
  /\ rec = Empty /\ acc = 0 /\ core = CoreIdle /\ closing = {} /\ rem = FALSE
  /\ bridgeUp = TRUE /\ started = 0 /\ accepts = 0 /\ restarts = 0 /\ crashes = 0
  /\ foreign = FALSE
  /\ answered = {} /\ falseOffer = FALSE /\ cutAsk = 0

\* ---- agent process -------------------------------------------------------
\* The owner's message takes the chat; the Channel remembers it as the turn question.
\* A new message moves the chat on: an interrupted turn no longer waits for its offer.
Accept ==
  /\ acc = 0 /\ accepts < MaxAccepts /\ ~Live(rec)
  /\ accepts' = accepts + 1 /\ acc' = accepts'
  /\ rec' = [Claimed(rec, accepts', 0) EXCEPT !.q = accepts']
  /\ cutAsk' = 0
  /\ UNCHANGED <<core, closing, rem, bridgeUp, started, restarts, crashes, foreign,
                 answered, falseOffer>>
Abandon ==
  /\ acc # 0 /\ acc' = 0
  /\ rec' = IF rec.status = "running" /\ rec.ingress = acc /\ rec.session = 0
            THEN Freed(rec) ELSE rec
  /\ UNCHANGED <<core, closing, rem, bridgeUp, started, accepts, restarts, crashes,
                 foreign, ghosts>>
\* A reset tombstone refuses the publication: that turn runs without a record.
TurnStart(s) ==
  /\ core.phase = "idle" /\ started < MaxTurns
  /\ started' = started + 1
  /\ LET early == ~rec.reset /\ rec.status = "running" /\ rec.session = 0
                  /\ rec.ingress = acc /\ acc # 0
         ask == IF early THEN acc ELSE MaxAccepts + started'
     IN /\ core' = [phase |-> "turn", session |-> s, turn |-> started', ask |-> ask]
        /\ rec' = IF rec.reset THEN [rec EXCEPT !.q = ask]
                  ELSE [rec EXCEPT !.status = "running", !.session = s,
                                   !.turn = started', !.stale = FALSE, !.cut = FALSE,
                                   !.q = ask]
  /\ acc' = IF ~rec.reset /\ rec.status = "running" /\ rec.session = 0 /\ rec.ingress = acc
            THEN 0 ELSE acc
  /\ cutAsk' = 0
  /\ UNCHANGED <<closing, rem, bridgeUp, accepts, restarts, crashes, foreign,
                 answered, falseOffer>>
Beat ==
  /\ core.phase = "turn" /\ rec.status = "running" /\ rec.session = core.session
  /\ rec.stale /\ rec' = [rec EXCEPT !.stale = FALSE]
  /\ UNCHANGED <<acc, core, closing, rem, bridgeUp, started, accepts, restarts,
                 crashes, foreign, ghosts>>
TurnEnd ==
  /\ core.phase = "turn"
  /\ closing' = closing \cup
       {[session |-> core.session, turn |-> core.turn, ask |-> core.ask]}
  /\ core' = [core EXCEPT !.phase = "idle", !.turn = 0, !.ask = 0]
  /\ UNCHANGED <<rec, acc, rem, bridgeUp, started, accepts, restarts, crashes, foreign,
                 ghosts>>
Owns(c) == rec.status = "running" /\ rec.session = c.session /\ rec.turn = c.turn
Hit(c) == IF Mutant = "release-by-session"
          THEN rec.status = "running" /\ rec.session = c.session ELSE Owns(c)
\* The terminal CAS closes the turn: its reply (or the break notice with its own button)
\* is already in the chat, so its question is answered.
Release(c) ==
  /\ c \in closing /\ closing' = closing \ {c}
  /\ rec' = IF Hit(c) THEN Freed(rec) ELSE rec
  /\ foreign' = (foreign \/ (Hit(c) /\ ~Owns(c)))
  /\ answered' = IF Owns(c) /\ c.ask # 0 THEN answered \cup {c.ask} ELSE answered
  /\ UNCHANGED <<acc, core, rem, bridgeUp, started, accepts, restarts, crashes,
                 falseOffer, cutAsk>>
SessionFails ==
  /\ core.session # 0 /\ core' = CoreIdle
  /\ \A c \in closing : c.session # core.session
  /\ rec' = IF rec.status = "running" /\ rec.session = core.session
            THEN Freed(rec) ELSE rec
  /\ UNCHANGED <<acc, closing, rem, bridgeUp, started, accepts, restarts, crashes,
                 foreign, ghosts>>
MarkRetire ==
  /\ core.phase = "turn" /\ rec.status = "running" /\ ~rec.retire
  /\ rec.session = core.session /\ rec.turn = core.turn
  /\ rec' = [rec EXCEPT !.retire = TRUE, !.stale = FALSE]
  /\ UNCHANGED <<acc, core, closing, rem, bridgeUp, started, accepts, restarts,
                 crashes, foreign, ghosts>>
AskOwner ==
  /\ core.phase = "turn" /\ rec.session = core.session /\ ~rec.pending
  /\ rec' = [rec EXCEPT !.pending = TRUE, !.stale = FALSE]
  /\ UNCHANGED <<acc, core, closing, rem, bridgeUp, started, accepts, restarts,
                 crashes, foreign, ghosts>>
OwnerAnswers ==
  /\ rec.pending /\ rec' = [rec EXCEPT !.pending = FALSE, !.stale = FALSE]
  /\ UNCHANGED <<acc, core, closing, rem, bridgeUp, started, accepts, restarts,
                 crashes, foreign, ghosts>>
\* The service stops: memory is gone, the file stays. The Reminder child gets the same
\* SIGTERM and releases its own claim first (the mutant dies without it; then only the
\* reminder tick can release the record, RemRelease). Recovery before the start marks an
\* interrupted record for the Bridge; it may fail.
Recovered(r) ==
  IF r.status # "running" THEN r
  ELSE [r EXCEPT !.stale = TRUE]
Restart ==
  /\ restarts < MaxRestarts /\ restarts' = restarts + 1
  /\ acc' = 0 /\ core' = CoreIdle /\ closing' = {}
  /\ LET left == IF rem /\ rec.session = ReminderSession
                    /\ Mutant # "reminder-dies-on-stop"
                 THEN Freed(rec) ELSE rec
         marked == IF left.status = "running" THEN [left EXCEPT !.cut = TRUE] ELSE left
     IN rec' \in {marked, Recovered(marked)}
  /\ rem' = IF Mutant = "reminder-dies-on-stop" THEN rem ELSE FALSE
  /\ cutAsk' = IF core.phase = "turn" /\ core.ask # 0 /\ rec.status = "running"
                  /\ rec.session = core.session /\ rec.turn = core.turn
               THEN core.ask ELSE cutAsk
  /\ UNCHANGED <<bridgeUp, started, accepts, crashes, foreign, answered, falseOffer>>

\* The agent process records or clears the id of the status message by value
\* (telegram-draft.ts); nothing else writes it.
MarkProgressId ==
  /\ core.phase = "turn" /\ ~rec.pm /\ rec' = [rec EXCEPT !.pm = TRUE, !.pmSet = TRUE]
  /\ UNCHANGED <<acc, core, closing, rem, bridgeUp, started, accepts, restarts, crashes,
                 foreign, ghosts>>
ClearProgressId ==
  /\ rec.pm /\ rec' = [rec EXCEPT !.pm = FALSE, !.pmSet = FALSE]
  /\ UNCHANGED <<acc, core, closing, rem, bridgeUp, started, accepts, restarts, crashes,
                 foreign, ghosts>>

\* ---- Reminder turn: its own process, its own session ------------------------
\* The claim keeps the turn question of the owner turn before it (a mark).
RemClaim ==
  /\ ~rem /\ ~Live(rec) /\ rem' = TRUE
  /\ rec' = Claimed(rec, 0, ReminderSession)
  /\ cutAsk' = 0
  /\ UNCHANGED <<acc, core, closing, bridgeUp, started, accepts, restarts, crashes,
                 foreign, answered, falseOffer>>
RemRelease ==
  /\ rem /\ rem' = FALSE
  /\ rec' = IF rec.session = ReminderSession THEN Freed(rec) ELSE rec
  /\ UNCHANGED <<acc, core, closing, bridgeUp, started, accepts, restarts, crashes,
                 foreign, ghosts>>

\* ---- Bridge ----------------------------------------------------------------
\* 30 minutes without a write of a living owner.
Expire ==
  /\ Live(rec) /\ rec' = [rec EXCEPT !.stale = TRUE]
  /\ UNCHANGED <<acc, core, closing, rem, bridgeUp, started, accepts, restarts,
                 crashes, foreign, ghosts>>
\* The reaper also releases the session of the record. Its notice quotes the turn question
\* of the record and offers «Повторить» (restartRetryData); the mutant closes silently.
Reap ==
  /\ bridgeUp /\ Mutant # "no-reaper" /\ rec.status = "running"
  /\ rec.stale \/ Mutant = "reap-live"
  /\ LET offers == Mutant # "never-offer"
     IN /\ rec' = [Tombstone(rec) EXCEPT !.retry = offers]
        /\ falseOffer' = (falseOffer \/ (offers /\ rec.cut /\ rec.q \in answered))
        /\ cutAsk' = IF offers /\ rec.q = cutAsk THEN 0 ELSE cutAsk
  /\ core' = IF rec.session # 0 /\ core.session = rec.session THEN CoreIdle ELSE core
  /\ foreign' = (foreign \/ ~rec.stale)
  /\ UNCHANGED <<acc, closing, rem, bridgeUp, started, accepts, restarts, crashes,
                 answered>>
Retire ==
  /\ bridgeUp /\ rec.status = "idle" /\ rec.retire
  /\ rec' = [Tombstone(rec) EXCEPT !.retire = FALSE]
  /\ core' = IF core.phase = "idle" THEN CoreIdle ELSE core
  /\ UNCHANGED <<acc, closing, rem, bridgeUp, started, accepts, restarts, crashes,
                 foreign, ghosts>>
\* /new: the person's word ends the session and frees the chat.
Reset ==
  /\ bridgeUp /\ rec' = Tombstone(rec) /\ core' = CoreIdle
  /\ cutAsk' = 0
  /\ UNCHANGED <<acc, closing, rem, bridgeUp, started, accepts, restarts, crashes,
                 foreign, answered, falseOffer>>
\* A direct delivery that the agent did not accept clears its own early record.
DeliveryFailed ==
  /\ bridgeUp /\ rec.status = "running" /\ rec.ingress # 0 /\ rec.session = 0
  /\ rec' = Tombstone(rec)
  /\ UNCHANGED <<acc, core, closing, rem, bridgeUp, started, accepts, restarts,
                 crashes, foreign, ghosts>>
BridgeCrash ==
  /\ bridgeUp /\ crashes < MaxBridgeCrashes
  /\ bridgeUp' = FALSE /\ crashes' = crashes + 1
  /\ UNCHANGED <<rec, acc, core, closing, rem, started, accepts, restarts, foreign,
                 ghosts>>
BridgeBoot ==
  /\ ~bridgeUp /\ bridgeUp' = TRUE
  /\ UNCHANGED <<rec, acc, core, closing, rem, started, accepts, restarts, crashes,
                 foreign, ghosts>>

TurnStarts == \E s \in Sessions : TurnStart(s)
Releases == \E c \in closing : Release(c)
Next == Accept \/ Abandon \/ TurnStarts \/ Beat \/ TurnEnd
  \/ Releases \/ SessionFails \/ MarkRetire \/ AskOwner
  \/ OwnerAnswers \/ Restart \/ RemClaim \/ RemRelease \/ Expire \/ Reap \/ Retire
  \/ Reset \/ DeliveryFailed \/ BridgeCrash \/ BridgeBoot \/ MarkProgressId \/ ClearProgressId
\* Every started step ends; time passes; the Bridge comes back.
Fairness ==
  /\ WF_vars(Abandon) /\ WF_vars(TurnEnd) /\ WF_vars(Releases)
  /\ WF_vars(RemRelease) /\ WF_vars(Expire) /\ WF_vars(Reap) /\ WF_vars(BridgeBoot)
Spec == Init /\ [][Next]_vars /\ Fairness

\* ---- the states of a chat ----------------------------------------------------
NoTurnFields == rec.ingress = 0 /\ rec.session = 0 /\ rec.turn = 0
Idle == rec.status = "idle" /\ NoTurnFields
Is == [
  free |-> Idle /\ ~rec.retire /\ ~rec.retry /\ ~rec.pending,
  awaitingOwner |-> Idle /\ ~rec.retire /\ ~rec.retry /\ rec.pending,
  retryOffered |-> Idle /\ ~rec.retire /\ rec.retry,
  retiring |-> Idle /\ rec.retire,
  accepted |-> Live(rec) /\ rec.session = 0 /\ rec.ingress # 0 /\ rec.turn = 0,
  turn |-> Live(rec) /\ rec.session # 0,
  stale |-> rec.status = "running" /\ rec.stale]

TypeOK ==
  /\ rec.status \in {"idle", "running"} /\ rec.ingress \in 0..MaxAccepts
  /\ rec.session \in 0..ReminderSession /\ rec.turn \in 0..MaxTurns
  /\ \A f \in {"stale", "reset", "retry", "retire", "pending", "pm", "pmSet", "cut"} :
       rec[f] \in BOOLEAN
  /\ rec.q \in Questions
  /\ acc \in 0..MaxAccepts /\ core.phase \in {"idle", "turn"} /\ core.ask \in Questions
  /\ rem \in BOOLEAN /\ bridgeUp \in BOOLEAN /\ foreign \in BOOLEAN
  /\ answered \subseteq Questions \ {0} /\ falseOffer \in BOOLEAN /\ cutAsk \in Questions
\* 1. A chat is in exactly one named state at every moment.
OneState == Cardinality({name \in DOMAIN Is : Is[name]}) = 1
\* 2. Turn fields are filled only while a turn holds the chat.
TurnFieldsOnlyWhenBusy ==
  /\ rec.status = "idle" => NoTurnFields /\ ~rec.stale
  /\ rec.turn # 0 => rec.session # 0
\* 3. Only the owner frees a record, or the reaper after the deadline.
ReleasedByOwnerOrReaper == ~foreign
\* 4. After any restart the chat becomes free in finite time.
FreeAfterRestart == (restarts > 0) ~> (rec.status = "idle")
\* 5. The id of the status message is a mark: every patch of the Channel, the Bridge, the
\*    reaper and the Reminder keeps it; only its own writer records or clears it.
\*    pmSet is a ghost: it records that the writer set the mark and is touched only by it.
ProgressIdKept == rec.pmSet => rec.pm
\* 6. R284: a restart notice never offers «Повторить» on the question of a turn that has
\*    already closed with its reply in the chat.
NoRetryOfClosedTurn == ~falseOffer
\* 7. A restart in the middle of an owner turn ends in the offer of its question, unless the
\*    chat moves on first (a new message, a new turn, a Reminder, /new).
RetryAfterRestart == (cutAsk # 0) ~> (cutAsk = 0)
=============================================================================
