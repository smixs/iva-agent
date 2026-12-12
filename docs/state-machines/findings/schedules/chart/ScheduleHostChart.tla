---- MODULE ScheduleHostChart ----
EXTENDS ScheduleHost
\* Конец ограниченной модели — не тупик.
Done == ~ENABLED Next /\ UNCHANGED vars
ChartNext == Next \/ Done
ChartSpec == Init /\ [][ChartNext]_vars
====
