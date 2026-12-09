--------------------------- MODULE ChannelDelivery ---------------------------
\* Delivery of turn events to the Telegram channel handlers of Iva: the order in which
\* iva-core calls them, and what the handlers do to the chat record, the draft stream,
\* the final reply and the helper outcome a turn has read.
\*
\* Code: iva-core and Iva at 75548b70 (packages/iva-core/src is the same as at c3835f97).
\* eve: eve/packages/eve at 951deb0c.
\*
\* Mode = "core": iva-core `emit` writes the event and calls the channel handler with
\*   `void dispatchChannelEvent(...)` (packages/iva-core/src/server.ts:497-503, :373-412).
\*   The next event does not wait. turn.completed and session.waiting are emitted back to back
\*   (server.ts:597-612; cancelled :585-595, failed :634-654), and message.completed comes a
\*   few microtasks before them (tool-loop.ts:466-477, :536-540, server.ts:562-584).
\* Mode = "eve": eve awaits the channel handler before it writes the event and before the next
\*   event (eve/packages/eve/src/execution/workflow-steps.ts:395-407, :411-430). Events go
\*   strictly one by one. This is the promise Iva's handlers were written against.
\* Mode = "queue": iva-core since T2382. `emit` appends the event to the session's delivery
\*   chain (packages/iva-core/src/server.ts:436-457): the channel handler of an event, then the
\*   hooks, start after the handlers of the earlier events returned. The turn itself does not
\*   wait, except right after turn.started: it goes on once the chain is drained (server.ts:553),
\*   so it resolves its instructions after the previous turn's handlers and its own turn.started
\*   handler returned. Mutant "no-wait" drops that wait.
\*
\* A handler runs synchronously until its first await at the moment of `emit`
\* (seg0 below), and each later segment is one atomic step after an await on Telegram,
\* a timer or a file. Awaits on the network may finish in any order.
\*
\* Handlers (agent/channels/telegram.ts):
\*   started(t)  turn.started   :656-692  retire old status (await, :663-666), then
\*               publishTelegramTurnStarted claims the chat record and telegramDraftTurn
\*               registers the draft stream in one synchronous segment (:668-688;
\*               agent/lib/telegram-turn-start.ts:350-396; agent/lib/telegram-draft.ts:694-756).
\*   message(t)  final message.completed :821-905  seg0 closes the draft
\*               (:862, telegram-draft.ts:787-790, close sets #closed at :619-620), then the
\*               Outbox send (await) and noteHelperReply (:879-902; agent/lib/helper-outcome.ts:15-18).
\*   end(t)      turn.completed :693-715 seg0 finishHelperOutcomes reads and deletes the
\*               entry (:699-702; helper-outcome.ts:25-36); turn.cancelled :716-731 and
\*               turn.failed :906-931 discard it (helper-outcome.ts:19-24). Then
\*               finishTelegramStatus(s, "…", turnId): close and forget the draft of t, then
\*               CAS {sessionId, turnId} -> idle (telegram-draft.ts:804-831, :765-785).
\*   boundary(t) session.waiting :732-746 and session.failed :932-967: finishTelegramStatus(s, …,
\*               undefined): the loop of closeTelegramDraftTurn over every stream of the
\*               session, an await per stream, and a stream added during the loop is visited
\*               too (JS Map iteration, telegram-draft.ts:771-784); then CAS {sessionId}
\*               -> idle (telegram-draft.ts:820-831 without turnId).
\*
\* Left out: other writers of the chat record (Bridge, reaper, reset fence: ChatRecord.tla,
\* ResetEpoch.tla), the status message itself (ProgressMessage.tla, TelegramProgress.tla),
\* Outbox failures (an unsent reply never calls noteHelperReply), intermediate
\* message.completed with finishReason "tool-calls", more than two turns, hooks (HookOrder.tla).
\* The Bridge may deliver the next message whenever the record is idle and iva-core may
\* hold it in its own queue (server.ts:664-694): both are "turn 2 may start any time after
\* turn 1 was emitted to its end".

EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS Mode, Mutant
ASSUME Mode \in {"core", "eve", "queue"}
ASSUME Mutant \in {"none", "end-by-session", "mark-without-reply", "no-wait"}

Turns == {1, 2}
Kinds == {"started", "message", "end", "boundary"}
PCs == {"off", "wait", "close", "cas", "visit", "done"}
Idle == [st |-> "idle", turn |-> 0]

VARIABLES
  core,       \* iva-core turn t: "none" | "running" | "answered" (final text emitted) | "ended"
  h,          \* h[kind][t]: program counter of the channel handler of that event
  rec,        \* chat record (agent/lib/run-status.ts): idle, or running with the turn it claims
  draft,      \* draft stream of turn t in the turns map: "none" | "open" | "closed" | "gone"
  bcur,       \* the stream the boundary handler of turn t is waiting on
  replied,    \* the final reply of turn t was handed to Telegram (Outbox ok)
  entry,      \* helper-outcome.ts `reads` entry of turn t: "none" | "open" | "noted"
  read,       \* turns that read a finished helper outcome (helper-outcome.ts:63-72)
  delivered,  \* markHelperDelivered ran for the outcome turn t read
  early,      \* a CAS to idle ran while a final reply was still being sent
  foreign,    \* the end handler of one turn cleared the claim of another
  q,          \* queue mode: events emitted and not yet delivered to the channel, in order
  offered     \* turns whose instructions offered the previous turn's outcome as untold
              \* (agent/instructions/41-helper-outcomes.ts reads deliveredAt at turn start)

vars == <<core, h, rec, draft, bcur, replied, entry, read, delivered, early, foreign, q, offered>>

Min(S) == CHOOSE x \in S : \A y \in S : x <= y
Registered(d) == draft[d] \in {"open", "closed"}
Quiet == \A k \in Kinds, t \in Turns : h[k][t] \in {"off", "done"}
Settled == Quiet /\ q = <<>>
Gate == Mode # "eve" \/ Quiet
\* queue mode: the turn goes on after its turn.started was handled (server.ts:553).
Ready(t) == Mode # "queue" \/ Mutant = "no-wait" \/ h["started"][t] = "done"
\* The turn resolves its instructions: the previous turn's outcome is offered while not marked.
Offer(t) == IF t > 1 /\ t - 1 \in read /\ ~delivered[t - 1] THEN offered \cup {t} ELSE offered
Ev(k, t, ok) == [k |-> k, t |-> t, ok |-> ok]
Sending == \E t \in Turns : h["message"][t] = "wait"

TypeOK ==
  /\ core \in [Turns -> {"none", "running", "answered", "ended"}]
  /\ h \in [Kinds -> [Turns -> PCs]]
  /\ rec \in {Idle} \cup [st : {"running"}, turn : Turns]
  /\ draft \in [Turns -> {"none", "open", "closed", "gone"}]
  /\ bcur \in [Turns -> 0..2]
  /\ replied \in [Turns -> BOOLEAN]
  /\ entry \in [Turns -> {"none", "open", "noted"}]
  /\ read \subseteq Turns
  /\ delivered \in [Turns -> BOOLEAN]
  /\ early \in BOOLEAN
  /\ foreign \in BOOLEAN
  /\ Len(q) <= 8 /\ \A i \in 1..Len(q) : q[i] \in [k : Kinds, t : Turns, ok : BOOLEAN]
  /\ offered \subseteq Turns

Init ==
  /\ core = [t \in Turns |-> "none"]
  /\ h = [k \in Kinds |-> [t \in Turns |-> "off"]]
  /\ rec = Idle
  /\ draft = [t \in Turns |-> "none"]
  /\ bcur = [t \in Turns |-> 0]
  /\ replied = [t \in Turns |-> FALSE]
  /\ entry = [t \in Turns |-> "none"]
  /\ read = {}
  /\ delivered = [t \in Turns |-> FALSE]
  /\ early = FALSE
  /\ foreign = FALSE
  /\ q = <<>>
  /\ offered = {}

\* CAS {sessionId} -> idle with TURN_FIELDS_CLEARED (telegram-draft.ts:820-831, turnId undefined).
\* One session: every running record carries its sessionId, an idle one carries none.
SessionCas ==
  /\ rec' = IF rec.st = "running" THEN Idle ELSE rec
  /\ early' = (early \/ (rec.st = "running" /\ Sending))

\* seg0 of the boundary handler and each later turn of its loop: close the next stream of the
\* session (close() marks it closed synchronously) and await it; with none left, CAS at once.
BoundaryLoop(t, hh, dd) ==
  LET reg == {d \in Turns : dd[d] \in {"open", "closed"}} IN
  IF reg # {}
  THEN /\ draft' = [dd EXCEPT ![Min(reg)] = "closed"]
       /\ bcur' = [bcur EXCEPT ![t] = Min(reg)]
       /\ h' = [hh EXCEPT !["boundary"][t] = "visit"]
       /\ UNCHANGED <<rec, early>>
  ELSE /\ draft' = dd
       /\ SessionCas
       /\ h' = [hh EXCEPT !["boundary"][t] = "done"]
       /\ UNCHANGED bcur

\* finishHelperOutcomes marks the outcome only when noteHelperReply came first
\* (helper-outcome.ts:26-35); turn.cancelled/turn.failed discard (helper-outcome.ts:19-24).
\* ok: the end event is turn.completed.
Marked(t, ok) ==
  \/ delivered[t]
  \/ /\ ok
     /\ \/ entry[t] = "noted"
        \/ Mutant = "mark-without-reply" /\ entry[t] = "open"

----------------------------------------------------------------------------
\* iva-core side.

\* runSessionTurn (server.ts:454-510): beginTurn, then emit turn.started. Turn 2 runs after
\* turn 1's runSessionTurn returned (queue chain server.ts:664-694).
\* Queue mode: turn.started waits in the delivery chain; without the wait (mutant no-wait)
\* the turn resolves its instructions at once.
StartTurn(t) ==
  /\ core[t] = "none"
  /\ IF t = 1 THEN TRUE
     ELSE core[t - 1] = "ended" /\ (Mode = "queue" \/ h["boundary"][t - 1] # "off")
  /\ Gate
  /\ core' = [core EXCEPT ![t] = "running"]
  /\ IF Mode = "queue"
     THEN /\ q' = Append(q, Ev("started", t, FALSE))
          /\ offered' = IF Mutant = "no-wait" THEN Offer(t) ELSE offered
          /\ UNCHANGED h
     ELSE /\ h' = [h EXCEPT !["started"][t] = "wait"]
          /\ offered' = Offer(t)
          /\ UNCHANGED q
  /\ UNCHANGED <<rec, draft, bcur, replied, entry, read, delivered, early, foreign>>

\* The model reads a finished helper outcome with a tool during the turn
\* (readHelperOutcome, helper-outcome.ts:37-78; the entry is created with reply = false at :63-72).
ReadHelper(t) ==
  /\ core[t] = "running"
  /\ Ready(t)
  /\ t \notin read
  /\ read' = read \cup {t}
  /\ entry' = [entry EXCEPT ![t] = "open"]
  /\ UNCHANGED <<core, h, rec, draft, bcur, replied, delivered, early, foreign, q, offered>>

\* Final message.completed (tool-loop.ts:466-477). seg0 of the handler closes the draft
\* (telegram.ts:862 -> telegram-draft.ts:787-790, :619-620). Queue mode: seg0 runs at delivery.
MessageSeg0(t) ==
  /\ h' = [h EXCEPT !["message"][t] = "wait"]
  /\ draft' = [draft EXCEPT ![t] = IF @ = "open" THEN "closed" ELSE @]

Answer(t) ==
  /\ core[t] = "running"
  /\ Gate
  /\ Ready(t)
  /\ core' = [core EXCEPT ![t] = "answered"]
  /\ IF Mode = "queue"
     THEN q' = Append(q, Ev("message", t, FALSE)) /\ UNCHANGED <<h, draft>>
     ELSE MessageSeg0(t) /\ UNCHANGED q
  /\ UNCHANGED <<rec, bcur, replied, entry, read, delivered, early, foreign, offered>>

\* End of the turn: turn.completed (from "answered") or turn.cancelled/turn.failed (from
\* "running"). seg0 of the end handler settles the helper entry. In core mode
\* session.waiting/session.failed is emitted in the same synchronous run (server.ts:597-612,
\* :585-595, :634-654), so the boundary handler's seg0 runs in this step too. Queue mode: both
\* events wait in the delivery chain.
EndSeg0(t, ok) ==
  /\ entry' = [entry EXCEPT ![t] = "none"]
  /\ delivered' = [delivered EXCEPT ![t] = Marked(t, ok)]

End(t) ==
  /\ core[t] \in {"running", "answered"}
  /\ Gate
  /\ Ready(t)
  /\ core' = [core EXCEPT ![t] = "ended"]
  /\ IF Mode = "queue"
     THEN /\ q' = q \o <<Ev("end", t, core[t] = "answered"), Ev("boundary", t, FALSE)>>
          /\ UNCHANGED <<h, rec, draft, bcur, early, entry, delivered>>
     ELSE /\ EndSeg0(t, core[t] = "answered")
          /\ UNCHANGED q
          /\ IF Mode = "core"
             THEN BoundaryLoop(t, [h EXCEPT !["end"][t] = "close"], draft)
             ELSE /\ h' = [h EXCEPT !["end"][t] = "close"]
                  /\ UNCHANGED <<rec, draft, bcur, early>>
  /\ UNCHANGED <<replied, read, foreign, offered>>

\* queue only: the head event of the chain reaches its handler once every earlier handler
\* returned (server.ts:436-457); its seg0 runs in this step.
Deliver ==
  /\ Mode = "queue"
  /\ q # <<>>
  /\ Quiet
  /\ q' = Tail(q)
  /\ LET e == Head(q) IN
     CASE e.k = "started" ->
            /\ h' = [h EXCEPT !["started"][e.t] = "wait"]
            /\ UNCHANGED <<rec, draft, bcur, early, entry, delivered>>
       [] e.k = "message" ->
            /\ MessageSeg0(e.t)
            /\ UNCHANGED <<rec, bcur, early, entry, delivered>>
       [] e.k = "end" ->
            /\ EndSeg0(e.t, e.ok)
            /\ h' = [h EXCEPT !["end"][e.t] = "close"]
            /\ UNCHANGED <<rec, draft, bcur, early>>
       [] e.k = "boundary" ->
            /\ BoundaryLoop(e.t, h, draft)
            /\ UNCHANGED <<entry, delivered>>
  /\ UNCHANGED <<core, replied, read, foreign, offered>>

\* eve only: session.waiting is the next event, emitted after the end handler returned
\* (eve/packages/eve/src/harness/emission.ts:211-240 through workflow-steps.ts:395-407).
EmitBoundary(t) ==
  /\ Mode = "eve"
  /\ core[t] = "ended"
  /\ h["boundary"][t] = "off"
  /\ Quiet
  /\ BoundaryLoop(t, h, draft)
  /\ UNCHANGED <<core, replied, entry, read, delivered, foreign, q, offered>>

----------------------------------------------------------------------------
\* Iva's handler segments after an await.

\* turn.started after retireProgressMessage: claim the record for t and register the draft
\* (telegram.ts:668-688). A stream still in the map is returned as is (telegram-draft.ts:703-704).
\* Queue mode: the turn waiting on the chain goes on and resolves its instructions.
StartedPublish(t) ==
  /\ h["started"][t] = "wait"
  /\ rec' = [st |-> "running", turn |-> t]
  /\ draft' = [draft EXCEPT ![t] = IF @ \in {"none", "gone"} THEN "open" ELSE @]
  /\ h' = [h EXCEPT !["started"][t] = "done"]
  /\ offered' = IF Mode = "queue" /\ Mutant # "no-wait" THEN Offer(t) ELSE offered
  /\ UNCHANGED <<core, bcur, replied, entry, read, delivered, early, foreign, q>>

\* message.completed after closeTelegramDraftChat and the Outbox send: noteHelperReply
\* (telegram.ts:879-902, helper-outcome.ts:15-18).
MessageDeliver(t) ==
  /\ h["message"][t] = "wait"
  /\ replied' = [replied EXCEPT ![t] = TRUE]
  /\ entry' = [entry EXCEPT ![t] = IF @ = "open" THEN "noted" ELSE @]
  /\ h' = [h EXCEPT !["message"][t] = "done"]
  /\ UNCHANGED <<core, rec, draft, bcur, read, delivered, early, foreign, q, offered>>

\* finishTelegramStatus(s, mode, t): closeTelegramDraftTurn(s, t, …, forget) closes and
\* deletes the stream of t (telegram-draft.ts:810-815, :765-785).
EndForget(t) ==
  /\ h["end"][t] = "close"
  /\ draft' = [draft EXCEPT ![t] = IF Registered(t) THEN "gone" ELSE @]
  /\ h' = [h EXCEPT !["end"][t] = "cas"]
  /\ UNCHANGED <<core, rec, bcur, replied, entry, read, delivered, early, foreign, q, offered>>

\* CAS {sessionId, turnId} -> idle (telegram-draft.ts:820-831). Mutant end-by-session drops turnId.
EndCas(t) ==
  /\ h["end"][t] = "cas"
  /\ LET match == rec.st = "running" /\ (rec.turn = t \/ Mutant = "end-by-session")
     IN /\ rec' = IF match THEN Idle ELSE rec
        /\ early' = (early \/ (match /\ Sending))
        /\ foreign' = (foreign \/ (match /\ rec.turn # t))
  /\ h' = [h EXCEPT !["end"][t] = "done"]
  /\ UNCHANGED <<core, draft, bcur, replied, entry, read, delivered, q, offered>>

\* Boundary loop after the await on one stream: turns.delete(key) (telegram-draft.ts:781),
\* then the next stream of the session or the CAS {sessionId}.
BoundaryNext(t) ==
  /\ h["boundary"][t] = "visit"
  /\ BoundaryLoop(t, h, [draft EXCEPT ![bcur[t]] = "gone"])
  /\ UNCHANGED <<core, replied, entry, read, delivered, foreign, q, offered>>

\* Both turns ended and every handler returned: the run is over (keeps NoDeadlock for end states).
Done ==
  /\ \A t \in Turns : core[t] = "ended" /\ h["boundary"][t] # "off"
  /\ Settled
  /\ UNCHANGED vars

Next ==
  \/ \E t \in Turns :
       \/ StartTurn(t) \/ ReadHelper(t) \/ Answer(t) \/ End(t) \/ EmitBoundary(t)
       \/ StartedPublish(t) \/ MessageDeliver(t) \/ EndForget(t) \/ EndCas(t)
       \/ BoundaryNext(t)
  \/ Deliver
  \/ Done

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
\* Rules. Each is what Iva's handlers assume of eve's one-by-one delivery.

\* While a turn runs after its turn.started was handled, the chat record claims that turn:
\* Bridge buffers the owner's messages, /stop finds the turn, the status message belongs to it.
LiveTurnClaimed ==
  \A t \in Turns :
    (h["started"][t] = "done" /\ core[t] \in {"running", "answered"})
      => rec = [st |-> "running", turn |-> t]

\* A running turn whose turn.started was handled keeps its draft stream (typing, draft text,
\* progress status of long turns) until its final answer.
DraftOfLiveTurn ==
  \A t \in Turns :
    (h["started"][t] = "done" /\ core[t] = "running") => draft[t] = "open"

\* When iva-core has no turn running and every handler returned, nothing claims the chat and
\* no draft stream is open.
NothingLeftRunning ==
  (Settled /\ \A t \in Turns : core[t] \in {"none", "ended"})
    => (rec = Idle /\ \A t \in Turns : draft[t] # "open")

\* The chat record does not turn idle while the final reply of a turn is still being sent.
ReplyBeforeIdle == ~early

\* A turn that read a helper outcome and delivered its reply marks the outcome delivered by
\* the time its end handler returns (otherwise the next turn tells it again).
HelperMarkedAfterReply ==
  \A t \in Turns :
    (t \in read /\ replied[t] /\ h["end"][t] = "done") => delivered[t]

\* The end handler of a turn clears only its own claim.
EndClearsOwnTurnOnly == ~foreign

\* An outcome is marked delivered only after the reply that told it went out.
MarkOnlyAfterReply == \A t \in Turns : delivered[t] => replied[t]

\* The next turn is not told to retell an outcome the previous turn's reply already told
\* (finding D1 as the owner sees it; returned in T2382).
OutcomeNotRetold == \A t \in offered : ~replied[t - 1]
=============================================================================
