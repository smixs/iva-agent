---- MODULE PluginSkillNotice ----
\* Two skills-only adds can finish in either order after releasing the update lock.
\* PluginMode covers processes, not these installs. The first-use risk banner is
\* shared, but each invocation must report its own result before it returns.
EXTENDS Naturals
CONSTANT Notify
VARIABLES route, phase, receipt
vars == <<route, phase, receipt>>
Plugins == 1..2

Init ==
  /\ route \in [Plugins -> {"tty", "tap", "unattended"}]
  /\ phase = [p \in Plugins |-> "new"]
  /\ receipt = [p \in Plugins |-> "none"]

\* plugin-cli-install.ts:add, after a successful write of plugins.json.
Install(p) ==
  /\ phase[p] = "new"
  /\ phase' = [phase EXCEPT ![p] = IF Notify /\ route[p] = "unattended"
                                  THEN "pending" ELSE "done"]
  /\ UNCHANGED <<route, receipt>>

\* A send failure (including missing Telegram settings) leaves a CLI warning,
\* not a failed installation. Existing tap receipts are outside this model.
Report(p) ==
  /\ phase[p] = "pending"
  /\ \E result \in {"owner", "warning"} : receipt' = [receipt EXCEPT ![p] = result]
  /\ phase' = [phase EXCEPT ![p] = "done"]
  /\ UNCHANGED route

Next == \E p \in Plugins : Install(p) \/ Report(p)
Spec == Init /\ [][Next]_vars

NoSilentAdd == \A p \in Plugins :
  (receipt[p] # "none") <=> (phase[p] = "done" /\ route[p] = "unattended")
====
