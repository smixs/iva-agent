# Ива спрашивает с кнопками, Сергей жмёт или пишет ответ, работа продолжается

![Вопрос с кнопками, нажатие и набранный ответ, продолжение хода: eve и iva-core сейчас](question-buttons/chart/chart.svg)

После возврата вопроса с кнопками в R299-A / T2572 (коммит `08e55e4c`, merge `7e83a0e4`, решение владельца W1180) оба способа спросить работают в `iva-core` без красных находок:

1. **Вопрос посреди хода (HITL).** Модель вызывает `ask_question`, ход паркуется с durable-записью `session.pendingInputs`, Ива снимает черновик и шлёт вопрос с кнопками. Нажатие кнопки `eve:<n>`, reply на вопрос или обычный набранный текст в чат закрывают открытый вопрос через `respond()` / `acceptInputResponses()`, снимают кнопки по `input.resolved` и продолжают **тот же ход** с ответом как `tool-result` того же вызова. Находки [I-15](ISSUES.md#i-15-закрыто-в-t2572-08e55e4c-ива-не-может-спросить-с-кнопками-ask_question-выкинут--5)…[I-18](ISSUES.md#i-18-закрыто-в-t2572-08e55e4c-нажатие-в-чате-без-сессии-заводит-пустую-сессию--2) и [input-question F1–F4](findings/input-question.md) закрыты; подробная модель — [InputQuestion.tla](../../specs/InputQuestion.tla).
2. **Кнопки в ответе (rich-replies).** Ход кончается вопросом с кнопками (`callback_data`), Bridge отвечает на нажатие и превращает его в обычное сообщение, запускается новый ход ([ButtonTap.tla](../../specs/ButtonTap.tla)).

Открытой по подсистеме остаётся только оценка 1 — [I-19](ISSUES.md#оценка-1-не-задето-или-мёртвый-хвост): HTTP `POST /eve/v1/session/:id` по-прежнему читает только `message`/`turnPolicy` и не разбирает `inputResponses` (`packages/iva-core/src/server.ts:1658-1676`), но HTTP-клиенты Ивы его не шлют.

Модель — [QuestionButtons.tla](question-buttons/QuestionButtons.tla), подписи — [view.ts](question-buttons/view.ts), отчёт TLC — [report.md](question-buttons/chart/report.md). Пересборка картинки: `sh docs/state-machines/build-chart.sh question-buttons --write`.

## Состояния на коде `origin/beta` (`7e83a0e4`)

| Состояние на схеме | Что происходит | Ссылки на код `beta` |
| --- | --- | --- |
| Ход идёт, Ива думает (`thinking`) | Сессия запускает ход и цикл шагов модели | `packages/iva-core/src/server.ts:848-888`, `packages/iva-core/src/tool-loop.ts:510-535` |
| Иве нужен выбор Сергея (`needChoice`) | Модель получает `ask_question` в списке инструментов и инструкцию выбора способа спросить | `packages/iva-core/src/tool-broker.ts:426-448`, `packages/iva-core/src/tool-loop.ts:661-662`, `agent/skills/rich-replies/SKILL.md:118-130` |
| Вопрос с кнопками в чате, ход ждёт ответа (`parked`) | Открытый вопрос durable-сохранён в `session.pendingInputs`; черновик закрыт, вопрос с кнопками в чате, сопоставления `hitlCallbacks`/`pendingFreeformReplies` и `run-status` записаны | `packages/iva-core/src/sessions.ts:58`, `packages/iva-core/src/server.ts:611-641`, `agent/channels/telegram.ts:616-634`, `agent/lib/telegram-question.ts:312-341`, `packages/iva-core/src/telegram.ts:592-634`, `agent/hooks/trace.ts:221-239`, `agent/lib/run-status.ts:591-630` |
| Тот же ход продолжается с ответом (`resumed`) | Ответ закрыл `pendingInputs`, кнопки сняты по `input.resolved`, `tool-call` + `tool-result` того же вызова добавлены в историю, поставлен ход-продолжение | `packages/iva-core/src/server.ts:584-595`, `packages/iva-core/src/server.ts:695-727`, `agent/channels/telegram.ts:635-655`, `agent/lib/telegram-question.ts:378-392` |
| Ход кончился вопросом с кнопками (`waitingTap`) | Модель завершила ход ответом с `callback_data`-кнопками | `agent/skills/rich-replies/SKILL.md:118-130`, `packages/iva-core/src/server.ts:1099-1117` |
| Кнопка отмечена, нажатие едет сообщением (`tapped`) | Bridge погасил спиннер, отметил кнопку и превратил колбэк в сообщение | `scripts/poller/control.ts:967-1008` |
| Новый ход идёт с выбором Сергея (`newTurn`) | Превращённое нажатие пришло как обычное сообщение в `send()` | `scripts/poller/deliver.ts:73-75`, `packages/iva-core/src/server.ts:1504-1521` |
| Итог в чате (`done`) | Итоговый текст ушёл, ход закрыт, батч продолжения снят с `pendingInputs` | `packages/iva-core/src/tool-loop.ts:845-857`, `packages/iva-core/src/server.ts:597-609`, `packages/iva-core/src/server.ts:886`, `packages/iva-core/src/server.ts:1099-1117` |

## Переходы на коде `origin/beta` (`7e83a0e4`)

| Переход (`QuestionButtons.tla`) | Подпись на схеме | Ссылки на код `beta` |
| --- | --- | --- |
| `SolveAlone` (`thinking` → `done`) | Ива справляется сама | `packages/iva-core/src/tool-loop.ts:845-865`, `packages/iva-core/src/server.ts:1099-1117` |
| `NeedChoice` (`thinking` → `needChoice`) | нужен выбор Сергея | `packages/iva-core/src/tool-broker.ts:426-448`, `packages/iva-core/src/tool-loop.ts:661-662` |
| `AskMidTurn` (`needChoice` → `parked`) | Ива задаёт вопрос, ход паркуется | `packages/iva-core/src/tool-loop.ts:428-438`, `packages/iva-core/src/tool-loop.ts:475-508`, `packages/iva-core/src/tool-loop.ts:860-864`, `packages/iva-core/src/tool-broker.ts:632-657`, `packages/iva-core/src/server.ts:611-641`, `packages/iva-core/src/server.ts:976-1011`, `packages/iva-core/src/server.ts:1024-1047`, `packages/iva-core/src/server.ts:1077-1081` |
| `TapMidTurn` (`parked` → `resumed`) | Сергей жмёт кнопку (`eve:<n>`), ответ доходит до хода | `scripts/poller/control.ts:795-796`, `scripts/poller/control.ts:805-807`, `scripts/poller/deliver.ts:73-75`, `packages/iva-core/src/telegram.ts:1000-1009`, `packages/iva-core/src/telegram.ts:660-687`, `packages/iva-core/src/server.ts:729-816`, `packages/iva-core/src/server.ts:1522-1536` |
| `TypeMidTurn` (`parked` → `resumed`) | Сергей отвечает reply или пишет в чат, ответ доходит до хода | `agent/lib/telegram-acceptance.ts:683-756`, `packages/iva-core/src/telegram.ts:955-973`, `packages/iva-core/src/server.ts:836-846`, `packages/iva-core/src/server.ts:1242-1250`, `packages/iva-core/src/server.ts:742-816`, `packages/iva-core/src/server.ts:1483-1491` |
| `FinishResumed` (`resumed` → `done`) | Ива пишет итог с ответом | `packages/iva-core/src/server.ts:584-609`, `packages/iva-core/src/server.ts:695-727`, `packages/iva-core/src/server.ts:883-887`, `packages/iva-core/src/server.ts:1099-1117` |
| `AskWithButtons` (`needChoice` → `waitingTap`) | Ива пишет вопрос с кнопками в ответе | `agent/skills/rich-replies/SKILL.md:118-130`, `packages/iva-core/src/server.ts:1099-1117` |
| `TapButton` (`waitingTap` → `tapped`) | Сергей жмёт, Bridge ставит отметку | `scripts/poller/control.ts:967-1008` |
| `TapBecomesMessage` (`tapped` → `newTurn`) | нажатие становится сообщением | `scripts/poller/deliver.ts:73-75`, `packages/iva-core/src/server.ts:1504-1521` |
| `FinishNewTurn` (`newTurn` → `done`) | Ива пишет итог с выбором | `packages/iva-core/src/server.ts:1099-1117` |
