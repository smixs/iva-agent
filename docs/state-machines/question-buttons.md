# Ива спрашивает с кнопками, Сергей жмёт, работа продолжается

![Вопрос с кнопками, нажатие и продолжение: eve и iva-core сейчас](question-buttons/chart/chart.svg)

Кнопки в ответе работают и сейчас: нажатие приходит сообщением, идёт новый ход ([ButtonTap.tla](../../specs/ButtonTap.tla)). Вопроса посреди хода (HITL), как в eve, в iva-core по-прежнему нет — обе находки открыты в `ISSUES.md`:
Ива решает сама ([I-15](ISSUES.md#i-15-ива-не-может-спросить-с-кнопками-ask_question-выкинут--5), [input-question F1](findings/input-question.md#f1-ива-не-может-спросить-владельца-ask_question-выкинут--оценка-510)),
а нажатие под старым вопросом ядро подтверждает и выбрасывает ([I-16](ISSUES.md#i-16-respond-подтверждает-и-выбрасывает-ответ--4-8-при-возврате-hitl), [F2](findings/input-question.md#f2-respond-подтверждает-и-выбрасывает-ответ--оценка-410-сейчас-810-при-возврате-hitl)).
Модель — [QuestionButtons.tla](question-buttons/QuestionButtons.tla), подписи — [view.ts](question-buttons/view.ts), пути до поломок — [report.md](question-buttons/chart/report.md).
