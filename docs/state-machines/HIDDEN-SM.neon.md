# Неявные машины состояний и обещания `eve` (`951deb0c`) против `iva-core` (`1769793c`)

Независимая слепая опись (задание R285 / T2376, аналог T2336).

- **Исходный `eve` (ссылки `eve/...`):** коммит `951deb0c`
- **Ива и `packages/iva-core` (ссылки `agent/...`, `scripts/...`, `packages/iva-core/...`):** коммит базы задачи `1769793ca539aca62943648e691b6f9368a19e60` (`1769793c`)
- **Охват входов `eve` в Иве:** все 22 точки импорта `from "eve..."` по `agent/`, `scripts/`, `bin/`, `services/` + прямой импорт `packages/iva-core/src/sessions.ts` и CLI `packages/iva-core/bin/eve.js`.
- **Существующие модели TLA+ (`specs/*.tla`):** указаны ссылками рядом с соответствующими машинами без дублирования спецификаций.

## Сводка

| Раздел                                                            |  Всего | держит | изменено | выкинуто |
| ----------------------------------------------------------------- | -----: | -----: | -------: | -------: |
| **P1: Неявные машины и обещания `eve` (`951deb0c`) → `iva-core`** | **31** |  **4** |   **19** |    **8** |
| **P2: Новые неявные машины `iva-core` (не было в `eve`)**         | **10** |      — |        — |        — |

### Быстрая таблица P1

| ID        | Машина состояний / обещание `eve`                                                                                                                                                    | Вердикт      | Связанные TLA+                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------ | ------------------------------------------------------------------------------------------- |
| **SM-01** | Граница хода и HITL `input.requested` / `input.resolved`, `ask_question`, `session.respond()` (класс **T2334**)                                                                      | **выкинуто** | `specs/InputQuestion.tla`, `specs/SessionTurn.tla`, `specs/TurnLifecycle.tla`               |
| **SM-02** | Граф событий жизненного цикла сессии/хода (`session.started`, `message.received`, `step.started.modelId`, `step.failed`, `session.completed`, `session.waiting` vs `session.failed`) | **изменено** | `specs/TurnLifecycle.tla`, `specs/HelperRun.tla`, `specs/ReminderLifecycle.tla`             |
| **SM-03** | Строгий FIFO-барьер доставки событий (`OrderedStreamEmitter`: канал `await` → поток → хуки `await`)                                                                                  | **изменено** | `specs/HookOrder.tla`, `specs/ChannelDelivery.tla`, `specs/ProgressMessage.tla`             |
| **SM-04** | Кооперативная отмена хода (`session.cancel({ turnId, tasks })`), статусы `accepted \| no_active_turn`, откат и отмена дочерних задач                                                 | **изменено** | `specs/DraftStop.tla`, `specs/HelperRun.tla`                                                |
| **SM-05** | Политика входящего во время хода (`turnPolicy: "queue" \| "steer"`) и очередь/ящик сессии                                                                                            | **изменено** | `specs/SessionInbox.tla`, `specs/QueueDrain.tla`                                            |
| **SM-06** | Сброс сессии (`session.reset`) и изоляция от гонки с выполняющимся/очередным ходом                                                                                                   | **изменено** | `specs/ResetEpoch.tla`                                                                      |
| **SM-07** | Очистка контекста сессии (`session.clear`)                                                                                                                                           | **выкинуто** | —                                                                                           |
| **SM-08** | Абсолютный срок жизни сессии (`limits.sessionTimeoutMs`)                                                                                                                             | **выкинуто** | —                                                                                           |
| **SM-09** | Потолок шагов хода (`maxStepsPerTurn` / `iva_max_steps`) и сигнализация `STEP_LIMIT_REACHED` / `reason: "step-limit"`                                                                | **изменено** | `specs/HelperRun.tla`, `specs/TurnLifecycle.tla`                                            |
| **SM-10** | Накопительные лимиты токенов сессии (`maxInputTokensPerSession`, `iva_max_input_tokens`) и парковка `kind: "session-limit"`                                                          | **выкинуто** | `specs/TurnLimitCompaction.tla`                                                             |
| **SM-11** | Семантическая классификация ошибок модели (`details.errorId`, `attempts`, `answerStarted`, `empty-model-response`, объект `error: { code, message }`)                                | **изменено** | `specs/ModelAuthAlert.tla`                                                                  |
| **SM-12** | Компактация контекста (фоновая между ходами, пре-шаговая, ручной `/compact`, маркер чекпоинта, `compaction.thresholdPercent`)                                                        | **изменено** | `specs/TurnLimitCompaction.tla`, `specs/AcpCompactionRotation.tla`, `specs/ModelWindow.tla` |
| **SM-13** | Передача уровня рассуждений (`agentConfig.reasoning`) и маркеров кэширования промпта (`prompt-cache`)                                                                                | **выкинуто** | —                                                                                           |
| **SM-14** | Семантика сбоя тула в `action.result` (`isError` и `{ code, message }` в JSON-ответе)                                                                                                | **изменено** | —                                                                                           |
| **SM-15** | Динамический выбор модели (`agentConfig.model = defineDynamic`) на `step.started`                                                                                                    | **держит**   | `specs/ModelWindow.tla`                                                                     |
| **SM-16** | Динамические инструкции (`defineDynamic` + `defineInstructions`, `role: "system" \| "user"`, пересчёт на `turn.started` / `step.started`)                                            | **изменено** | —                                                                                           |
| **SM-17** | Динамические скиллы (`agent/skills/custom.ts`), `normalizeSkillPackage` и встроенный `load_skill`                                                                                    | **изменено** | —                                                                                           |
| **SM-18** | Встроенный `todo` как состояние уровня сессии, переживающее компактацию                                                                                                              | **изменено** | —                                                                                           |
| **SM-19** | Песочница (`agent/sandbox.ts`, `justbash()`, `ctx.getSandbox()`)                                                                                                                     | **выкинуто** | —                                                                                           |
| **SM-20** | Расширения и код плагинов (`agent/extensions/*.ts`, `eve extension build`, `defineExtension`)                                                                                        | **выкинуто** | `specs/PluginMode.tla`, `specs/PluginProposal.tla`, `specs/PluginUnitScope.tla`             |
| **SM-21** | MCP-подключения (`defineMcpClientConnection`, `connection_search`, `connection__<server>__<tool>`, SSE-фолбэк, OAuth `authorization.*`)                                              | **изменено** | `specs/UserbotLogin.tla`                                                                    |
| **SM-22** | Субагенты и делегирование (`subagent.event`, `ctx.session.parent`)                                                                                                                   | **выкинуто** | —                                                                                           |
| **SM-23** | Инструмент `web_fetch` (редиректы до 10 хопов и пиннинг DNS против DNS-rebinding SSRF)                                                                                               | **изменено** | —                                                                                           |
| **SM-24** | Состояние канала (`channelState`), изоляция `continuationToken` по имени канала, `adapter.deliver`, `channel.metadata` и `attachments`                                               | **изменено** | `specs/ChannelDelivery.tla`                                                                 |
| **SM-25** | Инварианты `telegramChannel` (фильтрация `from.isBot`, групповой `conversationId`, нарезка >4096 символов)                                                                           | **изменено** | `specs/GroupAndAssignments.tla`, `specs/MultiBotPoll.tla`                                   |
| **SM-26** | HTTP API `/eve/v1/session*` и `eve/client` (курсор `startIndex`, реконнект, `includeTailIndex`, буфер событий, многоходовый `result()`)                                              | **изменено** | `specs/WatchLiveRecovery.tla`, `specs/HelperRun.tla`, `specs/ReminderLifecycle.tla`         |
| **SM-27** | Цепочка авторизации маршрутов (`routeAuth`, `UnauthenticatedError`, `localDev`, `vercelOidc`, `placeholderAuth`)                                                                     | **изменено** | —                                                                                           |
| **SM-28** | Серверный старт-хук `agent/instrumentation.ts` (`defineInstrumentation.setup()` до старта HTTP-слушателя и расписаний)                                                               | **держит**   | `specs/RestartRecovery.tla`                                                                 |
| **SM-29** | Планировщик расписаний (`defineSchedule`, `cron`, `waitUntil`, перекрытие тиков, корректное завершение)                                                                              | **изменено** | `specs/ScheduleHost.tla`, `specs/ScheduleTool.tla`, `specs/DeferredRestart.tla`             |
| **SM-30** | Проверка подписи входящего Telegram-вебхука (`verifyTelegramRequest`, `timingSafeEqual`, `webhookVerifier`)                                                                          | **держит**   | —                                                                                           |
| **SM-31** | Контракт схем тулов (`defineTool`, Standard Schema `~standard`, `toInputSchema`, `toOutputSchema`, `serializeInputSchema`, `isDisabledToolSentinel`)                                 | **держит**   | —                                                                                           |

---

## P1. Неявные машины состояний и обещания `eve` (`951deb0c`) против `iva-core` (`1769793c`)

### SM-01 (класс T2334). Граница хода и HITL-цикл `input.requested` / `input.resolved`, `ask_question`, `session.respond()`

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/harness/tool-loop.ts:2840-2892` (парковка хода: `appendPendingInputBatch`, испускание `input.requested`, и в режиме `"conversation"` немедленное закрытие хода через `emitTurnEpilogue` → `turn.completed` → `session.waiting`, сброс `turnId = ""`)
  - `eve/packages/eve/src/harness/tool-loop.ts:915-940` (разрешение отложенной пачки на следующем шаге и испускание `input.resolved` с координатами исходного хода `{ sequence, stepIndex, turnId }`)
  - `eve/packages/eve/src/harness/emission-state.ts:38-40` (`isHarnessBetweenTurns`: сентинел `turnId === ""` отличает свежую доставку от продолжения)
  - `eve/packages/eve/src/harness/hitl/question-input-requests.ts:24-88` (разрешение вопроса ответом или «dismiss-and-continue» с `outcome: "ignored"` при новом обычном сообщении)
  - `eve/packages/eve/src/channel/channel-address.ts:124-128` (`respond()` бросает ошибку, если целевой сессии нет)
  - `eve/packages/eve/src/tools/framework/ask-question.ts:5-32` (встроенный инструмент `ask_question`)
- **Места Ивы (`1769793c`):**
  - `agent/channels/telegram.ts:616-655` (обработчики `input.requested` и `input.resolved`: закрытие черновика, публикация вопроса с кнопками, снятие знака очереди, обновление превью)
  - `agent/lib/telegram-question.ts:312-388` (`postTelegramQuestion`, `settleTelegramQuestions`, `flushSettledTelegramQuestions`)
  - `agent/hooks/trace.ts:221-239` (`createTelegramPendingInputObserver` отслеживает `input.requested` / `input.resolved` в `run-status`)
  - `agent/lib/telegram-acceptance.ts:683-769` (`respond()` проверяет `hasTelegramPendingInputRequests`, вызывает `active.respond(...)` и перенаправляет ответ в обычный `send()` при отсутствии открытого вопроса или закрытой сессии)
  - `agent/lib/helper-snapshot.ts:23,80` (трактует `input.requested` у помощника как `failed` с причиной «помощник ждал ответа»)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/tool-broker.ts:72-73,283-353,498-510` (`ask_question` не рекламируется в `listTools()`, а ветка `dispatchTool` требует `grant.onAskQuestion`, который `server.ts` никогда не передаёт)
  - `packages/iva-core/src/server.ts:564-573` (`broker.issueGrant` не передаёт `onAskQuestion`)
  - `packages/iva-core/src/server.ts:893,924-933` (`makeSessionApi.respond` и `from(token).respond` — пустые заглушки: возвращают `{ status: "accepted", sessionId }` / `makeSessionApi(...)`, не вызывают `resolveTelegramInputResponses`, не испускают `input.resolved` и не запускают продолжение хода; при отсутствии сессии `from(token).respond` молча создаёт пустую сессию вместо ошибки)
  - `packages/iva-core/src/sessions.ts:19` (статус `"waiting"` объявлен в типе, но нигде не присваивается)
  - `packages/iva-core/src/telegram.ts:660-687,966-973,1000-1009` (`telegramChannel` шлёт `from(token).respond(...)`, но `resolveTelegramInputResponses` в рантайме никем не вызывается)
- **Вердикт:** **выкинуто**.
- **Следствие для Ивы:** Интерактивные вопросы модели с кнопками и свободным ответом не работают, а нажатия на callback-кнопки `eve:...` или ответы реплаем при непустом `pendingInput` получают от заглушки `respond()` фиктивное `{ status: "accepted" }` и тихо пропадают без запуска хода.
- **TLA+:** `specs/InputQuestion.tla`, `specs/SessionTurn.tla`, `specs/TurnLifecycle.tla`.

---

### SM-02. Граф событий жизненного цикла сессии и хода (`session.started`, `message.received`, `step.started.modelId`, `step.failed`, `session.completed`, `session.waiting` vs `session.failed`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/harness/emission.ts:76-107` (`emitTurnPreamble`: однократный `session.started`, затем `turn.started`, затем `message.received` с `sequence`)
  - `eve/packages/eve/src/harness/emission.ts:112-127` (`emitStepStarted` с полем `modelId`)
  - `eve/packages/eve/src/harness/emission.ts:140-198` (`emitFailedStep`: `step.failed` → `turn.failed` → `session.failed` для терминальных ошибок; `emitRecoverableFailedTurn`: `step.failed` → `turn.failed` → `session.waiting` для восстановимых ошибок)
  - `eve/packages/eve/src/harness/emission.ts:214-240` (`emitTurnEpilogue`: `turn.completed` → `session.waiting` в режиме `conversation` или `session.completed` в режиме `task`)
- **Места Ивы (`1769793c`):**
  - `agent/hooks/trace.ts:183-209` (`createTelegramReplayRetirementObserver` измеряет интервал между `turn.started` и `message.received`, ориентируясь на `data.sequence === 0` как базовую линию)
  - `agent/channels/telegram.ts:906-967` (раздельные обработчики `turn.failed` и `session.failed`, причём `session.failed` дополнительно сбрасывает очередь через `dropQueuedStatus`)
  - `agent/lib/helper-snapshot.ts:44-59` (читает `step.failed` в `failureInfo`, `step.started.modelId` как запасную модель, проверяет `session.completed` с `event.data === undefined`)
  - `scripts/lib/reminder-turn.ts:274-306` (читает `step.failed` для `failureInfo`, различает `session.completed`, `session.waiting` и `session.failed`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/server.ts:527-532` (испускает только `turn.started`; `session.started` и `message.received` никогда не испускаются)
  - `packages/iva-core/src/tool-loop.ts:318-322` (`step.started` содержит `providerModelId`, но не `modelId`)
  - `packages/iva-core/src/server.ts:656-678` (при любой не-отменённой ошибке всегда шлёт пару `turn.failed` + `session.failed` без `step.failed` и без разделения на восстановимые ошибки → `session.waiting`, при этом саму сессию в `SessionManager` не закрывает, переводя её в `idle` в `finally` на строке 681)
  - `packages/iva-core/src/tool-loop.ts:544-585` (`emitRecoverableFailedTurn` экспортирован только как тест-хелпер и не вызывается из `server.ts`)
- **Вердикт:** **изменено** (выпали `session.started`, `message.received`, `step.failed`, `session.completed` и `step.started.modelId`; любой сбой шага всегда бьёт `session.failed` вместо `session.waiting`).
- **Следствие для Ивы:** Наблюдатель реплей-деградации в `trace.ts` никогда не срабатывает, любой временный сбой модели вызывает `session.failed` (сбрасывая `dropQueuedStatus` в Telegram и завершая клиентские стримы как падение сессии), а `helper-snapshot.ts` и `reminder-turn.ts` не получают `step.failed` и `step.started.modelId`.
- **TLA+:** `specs/TurnLifecycle.tla`, `specs/HelperRun.tla`, `specs/ReminderLifecycle.tla`.

---

### SM-03. Строгий FIFO-барьер доставки событий (`OrderedStreamEmitter`: канал `await` → поток → хуки `await`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/harness/ordered-stream-emitter.ts:31-100` (FIFO-очередь со склейкой дельт и строгими барьерами на всех недельта-событиях)
  - `eve/packages/eve/src/execution/settle-cancelled-turn-step.ts:110-120` (строгий последовательный конвейер одного события: `await callAdapterEventHandler` → сохранение `adapterCtx.state` → `stampMessageStreamEvent` → `await writer.write` → `await dispatchStreamEventHooks`)
- **Места Ивы (`1769793c`):**
  - `agent/channels/telegram.ts:656-746,821-905` (асинхронные обработчики `turn.started`, `message.completed`, `turn.completed`, `session.waiting`, которые опираются на порядок: `turn.started` снимает прошлый статус и открывает `draftTurn`, `message.completed` закрывает черновик и шлёт ответ через Telegram Bot API, затем `turn.completed`/`session.waiting` снимают статус и фиксируют `finishHelperOutcomes`)
  - `agent/hooks/usage.ts:128-138` и `agent/hooks/trace.ts:531-558` (пишут в `usage.jsonl` и `trace/` в порядке хода)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/server.ts:519-525` (`emit` синхронно шлёт `sessions.emitEvent`, затем запускает `void dispatchHooks(event, hookCtx)` и `void dispatchChannelEvent(...)` параллельно без `await` и без очереди)
  - `packages/iva-core/src/server.ts:424-433` (`dispatchChannelEvent` после `await handler(...)` вызывает `sessions.save(record)` конкурентно с другими обработчиками и с `runSessionTurn`)
- **Вердикт:** **изменено** (последовательный FIFO-барьер заменён на параллельный fire-and-forget без ожидания).
- **Следствие для Ивы:** Асинхронные обработчики `turn.started`, `message.completed`, `turn.completed` и `session.waiting` в Telegram-канале гоняются между собой (например, `turn.completed`/`session.waiting` может закрыть `run-status` и черновик, пока `message.completed` ещё отправляет ответ в Telegram, а `turn.started` ещё не успел завести `draftTurn` до первых `message.appended`).
- **TLA+:** `specs/HookOrder.tla`, `specs/ChannelDelivery.tla`, `specs/ProgressMessage.tla`.

---

### SM-04. Кооперативная отмена хода (`session.cancel({ turnId, tasks })`), контракт статусов (`accepted` / `no_active_turn`), откат и отмена дочерних задач

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/protocol/cancel-turn.ts:3-25` (строгий контракт статусов: только `"accepted"` с `sessionId` или `"no_active_turn"`)
  - `eve/packages/eve/src/execution/turn-cancellation-control.ts:55-106` (несовпавший `turnId` молча потребляется как no-op; совпавший — немедленно прерывает `AbortController`)
  - `eve/packages/eve/src/execution/settle-cancelled-turn-step.ts:58-105` + `eve/packages/eve/src/execution/cancelled-turn-message.ts:5-13` (эпилог `turn.cancelled` → `session.waiting`, откат незавершённого шага с сохранением сообщения пользователя)
  - `eve/packages/eve/src/execution/cancel-indexed-session-tasks-step.ts:14-45` (при `tasks: true` отмена всех дочерних задач сессии)
- **Места Ивы (`1769793c`):**
  - `agent/lib/eve-cancel.ts:24-35` (`cancelEveTurn` передаёт `{ tasks: true, turnId }` и ждёт статусы `accepted` / `no_active_turn`)
  - `agent/lib/telegram-cancel-client.ts:49-55` (строго требует `body.status === "accepted" || body.status === "no_active_turn"`, на любом другом статусе бросает `Error("Eve cancel route returned an invalid response")`)
  - `agent/lib/telegram-stop.ts:170-216` (при исключении переводит Стоп в `unresponsive` и не снимает флаг `wasCancelled: true`, а любой статус кроме `no_active_turn` считает `requested`)
  - `agent/lib/helper-tick.ts:38-39,130-134` (признаёт отмену старого помощника доставленной только при `result.status === "accepted" || result.status === "no_active_turn"`)
  - `scripts/lib/reminder-turn.ts:486-496` (вызывает `session.cancel({ tasks: true })`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/sessions.ts:222-233` (возвращает `"cancelling"` вместо `"accepted"`, `"no_active_session"` при отсутствующей сессии и `"already_settled"` при несовпадении `expectedTurnId`; параметр `tasks` не принимается и не обрабатывается)
  - `packages/iva-core/src/server.ts:608-619,638-655,1148-1152` (HTTP `/cancel` читает только `turnId`; при отмене история `record.messages` не откатывается, а уже дописанные до отмены `tool-call` шаги остаются)
- **Вердикт:** **изменено** (несовместимые статусы ответа `cancelling` / `no_active_session` / `already_settled` вместо `accepted` / `no_active_turn`, игнорирование `tasks: true`, нет отката незавершённого хода).
- **Следствие для Ивы:** Каждый живой `/stop` и кнопка ■ получают `"cancelling"` и падают в `telegram-cancel-client.ts` (в журнал уходит `turn cancel failed`, статус становится `unresponsive`, при несовпавшем `turnId` остаётся зависший `wasCancelled`), а тик помощников (`helper-tick.ts`) не засчитывает отмену осиротевшего помощника до истечения grace-таймаута.
- **TLA+:** `specs/DraftStop.tla`, `specs/HelperRun.tla`.

---

### SM-05. Политика входящего сообщения во время активного хода (`turnPolicy: "queue" | "steer"`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/channel/channel-address.ts:102-105` (каскад: `options.turnPolicy ?? input.turnPolicy ?? DEFAULT_TURN_POLICY`, применяется только при наличии нового `payload.message`)
  - `eve/packages/eve/src/eve-channel/request.ts:158-159,391` (допустимые значения — строго `"queue"` или `"steer"`)
  - `eve/packages/eve/src/execution/inline-turn.ts:242` и `eve/packages/eve/src/execution/turn-control-receiver.ts:142` (`steer` прерывает текущий ход только если входящая команда несёт новое сообщение `deliveryHasMessage`)
- **Места Ивы (`1769793c`):**
  - `agent/lib/telegram-acceptance-wire.ts:24-28` (`telegramTurnPolicy()` выбирает `"steer"` или `"queue"` из `data/settings.json`)
  - `agent/lib/telegram-acceptance.ts:673-678` (передаёт `turnPolicy: telegramTurnPolicy()` в `source.send`)
  - `agent/channels/telegram.ts:986-988` (отмечает `receivedDuringTurn` при `telegramTurnPolicy() === "steer"`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/server.ts:704-717` (`enqueueSessionTurn` отменяет активный ход при `turnPolicy === "cancel" || turnPolicy === "steer"` без проверки наличия текста и ставит новый ход в `sessionQueues`; политика канала `channel.turnPolicy` из `defineChannel` в `server.ts` не подставляется по умолчанию; значение `"reject"` из типа `TurnPolicy` в `types.ts:106` не отклоняет ход, а ставит в очередь)
  - `packages/iva-core/src/server.ts:1165-1175` (`POST /eve/v1/session/:id/send` не читает `turnPolicy` из тела, в отличие от `POST /eve/v1/session/:id` на строке 1051)
- **Вердикт:** **изменено** (дефолт `channel.turnPolicy` и `turnPolicy` в `/send` игнорируются, `"reject"` не реализован, а `steer` работает как безусловный `cancelTurn` + `enqueue`).
- **Следствие для Ивы:** Настройка `turnPolicy` на уровне канала или передача `turnPolicy` через `client.sessions.attach(id).send(...)` (`/send`) не действуют, а в режиме `steer` отмена запускается даже для пустого сообщения и конкурирует с отменой через `sessionQueues` (застревающей на 5–10с бэкоффе ретрая, см. NEW-07).
- **TLA+:** `specs/SessionInbox.tla`, `specs/QueueDrain.tla`.

---

### SM-06. Сброс сессии (`session.reset`) и изоляция от гонки с выполняющимся/очередным ходом

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/protocol/reset-session.ts:4-16` (возвращает `{ ok: true, previousSessionId, status: "reset" }` или `{ ok: true, status: "no_active_session" }`)
  - `eve/packages/eve/src/execution/parked-delivery-wait.ts:38,113-115` (команда `reset` проходит через упорядоченный `SessionCommandInbox`, завершая рабочий цикл сессии и отвязывая токен продолжения)
- **Места Ивы (`1769793c`):**
  - `agent/lib/telegram-reset-route.ts:239-257` (вызывает `session.reset({ reason: "Telegram recovery command" })`)
  - `scripts/lib/telegram-reset.ts:178-186` (проверяет `status === "reset" | "no_active_session" | "superseded"`)
  - `agent/lib/helper-tick.ts:42` и `scripts/lib/reminder-turn.ts:548-559` (вызывают `session.reset(...)` в `finally`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/sessions.ts:243-259` (`reset()` ставит `rec.status = "reset"`, удаляет запись из `cache`, удаляет JSON-файл и чистит `continuations`, возвращает `{ status: "reset" }` без `previousSessionId`, но вызывает неблокирующий `cancelTurn` и не трогает `sessionQueues`)
  - `packages/iva-core/src/server.ts:606-607,712-716` (активный ход, завершившийся после `reset()`, или ход, уже стоявший в `sessionQueues` с захваченным по ссылке `record`, продолжает писать `sessions.save(record)`, воскрешая удалённый файл на диске, хотя в `continuations` ссылки на него уже нет)
- **Вердикт:** **изменено** (нет `previousSessionId`, нет очистки `sessionQueues` и нет гарда `record.status === "reset"` в `sessions.save()` / `runSessionTurn`).
- **Следствие для Ивы:** Команда `/new`, пришедшая во время активного или стоящего в очереди хода, может оставить на диске воскрешённый файл удалённой сессии и допустить прогон уже поставленного в очередь хода на сброшенной сессии.
- **TLA+:** `specs/ResetEpoch.tla`.

---

### SM-07. Очистка контекста сессии (`session.clear`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/protocol/clear-session.ts:4-16` (`ClearStatus = "accepted" | "no_active_session"`)
  - `eve/packages/eve/src/harness/tool-loop.ts:578-600` (`clearOnly`: сбрасывает фоновую компактацию, обнуляет `history: []` и `memorySessionState`, испускает `context.cleared` → `session.waiting`)
- **Места Ивы (`1769793c`):**
  - `agent/channels/telegram.ts:536` и `agent/lib/telegram-acceptance.ts:772` (пробрасывают `source.clear` в обёртках канала)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/server.ts:895,934` (`clear: () => Promise.resolve({ status: "cleared" })` — пустая заглушка без очистки `record.messages` и `record.compaction`)
- **Вердикт:** **выкинуто**.
- **Следствие для Ивы:** Любой вызов `clear()` через канал или `Session` молча возвращает `{ status: "cleared" }`, оставляя историю и состояние компактации сессии без изменений.

---

### SM-08. Абсолютный срок жизни сессии (`limits.sessionTimeoutMs`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/execution/session-timeout.ts:2` (`DEFAULT_SESSION_TIMEOUT_MS = 30d`)
  - `eve/packages/eve/src/execution/workflow-entry.ts:273-295` и `eve/packages/eve/src/execution/workflow-entry-finalization.ts:15-52` (вычисляет `sessionTimeoutDeadline`, по истечении срока завершает дочерние сессии и закрывает сессию через `finalizeExpiredSession` с `session.completed`)
- **Места Ивы (`1769793c`):**
  - `agent/agent.ts:129-132` (`limits: { sessionTimeoutMs: 24 * 60 * 60 * 1000, maxInputTokensPerSession: false }`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/types.ts:586-591` (поле `sessionTimeoutMs` присутствует в типе `AgentConfig`, но в `server.ts` и `sessions.ts` нигде не читается)
- **Вердикт:** **выкинуто**.
- **Следствие для Ивы:** Суточная ротация сессии, заданная в `agent/agent.ts`, в `iva-core` не происходит — одна и та же сессия живёт бесконечно до явного `/new` (от прежнего 240с-потолка durable-реплея она больше не падает, но старый `channelState` и история не сбрасываются раз в сутки).

---

### SM-09. Потолок шагов хода (`maxStepsPerTurn` / `iva_max_steps`) и сигнализация `STEP_LIMIT_REACHED` / `reason: "step-limit"`

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/harness/tool-loop.ts:1756,3037,3097-3100` (при исчерпании лимита шагов без финального ответа выдаёт `STEP_LIMIT_REACHED`)
  - `eve/packages/eve/src/harness/emission.ts:214-226` (`emitTurnEpilogue(..., "step-limit")` передаёт `reason: "step-limit"` в `turn.completed`)
- **Места Ивы (`1769793c`):**
  - `agent/lib/eve-auth.ts:28-36,124` (выставляет `iva_max_steps` на 40 / 60 / 80 шагов для фоновых ходов и помощников)
  - `agent/lib/helper-snapshot.ts:83-86` (переводит `outcome` из `"done"` в `"ceiling"` только при `d.reason === "step-limit"`)
  - `agent/lib/model-response.ts:10-20` (`stepLimitNotice` распознаёт `failure?.code === "STEP_LIMIT_REACHED"`)
  - `agent/lib/helper-tick.ts:48` (использует `stepLimitNotice` для причины остановки помощника)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/server.ts:575-579` (читает `iva_max_steps` и `limits.maxStepsPerTurn`, по умолчанию 60)
  - `packages/iva-core/src/tool-loop.ts:230,480-540` и `packages/iva-core/src/server.ts:620-630` (при исчерпании `maxSteps` цикл просто завершается с `finishReason: "tool-calls"` и шлёт обычный `turn.completed` без поля `reason: "step-limit"` и без `step.failed` / `STEP_LIMIT_REACHED`)
- **Вердикт:** **изменено** (сам лимит шагов работает, но сигнал о его достижении `reason: "step-limit"` и `STEP_LIMIT_REACHED` утерян).
- **Следствие для Ивы:** Когда помощник или фоновый ход упирается в потолок шагов, `helper-snapshot.ts` и `model-response.ts` не видят `ceiling` / `STEP_LIMIT_REACHED` и рапортуют помощника как успешно завершённого (`done`) либо пустого (`empty`).
- **TLA+:** `specs/HelperRun.tla`, `specs/TurnLifecycle.tla`.

---

### SM-10. Накопительные лимиты токенов сессии (`maxInputTokensPerSession`, `maxOutputTokensPerSession`, `iva_max_input_tokens`) и парковка `kind: "session-limit"`

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/execution/session.ts:15,22-26` (`DEFAULT_ROOT_MAX_INPUT_TOKENS_PER_SESSION = 40_000_000`, `AuthoredSessionLimits`)
  - `eve/packages/eve/src/harness/session-usage-limits.ts:31-120` (учёт накопительного расхода по осям `inputTokens`, `outputTokens`, `costUsd` и продление квоты `grantRuntimeUsageLimits`)
  - `eve/packages/eve/src/harness/session-limit-enforcement.ts:159` (парковка хода через `input.requested` с `kind: "session-limit"`)
- **Места Ивы (`1769793c`):**
  - `agent/agent.ts:131` (`maxInputTokensPerSession: false` для основного диалога)
  - `agent/lib/eve-auth.ts:37,125` (ставит `iva_max_input_tokens: "4000000"` в атрибуты для `watch`, `brief`, `insight`, `reminder`, `signal`, `alert`, `helper`)
  - `scripts/lib/reminder-turn.ts:107-118,247-269,415-420,631-634` (ловит `input.requested` с `kind === "session-limit"`, гасит ход и отдаёт `sessionLimit: true`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/types.ts:589-590` (поля есть только в типах; `server.ts` и `tool-loop.ts` не читают ни `limits.maxInputTokensPerSession`/`maxOutputTokensPerSession`, ни атрибут `iva_max_input_tokens`, и не суммируют накопительные токены сессии)
- **Вердикт:** **выкинуто**.
- **Следствие для Ивы:** Ядро больше не ограничивает накопительный бюджет токенов фоновых ходов (`watch`, `brief`, `insight`, `reminder`, `signal`, `alert`) на 4M токенов, а ветка `sessionLimit` в `reminder-turn.ts` никогда не срабатывает (у помощников остался только внешний контроль тика раз в минуту в `helper-tick.ts:155`).
- **TLA+:** `specs/TurnLimitCompaction.tla`.

---

### SM-11. Семантическая классификация ошибок модели (`details.errorId`, `attempts`, `answerStarted`, `empty-model-response`, объект `error: { code, message }`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/harness/model-call-error.ts:44-106` (извлечение `statusCode`, `upstreamStatusCode`, `apiErrorMessage`, `upstreamMessage`, `generationId`)
  - `eve/packages/eve/src/harness/semantic-errors/rules/model-provider.ts:29` (правило `semanticErrorId: "empty-model-response"`)
  - `eve/packages/eve/src/harness/emission.ts:129-160` (передаёт структурированный `{ code, message, details }` в `step.failed` и `turn.failed`)
- **Места Ивы (`1769793c`):**
  - `agent/hooks/trace.ts:450-455,487-490` (извлекает `details.errorId`, `details.attempts`, `details.answerStarted` и `data.error.code` / `data.error.message` при условии `isRecord(data.error)`)
  - `agent/lib/telegram-failure-notice.ts:71-84` (передаёт `data.details` в `humanizeProviderError` — от `details.answerStarted` зависит кнопка «Повторить», от `statusCode` — `modelAuthFailure`)
  - `agent/lib/model-auth.ts:56-74` (ищет `statusCode`, `upstreamStatusCode`, `apiErrorMessage` внутри `obj.details`)
  - `agent/lib/model-response.ts:7-9` и `agent/lib/helper-tick.ts:49-50` (проверяют `details.semanticErrorId === "empty-model-response"`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/tool-loop.ts:142-181` (`classifyModelCallError` возвращает только `"retry" | "recoverable" | "terminal"`, без семантических правил и `empty-model-response`)
  - `packages/iva-core/src/server.ts:657-677` (испускает `turn.failed` и `session.failed` со строкой `error: errMsg` вместо объекта `{ code, message }` и вообще без `details`)
- **Вердикт:** **изменено** (структурированные `details`, объект `error.code` и каталог `semantic-errors` заменены плоской строкой `errMsg`).
- **Следствие для Ивы:** В трассе пропадают `errorId`, `attempts`, `answerStarted` и `errorCode`, в Telegram-уведомлении о сбое не появляется кнопка «Повторить» после обрыва посреди ответа, часть 401/403-сбоев без кода в тексте `err.message` проскальзывает мимо `modelAuthFailure`, а пустой ответ модели не распознаётся как `empty-model-response`.
- **TLA+:** `specs/ModelAuthAlert.tla`.

---

### SM-12. Компактация контекста (фоновая между ходами, пре-шаговая, ручной `/compact`, маркер чекпоинта и `compaction.thresholdPercent`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/harness/background-compaction.ts:22-109` (фоновая суммаризация в `Map` с лимитом 200 записей, хэшем снимка `fingerprintCompactionMessages`, 25мс окном ожидания `settleBackgroundCompaction` и отменой `dropBackgroundCompaction`)
  - `eve/packages/eve/src/harness/compaction-prompt.ts:5-27` (единый маркер `COMPACTION_CHECKPOINT_MARKER = "Summary of our conversation so far:"` и промпт `You are performing a CONTEXT CHECKPOINT COMPACTION.`)
  - `eve/packages/eve/src/harness/tool-loop.ts:602-612` (`compactOnly` ставит флаг `manualRequested = true` и откладывает сжатие до следующего хода)
  - `eve/packages/eve/src/execution/session.ts:31-63` (`createCompactionConfig` использует `compactionOverrides.thresholdPercent` и `contextWindowTokens`)
- **Места Ивы (`1769793c`):**
  - `agent/agent.ts:120-122` (задаёт `compaction: { thresholdPercent: compactionThresholdPercent(cfg.contextWindow) }`)
  - `agent/lib/usage-tap.ts:46-47,76-82,243-250` (детектирует вызов компактации по системному префиксу `"You are performing a CONTEXT CHECKPOINT COMPACTION."`)
  - `agent/lib/eve-compact.ts:69-109` и `agent/lib/telegram-compact-route.ts:21-56` (вызывают `POST /eve/v1/session/:id/compact` и ждут синхронный ответ `compacted` с `beforeTokens`/`afterTokens` или `nothing_to_compact`)
  - `agent/provider.ts:1078` (читает `getActiveBrokerEnv()?.compactionEpoch` для ротации ACP-сессии)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/compaction.ts:3-15,300-523` (сохраняет префикс промпта для `usage-tap.ts` и маркер `Summary of our conversation so far:`, добавляет Stage 1 прунинг тулов и `measureContextTokensBefore/AfterCompaction`)
  - `packages/iva-core/src/server.ts:468-473` (при статической модели игнорирует `app.agentConfig.compaction.thresholdPercent` и `thresholdTokens`, жёстко задавая `200_000` / `160_000`)
  - `packages/iva-core/src/server.ts:719-883` (`compactSessionNow` делает немедленное сжатие под `enqueueSessionOp` — это намеренное расширение, на которое уже опирается `eve-compact.ts`, — и проверяет `isSingleCheckpointHistory` только по маркеру `Summary of our conversation so far:`)
  - `packages/iva-core/src/tool-loop.ts:29-64,482-535` (фоновая компактация на 85% порога запускается **без `abortSignal`**, а `applyPendingBackgroundCheckpoint` оборачивает пересказ в **другой** маркер `<!-- eve:compaction-checkpoint -->` одним `user`-сообщением вместо пары `user`/`assistant` с `COMPACTION_CHECKPOINT_MARKER`)
- **Вердикт:** **изменено** (префикс `usage-tap.ts` и немедленный `/compact` работают, но раздвоен формат чекпоинта между фоновой и ручной/пре-шаговой компактацией, фоновый LLM-вызов не прерывается при `/new`, а статический `agentConfig.compaction.thresholdPercent` не читается).
- **Следствие для Ивы:** После фоновой компактации ручной `/compact` не распознаёт одиночный чекпоинт (`isSingleCheckpointHistory` ждёт другой маркер) и повторно сжимает уже сжатый чекпоинт, а фоновый вызов модели продолжает работать и тратить токены после `/new` сброса или `close()`.
- **TLA+:** `specs/TurnLimitCompaction.tla`, `specs/AcpCompactionRotation.tla`, `specs/ModelWindow.tla`.

---

### SM-13. Передача уровня рассуждений (`agentConfig.reasoning`) и маркеров кэширования промпта (`prompt-cache`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/harness/tool-loop.ts:1511` (передаёт `reasoning: session.agent.reasoning` в настройки `ToolLoopAgent`)
  - `eve/packages/eve/src/harness/prompt-cache.ts:69-100` (добавляет маркеры кэша Anthropic `cacheControl` и `providerOptions.gateway.caching = "auto"`)
- **Места Ивы (`1769793c`):**
  - `agent/agent.ts:112-114` (`reasoning: compatibleThinkingEffort` с комментарием, что `eve` мапит его на `reasoning_effort` для Ollama Cloud и OpenCode Go)
  - `agent/lib/usage-tap.ts:126-136,232` (собирает отпечаток блоков с `cacheControl` / `cachePoint`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/tool-loop.ts:355-361` (вызов `streamText` не передаёт `reasoning` из `agentConfig.reasoning` и не добавляет `providerOptions` / `cacheControl`)
- **Вердикт:** **выкинуто**.
- **Следствие для Ивы:** Настройка `reasoning` в `agent/agent.ts` игнорируется ядром для OpenAI-совместимых провайдеров (Ollama Cloud, OpenCode Go), а автоматические точки кэширования промпта (Anthropic / AI Gateway) ядром не ставятся.

---

### SM-14. Семантика сбоя тула в `action.result` (`isError` и `{ code, message }` в JSON-ответе)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/harness/action-result-helpers.ts:48-72` (нормализация результата тула, JSON-валидация и простановка `isError: true`)
  - `eve/packages/eve/src/protocol/message.ts:1268-1291` (`createActionResultEvent` + `normalizeActionResultOutcome`: признаёт сбой по `isError === true` или наличию `{ code, message }` в `output`, выставляя `status: "failed"` и `error: { code, message }`)
- **Места Ивы (`1769793c`):**
  - `agent/hooks/trace.ts:303-332,429-445` (классифицирует сбой по `result.isError`, `status === "failed"`, `answer.ok === false`, `answer.error`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/tool-broker.ts:161-225` (экспортирует `createActionResultEvent` с проверкой `isError` и `{ code, message }`, но этот хелпер нигде в рантайме не вызывается)
  - `packages/iva-core/src/tool-broker.ts:387-418` (`ToolBroker.executeTool` собирает `action.result` вручную и ставит `isError = true` / `status: "failed"` только если `dispatchTool` бросил исключение; поле `result.isError` в событие вообще не кладётся)
- **Вердикт:** **изменено** (`executeTool` обходит собственный `createActionResultEvent` и считает провалом только `throw`, не проставляя `result.isError` и не разбирая `{ code, message }`).
- **Следствие для Ивы:** Инструмент или MCP-сервер, вернувший ошибку объектом `{ code, message }` или `{ isError: true }` без `throw`, попадает в стрим и `action.result` со статусом `"completed"` вместо `"failed"` (в `trace.ts` сбой виден только если ответ дополнительно содержит `ok: false` или `error`).

---

### SM-15. Динамический выбор модели (`agentConfig.model = defineDynamic`) на `step.started`

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/runtime/agent/resolve-model.ts:189` (динамическая модель на `step.started` может возвращать живой объект провайдера без сериализации в durable-журнал)
  - `eve/packages/eve/src/harness/tool-loop.ts:1162` (вызов резолвера модели перед шагом с событием `step.started`)
- **Места Ивы (`1769793c`):**
  - `agent/agent.ts:91-111` (резолвер на `step.started` возвращает `{ model, modelContextWindowTokens, modelCompactionThresholdPercent }`, используя `stepUsageLabel(event, ctx.session.id)`)
  - `agent/lib/compaction.ts:8-22` (формула порога `min(300_000, floor(0.8 * window))`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/server.ts:436-467` (перед каждым шагом вызывает `events["step.started"]({ type: "step.started", data: { turnId, stepIndex } }, hookCtx)`, читает `model`, `modelContextWindowTokens`, `modelCompactionThresholdPercent`, применяет потолок `300_000`, совпадающий с `agent/lib/compaction.ts:9`, и извлекает `providerModelId`)
- **Вердикт:** **держит** (для контракта Ивы на `step.started`; примечание: другие события резолвера модели вроде `session.started` / `turn.started` не поддержаны, но Ива их не использует).

---

### SM-16. Динамические инструкции (`defineDynamic` + `defineInstructions`, `role: "system" | "user"`, пересчёт на `turn.started` / `step.started`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/runtime/resolve-dynamic-instructions.ts:8-46` (загрузка динамических инструкций с привязкой к объявленным именам событий)
  - `eve/packages/eve/src/execution/workflow-steps.ts:462-467,520-525` и `eve/packages/eve/src/harness/tool-loop.ts:855-885` (диспетчеризация на `turn.started`, `step.started` и других событиях; блоки `role: "user"` дописываются в историю `history` ради кэша системного префикса)
- **Места Ивы (`1769793c`):**
  - `agent/instructions/00-helper.ts:6`, `01-colleague.ts:9`, `02-colleague-team.ts:12`, `05-language.ts:22`, `06-widgets.ts:47`, `20-core.ts:39`, `25-persona.ts:43`, `30-owner-rules.ts:12`, `40-open-failures.ts:16` (все на `turn.started`, `role: "system"`)
  - `agent/instructions/41-helper-outcomes.ts:6-13` и `agent/instructions/now.ts:35-38` (на `turn.started`, `role: "user"`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/server.ts:164-187,549-554` (вызывает `dyn.events["turn.started"] ?? dyn.events["step.started"]` только один раз в начале хода, проглатывая ошибки через `.catch(() => null)` без логирования; `role: "user"` вставляет в `record.messages` перед сообщением пользователя через `splice`)
- **Вердикт:** **изменено** (динамические инструкции на `turn.started` и `role: "user"` работают, но `step.started` не пересчитывается между шагами, а сбои резолверов молча проглатываются без записи в лог).
- **Следствие для Ивы:** Если чтение файла в любой динамической инструкции (`20-core.ts`, `30-owner-rules.ts`, `40-open-failures.ts`, `41-helper-outcomes.ts`) бросит ошибку, блок незаметно исчезнет из промпта без единой строки в журнале.

---

### SM-17. Динамические скиллы (`agent/skills/custom.ts`), `normalizeSkillPackage` и встроенный инструмент `load_skill`

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/execution/tools/load-skill.ts:21-87` (входная схема `SKILL_INPUT_SCHEMA` с полем **`skill`**; загрузка динамических скиллов из песочницы `loadSkillFromSandbox` вместе с соседними файлами `files`; при промахе по имени — подсказка, если это имя MCP-подключения)
  - `eve/packages/eve/src/execution/workflow-steps.ts:456-461` (диспетчеризация динамических скиллов с применением `normalizeSkillPackage`)
- **Места Ивы (`1769793c`):**
  - `agent/skills/custom.ts:15-75` (динамические скиллы владельца и плагинов на `turn.started`, возвращающие `{ markdown, files }` с префильтрацией по правилам `normalizeSkillPackage`)
  - `agent/lib/custom-slot-skip.test.ts:73` (сверяет `normalizeSkillPackage` из `eve/skills`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/server.ts:151-162,535-546` (загружает динамические скиллы на `turn.started` и переводит `markdown` → `content` через `normalizeSkillDefinition`, не вызывая `normalizeSkillPackage`)
  - `packages/iva-core/src/tool-broker.ts:303-311,435-451` (в схеме `load_skill` аргумент назван **`name`** вместо **`skill`**; возвращает `{ name, description, content, files: Object.keys(skill.files) }` — только список имён соседних файлов без их содержимого и без материализации на диске/в песочнице; нет подсказки про MCP-подключение)
  - `packages/iva-core/src/skills.ts:6-29` (`normalizeSkillPackage` экспортируется, но `server.ts` его не вызывает)
- **Вердикт:** **изменено** (имя параметра `skill` → `name`, соседние `files` динамических скиллов не материализуются и нечитаемы, `normalizeSkillPackage` не гоняется в рантайме).
- **Следствие для Ивы:** Инструкции/модели, вызывающие `load_skill({ skill: "..." })` по старому контракту `eve`, получают ошибку `Skill "" not found`, а вложенные файлы живых скиллов (`files`) не доступны агенту для чтения через `load_skill` или песочницу.

---

### SM-18. Встроенный инструмент `todo` как состояние уровня сессии, переживающее компактацию

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/execution/tools/todo.ts:15-80` (`TodoStateKey` в долговечном контексте сессии; полная замена массива `todos` и инжекция сохранённого списка `TODO_COMPACTION_PRESERVATION_LABEL` после компактации)
- **Места Ивы (`1769793c`):**
  - Используется агентом напрямую в многошаговых задачах и рекламируется `iva-core` в `packages/iva-core/src/tool-broker.ts:69,313-325` (и через MCP-брокер `scripts/iva-acp-tools-mcp.ts:465`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/tool-broker.ts:45,251,453-477` (`todos: []` создаётся заново в `issueGrant` на **один ход** и уничтожается в `revokeGrant` в конце хода; при этом описание на строке 69 по-прежнему утверждает «Maintain a session checklist surviving compaction», а схема заменена на `{ action: "list"|"set"|"add"|"done", items, text, id }`)
- **Вердикт:** **изменено** (с долговечного состояния сессии с переживанием компактации низведено до эфемерного массива одного хода с изменённой схемой).
- **Следствие для Ивы:** Чек-лист `todo`, который модель записывает для многоходовой задачи, молча стирается на границе каждого хода и не переживает компактацию, несмотря на обещание в описании инструмента.

---

### SM-19. Песочница (`agent/sandbox.ts`, `justbash()`, `ctx.getSandbox()`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/sandbox/state.ts:22-38` (`SandboxState`, `SandboxAccess`, ленивое создание и переподключение между шагами через `SandboxKey`)
  - `eve/packages/eve/src/sandbox/backends/just-bash.ts:20-22` (бэкенд `just-bash`, кэширование шаблонов и сессий)
- **Места Ивы (`1769793c`):**
  - `agent/sandbox.ts:1-11` (`defineSandbox({ backend: justbash() })` — пиннинг `just-bash` вместо Docker)
  - `scripts/fixtures/sandbox-session-reattach.ts:6` (проверка переподключения `justbash`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/server.ts:189-306` (`loadAgentApp` не загружает `agent/sandbox.ts`)
  - `packages/iva-core/src/server.ts:516,760` и `packages/iva-core/src/definitions.ts:286` (`getSandbox: () => Promise.reject(new Error("Sandbox not initialized"))`)
  - `packages/iva-core/src/definitions.ts:127-236` (`justbash()` остался как автономный объект для импорта/тестов, к рантайму `server.ts` не подключён)
- **Вердикт:** **выкинуто**.
- **Следствие для Ивы:** `agent/sandbox.ts` не используется рантаймом, а любой вызов `ctx.getSandbox()` в хуке, канале или инструменте падает с `Sandbox not initialized` (основные инструменты Ивы `bash`/`read_file`/`write_file` работают напрямую на ФС хоста, поэтому не задеты).

---

### SM-20. Расширения и код плагинов (`agent/extensions/*.ts`, `eve extension build`, `defineExtension`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/discover/extensions.ts:18-50` (обнаружение смонтированных расширений `agent/extensions/<ns>.ts` и `agent/extensions/<ns>/`, валидация манифеста и слияние их тулов/хуков/инструкций в граф агента)
  - `eve/packages/eve/src/cli/commands/extension-build.ts:21-45` (`eve extension build` компилирует пакет расширения из `package.json#eve.extension` через `buildExtensionPackage`)
- **Места Ивы (`1769793c`):**
  - `scripts/lib/plugin-build.ts:41,104,166-177,561-598,732` (собирает плагины с кодом в `sh.iva/` через `eve extension build`, прописывает `main` и монтирует `agent/extensions/<ns>.ts` внутрь собранной версии Ивы)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/bin/eve.js:60-83,132-202` (`eve extension build` не запускает `tsc` и не собирает код плагина — пишет лишь заглушку `dist/index.mjs` и `_manifest.json` со списком имён файлов, а `eve build` читает `_manifest.json` только ради `.eve/agent-summary.json`)
  - `packages/iva-core/src/server.ts:189-306` (`loadAgentApp` вообще не сканирует и не загружает `agent/extensions/`)
- **Вердикт:** **выкинуто**.
- **Следствие для Ивы:** Плагины Ивы, несущие код расширения в `sh.iva/` (`scripts/lib/plugin-build.ts`), попадают в `agent-summary.json`, но их код никогда не компилируется и не загружается в работающий сервер (работают только отдельные MCP-подключения плагинов в `agent/connections/`).
- **TLA+:** `specs/PluginMode.tla`, `specs/PluginProposal.tla`, `specs/PluginUnitScope.tla`.

---

### SM-21. MCP-подключения (`defineMcpClientConnection`, `connection_search`, `connection__<server>__<tool>`, транспорт и OAuth `authorization.*`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/runtime/connections/mcp-client.ts:36-89` (`McpConnectionClient`: Streamable HTTP с автоматическим фолбэком на SSE; кэш метаданных; OAuth `ConnectionAuthorizationRequiredError` → события `authorization.required` / `authorization.completed`)
  - `eve/packages/eve/src/public/channels/telegram/authorization.ts:8-45` (рендер кнопок «Sign in with …» и «Authorize» в Telegram)
  - `eve/packages/eve/src/execution/workflow-steps.ts:528-540` (возобновление хода после OAuth и испускание `authorization.completed`)
- **Места Ивы (`1769793c`):**
  - `agent/connections/telegram-userbot.ts:8,35-44` (`defineMcpClientConnection` с `url` и динамическим `auth.getToken`)
  - `scripts/lib/plugin-build.ts:535-555` (генерирует `agent/connections/<name>.ts` с динамическими `headers: { ...: () => expandPluginEnv(...) }` и `auth.getToken`)
  - `agent/channels/telegram.ts:1046-1047` (ожидает встроенные события `authorization.required` / `authorization.completed` для токена коллеги)
  - `agent/lib/helper-snapshot.ts:24,81-82` (реагирует на `authorization.required`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/mcp-client.ts:52-71,124-262` (поддерживает только Streamable HTTP POST с `initialize` → `notifications/initialized`, динамические `headers` и `auth.getToken`; SSE-фолбэка и `command`/stdio нет; OAuth `authorization.required`/`authorization.completed` не реализованы)
  - `packages/iva-core/src/tool-broker.ts:513-523` (разбирает имя `connection__<server>__<tool>` регуляркой `/^connection__([^_]+(?:-[^_]+)*)__(.+)$/u`, которая **не допускает подчёркивания `_`** в имени подключения)
  - `packages/iva-core/src/tool-broker.ts:327-337,479-496` (`connection_search` принимает только `{ query, limit }` без фильтра по `connection`)
- **Вердикт:** **изменено** (динамические `getToken` и `headers` работают для `telegram-userbot` и HTTP-плагинов, но выкинуты SSE-фолбэк и OAuth-цикл `authorization.*`, а регэксп имён ломается на `_` в имени подключения).
- **Следствие для Ивы:** Любое MCP-подключение плагина с `_` в имени файла (`agent/connections/<plugin>_<server>.ts`) или требующее SSE-транспорт / OAuth-авторизацию не сможет быть вызвано моделью (`Unknown tool` или ошибка транспорта).
- **TLA+:** `specs/UserbotLogin.tla`.

---

### SM-22. Субагенты и делегирование (`subagent.event`, `ctx.session.parent`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/subagents/event-proxy-step.ts:1-30` (проксирование событий дочерних субагентов в родительский поток через `subagent.event` и HITL-прокси)
  - `eve/packages/eve/src/eve-channel/index.ts:509-520` (стрим субагента `EVE_SUBAGENT_STREAM_ROUTE_PATTERN`)
- **Места Ивы (`1769793c`):**
  - `agent/hooks/usage.ts:130-137,147-173` (учитывает расход субагентов по `ctx.session.parent` и `subagent.event`)
  - `agent/hooks/trace.ts:27-29,547-553` (разворачивает `subagent.event` в трассу с `subagentTurnId`)
  - `agent/hooks/transcript.ts:20-25` (не пишет в дневник ходы с `ctx.session.parent`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/server.ts:513-517` (`hookCtx.session` не содержит `parent`; подсистемы субагентов и генерации `subagent.event` нет вообще)
- **Вердикт:** **выкинуто**.
- **Следствие для Ивы:** Код обработки `subagent.event` и `ctx.session.parent` в хуках `usage.ts`, `trace.ts`, `transcript.ts` не получает событий (при этом собственные фоновые помощники Ивы работают через отдельный `Client` и `x-iva-turn: helper`, поэтому не зависят от субагентов `eve`).

---

### SM-23. Инструмент `web_fetch` (редиректы и защита от DNS-rebinding SSRF)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/execution/web-fetch/request.ts:9-10,32-100` (следует до `MAX_REDIRECTS = 10` HTTPS-редиректов с повторной проверкой каждого хопа и пиннит DNS-адреса в `undici.Agent` через `createPublicLookup()`, закрывая TOCTOU-окно DNS-rebinding)
- **Места Ивы (`1769793c`):**
  - `agent/tools/web_fetch.ts:1-2` (реэкспортирует `webFetch` из `eve/tools/web_fetch`)
  - `scripts/web-fetch-tool.test.ts:7`
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/web-fetch.ts:72-98,169-185` (делает раздельный `dns.lookup` и затем обычный `fetch(..., { redirect: "manual" })`, а на любом 3xx ответе с `location` сразу бросает `Error("URL redirected to ...")`)
- **Вердикт:** **изменено** (редиректы запрещены вместо безопасного следования до 10 хопов; вместо сокетного DNS-пиннинга оставлен раздельный `lookup` + `fetch`).
- **Следствие для Ивы:** Любая ссылка с 301/302/307/308-редиректом (короткие ссылки, редирект на `www.` или канонический URL) падает с ошибкой вместо чтения страницы, а SSRF-проверка уязвима к DNS-rebinding.

---

### SM-24. Состояние канала (`channelState`), изоляция `continuationToken`, `adapter.deliver`, `channel.metadata` и `attachments`

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/channel/channel-address.ts:79` (неймспейсинг токена продолжения именем канала `${input.channelName}:${input.continuationToken}`)
  - `eve/packages/eve/src/channel/channel-address.ts:122-137` (`options.state` используется **только при создании новой сессии**; при доставке в уже существующую сессию прежний `adapter.state` сохраняется нетронутым)
  - `eve/packages/eve/src/execution/channel-context.ts:7-28` (проекция `channel.metadata` в `ChannelInstrumentationKey`, доступная хукам через `ctx.channel.metadata`)
  - `eve/packages/eve/src/channel/session.ts:196-229` (`buildSessionHandle`: динамические геттеры `id`, `auth`, `continuation.rekey` с неймспейсингом)
- **Места Ивы (`1769793c`):**
  - `agent/channels/telegram.ts:1048-1075` (оборачивает `compiledAdapter.createAdapterContext` для `rekey` и `wrapTelegramHandle` коллег)
  - `agent/lib/telegram-question.ts:290-304` (хранит `questionPreviews` в `channel.state` между ходами)
  - `agent/lib/telegram-acceptance.ts:103-114` (передаёт `state` с пустыми `hitlCallbacks: {}`, `pendingFreeformReplies: {}` при reroute)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/server.ts:905-947` (`from(token)` использует голый `token` без префикса `${channelName}:`)
  - `packages/iva-core/src/server.ts:487-489` (`runSessionTurn` на **каждом** `send()` поверхностно перезаписывает `record.channelState = { ...record.channelState, ...opts.state }`, и `telegram.ts:909-919` передаёт туда свежий `initialTelegramState` с пустыми `hitlCallbacks: {}`, `nextHitlCallbackId: 0`, `pendingAuthMessageIds: {}`, `pendingFreeformReplies: {}`)
  - `packages/iva-core/src/server.ts:401-434,513-517` (вызывает `channel.events[event.type]` напрямую в обход `adapter.deliver`, не заполняет `ctx.channel.metadata`, а `runSessionTurn` на строках 497-508 игнорирует `opts.attachments`, `channel.fetchFile` и `channel.receive`)
- **Вердикт:** **изменено** (нет неймспейса токена по каналу, `opts.state` затирает `record.channelState` на каждом ходе, `channel.metadata` и `attachments`/`receive` не пробрасываются).
- **Следствие для Ивы:** Каждое новое входящее сообщение в Telegram стирает накопленные поля `hitlCallbacks`, `nextHitlCallbackId`, `pendingAuthMessageIds` и `pendingFreeformReplies` в `record.channelState`, а хуки никогда не получают `ctx.channel.metadata`.
- **TLA+:** `specs/ChannelDelivery.tla`.

---

### SM-25. Инварианты `telegramChannel` (фильтрация `from.isBot`, групповой `conversationId`, нарезка >4096 символов)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/public/channels/telegram/telegramChannel.ts:603` (ранний отброс сообщений от ботов `if (input.message.from?.isBot === true) return;`)
  - `eve/packages/eve/src/public/channels/telegram/state.ts:62-66` (в группе `conversationId` берётся из `replyToMessage.messageId`, только если `replyToMessage.from?.isBot === true`, иначе `message.messageId`)
  - `eve/packages/eve/src/public/channels/telegram/telegramChannel.ts:551-576` (при нарезке сообщения >4096 символов `reply_markup` / `reply_parameters` / `parse_mode` и остальные поля тела отправляются только на первом чанке `index === 0`, последующие получают только `text` и `ephemeral_message_parameters`)
- **Места Ивы (`1769793c`):**
  - `agent/lib/telegram-acceptance.ts:182-262` (`preparePeerBotWebhookRequest` переписывает `from.is_bot = false` только для доверенных ботов-коллег в расчёте на то, что `telegramChannel` отбросит всех остальных ботов)
  - `agent/channels/telegram.ts:150-186,589-614` (`outboxTransport` использует `tg.post`, а канал полагается на `telegramChannel` для разбора апдейтов и групповых тредов)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/telegram.ts:906-925` (проверки `msg.from?.isBot === true` нет вообще — сообщения любых сторонних ботов проходят в `onMessage`)
  - `packages/iva-core/src/telegram.ts:913-916` (в группе берёт `msg.replyToMessage?.messageId ?? msg.messageId` без проверки `replyToMessage.from?.isBot === true`)
  - `packages/iva-core/src/telegram.ts:754-782` (при нарезке спред `...body` копирует `reply_markup` и `reply_parameters` на каждый чанк)
- **Вердикт:** **изменено** (убрана защита от сторонних ботов, расширено склеивание `conversationId` в группах на ответы не-боту, дублируются поля `body` при нарезке).
- **Следствие для Ивы:** В групповом чате чужие боты доходят до `onMessage` в обход фильтра, ответ одного человека другому привязывается к чужому `conversationId`, а при разбиении длинного ответа с кнопками клавиатура/цитата повторяется на каждом куске.
- **TLA+:** `specs/GroupAndAssignments.tla`, `specs/MultiBotPoll.tla`.

---

### SM-26. HTTP API `/eve/v1/session*` и `eve/client` (курсор `startIndex`, переподключение, `includeTailIndex`, буфер событий, многоходовый `result()`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/eve-channel/index.ts:249-286` (`POST /eve/v1/session` принимает `context`, `mode`, `outputSchema`, `capabilities`, `callback` и отвечает `202` с `{ ok: true, sessionId, status: "accepted" }`)
  - `eve/packages/eve/src/client/open-stream.ts:28-35` (автоматический реконнект с `startIndex`, проверка `x-eve-stream-version` и `x-eve-stream-tail-index`, `DEFAULT_STREAM_READ_IDLE_TIMEOUT_MS = 15_000`)
  - `eve/packages/eve/src/execution/ndjson-stream.ts:19-73` (полный долговечный лог событий с индексируемым чтением и пробросом `cancel` ридера)
- **Места Ивы (`1769793c`):**
  - `agent/lib/helper-tick.ts:29-36,119-121,173-176` (`Client`, `sessions.create`, `sessions.attach(id).snapshot()`)
  - `scripts/lib/reminder-turn.ts:345-422,585-698` (`Client`, `sessions.create`, длинное чтение `response` async-итератора без потолка времени, `feedback = (msg) => session.send(msg)`)
  - `agent/lib/helper-snapshot.ts:27-102` (суммирует все `step.completed` и `message.completed` из `snapshot().events`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/sessions.ts:34,150-152,164-169` (хранит только последние `MAX_STORED_EVENTS = 400` событий, при этом `message.appended` и `reasoning.appended` вообще не сохраняются в `rec.events`)
  - `packages/iva-core/src/server.ts:1029-1041,1067-1137` (`POST /eve/v1/session` возвращает `200` и читает только `body.message`; `GET /stream` игнорирует `startIndex`, всегда переигрывает весь `rec.events` от начала и закрывается при `session.waiting`/`session.failed`)
  - `packages/iva-core/src/client.ts:215-265,307-338` (нет реконнекта при обрыве стрима, нет проверки `x-eve-stream-version`; при втором `send()` в ту же сессию `GET /stream` переигрывает события первого хода, и `result()` смешивает их с новым ходом)
- **Вердикт:** **изменено** (убраны `startIndex` и авто-реконнект, добавлен обрез буфера на 400 событий без дельт, `POST /session` игнорирует `mode`/`context`/`outputSchema`, а многоходовый `/stream` переигрывает старые ходы).
- **Следствие для Ивы:** При локальном обрыве стрима длинный ход `reminder-turn.ts` падает без реконнекта, помощник с >400 событиями теряет ранние `step.completed` в `snapshot()` (занижая учёт токенов и шагов в `helper-tick.ts`), а повторный `send()` в ту же клиентскую сессию получает в стриме события прежних ходов.
- **TLA+:** `specs/WatchLiveRecovery.tla`, `specs/HelperRun.tla`, `specs/ReminderLifecycle.tla`.

---

### SM-27. Цепочка авторизации маршрутов (`routeAuth`, `UnauthenticatedError`, `localDev`, `vercelOidc`, `placeholderAuth`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/public/channels/auth.ts:702-735` (`routeAuth` перебирает стратегии, перехватывает только ошибки с `error.response instanceof Response`, остальные исключения пробрасывает наверх; при отказе всех стратегий возвращает `401` с заголовком `WWW-Authenticate` по RFC 6750)
- **Места Ивы (`1769793c`):**
  - `agent/channels/eve.ts:4-6` и `agent/lib/eve-auth.ts:144-169` (`createEveAuth`: `[assistantBearerAuth, vercelOidc(), ...(EVE_DEV==="1" ? [localDev()] : []), placeholderAuth()]`; `serviceAuth` бросает `UnauthenticatedError` при невалидном `x-iva-helper`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/auth.ts:5-80` (`extractBearerToken`, `UnauthenticatedError` и `localDev()` по `EVE_DEV === "1"` + loopback работают; `vercelOidc()` и `placeholderAuth()` — заглушки `() => null`; `routeAuth` ловит **любое** исключение стратегии и превращает его в `401 unauthorized` без заголовка `WWW-Authenticate`)
- **Вердикт:** **изменено** (ошибки внутри auth-стратегии маскируются под `401`, отсутствует `WWW-Authenticate`, `vercelOidc` отключён).
- **Следствие для Ивы:** Неожиданный сбой (баг) внутри auth-функции вернёт клиенту `401` вместо `500` без следа в ответе (для штатного self-host пути с `ASSISTANT_BEARER` и `UnauthenticatedError` авторизация работает).

---

### SM-28. Серверный старт-хук `agent/instrumentation.ts` (`defineInstrumentation.setup()`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/tracing/install-instrumentation-runtime.ts:32` (установка инструментации на старте процесса до приёма трафика, с флагами `recordInputs`/`recordOutputs` и хуком `setup()`)
- **Места Ивы (`1769793c`):**
  - `agent/instrumentation.ts:39-118` (выставляет `recordInputs: false, recordOutputs: false`, в `setup()` задаёт `ASSISTANT_DATA_DIR`, `ASSISTANT_TIMEZONE`, `TZ`, пропускает миграцию при `IVA_HEALTH_PROBE` и запускает фоновое ожидание `/eve/v1/health` → `runScheduleMigration`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/server.ts:285-290,364-369,1192,1201` (загружает `agent/instrumentation.ts` и вызывает `await app.instrumentationSetup()` с изоляцией ошибок **до** `server.listen()` и **до** запуска расписаний `croner`, гарантируя, что `TZ` и `ASSISTANT_DATA_DIR` выставлены до старта таймеров; флаги OTel не используются, но Ива их явно выключила)
- **Вердикт:** **держит** (для контракта старт-хука `setup()` в Иве).
- **TLA+:** `specs/RestartRecovery.tla`.

---

### SM-29. Планировщик расписаний (`defineSchedule`, `cron`, `waitUntil`, перекрытие тиков, завершение)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/runtime/schedules/register.ts:70-100` (детерминированная регистрация, проверка уникальности `scheduleId`, интеграция с Nitro scheduled tasks и контекстом)
- **Места Ивы (`1769793c`):**
  - `agent/schedules/reminders.ts:16-36` (секундный тик `* * * * * *`, использует `waitUntil(...)` и раз в минуту запускает `dispatchModelAuth`, командный тик и `runHelperTick`)
  - `agent/schedules/proactive.ts:17`, `agent/schedules/memory-night.ts:6`, `agent/schedules/jobs-watchdog.ts:10` (все используют `defineSchedule` + `waitUntil`)
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/server.ts:245-251,1199-1224` (запускает `new Cron(sched.cron, ...)` из `croner` при `!process.env.IVA_HEALTH_PROBE`; `protect` от перекрытия тиков не включён; `waitUntil` просто вешает `.catch(...)` без трекинга промисов, поэтому `close()` останавливает таймеры и выходит, не дожидаясь запущенных `waitUntil`-задач; `contextStorage` не активируется)
- **Вердикт:** **изменено** (нет защиты от перекрытия тиков в планировщике, `waitUntil` не отслеживается и не ждётся при остановке сервера).
- **Следствие для Ивы:** При `SIGTERM`/`SIGINT` (перезапуск или `iva update`) активные тики в `waitUntil` (`reminders.ts`, `proactive.ts`, `memory-night.ts`) обрываются на полуслове, а секундный тик `reminders.ts` при паузе event loop может запускаться поверх предыдущего (внутри `reminders.ts` отчасти спасает собственная сериализация `helperStep` и файловые блокировки).
- **TLA+:** `specs/ScheduleHost.tla`, `specs/ScheduleTool.tla`, `specs/DeferredRestart.tla`.

---

### SM-30. Проверка подписи входящего Telegram-вебхука (`verifyTelegramRequest`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/public/channels/telegram/verify.ts:41-65` (проверка `X-Telegram-Bot-Api-Secret-Token` через `timingSafeEqual` или делегирование в `webhookVerifier`, чтение `TELEGRAM_WEBHOOK_SECRET_TOKEN` по умолчанию)
- **Места Ивы (`1769793c`):**
  - `agent/lib/telegram-cancel-route.ts:44`, `agent/lib/telegram-compact-route.ts:61`, `agent/lib/telegram-reset-route.ts:186`, `agent/lib/telegram-stop.ts:294`
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/telegram.ts:424-451` (полностью сохраняет контракт `webhookVerifier`, `resolveTelegramWebhookSecretToken` и `timingSafeEqual` по заголовку `x-telegram-bot-api-secret-token`)
- **Вердикт:** **держит**.

---

### SM-31. Контракт схем тулов (`defineTool`, Standard Schema `~standard`, `toInputSchema`, `toOutputSchema`, `serializeInputSchema`, `isDisabledToolSentinel`)

- **Место в `eve` (`951deb0c`):**
  - `eve/packages/eve/src/tools/schema.ts:17-65` (контракт `StandardSchemaV1` + `StandardJSONSchemaV1`, конвертеры `toInputSchema` / `toOutputSchema`)
- **Места Ивы (`1769793c`):**
  - Все 16 инструментов `agent/tools/*.ts` (`defineTool`)
  - `scripts/tool-wire-schema.test.ts:17`, `scripts/userbot-tool-contracts.test.ts:12`, `scripts/vault-commit.test.ts:28`, `scripts/web-surface-gate.test.ts:8`
- **Что в `iva-core` (`1769793c`):**
  - `packages/iva-core/src/tools.ts:4-47`, `packages/iva-core/src/definitions.ts:43-67`, `packages/iva-core/src/tool-broker.ts:96-125` (поддерживают `~standard.validate` и `~standard.jsonSchema.input`, `toInputSchema`/`toOutputSchema`, `serializeInputSchema` и `isDisabledToolSentinel`; мелкое техническое отличие — `target: "draft-2020-12"` вместо `"draft-07"` в `eve`)
- **Вердикт:** **держит**.

---

## P2. Новые неявные машины состояний `iva-core` (`1769793c`), которых не было в `eve` (`951deb0c`)

### NEW-01. Посессионная очередь промисов в памяти (`sessionQueues`)

- **Файл:строка:** `packages/iva-core/src/server.ts:687-717,730,1095,1117-1129`
- **Состояние:** `sessionQueues = new Map<string, Promise<unknown>>()` — хвост цепочки операций (ходов и ручных компактаций) для каждого `sessionId`; одновременно используется эндпоинтом `GET /stream` как индикатор «сессия ещё занята».
- **Кто меняет:** `enqueueSessionOp` (`server.ts:688-702`), вызываемый из `enqueueSessionTurn` (`server.ts:712`) и `compactSessionNow` (`server.ts:730`); самоочищается в `.finally()` при совпадении ссылки `tail`.
- **Риск:** Очередь живёт только в RAM (теряется при рестарте) и не очищается при `sessions.reset(sessionId)`, поэтому уже поставленный в очередь ход может выполниться на захваченном в замыкании старом `record` и воскресить файл удалённой сессии.

### NEW-02. Файловый `SessionManager` с кэшем в памяти и холодным восстановлением при рестарте

- **Файл:строка:** `packages/iva-core/src/sessions.ts:14-260`
- **Состояние:** `cache: Map<string, StoredSessionRecord>`, `activeTurns: Map<string, ActiveTurnRuntime>`, `subscribers: Map<string, Set<fn>>`, `continuations: Record<string, string>`, файлы `data/sessions/<id>.json` и `data/sessions/continuations.json`.
- **Кто меняет:** `create`, `get` (при холодном чтении с диска молча чинит `status: "running" → "idle"` и сбрасывает `compaction.backgroundInFlight = false` на строках `86-93`), `save` (вырезает `backgroundInFlight` и обрезает `events` до 400 на строках `150-158`), `beginTurn` (`turnSeq++`, `status = "running"`), `endTurn`, `cancelTurn`, `requestCompaction`, `rekeyContinuation`, `resolveByToken` (лениво удаляет битые токены на строках `135-138`), `reset`.
- **Риск:** `writeJsonAtomic` (`sessions.ts:36-40`) использует имя `${filePath}.tmp.${process.pid}.${Date.now()}` — два вызова `save()` в ту же миллисекунду (например, из параллельных `dispatchChannelEvent` и `runSessionTurn`) перезапишут один и тот же `.tmp`-файл; после `reset()` поздний `save(record)` способен заново создать файл на диске.

### NEW-03. Внутрисерверный HTTP Tool Broker и короткоживущие гранты хода (`ToolBroker` + `activeBrokerStorage`)

- **Файл:строка:** `packages/iva-core/src/tool-broker.ts:31-47,227-281,355-540`, `packages/iva-core/src/server.ts:564-573,680,980-1009`, `packages/iva-core/src/tool-loop.ts:12-27,345-353`
- **Состояние:** `grants: Map<token, TurnBrokerGrant>` (capability-токен на ход, `abortController`, снимок `skills`, `todos`, `expiresAt` с TTL 30 минут) + `AsyncLocalStorage<ActiveBrokerEnv>` (`brokerUrl`, `brokerToken`, `sessionId`, `turnId`, `compactionEpoch`, `onProgress`), которым пользуется ACP-мост (`agent/provider.ts:993-1005,1078-1082`, `scripts/iva-acp-tools-mcp.ts:469-530`).
- **Кто меняет:** `issueGrant` (`server.ts:564`), `revokeGrant` (`server.ts:493,680`), `verifyGrant` (`tool-broker.ts:266-281`, лениво вычищает истёкшие гранты на каждом HTTP-запросе `/iva/v1/broker/*`), `dispatchTool` (`tool-broker.ts:456-475` мутирует `grant.todos`), `activeBrokerStorage.run` (`tool-loop.ts:345`).
- **Риск:** Жёсткий TTL 30 минут (`tool-broker.ts:252`) протухает прямо посреди долгого хода без потолка длительности (напоминания/длинные агентские сессии), после чего все вызовы `/iva/v1/broker/*` из `agy acp` начинают получать `401 unauthorized`.
- **TLA+:** `specs/BrokerGrant.tla`.

### NEW-04. Сброс крупных ответов тулов на диск (`capToolOutputWithSpill`)

- **Файл:строка:** `packages/iva-core/src/tool-broker.ts:14-16,131-159,396-399`
- **Состояние:** Файлы `data/tool-outputs/<tool>-<timestamp>-<rand>.txt`, создаваемые при размере сериализованного ответа > 24 KiB (`MAX_INLINE_TOOL_OUTPUT_BYTES`), с подменой результата на `{ truncated: true, originalBytes, fullOutputFile, hint, head, tail }`.
- **Кто меняет:** `ToolBroker.executeTool` (`tool-broker.ts:396`) на каждом вызове инструмента (и в прямом цикле AI SDK, и через `/iva/v1/broker/tools/call`).
- **Риск:** Сброшенные файлы в `data/tool-outputs/` никогда не удаляются самим `iva-core` (неограниченный рост диска), а потребитель, ожидающий типизированную структуру ответа тула (не проверяющий `truncated`), при превышении 24 KiB получит обёртку вместо исходной схемы.

### NEW-05. Эпохальная машина фоновой, пре-шаговой и немедленной ручной компактации (`activeBackgroundCompactions` + `SessionCompactionState`)

- **Файл:строка:** `packages/iva-core/src/tool-loop.ts:23,29-96,228,259-316,445-452,482-535`, `packages/iva-core/src/server.ts:726-883`
- **Состояние:** Модульная `activeBackgroundCompactions = new Map<string, Promise<void>>()` + поля `record.compaction`: `compactionEpoch`, `lastKnownInputTokens`, `lastKnownPromptMessageCount`, `lastKnownSystemTokens`, `manualRequested`, `backgroundInFlight`, `pendingSummary`, `pendingCompactedCount`, `pendingAtMessageCount`.
- **Кто меняет:** `applyPendingBackgroundCheckpoint` (`tool-loop.ts:29-64`), пре-шаговая компактация (`tool-loop.ts:273-316`), пост-шаговый учёт токенов (`tool-loop.ts:445-452`), фоновый запуск/коллбэки (`tool-loop.ts:482-535`), синхронный `compactSessionNow` (`server.ts:726-883`), холодная загрузка/сохранение `SessionManager` (`sessions.ts:89-93,153-157`).
- **Риск:** `compactSessionNow` не дожидается и не отменяет летящую фоновую компактацию (защищается лишь сдвигом `compactionEpoch`), а при `reset()` или `close()` фоновый LLM-вызов продолжает выполняться без `abortSignal`.
- **TLA+:** `specs/AcpCompactionRotation.tla`, `specs/TurnLimitCompaction.tla`.

### NEW-06. Сессионный клиент Streamable-HTTP MCP (`createMcpConnectionClient`)

- **Файл:строка:** `packages/iva-core/src/mcp-client.ts:124-262`
- **Состояние:** Замыкание на каждое подключение: `session: Promise<McpSession> | null` (разделяемый хендшейк `initialize` → `notifications/initialized`, `Mcp-Session-Id`, `protocolVersion`), `nextId` (счётчик JSON-RPC id), `cachedTools` + `cachedAt` (кэш 30 с), `lastFailure: { text, at } | null` (дедупликация логов ошибок на 10 минут).
- **Кто меняет:** `openSession` (`mcp-client.ts:177-185`), `request` (`mcp-client.ts:187-215`: однократный сброс `session = null` и повтор на HTTP `404`/`400`), `listTools` (`mcp-client.ts:228-256`), `reportListFailure` (`mcp-client.ts:217-223`).
- **Риск:** При отказе MCP-сервера после первого удачного `tools/list` клиент бесконечно возвращает устаревший `cachedTools` (`mcp-client.ts:254`); при закрытии сервера `session` явно не завершается.

### NEW-07. Внутришаговый цикл ретрая вызова модели (`runToolLoop` 3 попытки)

- **Файл:строка:** `packages/iva-core/src/tool-loop.ts:130-185,338-433`
- **Состояние:** Локальный счётчик `attempt` (`0..2`), классификатор `classifyModelCallError` (`retry | recoverable | terminal`), линейный бэкофф `5_000 * (attempt + 1)` мс (5 с и 10 с).
- **Кто меняет:** Цикл `for (let attempt = 0; attempt < 3; attempt++)` и блок `catch` в `runToolLoop` (`tool-loop.ts:338-427`).
- **Риск:** Ожидание `setTimeout` между попытками (`tool-loop.ts:421-425`) не подписано на `grant.abortController.signal` (задерживает `/stop` до 10 с); при обрыве посреди стрима после частичных дельт или выполненных тулов повторная попытка дублирует `message.appended` и побочные эффекты тулов.

### NEW-08. Живой NDJSON-стример и гонка закрытия потока (`GET /eve/v1/session/:id/stream`)

- **Файл:строка:** `packages/iva-core/src/server.ts:1067-1137`
- **Состояние:** Флаг `closed`, подписка в `sessions.subscribers`, гонка между `isSessionBoundary(ev.type)` (`session.waiting | session.completed | session.failed`), `sessionQueues.get(rec.id).finally(...)` и `req.on("close")`.
- **Кто меняет:** `handleRequest` (`server.ts:1101-1135`), `SessionManager.emitEvent` (`sessions.ts:161-181`), `enqueueSessionOp` (`server.ts:696-700`).
- **Риск:** Проверка `rec.events.some(isSessionBoundary)` смотрит на **всю** историю буфера (включая прошлые ходы), поэтому при малейшей паузе между `POST /send` и открытием `/stream` или при чтении многоходовой сессии клиент может получить буфер старого хода и немедленно закрыться.

### NEW-09. Процессный синглтон ESM-резолвера `.js` → `.ts` (`ensureTsResolveHook`)

- **Файл:строка:** `packages/iva-core/src/server.ts:8-32,190`
- **Состояние:** Модульный флаг `tsResolveHookInstalled` и зарегистрированный через `node:module` `registerHooks` перехватчик `resolve`, подменяющий отсутствующие `.js`-спецификаторы на соседние `.ts`.
- **Кто меняет:** `loadAgentApp` (`server.ts:190`) один раз на процесс Node.

### NEW-10. Процессный массив cron-задач `croner` с гейтом `IVA_HEALTH_PROBE` (`jobs: Cron[]`)

- **Файл:строка:** `packages/iva-core/src/server.ts:1199-1224`
- **Состояние:** Массив активных таймеров `jobs: Cron[]`, запускаемый в `startIvaServer`, только если не задана переменная `process.env.IVA_HEALTH_PROBE`.
- **Кто меняет:** `startIvaServer` (`server.ts:1201-1216`) создаёт и запускает таймеры; `close()` (`server.ts:1218-1224`) вызывает `job.stop()` и `server.closeAllConnections()` без ожидания активных ходов и `waitUntil`.
