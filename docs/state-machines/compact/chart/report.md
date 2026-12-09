# CompactNow

TLC reached 14 states and 16 steps. The chart draws 13 states and 10 arrows.
The view hides 5 steps, so the chart does not draw them.

## SingleCompactionPerSession breaks
The shortest path has 1 step:
0. iva-core сейчас / Сергей шлёт /compact, фоновая свёртка ещё идёт
1. ядро сворачивает сразу, фоновую не видит (limit-compaction 5): iva-core сейчас / Две свёртки одной сессии идут разом

## PriorCheckpointWhole breaks
The shortest path has 2 steps:
0. iva-core сейчас / Сергей шлёт /compact
1. ядро сворачивает сразу: iva-core сейчас / Пересказчик читает старую историю
2. прошлый пересказ длиннее 4 000 знаков (limit-compaction 3): iva-core сейчас / В чате «было → стало», а середина прошлого пересказа пропала

## EveryOlderMessageSummarized breaks
The shortest path has 2 steps:
0. iva-core сейчас / Сергей шлёт /compact
1. ядро сворачивает сразу: iva-core сейчас / Пересказчик читает старую историю
2. история длиннее 180 000 знаков (limit-compaction 1): iva-core сейчас / В чате «было → стало», а новейшая часть старой истории пропала

## Rules that hold
TypeOK, NoDeadlock
