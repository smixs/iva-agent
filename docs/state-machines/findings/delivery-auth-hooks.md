# Доставка в канал Telegram, auth, хуки и гранты брокера: находки R280-B

Задача T2342 (R280-B DELIVERY-AUTH-HOOKS). Вход — опись `docs/state-machines/ENGINE.md`, входы 5
(`eve/channels`, строка «порядок и ожидание обработчиков»), 7 (`eve/channels/auth`), 8
(`eve/channels/telegram`), 11 (`eve/hooks`), 20 (`eve/core/tool-broker`) и разделы P2 «Гранты
брокера» и «Состояние канала в сессии».

Код: Ива и iva-core на `75548b70` (`packages/iva-core/src` тот же, что на `c3835f97`); eve —
`eve/packages/eve` на `951deb0c`. Модели — `specs/ChannelDelivery.tla`, `specs/HookOrder.tla`,
`specs/BrokerGrant.tla`; скилл проверки — `specs/skills/iva-verify-delivery-auth-hooks/SKILL.md`.

Проверить всё одной командой: `sh specs/delivery-auth-hooks-check.sh` (TLC и Java; на mini
`JAVA_HOME=/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home`). Воспроизвести на коде:
скрипты `docs/state-machines/delivery-auth-hooks/replay-*.mjs` (нужен `node_modules`); выход 1 —
находка есть на коде.

## Главное

Обработчики канала Telegram в Иве написаны под eve: eve ждал обработчик события, писал событие
в поток, ждал хуки и только потом шёл к следующему событию
(`eve/packages/eve/src/execution/workflow-steps.ts:395-407`, `:411-430`). iva-core пишет событие
и зовёт обработчик канала и хуки через `void`, без ожидания
(`packages/iva-core/src/server.ts:497-503`). Обработчики соседних событий идут наперегонки, и
Ива это чувствует сильнее всего в двух местах: итог помощника не помечается доставленным (F1) и
конец одного хода снимает заявку следующего (F2).

| №   | Оценка | Находка                                                                                                                            | Правило и конфиг                                                                          | Воспроизведение на коде                               |
| --- | ------ | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| F1  | 8      | Итог помощника, о котором Ива рассказала, не помечается доставленным: Ива пересказывает его каждый ход, строка помощника не уходит | `HelperMarkedAfterReply`, `ChannelDelivery-helper-mark.cfg`                               | `replay-helper-mark.mjs` — да                         |
| F2  | 6      | «Жду следующего» прошлого хода снимает заявку и черновик следующего хода: новый ход идёт при «свободном» чате                      | `LiveTurnClaimed`, `DraftOfLiveTurn`; `ChannelDelivery-live-claim.cfg`, `-live-draft.cfg` | `replay-next-turn-claim.mjs` — да                     |
| F3  | 5      | Начало хода публикуется после его конца: чат «занят» мёртвым ходом до 30 минут                                                     | `NothingLeftRunning`, `ChannelDelivery-left-running.cfg`                                  | `replay-left-running.mjs` — да                        |
| F4  | 4      | Чат освобождается раньше, чем ушёл итоговый ответ                                                                                  | `ReplyBeforeIdle`, `ChannelDelivery-reply-before-idle.cfg`                                | порядок виден в `replay-helper-mark.mjs` (строки 3–5) |
| F5  | 5      | Ход ACP дольше 30 минут теряет инструменты брокера (401)                                                                           | `LiveCallServed`, `BrokerGrant-live-ttl.cfg`                                              | `replay-broker-grant.mjs` — да                        |
| F6  | 3      | Список дел `todo` живёт один ход                                                                                                   | `TodoKept`, `BrokerGrant-todo.cfg`                                                        | `replay-broker-grant.mjs` — да                        |
| F7  | 2      | Хук Trace получает события хода не в том порядке                                                                                   | `PerHookOrder`, `HookOrder.cfg`                                                           | `replay-hook-order.mjs` — да                          |
| F8  | 2      | Подсказки инструментов в черновике пропадают после первого шага с текстом                                                          | без модели, контрпример ниже                                                              | чтение кода                                           |

Оценка: 10 — владелец теряет данные или Ива действует без спроса; 7–9 — видимая ошибка в
каждом обычном ходе; 4–6 — видимая ошибка при обычном, но не каждом стечении; 1–3 — служебные
данные или редкий случай без вреда владельцу.

## Пути TLC, прочитанные `/statechart`

Отчёты и схемы — `docs/state-machines/delivery-auth-hooks/charts/<конфиг>/` (`report.md`,
`chart.mmd`), подписи — `*.view.mjs` рядом. Повторить: скилл `/statechart` на
`specs/<Модель>.tla` с конфигом находки и видом из этой папки. Каждый путь — кратчайший.

| Правило                  | Путь словами                                                                                                                                                                                                                                                                                                   | Находка                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `HelperMarkedAfterReply` | ядро начинает ход 1 → ход 1 читает итог помощника → пишет итоговый ответ → ход 1 кончается, ядро шлёт конец хода и «жду следующего» (конец хода удаляет запись чтения, ответ ещё не ушёл) → ответ хода 1 дошёл до Telegram → конец хода 1 закрывает черновик → конец хода 1 не трогает чат; итог не помечен    | F1                           |
| `LiveTurnClaimed`        | ядро начинает ход 1 → ход 1 кончается («начало хода 1» ещё ждёт снятия старого статуса) → ядро начинает ход 2 → начало хода 2 занимает чат → запоздавшее начало хода 1 занимает чат поверх хода 2                                                                                                              | F3 (причина), F2 (следствие) |
| `DraftOfLiveTurn`        | ядро начинает ход 1 → начало хода 1 занимает чат и открывает черновик → ход 1 кончается → ядро начинает ход 2 → начало хода 2 открывает черновик → «жду следующего» хода 1 закрывает черновик хода 2                                                                                                           | F2                           |
| `NothingLeftRunning`     | ядро начинает ход 1 → ход 1 кончается → конец хода 1 закрывает свой черновик → запоздавшее начало хода 1 занимает чат и открывает черновик → конец хода 1 освобождает чат; черновик мёртвого хода открыт («печатает»). Второй вариант того же правила — запись остаётся «занята» — в `replay-left-running.mjs` | F3                           |
| `ReplyBeforeIdle`        | ядро начинает ход 1 → ход 1 пишет итоговый ответ → начало хода 1 занимает чат → ход 1 кончается → «жду следующего» хода 1 освобождает чат, а ответ ещё отправляется                                                                                                                                            | F4                           |
| `LiveCallServed`         | начинается ход 1 → ходу 1 выдан грант на 30 минут → проходит время → проходит время → ACP-агент хода 1 зовёт инструмент, брокер отвечает 401, ход идёт                                                                                                                                                         | F5                           |
| `TodoKept`               | начинается ход 1 → грант → ход 1 добавляет пункт в список дел → ход 1 кончается → начинается ход 2 → ходу 2 выдан грант с пустым списком                                                                                                                                                                       | F6                           |
| `PerHookOrder`           | ход начался → хуки продолжают обход → шаг модели с текстом (step.completed и message.completed в одном синхронном куске) → хуки продолжают обход: Trace получил step.completed после message.completed                                                                                                         | F7                           |

На конфиге eve (`ChannelDelivery-eve.cfg`, 121 состояние) TLC держит все семь правил; схема
`charts/ChannelDelivery-eve/chart.mmd` показывает, как eve ведёт два хода по одному событию.
Каждый путь повторён на коде скриптом `replay-*.mjs`, кроме `ReplyBeforeIdle`: его порядок виден в
выводе F1 (строки 3–5).

## F1. Итог помощника не помечается доставленным — 8

**Обещание eve.** Обработчик `message.completed` заканчивается до того, как начнётся обработчик
`turn.completed` (`workflow-steps.ts:395-407`): ответ уже ушёл через Outbox и
`noteHelperReply` (`agent/channels/telegram.ts:879-902`) отметил его, когда `finishHelperOutcomes`
(`agent/channels/telegram.ts:699-702`) решает, пометить ли итог помощника доставленным
(`agent/lib/helper-outcome.ts:25-36`). Так написан и тест Ивы
(`scripts/helper-w4-outcome.test.ts`: «both mark only after a delivered reply and turn completion»).

**Что в iva-core.** `message.completed` ход шлёт в конце шага (`packages/iva-core/src/tool-loop.ts:466-477`),
дальше без ожидания ввода-вывода цикл выходит (`tool-loop.ts:481-540`) и сервер шлёт
`turn.completed` и `session.waiting` (`server.ts:583-612`). Обработчик `turn.completed` вызывается
сразу и первым же синхронным шагом зовёт `finishHelperOutcomes`: запись чтения ещё без
`reply`, она удаляется, пометки нет. Обработчик `message.completed` в это время ждёт закрытия
черновика и Outbox; его `noteHelperReply` находит пустое место.

**Контрпример словами кода** (путь TLC и `replay-helper-mark.mjs`): ход вызывает
`readHelperOutcome` (запись `reply: false`) → модель пишет итог, `emit("message.completed")`,
обработчик закрывает черновик и ждёт → `emit("turn.completed")`, `finishHelperOutcomes` удаляет
запись без пометки → `emit("session.waiting")` → Outbox отправил ответ, `noteHelperReply` записи
не находит. Итог: `deliveredAt = null`, следующий ход получает в инструкции
`agent/instructions/41-helper-outcomes.ts` строку «прочитай helper outcome и расскажи».

**Что видит владелец.** После каждого итога помощника Ива снова и снова рассказывает тот же
итог. Строка не уходит: `sweepHelpers` убирает только закрытые и доставленные
(`agent/lib/helper-store.ts:487-505`), и недоставленные копятся в лимите строк помощников.

**Воспроизвести.** `node docs/state-machines/delivery-auth-hooks/replay-helper-mark.mjs` — настоящий
сервер iva-core и настоящие `helper-store.ts`/`helper-outcome.ts`; вывод на `75548b70`:

```text
1. message.completed: handler starts, closes the draft
2. turn.completed: handler starts, finishHelperOutcomes
3. session.waiting
4. message.completed: Outbox sends the reply
5. message.completed: reply delivered, noteHelperReply
helper h-9fe930 deliveredAt = null
next turn's instruction (agent/instructions/41-helper-outcomes.ts): h-9fe930, 1970-01-01T00:00:02.000Z: прочитай helper outcome и расскажи.
F1 reproduced: the reply went out, the outcome stays undelivered and is offered again next turn
```

Модель: `sh specs/channel-delivery-check.sh` → `OK ChannelDelivery-helper-mark: HelperMarkedAfterReply`.

## F2. Конец прошлого хода снимает заявку следующего — 6

**Обещание eve.** Следующий ход начинается после того, как обработчик `session.waiting`
прошлого хода вернулся: `turn.started` нового хода eve шлёт не раньше. Обработчик
`session.waiting` снимает статус чата по `sessionId` без `turnId` и закрывает все черновики
сессии (`agent/channels/telegram.ts:737-742` → `agent/lib/telegram-draft.ts:804-831`): при eve под
ним нет чужого хода.

**Что в iva-core.** Очередь сессии запускает следующий ход сразу после `finally` прошлого
(`server.ts:664-694`), а обработчик `session.waiting` прошлого хода ещё ждёт закрытия черновика
(`telegram-draft.ts:628-649`, до 10 с). Новый `turn.started` занимает запись чата и открывает
черновик (`agent/channels/telegram.ts:668-688`), потом цикл `closeTelegramDraftTurn` старого
обработчика доходит до нового черновика (обход `Map` видит добавленные ключи,
`telegram-draft.ts:771-784`) и закрывает его, а CAS `{ sessionId }` (`telegram-draft.ts:820-831`)
ставит `idle` поверх заявки нового хода.

**Контрпример словами кода** (`replay-next-turn-claim.mjs`, вывод на `75548b70`):

```text
1. turn.started of turn_0 published; chat record: running turn_0
2. model of turn 1 answers; chat record: running turn_0
3. turn.completed of turn_0 finished; chat record: idle -
4. turn.started of turn_1 published; chat record: running turn_1
5. session.waiting of turn_0 finished; chat record: idle -
6. model of turn 2 answers; chat record: idle -
```

**Когда бывает.** Второе сообщение встало в очередь iva-core во время хода: ответ на сообщение
бота идёт мимо очереди Bridge (`agent/lib/telegram-turn-start.ts:305-309`); при настройке
«Перебивать» (`turnPolicy: "steer"`) и на прямом webhook — каждое сообщение во время хода.

**Что видит владелец.** Новый ход идёт, а запись чата «свободна»: Bridge не копит следующие
сообщения (каждое — свой ход), «печатает» и черновик нового хода закрыты, статус долгого хода
не появится, `/stop` видит пустой чат.

## F3. Начало хода публикуется после его конца — 5

**Обещание eve.** Обработчик `turn.started` (снять старое сообщение-статус, занять чат,
открыть черновик) заканчивается раньше любого другого события хода.

**Что в iva-core.** Обработчик `turn.started` сперва ждёт `retireProgressMessage`
(`agent/channels/telegram.ts:663-666`): удаление сообщения-статуса, оставленного прошлым ходом,
до 3 с (`STATUS_RETIRE_TIMEOUT_MS`, `telegram.ts:250`). Если ход за это время кончился (короткий
ответ, отмена, сбой модели), его `turn.completed` и `session.waiting` уже отработали по пустой
записи, а потом `publishTelegramTurnStarted` ставит `running` закончившегося хода и
`telegramDraftTurn` открывает ему черновик.

**Контрпример словами кода** (`replay-left-running.mjs`, вывод на `75548b70`):

```text
1. model of turn 1 answers; chat record: none -
2. turn.completed of turn_0 finished; chat record: none -
3. session.waiting of turn_0 finished; chat record: none -
4. turn.started of turn_0 published; chat record: running turn_0
5. all handlers returned, no turn runs; chat record: running turn_0
```

**Что видит владелец.** Ива ответила, но чат «занят»: Bridge копит его сообщения, пока запись
не протухнет (`RUN_STALE_MS`, 30 минут, `agent/lib/run-status.ts:446-448`) или её не заберёт
новое сообщение; черновик мёртвого хода держит «печатает». Нужен прошлый статус, не снятый
своим ходом, — поэтому не каждый ход.

## F4. Чат свободен раньше, чем ушёл ответ — 4

**Обещание eve.** Пока обработчик `message.completed` отправляет итоговый ответ, запись чата
занята ходом: `turn.completed` и `session.waiting` начнутся после.

**Что в iva-core.** `session.waiting` снимает статус (`telegram-draft.ts:820-831`), пока Outbox
ещё шлёт ответ (строки 3–5 в выводе F1).

**Что видит владелец.** Bridge отдаёт следующее сообщение и начинается новый ход до того, как
ответ на прошлое дошёл; при паузе Outbox (429) ответы могут прийти не по порядку. Замер
`telegram_turn_latency` (`agent/lib/telegram-turn-start.ts:487-523`) требует `running` в записи и
пропадает либо ложится в запись следующего хода.

## F5. Ход ACP дольше 30 минут теряет инструменты — 5

**Обещание eve.** Инструменты исполнялись внутри шага хода; у вызова не было своего срока, он
жил, пока жив ход.

**Что в iva-core.** Грант хода живёт 30 минут (`packages/iva-core/src/tool-broker.ts:252`).
`verifyGrant` удаляет протухший грант и маршрут брокера отвечает 401
(`tool-broker.ts:266-281`, `server.ts:958-964`), хотя ход жив. Путь AI SDK идёт мимо проверки
(`tool-loop.ts:197-199`): у не-ACP моделей срока нет.

**Контрпример словами кода** (`replay-broker-grant.mjs`): `issueGrant` для `turn_0` → ход идёт
31 минуту → `verifyGrant(token)` даёт `null` → ACP-агент получает 401 на каждый
`/iva/v1/broker/tools/call`.

**Что видит владелец.** Долгий ход на модели ACP (помощник с долгой работой) посреди дела
перестаёт видеть инструменты Ивы: память, задачи, отправку файлов.

## F6. Список дел живёт один ход — 3

**Обещание eve.** `todo` — состояние сессии, переживает ходы и свёртку
(`eve/packages/eve/src/execution/tools/todo.ts:18-60`); описание инструмента в iva-core обещает
то же: «session checklist surviving compaction» (`tool-broker.ts:69`).

**Что в iva-core.** Список лежит в гранте хода (`tool-broker.ts:45`, `:251`, `:453-477`).

**Контрпример** (`replay-broker-grant.mjs`): `todo add` в `turn_1` → `turn_2`, `todo list` → пусто.

**Что видит владелец.** План многоходовой работы модель теряет на границе хода.

## F7. Trace получает события не в том порядке — 2

**Обещание eve.** Хуки зовутся по одному событию, с ожиданием (`workflow-steps.ts:430`).

**Что в iva-core.** `dispatchHooks` идёт по хукам в порядке файлов и после каждого вызова ждёт
(`server.ts:359-371`); `step.completed` и `message.completed` уходят в одном синхронном куске
(`tool-loop.ts:454-477`). `model-auth.ts` стоит раньше `trace.ts` и ловит `step.completed`,
поэтому `trace` получает `step.completed` на микрозадачу позже, чем `message.completed`. То же у
`turn.failed` и `session.failed` (`server.ts:634-654`).

**Контрпример** (`replay-hook-order.mjs`): `trace hook received: turn.started, step.started,
message.appended, message.completed, step.completed, turn.completed, session.waiting`.

**Что видит владелец.** Ничего; строки Trace одного хода лежат не в порядке событий.

## F8. Подсказки инструментов пропадают из черновика — 2

Без модели TLA+: в ядре это не машина, а постоянное значение. `actions.requested` iva-core шлёт
со `stepIndex: 0` (`tool-broker.ts:365-371`), а `message.appended` — с настоящим номером шага
(`tool-loop.ts:378-383`). Черновик Ивы двигает свой номер шага вперёд и отбрасывает действия
прошлого шага (`agent/lib/telegram-draft.ts:538-540`, `requested(step < #step) → return`).
Контрпример: шаг 1 пишет текст «Сейчас проверю…» (`append(1, …)`, `#step = 1`) → вызов
`memory_search` → `requested(0, …)` отброшен → в черновике нет «ищу в памяти…». В eve у
`actions.requested` был настоящий `stepIndex`.

## Покрытие обещаний описи

| Вход   | Обещание eve                                                                                               | Итог                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5      | Обработчик канала ждут, события по одному                                                                  | проверено: `ChannelDelivery` (F1–F4)                                                                                                                                                                                                                                                                                                                                                                    |
| 5      | Ошибка обработчика логируется и глотается                                                                  | держит, вне модели: `server.ts:409-411` ловит и пишет в журнал, как `eve/packages/eve/src/channel/adapter.ts:250-272`; состояния нет                                                                                                                                                                                                                                                                    |
| 5      | Состояние канала сохраняется после обработчика                                                             | держит, вне модели: `server.ts:408` сохраняет сессию после обработчика. `channel.state` меняют только помощники вопросов (`agent/lib/telegram-question.ts:208-219`, `:290`, `:412`), их зовут обработчики `input.*` и `turn.*` через `flushSettledTelegramQuestions`; без `input.requested` (iva-core его не шлёт, T2339) им нечего менять, и гонки записи нет                                          |
| 5      | Склейка, `steer`, политика по умолчанию, `reject`                                                          | вне охвата этой задачи: входящая очередь — INBOX (T2338), Bridge — `QueueDrain.tla`                                                                                                                                                                                                                                                                                                                     |
| 5      | `respond()`                                                                                                | вне охвата: вопросы посреди хода — INPUT-QUESTION (T2339)                                                                                                                                                                                                                                                                                                                                               |
| 5      | `clear()`                                                                                                  | вне охвата: нет состояния (ответ без действия), Ива не вызывает                                                                                                                                                                                                                                                                                                                                         |
| 5      | Отмена из `/stop`, сброс посреди хода                                                                      | вне охвата: жизнь сессии и хода — SESSION-TURN (T2337); отзыв гранта при отмене — `BrokerGrant`                                                                                                                                                                                                                                                                                                         |
| 7      | `extractBearerToken`, обход стратегий, `UnauthenticatedError`, `localDev`, `placeholderAuth`, `vercelOidc` | вне охвата: нет состояния. `packages/iva-core/src/auth.ts:1-80` — чистые функции одного запроса: ни модульных переменных, ни записи между запросами; `routeAuth` (:61-80) — проход по списку. Отличия «изменено» из описи (голый 401 без JSON, `localDev` требует loopback в `Host`) — разница вывода одного вызова, не порядка; их держат тесты `agent/lib/eve-auth.test.ts` (`npm run test:security`) |
| 8      | Webhook, секрет, разбор апдейта                                                                            | держит, вне модели: нет состояния (`packages/iva-core/src/telegram.ts:887-904`)                                                                                                                                                                                                                                                                                                                         |
| 8      | Якорь беседы в группах                                                                                     | держит (`telegram.ts:771-780`); карта токенов — `sessions.ts`, задача SESSION-TURN (T2337), сторона Ивы — `GroupAndAssignments.tla`                                                                                                                                                                                                                                                                     |
| 8      | Отбрасывание сообщений ботов                                                                               | вне модели: фильтр без состояния, держит фильтр Ивы `agent/lib/telegram-inbound.ts:251`                                                                                                                                                                                                                                                                                                                 |
| 8      | Reply на бота, кнопки HITL, `input.requested`/`input.resolved`                                             | вне охвата: INPUT-QUESTION (T2339); сторона Ивы — `ButtonTap.tla`, `TelegramProgress.tla`                                                                                                                                                                                                                                                                                                               |
| 8      | Авторизация связей `authorization.*`                                                                       | вне охвата: событий нет, состояния нет; связи — вход 9                                                                                                                                                                                                                                                                                                                                                  |
| 8      | Вложения `fetchFile`, `receive()`                                                                          | вне охвата: Ива не использует (`uploadPolicy: "disabled"`, `agent/channels/telegram.ts:596`); отправка файлов — `SendFileFallback.tla`                                                                                                                                                                                                                                                                  |
| 8      | Сообщение о ходе и черновик под порядком событий                                                           | проверено: `ChannelDelivery` (заявка и черновик, F2, F3); само сообщение-статус — `ProgressMessage.tla`, `TelegramProgress.tla` при доставке по одному; стоп черновика — `DraftStop.tla`                                                                                                                                                                                                                |
| 11     | Хуки по типу и `*`                                                                                         | держит, вне модели: `server.ts:361-368`                                                                                                                                                                                                                                                                                                                                                                 |
| 11     | Ожидание и порядок хуков                                                                                   | проверено: `HookOrder` (F7)                                                                                                                                                                                                                                                                                                                                                                             |
| 11     | `meta` события                                                                                             | вне охвата: Ива `meta` не читает, состояния нет                                                                                                                                                                                                                                                                                                                                                         |
| 11     | `subagent.event`                                                                                           | вне охвата: событие не шлётся, субагентов нет                                                                                                                                                                                                                                                                                                                                                           |
| 20, P2 | Грант на ход: выдача, отзыв при отмене и в конце, срок 30 минут, `abort`                                   | проверено: `BrokerGrant` (`NoToolAfterEnd`, `TokenDiesWithTurn` держат; F5)                                                                                                                                                                                                                                                                                                                             |
| 3, P2  | `todo` сессии                                                                                              | проверено: `BrokerGrant` (F6)                                                                                                                                                                                                                                                                                                                                                                           |
| 3      | `stepIndex` у `actions.requested`                                                                          | находка F8 без модели (постоянное значение, не машина)                                                                                                                                                                                                                                                                                                                                                  |
| P2     | Состояние канала в сессии                                                                                  | см. строку входа 5 о сохранении: держит                                                                                                                                                                                                                                                                                                                                                                 |

## Что модели не покрывают

Другие писатели записи чата (Bridge, жнец, ограда сброса — `ChatRecord.tla`, `ResetEpoch.tla`),
само сообщение-статус (`ProgressMessage.tla`, `TelegramProgress.tla`), сбои Outbox (ответ не
ушёл — `noteHelperReply` не зовётся), промежуточные `message.completed` с
`finishReason: "tool-calls"`, больше двух ходов, сброс сессии. Время в `BrokerGrant` — тики,
30 минут — `TTL` тиков. В `HookOrder` — один ход и до двух шагов модели.
