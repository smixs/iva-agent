------------------------- MODULE PresenceMessage -------------------------
\* The owner-visible presence message of a Telegram turn (agent/lib/telegram-presence.ts):
\* accepted -> working -> done | stopped. The first visible message is «Принял.»;
\* it is edited in place with the current step and elapsed time, then closed in place.
\* The final answer is another message in `done`; in `stopped` there is no final answer.
\*
\* A follow-up can arrive while the first turn is active. It enters `queued`: the
\* user-visible acknowledgement is part of that atomic transition, and the turn itself
\* starts only after the earlier turn releases the single live presence message.
\* rec = [pair, claimed, id], as in ProgressMessage.tla: pair is the live turn,
\* claimed is progressClaimed, id is progressMessageId. A closed message is not deleted:
\* its id leaves the record after the close edit is answered, and the message enters
\* closedMsgs. This is the intentional difference from the legacy long-turn status.
EXTENDS Naturals, FiniteSets
CONSTANTS Mutant, MaxFaults, MaxSteps, MaxMsgId
VARIABLES rec, msgs, closedMsgs, nextId, phase, ops, posts, steps, finalSent,
          faults, late, badClear, stopFinal, editClosed, overId, leaked
vars == <<rec, msgs, closedMsgs, nextId, phase, ops, posts, steps, finalSent,
          faults, late, badClear, stopFinal, editClosed, overId, leaked>>

Turns == 1..2
Active(t) == phase[t] \in {"accepted", "working"}
EarlierStarted(t) == \E p \in 1..(t - 1) : phase[p] # "none"
ClosedPhase(t) == phase[t] \in {"done", "stopped"}
Inflight(t) == \E o \in ops : o.t = t /\ o.k \in {"post", "edit"} /\ o.st = "pend"
CloseInflight(t) == \E o \in ops : o.t = t /\ o.k = "close" /\ o.st = "pend"
PostFrame(t) == \E o \in ops : o.t = t /\ o.k = "post"
CloseFrame(t) == \E o \in ops : o.t = t /\ o.k = "close"
NewOp(k, t, id) == [k |-> k, t |-> t, id |-> id, st |-> "pend", res |-> "", rid |-> 0]

Init ==
  /\ rec = [pair |-> 0, claimed |-> FALSE, id |-> 0]
  /\ msgs = {} /\ closedMsgs = {} /\ nextId = 1
  /\ phase = [t \in Turns |-> "none"]
  /\ ops = {} /\ posts = [t \in Turns |-> 0] /\ steps = [t \in Turns |-> 0]
  /\ finalSent = [t \in Turns |-> FALSE]
  /\ faults = 0 /\ late = FALSE /\ badClear = FALSE /\ stopFinal = FALSE
  /\ editClosed = FALSE /\ overId = FALSE /\ leaked = FALSE

Followup(t) ==
  /\ t > 1
  /\ phase[t] = "none"
  /\ \E p \in 1..(t - 1) : Active(p)
  /\ posts[t] = 0
  \* The queued state includes the immediate user-visible acknowledgement: the
  \* bridge answers the follow-up before the earlier turn finishes.
  /\ phase' = [phase EXCEPT ![t] = "queued"]
  /\ UNCHANGED <<rec, msgs, closedMsgs, nextId, ops, posts, steps, finalSent,
                 faults, late, badClear, stopFinal, editClosed, overId, leaked>>

StartQueued(t) ==
  /\ phase[t] = "queued"
  /\ rec.pair = 0 /\ ~rec.claimed
  /\ posts[t] = 0
  /\ overId' = (overId \/ rec.id # 0)
  /\ rec' = [pair |-> t, claimed |-> TRUE, id |-> rec.id]
  /\ ops' = ops \cup {NewOp("post", t, 0)}
  /\ posts' = [posts EXCEPT ![t] = 1]
  /\ phase' = [phase EXCEPT ![t] = "accepted"]
  /\ UNCHANGED <<msgs, closedMsgs, nextId, steps, finalSent, faults, late,
                 badClear, stopFinal, editClosed, leaked>>

SteerCancel(t) ==
  /\ Mutant = "steer-cancel"
  /\ Active(t)
  /\ \E u \in Turns : u > t /\ phase[u] = "none"
  /\ phase' = [phase EXCEPT ![t] = "steerCancelled"]
  /\ UNCHANGED <<rec, msgs, closedMsgs, nextId, ops, posts, steps, finalSent,
                 faults, late, badClear, stopFinal, editClosed, overId, leaked>>

Accept(t) ==
  /\ phase[t] = "none"
  /\ IF t = 1 THEN TRUE ELSE phase[t - 1] = "finished"
  /\ rec.pair = 0 /\ ~rec.claimed
  /\ posts[t] = 0
  /\ overId' = (overId \/ rec.id # 0)
  /\ rec' = [pair |-> t, claimed |-> TRUE, id |-> rec.id]
  /\ ops' = ops \cup {NewOp("post", t, 0)}
  /\ posts' = [posts EXCEPT ![t] = 1]
  /\ phase' = [phase EXCEPT ![t] = "accepted"]
  /\ UNCHANGED <<msgs, closedMsgs, nextId, steps, finalSent, faults, late,
                 badClear, stopFinal, editClosed, leaked>>

Step(t) ==
  /\ (Active(t) \/ (Mutant = "edit-after-close" /\ ClosedPhase(t)))
  /\ steps[t] < MaxSteps /\ ~Inflight(t)
  /\ steps' = [steps EXCEPT ![t] = @ + 1]
  /\ late' = (late \/ ClosedPhase(t))
  /\ phase' = [phase EXCEPT ![t] = IF Active(t) THEN "working" ELSE phase[t]]
  /\ IF rec.pair = t /\ rec.claimed /\ rec.id # 0
     THEN /\ editClosed' = (editClosed \/ rec.id \in closedMsgs)
          /\ ops' = ops \cup {NewOp("edit", t, rec.id)}
     ELSE /\ UNCHANGED <<ops, editClosed>>
  /\ UNCHANGED <<rec, msgs, closedMsgs, nextId, posts, finalSent, faults,
                 badClear, stopFinal, overId, leaked>>

Close(t, outcome) ==
  /\ Active(t) /\ outcome \in {"done", "stopped"} /\ ~Inflight(t) /\ ~PostFrame(t)
  /\ phase' = [phase EXCEPT ![t] = outcome]
  /\ IF rec.pair = t /\ rec.claimed /\ rec.id # 0
     THEN ops' = ops \cup {NewOp("close", t, rec.id)}
     ELSE ops' = ops
  /\ UNCHANGED <<rec, msgs, closedMsgs, nextId, posts, steps, finalSent, faults,
                 late, badClear, stopFinal, editClosed, overId, leaked>>

FinalSend(t) ==
  /\ (phase[t] = "done" \/ (Mutant = "stop-final" /\ phase[t] = "stopped"))
  /\ ~CloseFrame(t) /\ ~finalSent[t]
  /\ finalSent' = [finalSent EXCEPT ![t] = TRUE]
  /\ stopFinal' = (stopFinal \/ phase[t] = "stopped")
  /\ UNCHANGED <<rec, msgs, closedMsgs, nextId, phase, ops, posts, steps, faults,
                 late, badClear, editClosed, overId, leaked>>

Finish(t) ==
  /\ ((phase[t] = "done" /\ finalSent[t]) \/ phase[t] = "stopped")
  /\ ~CloseFrame(t) /\ ~PostFrame(t)
  /\ phase' = [phase EXCEPT ![t] = "finished"]
  /\ rec' = IF rec.pair = t THEN [pair |-> 0, claimed |-> FALSE, id |-> rec.id] ELSE rec
  /\ UNCHANGED <<msgs, closedMsgs, nextId, ops, posts, steps, finalSent, faults,
                 late, badClear, stopFinal, editClosed, overId, leaked>>

TgAccept(o) ==
  /\ o \in ops /\ o.st = "pend"
  /\ \/ /\ o.k = "post" /\ nextId <= MaxMsgId
        /\ \/ /\ ops' = (ops \ {o}) \cup {[o EXCEPT !.st = "done", !.res = "ok", !.rid = nextId]}
              /\ msgs' = msgs \cup {nextId} /\ nextId' = nextId + 1
              /\ UNCHANGED faults
           \/ /\ faults < MaxFaults
              /\ ops' = (ops \ {o}) \cup {[o EXCEPT !.st = "done", !.res = "error"]}
              /\ msgs' = msgs /\ nextId' = nextId /\ faults' = faults + 1
     \/ /\ o.k = "edit"
        /\ \/ /\ o.id \in msgs
              /\ ops' = (ops \ {o}) \cup {[o EXCEPT !.st = "done", !.res = "ok"]}
              /\ UNCHANGED <<msgs, nextId, faults>>
           \/ /\ o.id \in msgs /\ faults < MaxFaults
              /\ \E r \in {"wait", "error"} :
                   ops' = (ops \ {o}) \cup {[o EXCEPT !.st = "done", !.res = r]}
              /\ msgs' = msgs /\ nextId' = nextId /\ faults' = faults + 1
           \/ /\ o.id \notin msgs
              /\ ops' = (ops \ {o}) \cup {[o EXCEPT !.st = "done", !.res = "gone"]}
              /\ UNCHANGED <<msgs, nextId, faults>>
     \/ /\ o.k = "close"
        /\ \/ /\ o.id \in msgs
              /\ ops' = (ops \ {o}) \cup {[o EXCEPT !.st = "done", !.res = "ok"]}
              /\ UNCHANGED <<msgs, nextId, faults>>
           \/ /\ o.id \notin msgs
              /\ ops' = (ops \ {o}) \cup {[o EXCEPT !.st = "done", !.res = "gone"]}
              /\ UNCHANGED <<msgs, nextId, faults>>
           \/ /\ o.id \in msgs /\ faults < MaxFaults
              \* close retries 429/5xx inside one logical close operation
              /\ ops' = ops /\ msgs' = msgs /\ nextId' = nextId /\ faults' = faults + 1
           \/ /\ Mutant = "clear-on-error" /\ o.id \in msgs /\ faults < MaxFaults
              /\ ops' = (ops \ {o}) \cup {[o EXCEPT !.st = "done", !.res = "error"]}
              /\ msgs' = msgs /\ nextId' = nextId /\ faults' = faults + 1
  /\ UNCHANGED <<rec, closedMsgs, phase, posts, steps, finalSent, late, badClear,
                 stopFinal, editClosed, overId, leaked>>

Deliver(o) ==
  /\ o \in ops /\ o.st = "done"
  /\ ops' = ops \ {o}
  /\ rec' =
       CASE o.k = "post" /\ o.res = "ok" /\ o.rid # 0
              /\ rec.pair = o.t /\ rec.claimed /\ rec.id = 0
            -> [rec EXCEPT !.id = o.rid]
         [] o.k = "close" /\ o.res \in {"ok", "gone"} /\ rec.id = o.id
            -> [rec EXCEPT !.id = 0, !.claimed = FALSE]
         [] o.k = "close" /\ o.res = "error" /\ rec.id = o.id /\ Mutant = "clear-on-error"
            -> [rec EXCEPT !.id = 0, !.claimed = FALSE]
         [] OTHER -> rec
  /\ closedMsgs' =
       IF o.k = "close" /\ o.res = "ok" THEN closedMsgs \cup {o.id} ELSE closedMsgs
  /\ leaked' = (leaked \/ (o.k = "post" /\ o.res = "ok" /\ o.rid # 0
                  /\ ~(rec.pair = o.t /\ rec.claimed /\ rec.id = 0)))
  /\ badClear' = (badClear \/ (o.k = "close" /\ o.res = "error" /\ rec.id = o.id))
  /\ UNCHANGED <<msgs, nextId, phase, posts, steps, finalSent, faults, late,
                 stopFinal, editClosed, overId>>

UserDeletes ==
  /\ \E m \in msgs \ closedMsgs : msgs' = msgs \ {m}
  /\ UNCHANGED <<rec, closedMsgs, nextId, phase, ops, posts, steps, finalSent,
                 faults, late, badClear, stopFinal, editClosed, overId, leaked>>

Next ==
  \/ \E t \in Turns : Accept(t) \/ Followup(t) \/ StartQueued(t) \/ Step(t)
                       \/ FinalSend(t) \/ Finish(t) \/ SteerCancel(t)
                       \/ (\E outcome \in {"done", "stopped"} : Close(t, outcome))
  \/ \E o \in ops : TgAccept(o) \/ Deliver(o)
  \/ UserDeletes

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ rec.pair \in 0..2 /\ rec.claimed \in BOOLEAN /\ rec.id \in 0..MaxMsgId
  /\ msgs \subseteq 1..MaxMsgId /\ closedMsgs \subseteq 1..MaxMsgId
  /\ \A t \in Turns : phase[t] \in {"none", "queued", "accepted", "working", "done", "stopped",
                 "finished", "steerCancelled"}

Once == \A t \in Turns : posts[t] <= 1
QueuedFollowupBehindWork ==
  \A t \in Turns : phase[t] = "queued" => EarlierStarted(t)
NoSteerCancel == \A t \in Turns : phase[t] # "steerCancelled"
NoPostOverId == ~overId
NoStatusAfterFinal == ~late
NoEditAfterClose == ~editClosed
StopSilencesFinal == ~stopFinal
ClearOnlyByAnswer == ~badClear
NoOrphan ==
  \A m \in msgs :
    \/ m = rec.id
    \/ m \in closedMsgs
    \/ \E o \in ops : o.k = "post" /\ o.rid = m
=============================================================================
