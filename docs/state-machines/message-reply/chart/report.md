# MessageReply

TLC reached 18 states and 26 steps. The chart draws 16 states and 18 arrows.
The chart does not draw 3 steps that stay in one chart state.
The view hides 4 steps, so the chart does not draw them.

## LiveTurnClaimed breaks
The shortest path has 1 step:
0. iva-core сейчас / Сообщение ждёт, Ива ещё отвечает на прошлое
1. «жду следующего» прошлого хода сняло заявку нового (delivery F2): iva-core сейчас / Ход идёт, а чат считается свободным

## NoLoss breaks
The shortest path has 1 step:
0. iva-core сейчас / Сообщение ждёт, Ива ещё отвечает на прошлое
1. процесс перезапустился (inbox F1): iva-core сейчас / Сообщение пропало, ответа не будет

## LimitTurnEndsWithText breaks
The shortest path has 2 steps:
0. iva-core сейчас / Сообщение ждёт, Ива ещё отвечает на прошлое
1. прошлый ход кончился, новый занял чат: iva-core сейчас / Чат занят, Ива печатает и зовёт инструменты
2. упёрлась в предел шагов (limit 4): iva-core сейчас / Ход кончился без ответа

## ReplyBeforeIdle breaks
The shortest path has 3 steps:
0. iva-core сейчас / Сообщение ждёт, Ива ещё отвечает на прошлое
1. прошлый ход кончился, новый занял чат: iva-core сейчас / Чат занят, Ива печатает и зовёт инструменты
2. модель написала ответ: iva-core сейчас / Ответ написан и уходит в Telegram
3. ход кончился раньше ответа (delivery F4): iva-core сейчас / Чат свободен, а ответ ещё в пути

## Rules that hold
TypeOK, NoDeadlock
