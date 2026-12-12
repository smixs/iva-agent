# HelperResult

TLC reached 14 states and 17 steps. The chart draws 12 states and 11 arrows.
The view hides 3 steps, so the chart does not draw them.

## BoundaryEndsEveryTurn breaks
The shortest path has 2 steps:
0. iva-core сейчас / Ива поручила работу помощнику
1. тик помощника берёт строку: iva-core сейчас / Помощник работает в своей сессии
2. бросок до начала хода (session-turn F11, I-05): iva-core сейчас / Ход помощника завис без конца

## Rules that hold
TypeOK, HelperMarkedAfterReply, LimitTurnEndsWithText, NoDeadlock
