---------------------------- MODULE PluginMenu ----------------------------
\* One installed plugin, callbacks on the current /menu message.
CONSTANT IgnorePage
VARIABLES page, selected, waiting, verb
vars == <<page, selected, waiting, verb>>

Init == /\ page = 0 /\ selected = FALSE /\ waiting = FALSE /\ verb = "o"
Open == /\ ~selected /\ verb' = "p"
        /\ page' = 1 /\ selected' = TRUE /\ waiting' = FALSE
Edit == /\ selected /\ verb' = "f"
        /\ waiting' = TRUE /\ UNCHANGED <<page, selected>>

\* The router resets page on open, but not on refresh. Rendering the list
\* clears the selection; the old renderer picked the card by name alone.
Navigate(v) ==
    LET target == IF v = "o" THEN 0 ELSE page
        card == selected /\ (IgnorePage \/ target = 1)
    IN /\ verb' = v /\ waiting' = FALSE
       /\ selected' = card /\ page' = IF card THEN 1 ELSE 0

Next == Open \/ Edit \/ Navigate("o") \/ (selected /\ Navigate("rf"))
Spec == Init /\ [][Next]_vars

BackToList == verb = "o" => ~selected /\ ~waiting
RefreshKeepsCard == verb = "rf" => selected /\ ~waiting
=============================================================================
