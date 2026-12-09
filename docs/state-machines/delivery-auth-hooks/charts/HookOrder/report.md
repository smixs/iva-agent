# HookOrder

TLC reached 79 states and 91 steps. The chart draws 23 states and 26 arrows.
The chart does not draw 65 steps that stay in one chart state.

## PerHookOrder breaks
The shortest path has 4 steps:
0. 0 событий, последнее ничего
1. ход начался: 1 событий, последнее turn.started
2. хуки продолжают обход: 1 событий, последнее turn.started
3. шаг модели с текстом: 3 событий, последнее message.completed
4. хуки продолжают обход: 3 событий, последнее message.completed, Trace получил событие не по порядку

## Rules that hold
NoDeadlock
