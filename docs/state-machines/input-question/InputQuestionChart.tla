---- MODULE InputQuestionChart ----
\* Обёртка specs/InputQuestion.tla для картинки скиллом statechart: конец пути (шагов больше
\* нет) — шаг Done, чтобы законный конец не читался как тупик. Правила и шаги — из модели.
EXTENDS InputQuestion
Done == ~ENABLED Next /\ UNCHANGED vars
ChartNext == Next \/ Done
ChartSpec == Init /\ [][ChartNext]_vars
====
