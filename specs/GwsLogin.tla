----------------------------- MODULE GwsLogin -----------------------------
EXTENDS FiniteSets, Naturals
CONSTANTS Durable, RequireConfirm
VARIABLES live, marker, menu, phase, client, cached, unconfirmed
vars == <<live, marker, menu, phase, client, cached, unconfirmed>>

\* One Bridge handles menu events in order. Two distinct detached logins suffice
\* to witness a lost session or a late exit clearing the successor's marker.
Ids == {1, 2}
Init == /\ live = {} /\ marker = 0 /\ menu = 0
        /\ phase = "idle" /\ client = "original" /\ cached = TRUE /\ unconfirmed = FALSE

Connect(i) ==
  /\ i \notin live /\ client # "none"
  /\ live' = (live \ {IF Durable THEN marker ELSE menu}) \cup {i}
  /\ marker' = i /\ menu' = i /\ phase' = "idle"
  /\ UNCHANGED <<client, cached, unconfirmed>>

Forget ==
  /\ menu' = 0 /\ phase' = "idle"
  /\ UNCHANGED <<live, marker, client, cached, unconfirmed>>

Exit(i) ==
  /\ live' = live \ {i}
  /\ marker' = IF marker = i THEN 0 ELSE marker
  /\ UNCHANGED <<menu, phase, client, cached, unconfirmed>>

Prompt(p) ==
  /\ client # "none" /\ phase' = p
  /\ UNCHANGED <<live, marker, menu, client, cached, unconfirmed>>

\* Cancel/restart forgets the prompt. Bad JSON leaves the upload pending.
ConfirmReplace ==
  /\ phase = "replace" /\ phase' = "upload"
  /\ UNCHANGED <<live, marker, menu, client, cached, unconfirmed>>

Commit(p) ==
  /\ client # "none" /\ (phase = p \/ ~RequireConfirm)
  /\ unconfirmed' = (phase # p)
  /\ live' = live \ {marker} /\ marker' = 0 /\ menu' = 0
  /\ phase' = "idle" /\ cached' = FALSE
  /\ client' = IF p = "upload" THEN "replacement" ELSE "none"

Progress == \/ \E i \in Ids : Connect(i) \/ Exit(i)
            \/ Forget \/ Prompt("replace") \/ Prompt("disconnect")
            \/ ConfirmReplace \/ Commit("upload") \/ Commit("disconnect")
Spec == Init /\ [][Progress]_vars
SingleLogin == Cardinality(live) <= 1
ConfirmedChange == ~unconfirmed
NoOldToken == client = "original" \/ ~cached
=============================================================================
