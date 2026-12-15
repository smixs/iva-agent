---- MODULE ReminderParts ----
EXTENDS Naturals, Sequences
\* Within one ReminderLifecycle delivery: fire.ts passes each reply part to the
\* Outbox, then returns one result. Transport retries are internal to each call.
CONSTANT Split
VARIABLES attempts, accepted, fact
vars == <<attempts, accepted, fact>>

Parts == <<"intro", "buttons", "end">>
Messages == IF Split THEN Parts ELSE <<"intro<!-- iva:next -->buttons<!-- iva:next -->end">>
Init == /\ attempts = <<>> /\ accepted = 0 /\ fact = "pending"

Send == /\ Len(attempts) < Len(Messages)
        /\ attempts' = Append(attempts, Messages[Len(attempts) + 1])
        /\ accepted' \in {accepted, accepted + 1}
        /\ UNCHANGED fact
Finish == /\ Len(attempts) = Len(Messages) /\ fact = "pending"
          /\ fact' = IF accepted = Len(attempts) THEN "delivered" ELSE "failed"
          /\ UNCHANGED <<attempts, accepted>>
Next == Send \/ Finish \/ (fact # "pending" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

OrderedParts == attempts = SubSeq(Parts, 1, Len(attempts))
OneResult == fact # "pending" =>
    /\ attempts = Parts
    /\ (fact = "delivered") = (accepted = Len(Parts))
====
