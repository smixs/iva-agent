# QuestionButtons

TLC reached 17 states and 21 steps. The chart draws 17 states and 17 arrows.
The view hides 4 steps, so the chart does not draw them.

## AnswerNotLost breaks
The shortest path has 1 step:
0. iva-core сейчас / В чате вопрос с кнопками со времён eve
1. Сергей жмёт, ядро отвечает «принято» и выбрасывает (input-question F2, I-16): iva-core сейчас / Нажатие принято и пропало, ход стоит

## NoGuessWhenAsking breaks
The shortest path has 2 steps:
0. iva-core сейчас / Ход идёт, Ива думает
1. нужен выбор Сергея: iva-core сейчас / Иве нужен выбор Сергея
2. инструмента вопроса нет (input-question F1, I-15): iva-core сейчас / Итог без вопроса, Ива решила сама

## Rules that hold
TypeOK, NoDeadlock
