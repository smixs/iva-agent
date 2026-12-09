---- MODULE ReminderSilence ----
EXTENDS Naturals
CONSTANTS IgnoreTool, DropAnswer
VARIABLES now, lastEvent, pending, until, stopped, cause, answer, kept
vars == <<now, lastEvent, pending, until, stopped, cause, answer, kept>>
\* readTurnStream: two parallel callIds; silence=2, tool timeout=4, grace=2.
\* Tool effects and session reset are in TurnLifecycle; this refines its Expire guard.
Init == /\ now = 0 /\ lastEvent = 0 /\ pending = {}
        /\ until = [id \in {1,2} |-> 0] /\ stopped = FALSE /\ cause = ""
        /\ answer = FALSE /\ kept = FALSE
Request(id) == /\ ~stopped /\ id \notin pending /\ now = 0
               /\ pending' = pending \cup {id} /\ until' = [until EXCEPT ![id] = now+6]
               /\ lastEvent' = now /\ UNCHANGED <<now, stopped, cause, answer, kept>>
Result(id) == /\ ~stopped /\ id \in pending
              /\ pending' = pending \ {id} /\ lastEvent' = now
              /\ UNCHANGED <<now, until, stopped, cause, answer, kept>>
Tick == /\ ~stopped /\ now < 8 /\ now' = now+1
        /\ UNCHANGED <<lastEvent, pending, until, stopped, cause, answer, kept>>
Expire == /\ ~stopped /\ now >= lastEvent+2
          /\ (IgnoreTool \/ \A id \in pending: now >= until[id])
          /\ stopped' = TRUE /\ cause' = "silence"
          /\ kept' = (answer /\ ~DropAnswer)
          /\ UNCHANGED <<now, lastEvent, pending, until, answer>>
Deadline == /\ ~stopped /\ now >= 3 /\ stopped' = TRUE /\ cause' = "deadline"
            /\ kept' = (answer /\ ~DropAnswer)
            /\ UNCHANGED <<now, lastEvent, pending, until, answer>>
WriteAnswer == /\ ~stopped /\ ~answer /\ answer' = TRUE /\ lastEvent' = now
               /\ UNCHANGED <<now, pending, until, stopped, cause, kept>>
Next == (\E id \in {1,2}: Request(id) \/ Result(id)) \/ Tick \/ Expire \/ Deadline \/ WriteAnswer
Spec == Init /\ [][Next]_vars
ToolWait == stopped /\ cause = "silence" => \A id \in pending: now >= until[id]
IdleBound == now >= lastEvent+2 /\ pending = {} /\ ~stopped => ENABLED Expire
ToolBound == now >= 6 /\ now >= lastEvent+2 /\ ~stopped => ENABLED Expire
DeadlineWins == now >= 3 /\ ~stopped => ENABLED Deadline
\* Написанный ответ не выбрасывается ни сторожом тишины, ни сроком.
AnswerKept == stopped /\ answer => kept
====
