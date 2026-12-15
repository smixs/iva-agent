---- MODULE BrainBackup ----
\* scripts/memory/brain.ts: main has finished local care (see BrainOversize).
\* ensureRemote is already a remote effect: gh repo create includes --push.
CONSTANT HonorSwitch
VARIABLES off, phase, warned
vars == <<off, phase, warned>>

Init == /\ off \in BOOLEAN
        /\ phase = "localDone"
        /\ warned = FALSE

Next ==
  /\ UNCHANGED off
  /\ CASE phase = "localDone" ->
            IF HonorSwitch /\ off
            THEN /\ warned' = TRUE /\ phase' = "skipped"
            ELSE /\ UNCHANGED warned /\ phase' = "ensureRemote"
       [] phase = "ensureRemote" ->
            /\ UNCHANGED warned /\ phase' \in {"missing", "push"}
       [] OTHER -> UNCHANGED <<phase, warned>>

Spec == Init /\ [][Next]_vars
NoRemoteWhenOff == off => (phase = "localDone" \/ (phase = "skipped" /\ warned))
DefaultStillBacksUp == ~off => (phase # "skipped" /\ ~warned)
====
