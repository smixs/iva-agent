# CompactNow

TLC reached 12 states and 12 steps. The chart draws 11 states and 8 arrows.
The view hides 3 steps, so the chart does not draw them.

## SingleCompactionPerSession breaks
The shortest path has 1 step:
0. iva-core сейчас / Сергей шлёт /compact, фоновая свёртка ещё идёт
1. ядро сворачивает сразу, фоновую не видит (limit-compaction 5, I-20): iva-core сейчас / Две свёртки одной сессии идут разом

## Rules that hold
TypeOK, EveryOlderMessageSummarized, PriorCheckpointWhole, NoDeadlock
