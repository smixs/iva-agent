------------------------------ MODULE HookOrder ------------------------------
\* The order in which Iva's hooks (agent/hooks/*.ts) receive the events of a turn.
\*
\* Mode = "core": iva-core `emit` calls `void dispatchHooks(event, ctx)`
\*   (packages/iva-core/src/server.ts:497-499). dispatchHooks walks the hooks in file order
\*   (listCodeFiles sorts, server.ts:100-106, :202-206) and for each the keys event.type then
\*   "*" (server.ts:359-371); every call is followed by `await`, so the rest of the walk is a
\*   microtask. Two events emitted in one synchronous run interleave their walks:
\*   step.completed + message.completed (tool-loop.ts:454-477), turn.completed +
\*   session.waiting (server.ts:597-612), turn.failed + session.failed (server.ts:634-654).
\* Mode = "eve": hooks run after the channel handler and the stream write, awaited, one event
\*   at a time (eve/packages/eve/src/execution/workflow-steps.ts:419-430).
\*
\* Iva's hooks are synchronous functions: model-auth (step.completed, turn.failed;
\* agent/hooks/model-auth.ts:5-28), trace ("*"; agent/hooks/trace.ts:528-556), transcript
\* (message.completed; agent/hooks/transcript.ts:13-17), usage (step.completed,
\* subagent.event; agent/hooks/usage.ts:127-170). A call does its work when called.
\*
\* Microtasks run FIFO, and a new event is emitted only after they drained (the tool loop
\* awaits the model or Telegram in between). One turn, at most MaxSteps model steps.

EXTENDS Naturals, Sequences

CONSTANTS Mode, MaxSteps
ASSUME Mode \in {"core", "eve"}

Hooks == <<"model-auth", "trace", "transcript", "usage">>
HookNames == {"model-auth", "trace", "transcript", "usage"}
Handles(hk) ==
  CASE hk = "model-auth" -> {"step.completed", "turn.failed"}
    [] hk = "trace" -> {"*"}
    [] hk = "transcript" -> {"message.completed"}
    [] hk = "usage" -> {"step.completed", "subagent.event"}
NPos == 2 * Len(Hooks)
HookAt(p) == Hooks[(p \div 2) + 1]
KeyAt(e, p) == IF p % 2 = 0 THEN e ELSE "*"
Calls(e, p) == KeyAt(e, p) \in Handles(HookAt(p))
NextCall(e, p) ==
  IF \E q \in p..(NPos - 1) : Calls(e, q)
  THEN CHOOSE q \in p..(NPos - 1) : Calls(e, q) /\ \A r \in p..(q - 1) : ~Calls(e, r)
  ELSE NPos

VARIABLES
  s,      \* [ev: emitted event types in order, mq: microtask queue of <<event no, position>>,
          \*  last: per hook the number of the newest event it received, bad: a hook received
          \*  an event older than one it already had]
  pc,     \* "start" | "step" | "over"
  pend,   \* eve only: the second event of a pair, emitted at the next tick
  steps

vars == <<s, pc, pend, steps>>

\* Continue the walk of event n from position p up to and including the next call.
Run(st, n, p) ==
  LET q == NextCall(st.ev[n], p) IN
  IF q = NPos THEN st
  ELSE [st EXCEPT !.last[HookAt(q)] = n,
                  !.bad = st.bad \/ n < st.last[HookAt(q)],
                  !.mq = Append(st.mq, <<n, q + 1>>)]

Emit(st, e) == Run([st EXCEPT !.ev = Append(st.ev, e)], Len(st.ev) + 1, 0)

\* Two events in one synchronous run (core) or one per tick with the second pending (eve).
EmitPair(a, b) ==
  IF Mode = "core"
  THEN /\ s' = Emit(Emit(s, a), b) /\ pend' = <<>>
  ELSE /\ s' = Emit(s, a) /\ pend' = <<b>>

Init ==
  /\ s = [ev |-> <<>>, mq |-> <<>>, last |-> [hk \in HookNames |-> 0], bad |-> FALSE]
  /\ pc = "start"
  /\ pend = <<>>
  /\ steps = 0

Tick == s.mq = <<>> /\ pend = <<>>

TurnStarted ==
  /\ Tick /\ pc = "start"
  /\ s' = Emit(s, "turn.started")
  /\ pc' = "step"
  /\ UNCHANGED <<pend, steps>>

\* A model step: step.completed, then message.completed when the step had text.
StepWithText ==
  /\ Tick /\ pc = "step" /\ steps < MaxSteps
  /\ EmitPair("step.completed", "message.completed")
  /\ steps' = steps + 1
  /\ UNCHANGED pc

StepSilent ==
  /\ Tick /\ pc = "step" /\ steps < MaxSteps
  /\ s' = Emit(s, "step.completed")
  /\ steps' = steps + 1
  /\ UNCHANGED <<pc, pend>>

TurnCompleted ==
  /\ Tick /\ pc = "step" /\ steps > 0
  /\ EmitPair("turn.completed", "session.waiting")
  /\ pc' = "over"
  /\ UNCHANGED steps

TurnFailed ==
  /\ Tick /\ pc = "step"
  /\ EmitPair("turn.failed", "session.failed")
  /\ pc' = "over"
  /\ UNCHANGED steps

EmitPending ==
  /\ s.mq = <<>> /\ pend # <<>>
  /\ s' = Emit(s, Head(pend))
  /\ pend' = <<>>
  /\ UNCHANGED <<pc, steps>>

Microtask ==
  /\ s.mq # <<>>
  /\ LET c == Head(s.mq) IN s' = Run([s EXCEPT !.mq = Tail(s.mq)], c[1], c[2])
  /\ UNCHANGED <<pc, pend, steps>>

\* The turn is over and the hooks drained: the run is over.
Done == pc = "over" /\ s.mq = <<>> /\ pend = <<>> /\ UNCHANGED vars

Next ==
  \/ Done
  \/ TurnStarted \/ StepWithText \/ StepSilent \/ TurnCompleted \/ TurnFailed
  \/ EmitPending \/ Microtask

Spec == Init /\ [][Next]_vars

\* Each hook receives the events of a turn in the order they were emitted.
PerHookOrder == ~s.bad
=============================================================================
