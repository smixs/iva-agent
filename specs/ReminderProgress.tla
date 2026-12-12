---- MODULE ReminderProgress ----
\* Resume contract of a multi-source reminder turn. Durable cursor[s] is the only
\* progress that survives interruption; working[s] is unsaved and returns to it.
\* A source failure marks that source's gap and leaves every other cursor alone.
\* Effect attempts are keyed: the correct algorithm performs a key once; the
\* repeat-effect mutant performs it again after the key was recorded.
EXTENDS Naturals

CONSTANTS Sources, Target, Mutant
VARIABLES phase, current, cursor, working, failed, gap, effects, lostGap, touchedOther
vars == <<phase, current, cursor, working, failed, gap, effects, lostGap, touchedOther>>

Init ==
  /\ phase = "idle"
  /\ current = "none"
  /\ cursor = [s \in Sources |-> 0]
  /\ working = [s \in Sources |-> 0]
  /\ failed = [s \in Sources |-> FALSE]
  /\ gap = [s \in Sources |-> FALSE]
  /\ effects = [s \in Sources |-> 0]
  /\ lostGap = FALSE
  /\ touchedOther = FALSE

StartTurn(s) ==
  /\ phase \in {"idle", "interrupted", "done"}
  /\ s \in Sources
  /\ phase' = "checking"
  /\ current' = s
  /\ working' = [working EXCEPT ![s] = cursor[s]]
  /\ lostGap' =
       IF Mutant = "lose-gap" /\ \E x \in Sources: gap[x] /\ cursor[x] < Target
         THEN TRUE ELSE lostGap
  /\ gap' = IF Mutant = "lose-gap" THEN [x \in Sources |-> FALSE] ELSE gap
  /\ UNCHANGED <<cursor, failed, effects, touchedOther>>

CheckStep ==
  /\ phase = "checking"
  /\ working[current] < Target
  /\ working' = [working EXCEPT ![current] = working[current] + 1]
  /\ phase' = "saving"
  /\ UNCHANGED <<current, cursor, failed, gap, effects, lostGap, touchedOther>>

SaveStep ==
  /\ phase = "saving"
  /\ cursor' = [cursor EXCEPT ![current] = working[current]]
  /\ failed' = [failed EXCEPT ![current] = IF working[current] = Target THEN FALSE ELSE failed[current]]
  /\ gap' = [gap EXCEPT ![current] = IF working[current] = Target THEN FALSE ELSE gap[current]]
  /\ phase' = "checking"
  /\ UNCHANGED <<current, working, effects, lostGap, touchedOther>>

FailSource ==
  LET other == CHOOSE s \in Sources: s # current IN
  /\ phase \in {"checking", "saving"}
  /\ working[current] < Target
  /\ failed' = [failed EXCEPT ![current] = TRUE]
  /\ gap' = [gap EXCEPT ![current] = TRUE]
  /\ working' = [working EXCEPT ![current] = cursor[current]]
  /\ cursor' =
       IF Mutant = "reset-other"
         THEN [cursor EXCEPT ![other] = 0]
         ELSE cursor
  /\ touchedOther' =
       IF Mutant = "reset-other" /\ cursor[other] > 0
         THEN TRUE ELSE touchedOther
  /\ phase' = "interrupted"
  /\ UNCHANGED <<current, effects, lostGap>>

Interrupt ==
  /\ phase \in {"checking", "saving"}
  /\ phase' = "interrupted"
  /\ working' = [working EXCEPT ![current] = cursor[current]]
  /\ UNCHANGED <<current, cursor, failed, gap, effects, lostGap, touchedOther>>

PerformEffect ==
  /\ phase = "checking"
  /\ cursor[current] = Target
  /\ (IF Mutant = "repeat-effect" THEN effects[current] < 2 ELSE effects[current] = 0)
  /\ effects' = [effects EXCEPT ![current] = effects[current] + 1]
  /\ UNCHANGED <<phase, current, cursor, working, failed, gap, lostGap, touchedOther>>

FinishTurn ==
  /\ phase = "checking"
  /\ \A s \in Sources: cursor[s] = Target /\ effects[s] = 1
  /\ phase' = "done"
  /\ current' = "none"
  /\ UNCHANGED <<cursor, working, failed, gap, effects, lostGap, touchedOther>>

Next ==
  \/ \E s \in Sources: StartTurn(s)
  \/ CheckStep
  \/ SaveStep
  \/ FailSource
  \/ Interrupt
  \/ PerformEffect
  \/ FinishTurn

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ phase \in {"idle", "checking", "saving", "interrupted", "done"}
  /\ current \in Sources \cup {"none"}
  /\ \A s \in Sources:
       /\ cursor[s] \in 0..Target
       /\ working[s] \in 0..Target
       /\ failed[s] \in BOOLEAN
       /\ gap[s] \in BOOLEAN
       /\ effects[s] \in 0..2
  /\ lostGap \in BOOLEAN
  /\ touchedOther \in BOOLEAN

NoRepeatedEffect == \A s \in Sources: effects[s] <= 1
GapsNotLost == ~lostGap
FailureDoesNotTouchOthers == ~touchedOther
GapMeansIncomplete == \A s \in Sources: gap[s] => cursor[s] < Target
====
