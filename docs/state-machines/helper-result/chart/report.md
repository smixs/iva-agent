# HelperResult

TLC reached 20 states and 23 steps. The chart draws 14 states and 15 arrows.
The view hides 1 steps, so the chart does not draw them.

## BoundaryEndsEveryTurn breaks
The shortest path has 2 steps:
0. iva-core сейчас / Ива поручила работу помощнику
1. тик помощника берёт строку: iva-core сейчас / Помощник работает в своей сессии
2. бросок до начала хода (session-turn F11): iva-core сейчас / Ход помощника завис без конца

## LimitTurnEndsWithText breaks
The shortest path has 2 steps:
0. iva-core сейчас / Ива поручила работу помощнику
1. тик помощника берёт строку: iva-core сейчас / Помощник работает в своей сессии
2. упёрся в предел шагов (limit 4): iva-core сейчас / Помощник закончил, итог пустой

## HelperMarkedAfterReply breaks
The shortest path has 4 steps:
0. iva-core сейчас / Ива поручила работу помощнику
1. тик помощника берёт строку: iva-core сейчас / Помощник работает в своей сессии
2. помощник пишет итог: iva-core сейчас / Итог помощника записан
3. Bridge видит конец помощника: iva-core сейчас / Bridge будит Иву «помощник закончил»
4. Ива рассказала, конец хода снял чтение раньше ответа (delivery F1): iva-core сейчас / Итог рассказан, но не отмечен

## Rules that hold
TypeOK, NoDeadlock
