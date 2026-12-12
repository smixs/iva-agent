# Движок под Ивой: обещания eve и что из них держит iva-core

Опись для R280 (T2336, сценарии P1–P3). Вопрос владельца: где замена eve на iva-core
выкинула часть движка, на которую опирается Ива, не проверив, что та работает иначе;
и какие неявные машины состояний есть в коде. Этот файл — вход для задач B (модели по
подсистемам), C (картинки) и D (свод находок).

Опись сверена с независимым списком T2346 (`HIDDEN-SM.swe.md`) в T2347: таблица расхождений —
раздел «Сверка с независимым списком T2346» в конце. Пометка «сверка T2347» у строки значит,
что сверка поменяла её вердикт; «источник: T2346» — что находку внесли из списка T2346 после
проверки по коду.

## Как читать

**Коммиты.**

- eve — вендорный `eve/packages/eve` на `951deb0c` (последний выпуск до замены). Ссылки даны
  полным путём от корня репозитория: `eve/packages/eve/src/…:строка`. Открыть:
  `git show 951deb0c:eve/packages/eve/src/<путь> | sed -n '<строка>p'`.
- Ива и iva-core — на `c3835f97` (origin/beta). Ветку задачи диспетчер в 03:06:50 перевёл
  fast-forward с базы задачи `03895940` на `c3835f97` (T2334, круг 3, выложен на c1). Между
  ними изменились только `packages/iva-core/src/server.ts`, `scripts/lib/reminder-turn.ts` и
  тесты; класс T2334 ниже описан на обоих коммитах. Решение — D4560.
- Строки вне git помечены отдельно (Nitro в `node_modules`).

**Охват.** 22 входа eve, которые импортирует Ива. Сверка:

```sh
git grep -h -o -E "from ['\"]eve(/[a-z_/.-]+)?['\"]" origin/beta -- agent scripts bin services | sort -u
```

17 входов были в Иве и на `951deb0c`; пять `eve/core/*` появились с iva-core (в `exports`
eve их не было). Импорты лежат в 61 нетестовом файле, вместе с тестами — в 121.

**Вердикты.**

| Вердикт | Значит |
|---|---|
| держит | iva-core даёт то же поведение, что ждёт Ива |
| изменено | поведение другое; после вердикта — как и чем это грозит Иве |
| ВЫКИНУТО | обещания eve в iva-core нет; Ива на него опирается |
| новое | в eve этого входа не было, это машина iva-core (раздел P2) |

Каждый вердикт «изменено» и «ВЫКИНУТО» заканчивается одной фразой: что из-за него
происходит в Иве.

## Сводка по 22 входам

| # | Вход | eve, 951deb0c | iva-core, c3835f97 | Нетестовые места Ивы | Итог |
|---|---|---|---|---|---|
| 1 | `eve` | `src/index.ts`, `harness/*`, `execution/*` | `src/index.ts`, `definitions.ts:24`, `server.ts` | `agent/agent.ts` | изменено, 4 × ВЫКИНУТО; сверка T2347: ещё `sessionTimeoutMs`, потолок сессии — ВЫКИНУТО намеренно |
| 2 | `eve/client` | `src/client/*` | `src/client.ts` | `agent/lib/helper-tick.ts`, `scripts/lib/reminder-turn.ts`, `scripts/smoke/iva-core-agy-live.ts` | изменено |
| 3 | `eve/tools` | `src/public/tools/index.ts`, `harness/tools.ts`, `execution/tools/*` | `src/tools.ts`, `tool-broker.ts` | 16 инструментов `agent/tools/*`, `scripts/fixtures/grep-deadline.ts` | изменено; `ask_question` вернули в T2572 |
| 4 | `eve/tools/web_fetch` | `src/tools/provided/web-fetch.ts:9-33`, `execution/web-fetch/execute.ts:63-138`, `request.ts:32-150` | `src/web-fetch.ts` | `agent/tools/web_fetch.ts` | изменено |
| 5 | `eve/channels` | `src/channel/*`, `execution/*` | `src/channels.ts`, `server.ts` | 7 в `agent/`, 3 фикстуры | изменено, 3 × ВЫКИНУТО; durable-ящик сессии (источник: T2346) |
| 6 | `eve/channels/eve` | `src/public/channels/eve.ts:1`, `eve-channel/index.ts:97-611` | `definitions.ts:333`, `server.ts:998` | `agent/channels/eve.ts` | изменено, ВЫКИНУТО `inputResponses` (не задето) |
| 7 | `eve/channels/auth` | `src/public/channels/auth.ts:330-337`, `:702-849`, `:1093-1110` | `src/auth.ts` | `agent/lib/eve-auth.ts`, 3 фикстуры | изменено |
| 8 | `eve/channels/telegram` | `src/public/channels/telegram/*` | `src/telegram.ts` | 7 в `agent/` | изменено, 2 × ВЫКИНУТО |
| 9 | `eve/connections` | `src/runtime/connections/mcp-client.ts` | `src/mcp-client.ts` | `agent/connections/telegram-userbot.ts` и созданные сборкой связи плагинов | ВЫКИНУТО для прокси плагинов, риск для userbot |
| 10 | `eve/extension` | `src/public/extension/index.ts`, `discover/extensions.ts` | `src/extension.ts` | монтаж `agent/extensions/<ns>.ts` из `scripts/lib/plugin-build.ts` | ВЫКИНУТО |
| 11 | `eve/hooks` | `context/hook-lifecycle.ts`, `execution/workflow-steps.ts:430` | `src/hooks.ts`, `server.ts:359` | 4 хука `agent/hooks/*` | изменено |
| 12 | `eve/instructions` | `context/dynamic-instruction-lifecycle.ts` | `src/instructions.ts`, `server.ts:142` | 11 файлов `agent/instructions/*` | держит |
| 13 | `eve/instrumentation` | `src/public/instrumentation/index.ts:146-203`, `instrumentation/config.ts:15-35`, `instrumentation/runtime.ts:383-395` | `src/instrumentation.ts`, `server.ts:343` | `agent/instrumentation.ts` | держит; телеметрии модели нет (не задето) |
| 14 | `eve/sandbox` | `src/public/sandbox/index.ts`, `execution/sandbox/*` | `src/sandbox.ts` | `agent/sandbox.ts` | изменено |
| 15 | `eve/sandbox/just-bash` | `src/public/sandbox/just-bash.ts` | `definitions.ts:125` | `agent/sandbox.ts`, `scripts/fixtures/sandbox-session-reattach.ts` | изменено |
| 16 | `eve/schedules` | `channel/schedule.ts`, `internal/nitro/routes/schedule-task.ts` | `src/schedules.ts`, `server.ts:1176` | 4 расписания `agent/schedules/*` | изменено |
| 17 | `eve/skills` | `execution/tools/load-skill.ts` | `src/skills.ts`, `server.ts:513`, `tool-broker.ts:435` | `agent/skills/custom.ts` | ВЫКИНУТО |
| 18 | `eve/core/tool-loop` | нет; заменяет `harness/tool-loop.ts` | `src/tool-loop.ts` | `agent/provider.ts:56` | новое |
| 19 | `eve/core/compaction` | нет; заменяет `harness/compaction.ts`, `harness/background-compaction.ts` | `src/compaction.ts` | только тесты | новое |
| 20 | `eve/core/tool-broker` | нет; заменяет сборку инструментов `harness/tools.ts`, `execution/node-step.ts` | `src/tool-broker.ts` | только тесты; ACP ходит в него по HTTP | новое |
| 21 | `eve/core/server` | нет; заменяет Nitro-хост и workflow-рантайм | `src/server.ts` | только тесты; `packages/iva-core/bin/eve.js:103` пишет вход сервера | новое |
| 22 | `eve/core/mcp-client` | нет; заменяет `runtime/connections/mcp-client.ts` | `src/mcp-client.ts` | только тесты | новое |

## Что ВЫКИНУТО — коротко

Полный текст с файлами и строками — в разделах входов. Номер — вход из таблицы.

1. **Вопрос владельцу (`ask_question`) и весь HITL** — 3, 5, 6, 8. Вернули в T2572: инструмент
   снова виден модели, вопрос durable-паркуют `input.requested`/`session.pendingInputs`, ответ
   кнопкой или текстом закрывает его через `respond()` и продолжает тот же логический ход.
   До T2572 инструмента не было в списке, `input.requested`/`input.resolved` никто не слал,
   `respond()` ничего не делал, а обработчики `agent/channels/telegram.ts:616-655` были мертвы.
2. **Порядок и ожидание обработчиков событий канала и хуков** — 5, 11. eve ждал обработчик
   канала до записи события в поток, iva-core зовёт их без ожидания и параллельно. Отправка
   ответа, снятие сообщения о ходе и запись чата идут наперегонки.
3. **Последний шаг без инструментов и предел входных токенов хода** — 1. Ход, упёршийся в
   предел шагов, кончается без итога; это прямо нарушает определение Ceiling в `CONTEXT.md`.
4. **`reasoning` агента** — 1. `/think` для Ollama Cloud, OpenCode Go и custom до модели не доходит.
5. **Склейка сообщений, пришедших во время хода, в один следующий ход** — 5. Каждое сообщение
   теперь получает свой ход и свой ответ.
6. **Тело динамических скиллов** — 17. `load_skill` отдаёт `content`, а скиллы владельца и
   плагинов несут `markdown`: модель получает пустую инструкцию.
7. **Extension-монтаж плагинов** — 10. `agent/extensions/*.ts` никто не грузит: инструменты
   кодовых плагинов пропали.
8. **MCP-рукопожатие и заголовки связи** — 9. Без `initialize` прокси плагинов отвечает 400,
   а iva-core глотает ошибку: MCP-инструменты плагинов молча пропадают.
9. **Список дел сессии (`todo`)** — 3. Живёт один ход, а не всю сессию, и свёртку не переживает.
10. **`turn.completed.reason = "step-limit"`, `session.started`, `message.received`,
    `step.failed`** — 1. Помощник не видит, что упёрся в предел; Trace теряет точку приёма.
11. **Срок жизни сессии `sessionTimeoutMs`** — 1 (сверка T2347). Ива задаёт сутки, iva-core
    поле не читает: чат ведёт одну сессию бессрочно.
12. **Потолок входных токенов сессии и автопродолжение владельца** — 1, намеренно (`d86a661a`).
    Хвосты в Иве: атрибут `iva_session_limit_auto_continue` и ветка `session-limit` в `reminder-turn`.
13. **Durable-ящик сессии** — 5 (источник: T2346). Иве это стоит только ходов, уже стоящих в
    очереди iva-core в памяти: при eve оборванный ход и так уводил хранилище в карантин.

## Входы

### 1. `eve` — `defineAgent`, `defineDynamic`; машина сессии и хода

**Что берёт Ива.** `agent/agent.ts:83-133`: модель — динамический резолвер на `step.started`
(`agent/agent.ts:91-111`), `reasoning` (`agent/agent.ts:114`), `compaction.thresholdPercent`
(`agent/agent.ts:120-122`), `limits.sessionTimeoutMs` и `maxInputTokensPerSession: false`
(`agent/agent.ts:129-132`). Через этот вход Ива получает и всю машину хода: события
`turn.*`/`step.*`/`session.*`, по которым живут канал, хуки и клиенты (входы 2, 5, 11).

**Машины и обещания eve.**

- Машина событий хода (`eve/packages/eve/src/harness/emission.ts`): преамбула
  `session.started` один раз за сессию → `turn.started` → `message.received`
  (`emission.ts:76-106`); `step.started` на каждый вызов модели (`emission.ts:112-127`);
  провал — `step.failed` → `turn.failed` → `session.failed` (терминальный,
  `emission.ts:162-178`) или `session.waiting` (восстановимый, `emission.ts:180-198`);
  эпилог — `turn.completed` (с `reason: "step-limit"`, если ход упёрся в предел) →
  `session.waiting`/`session.completed` (`emission.ts:211-240`); отмена — `session.waiting`
  (`eve/packages/eve/src/harness/cancelled-turn-emission.ts:25`). Номер хода и `turnId`
  связаны: `turn_<sequence>` (`emission.ts:83`).
- Граница хода — только `session.*` (`eve/packages/eve/src/protocol/message.ts:797-804`,
  `isCurrentTurnBoundaryEvent`).
- Предел хода (патч Ивы внутри вендорного eve, `eve/packages/eve/src/harness/tool-loop.ts:1136-1150`):
  атрибуты `iva_max_steps` и `iva_max_input_tokens` из auth; на последнем шаге
  инструменты снимаются (`tool-loop.ts:1371`, `:1387`, `:1429`) и модель получает указание
  написать итог и назвать предел (`tool-loop.ts:1361-1363`).
- `reasoning` агента уходит в каждый вызов модели (`tool-loop.ts:1511`).
- Срок жизни сессии `sessionTimeoutMs`: сессия durable workflow истекает
  (`eve/packages/eve/src/execution/workflow-entry.ts:274-278`), следующее сообщение
  открывает новую.
- Потолок входных токенов сессии `maxInputTokensPerSession`: у корневой сессии по умолчанию
  40 млн (`eve/packages/eve/src/execution/session.ts:15`, `:344-349`), `false` снимает
  потолок (`session.ts:377-382`). Перед вызовом модели превышение паркует ход запросом ввода
  `session-limit` или валит сессию без HITL
  (`eve/packages/eve/src/harness/session-limit-enforcement.ts:104-125`).
- Резолвер модели зовётся на `step.started` перед каждым вызовом
  (`tool-loop.ts:1151-1163`).

**iva-core.** Конфиг — `packages/iva-core/src/definitions.ts:24-40`, тип —
`packages/iva-core/src/types.ts:578-592`. Ход — `packages/iva-core/src/server.ts:454-662`,
цикл шагов — `packages/iva-core/src/tool-loop.ts:207-541`.

**Вердикты.**

| Обещание | Вердикт |
|---|---|
| Модель на каждом шаге из динамического резолвера | держит: `server.ts:414-452`, `tool-loop.ts:235`; окно и порог свёртки берутся из ответа резолвера (`server.ts:432-438`). |
| `compaction.thresholdPercent` агента | изменено: читается только из резолвера модели (`server.ts:433`), статическое поле не читается; Ива задаёт оба одинаково (`agent/agent.ts:105`, `:121`). Следствие: сейчас не задето; правка одного `compaction.thresholdPercent` ничего не изменит. |
| `reasoning` | ВЫКИНУТО: в `streamText` нет `reasoning` (`tool-loop.ts:355-361`), поле объявлено и не читается (`types.ts:580`). Следствие: `/think` для Ollama Cloud, OpenCode Go и custom (`agent/provider.ts:277-296`) до модели не доходит. |
| Предел шагов `iva_max_steps` | изменено: читается (`server.ts:552-556`), но для хода без атрибута действует 60 (`server.ts:556`), а в eve такого предела не было. Следствие: длинный чатовый ход в Telegram обрывается на 60-м шаге. |
| Последний шаг без инструментов и итог | вернули в T2385 (`tool-loop.ts:327-332`, `reason: "step-limit"` — `server.ts:655`). Было — ВЫКИНУТО: цикл просто кончается на `maxSteps` (`tool-loop.ts:230`, `:481`), последний `message.completed` несёт `finishReason: "tool-calls"`. Следствие: канал принимает его за промежуточный текст (`agent/channels/telegram.ts:832-860`) — владелец не получает ни итога, ни слов о пределе, вопреки определению Ceiling в `CONTEXT.md`. |
| Потолок сессии `maxInputTokensPerSession: false` | ВЫКИНУТО намеренно (сверка T2347; было «держит»): на `951deb0c` Ива потолок не снимала — в `limits` нет `maxInputTokensPerSession` (`git show 951deb0c:agent/agent.ts`, строка 128), и корневая сессия жила с потолком 40 млн и парковкой `session-limit`. Снял его `d86a661a` на линии iva-core (`agent/agent.ts:131`); в iva-core поле есть только в типе (`types.ts:589`), проверки перед вызовом модели нет (`tool-loop.ts:230-361`). Следствие: ход сессии не останавливается на 40 млн, как Ива и решила; мёртвые хвосты — строка ниже и ветка `session-limit` в классе T2334. |
| Автопродолжение владельца на потолке сессии (`iva_session_limit_auto_continue`, eve `harness/tool-loop.ts:1663-1684`) | ВЫКИНУТО намеренно, вместе с потолком (источник: T2346): Ива ставит атрибут (`agent/lib/telegram-inbound.ts:371`), iva-core его не читает (в `packages/iva-core/src` совпадений нет). Следствие: атрибут мёртв; фоновые ходы держал ещё и предел хода `iva_max_input_tokens`, а он тоже ВЫКИНУТ (строка ниже). |
| Предел входных токенов `iva_max_input_tokens` | ВЫКИНУТО: атрибут пишет `agent/lib/eve-auth.ts:125`, iva-core его не читает. Следствие: фоновые ходы и помощники не останавливаются на 4 млн входных токенов. |
| `turn.completed.reason = "step-limit"` | ВЫКИНУТО: `server.ts:597-607` поля не шлёт. Следствие: `agent/lib/helper-snapshot.ts:83-86` не ставит исход `ceiling` — упёршийся помощник выглядит завершённым или пустым. |
| `session.started` | ВЫКИНУТО: событие не шлётся. Следствие: потребителей в Иве нет, кроме Trace; выбор модели на `session.started` (`agent/agent.ts:87-90`) и так запрещён. |
| `message.received` | ВЫКИНУТО. Следствие: `agent/hooks/trace.ts:183-207` (замер реплея durable-сессии) мёртв; без durable-реплея он и не нужен. |
| `step.failed` и восстановимый провал | изменено (сверка T2377): `step.failed` по-прежнему не шлётся, но после T2387 временный сбой модели даёт `turn.failed` → `session.waiting`, а `session.failed` — только терминальный провал (`server.ts:683-708`, классификатор `tool-loop.ts:142-181`). Следствие: канал больше не хоронит сессию на временном сбое, но `reminder-turn` и `helper-snapshot` всё ещё теряют `failureInfo` из `step.failed`. |
| `session.completed` | ВЫКИНУТО (источник: Neon): успешный ход всегда заканчивается `session.waiting` (`server.ts:646-661`); `session.completed` встречается только в проверке границы потока (`server.ts:1122-1127`) и нигде не испускается. Следствие: task-режим и клиентское различение waiting/completed мертвы; Ива этот режим сейчас не использует. |
| Семантика сбоя модели (`details.errorId`, `attempts`, `answerStarted`, объект `error.code`) | изменено (источник: Neon): `classifyModelCallError` возвращает только класс retry/recoverable/terminal (`tool-loop.ts:142-181`), а `turn.failed`/`session.failed` несут плоскую строку `error` без `details` (`server.ts:683-708`). Следствие: Trace и Telegram-уведомление теряют `answerStarted`, `errorId` и `empty-model-response` (`agent/hooks/trace.ts:450-455`, `agent/lib/telegram-failure-notice.ts:71-84`). |
| Маркеры кэширования промпта | ВЫКИНУТО (источник: Neon): `streamText` вызывается без `providerOptions`/`cacheControl` (`tool-loop.ts:355-361`); eve ставил их в `harness/prompt-cache.ts:69-100`. Следствие: сборщик расхода видит кэш только в ответе провайдера, но само ядро точки кэширования не расставляет. |
| `turnId` ↔ `sequence` | изменено: `turn_0` идёт с `sequence: 1` (`packages/iva-core/src/sessions.ts:203`, `server.ts:473`). Следствие: сейчас никто не сравнивает; `agent/hooks/trace.ts:197` ждёт `sequence === 0` у первого хода. |
| `step.started.modelId` | изменено: шлётся `providerModelId` (`tool-loop.ts:318-322`). Следствие: `helper-snapshot.ts:59-60` не видит модель на старте, модель берётся из `step.completed`. |
| Срок жизни сессии `sessionTimeoutMs` | ВЫКИНУТО (сверка T2347; было «изменено»): таймера, сигнала `expired` и новой сессии после срока нет — поле есть только в типе (`types.ts:587`), а Ива его задаёт (`agent/agent.ts:130`); в eve — `execution/workflow-entry.ts:273-279`, `execution/session-timeout-workflow.ts:11-16`. Сессия iva-core живёт, пока её не сбросят (`sessions.ts:243-259`). Следствие: чат Telegram годами ведёт одну сессию, историю держит только свёртка; причина суток в комментарии `agent/agent.ts:123-127` (реплей durable workflow) ушла вместе с workflow, поэтому ход не зависает, но сессия бессрочна. |

### 2. `eve/client` — `Client`, `ClientError`, `MessageStreamEvent`

**Что берёт Ива.** Ход напоминания: создать сессию, читать поток до границы, сбросить
(`scripts/lib/reminder-turn.ts:1-12`, разбор событий — `:249-310`, граница — `:461-469`).
Помощник: снимок сессии и отмена (`agent/lib/helper-tick.ts:112-135`). Живой смоук
`scripts/smoke/iva-core-agy-live.ts:24`.

**Машины и обещания eve.**

- Клиентская сессия помнит индекс потока: следующий `send()` читает события только после
  уже прочитанных (`eve/packages/eve/src/client/session.ts:225-241`).
- Поток закрывается на границе хода `session.*` (`protocol/message.ts:797-804`).
- Отмена отвечает `accepted` или `no_active_turn`
  (`eve/packages/eve/src/protocol/cancel-turn.ts:7-9`); сброс — `reset` или
  `no_active_session` (`protocol/reset-session.ts:4`); `/compact` — `accepted` или
  `no_active_session` (`protocol/compact-session.ts:4`).

**iva-core.** `packages/iva-core/src/client.ts`: ленивый поток `:215-265`, снимок через
`/stream?includeTailIndex=1` `:307-338`; сервер — `server.ts:1040-1154`.

**Вердикты.**

| Обещание | Вердикт |
|---|---|
| Поток хода с границей `session.*` | держит на `c3835f97` (класс T2334, раздел ниже): поток ждёт границу (`server.ts:1068-1113`). |
| Индекс потока между ходами | изменено: GET `/stream` всегда отдаёт все хранимые события сессии с начала (`server.ts:1065-1067`), индекса у клиента нет (`client.ts:228`). Следствие: второй ход той же сессии через `Client` видит и `message.completed` прошлого хода; сейчас Ива так не делает — ход напоминания каждый раз открывает новую сессию. |
| Снимок помощника | изменено: в журнале сессии не больше 400 событий и нет дельт (`sessions.ts:34`, `:150-152`, `:164-169`). Следствие: у долгого помощника снимок теряет ранние `step.completed`, и `helper-snapshot.ts` недосчитывает токены до Ceiling. |
| Отмена `accepted`/`no_active_turn` | изменено: iva-core отвечает `cancelling`, `already_settled`, `no_active_session` (`sessions.ts:222-233`). Следствие: `agent/lib/helper-tick.ts:131-133` не считает отмену доставленной, помощник ждёт тика с `turn.cancelled` или срока; `/stop` — во входе 5. |
| `/compact` | изменено: свёртка идёт сразу и отвечает `compacted`/`nothing_to_compact` (`server.ts:703-860`). Следствие: Ива под это переписана (`agent/lib/telegram-compact-route.ts:26-50`) — держит. |

### 3. `eve/tools` — `defineTool`, `ToolContext`; инструменты рантайма

**Что берёт Ива.** 16 авторских инструментов (`agent/tools/*.ts`) с `ctx.session`,
`ctx.channel`, `ctx.abortSignal`. Ива ждёт от рантайма ещё четыре встроенных инструмента:
`todo`, `load_skill`, `ask_question`, `connection_search` (`scripts/smoke/wire.smoke.ts:63-72`).

**Машины и обещания eve.**

- `ask_question` виден модели, когда сессия умеет спрашивать человека
  (`eve/packages/eve/src/harness/tools.ts:42-45`, `channel/types.ts:430-441`); вызов
  паркует ход запросом ввода, ответ возвращается через `respond()`.
- `todo` — durable-состояние сессии, переживает свёртку
  (`eve/packages/eve/src/execution/tools/todo.ts:18-60`).
- Выходы инструментов, ошибки ввода, частичные результаты — `action.*` события с
  `sequence` и `stepIndex`.

**iva-core.** Список — `packages/iva-core/src/tool-broker.ts:283-353`, вызов —
`tool-broker.ts:355-539`, AI SDK — `tool-loop.ts:187-205`.

**Вердикты.**

| Обещание | Вердикт |
|---|---|
| Авторские инструменты, валидация ввода | держит: `tool-broker.ts:525-538`; большой вывод уходит в файл (`tool-broker.ts:131-159`). |
| `ask_question` | Вернули в T2572: встроенный клиентский инструмент виден модели (`tool-broker.ts:427-445`), `tool-loop` паркует шаг без `execute` (`tool-loop.ts:418-440`, `:860-864`), сервер пишет durable-батч и продолжает ход ответом как `tool-result` (`server.ts` `registerPendingInputCalls`, `appendInputContinuationMessages`, `emitInputParkedEpilogue`). До T2572 — ВЫКИНУТО: в списке его не было, а вызов давал «Unknown tool». |
| `todo` сессии | изменено: список живёт в гранте одного хода (`tool-broker.ts:45`, `:251`, `:453-477`). Следствие: план работы пропадает между ходами, хотя описание обещает «surviving compaction» (`tool-broker.ts:69`). |
| `stepIndex` и `sequence` у `actions.requested`/`action.result` | изменено: `stepIndex` всегда 0, `sequence` нет (`tool-broker.ts:365-418`). Следствие: черновик в Telegram (`agent/channels/telegram.ts:770-820`) привязывает действия к шагу 0. |
| Сбой инструмента в `action.result` | изменено (источник: Neon): `createActionResultEvent` умеет признавать `isError` и `{ code, message }` (`tool-broker.ts:161-225`), но рантайм его не вызывает; `executeTool` собирает событие вручную и считает ошибкой только `throw` (`tool-broker.ts:387-418`). Следствие: инструмент, вернувший `{ isError: true }` или `{ code, message }` без исключения, выглядит `completed`. |

### 4. `eve/tools/web_fetch` — `webFetch`

**Что берёт Ива.** `agent/tools/web_fetch.ts:2`, `:43`, `:54`: схему и `execute`. Обёртка
намеренно опирается на защиту движка: https, отсев приватных адресов по DNS, ручной
redirect, 5 МБ, 30/120 с (`agent/tools/web_fetch.ts:11-15`); HTTP-ошибку ждёт результатом
со `status`, сбой запроса — исключением (`:22-24`, `:53-74`).

**Машины и обещания eve.**

- Схема входа `format`/`timeout`/`url` и выхода `content`/`contentType`/`status`/`truncated`/`url`
  (`eve/packages/eve/src/tools/provided/web-fetch.ts:9-33`); вход `eve/tools/web_fetch` их
  реэкспортирует (`eve/packages/eve/src/public/tools/web-fetch.ts:1-11`).
- Таймаут 30 с, не больше 120, ответ до 5 МБ
  (`eve/packages/eve/src/execution/web-fetch/execute.ts:9-11`, `:69-78`); браузерный
  User-Agent и повтор с честным при вызове Cloudflare (`execute.ts:17-18`, `:87-99`).
- Редиректы: до 10 переходов, каждый адрес заново проверяется на https и публичность
  (`eve/packages/eve/src/execution/web-fetch/request.ts:9-10`, `:38-58`).
- DNS: сокет соединяется ровно с проверенными адресами (`request.ts:132-150`), подмена
  адреса между проверкой и соединением не проходит.
- Ответ не 2xx — результат со `status` и телом страницы, не исключение (`execute.ts:116-137`).

**iva-core.** `packages/iva-core/src/web-fetch.ts:6-30` (схема), `:158-208` (`executeWebFetch`),
`:210-221` (инструмент); проверка адреса — `web-fetch.ts:72-98`.

**Вердикты.**

| Обещание | Вердикт |
|---|---|
| Схема входа и выхода, https, 5 МБ, 30/120 с, отсев приватных адресов | держит: `web-fetch.ts:6-30`, `:35`, `:162`, `:72-98`. |
| Редиректы | изменено: на 3xx с `Location` iva-core бросает «URL redirected to …» и не идёт дальше (`web-fetch.ts:179-185`). Следствие: страница за редиректом (`www`, косая черта на конце, короткая ссылка) до модели не доходит — модель получает ошибку с адресом и должна сама звать `web_fetch` второй раз. |
| Проверенный адрес = адрес соединения | изменено: адрес проверяет отдельный `lookup` (`web-fetch.ts:90-96`), а `fetch` резолвит имя заново (`web-fetch.ts:170`). Следствие: имя, которое между двумя запросами DNS сменит адрес на приватный (DNS rebinding), проходит защиту, на которую ссылается обёртка Ивы (`agent/tools/web_fetch.ts:11-13`). |
| Ответ не 2xx результатом | изменено: iva-core бросает «Request failed with status code: N» без тела (`web-fetch.ts:186-188`). Следствие: обёртка Ивы превращает и это в `{ error }` (`agent/tools/web_fetch.ts:55-61`), но модель больше не видит текст страницы ошибки. |
| Браузерный User-Agent | изменено: `Iva/1.0`, повтора для Cloudflare нет (`web-fetch.ts:175`). Следствие: сайты, отдающие ботам урезанную страницу или отказ, отдают их Иве. |

### 5. `eve/channels` — `POST`, `defineChannel`, `ChannelSource`, `RouteHandlerArgs`, `AttachSessionFn`, `TurnPolicy`

**Что берёт Ива.** Свои роуты приёма, сброса, `/compact`, отмены
(`agent/channels/telegram.ts:1153-1186`); `from(token).send/respond`, `resolveSession`,
`attachSession`, `waitUntil` (`agent/lib/telegram-acceptance.ts:662-780`); отмена хода
(`agent/lib/eve-cancel.ts:24-35`); политику хода `steer`/`queue`
(`agent/lib/telegram-acceptance-wire.ts:24-28`). Через канал Ива получает события хода —
это главный потребитель машины событий (`agent/channels/telegram.ts:615-968`).

**Машины и обещания eve.**

- **Доставка события каналу.** `emit` ждёт обработчик канала, сохраняет состояние канала и
  только потом пишет событие в поток (`eve/packages/eve/src/execution/workflow-steps.ts:395-407`);
  ошибка обработчика логируется и глотается (`eve/packages/eve/src/channel/adapter.ts:250-272`).
  События идут строго по одному.
- **Входящий ящик сессии.** Команды `send`/`cancel`/`compact`/`clear`/`reset`
  (`channel/types.ts:202-227`). Сообщение во время хода буферизуется; при `steer` ход
  отменяется (`eve/packages/eve/src/execution/turn-control-receiver.ts:140-148`). После хода
  все накопленные сообщения склеиваются в **один** следующий ход
  (`eve/packages/eve/src/execution/parked-delivery-wait.ts:143-171`, `:270-298`).
- **Политика по умолчанию** — `steer` (`channel/types.ts:197-200`).
- **Ответ на запрос ввода** `respond()` закрывает ожидающий запрос и будит ход.
- **Сброс** посреди хода отменяет ход и ставится в буфер: сессия сбрасывается после того,
  как ход закончится (`turn-control-receiver.ts:129-136`).

**iva-core.** Аргументы роута — `server.ts:881-933`; API сессии — `server.ts:862-879`;
очередь — `server.ts:664-694`; доставка событий — `server.ts:373-412`, `:497-503`.

**Вердикты.**

| Обещание | Вердикт |
|---|---|
| Порядок и ожидание обработчиков канала | Вернули в T2382: события сессии идут обработчику канала и хукам одной очередью, ход идёт дальше после обработки своего `turn.started` (`server.ts:436-457`, `:553`). До T2382 — ВЫКИНУТО: `emit` пишет событие в журнал и зовёт обработчик канала через `void` (`server.ts:497-503`, `:373-412`), следующее событие не ждёт предыдущее. Следствие: асинхронные `turn.started` (снятие старого сообщения о ходе и публикация нового, `agent/channels/telegram.ts:663-668`), `message.completed` (отправка ответа через Outbox) и `turn.completed`/`session.waiting` (закрытие сообщения о ходе и статуса чата, `agent/lib/telegram-draft.ts:804-835`) идут параллельно; статус чата может закрыться до того, как ответ ушёл, а поток клиента — закрыться раньше доставки. |
| Склейка сообщений во время хода | ВЫКИНУТО: каждое `send()` ставит отдельный ход в цепочку (`server.ts:681-694`). Следствие: три сообщения во время долгого хода дают три хода и три ответа; спасает только склейка в Bridge (`QueueDrain.tla`), а прямой webhook её не имеет. |
| `steer` | изменено: отменяет текущий ход и ставит новый в очередь (`server.ts:686-688`); `cancel` и `steer` неразличимы. Следствие: поведение для Bridge то же. |
| Политика по умолчанию | изменено: без `turnPolicy` iva-core ставит в очередь (`server.ts:686`), в eve — `steer`. Следствие: прямой webhook `/eve/v1/telegram` (`packages/iva-core/src/telegram.ts:975-981`, Ива `turnPolicy` в `telegramChannel()` не передаёт) больше не перебивает ход новым сообщением; путь Bridge передаёт политику явно (`telegram-acceptance.ts:673`, `:677`). |
| `reject` | ВЫКИНУТО: значение есть в типе (`types.ts:106`) и нигде не обрабатывается. Следствие: в Иве не используется. |
| `turnPolicy` в `/eve/v1/session/:id/send` | изменено (источник: Neon): маршрут читает только `body.message` (`server.ts:1196-1204`), хотя прямой `POST /eve/v1/session/:id` поле принимает (`server.ts:1082-1083`); клиент `AttachedSession.send` тоже не умеет его передать (`client.ts:272-278`). Следствие: клиентский повторный ход всегда идёт с политикой по умолчанию. |
| `respond()` | Вернули в T2572: ответ разрешается против durable `pendingInputs`, шлёт `input.resolved`, снимает mappings и ставит продолжение хода (`server.ts` `acceptInputResponses`); отсутствие сессии даёт `no_active_session`, неподходящий ответ — `ignored`, пустую сессию токен не заводит (`server.ts:1522-1535`). Обычный текст в чате с открытым вопросом принимается freeform-ответом (`server.ts` `freeformAnswerForMessage`, `enqueueSessionTurn`). До T2572 — ВЫКИНУТО: `respond()` возвращал `accepted` и выбрасывал ответ, а токен без сессии заводил пустую сессию. |
| `clear()` | ВЫКИНУТО: отвечает `cleared` и ничего не делает (`server.ts:872`, `:911`). Следствие: в Иве не вызывается, только пробрасывается (`agent/channels/telegram.ts:536`). |
| Отмена хода из `/stop` | изменено: для живого хода ответ `cancelling` (`sessions.ts:232`), а `agent/lib/telegram-cancel-client.ts:48-54` принимает только `accepted`/`no_active_turn`. Следствие: ход останавливается, но каждый «Стоп» пишет в журнал «invalid response» (`agent/lib/telegram-stop.ts:205-212`); при устаревшем `turnId` или удалённой сессии владелец видит «Останавливаю…» вместо «Сейчас ничего не выполняется». |
| Откат незавершённого хода при отмене | ВЫКИНУТО (источник: Neon): сообщение пользователя пишется до запуска цикла (`server.ts:535-537`), а ветка отмены только испускает `turn.cancelled`/`session.waiting` и не откатывает незавершённый шаг (`server.ts:663-681`; срав. eve `execution/settle-cancelled-turn-step.ts:58-105`). Следствие: пользовательское сообщение остаётся начатым ходом, а уже завершённые шаги отменённого хода не отличаются от шагов успешного. |
| Сброс посреди хода | изменено: `reset()` отменяет ход и сразу удаляет сессию (`sessions.ts:243-259`), не дожидаясь конца хода; ход дописывает файл со `status: "reset"` (`sessions.save` не проверяет reset — `sessions.ts:148-158`). Сверка T2377 (источник: Neon): `sessionQueues` при reset не чистится (`server.ts:718-747`), уже поставленный ход держит старый `record` по ссылке и тоже может воскресить удалённый файл. Следствие: файл-призрак на диске; следующий `send()` откроет новую сессию — держит. |
| Durable-ящик и водитель сессии (источник: T2346) | ВЫКИНУТО на уровне движка: eve хранил сессию durable-снимком и читал команды ровно раз (`eve/packages/eve/src/execution/durable-session-store.ts:1-17`, `execution/session-command-inbox.ts:81-88`); iva-core держит очередь и активный ход в памяти процесса (`server.ts:664-694`, `sessions.ts:46`). Следствие: при рестарте пропадают ходы, уже переданные в `sessionQueues` (HTTP-клиенты, reply мимо очереди Bridge). Остальное Иве не ново: при eve оборванный ход и так уводил хранилище workflow в карантин (`scripts/lib/wf-store.ts:275-303`, `specs/RestartRecovery.tla:2-5`), очередь Telegram живёт в Bridge (`scripts/poller/routing.ts:390-395`), файл сессии iva-core остаётся (`server.ts:349`, `sessions.ts:84-88`). |
| Отмена с `tasks: true` (источник: T2346) | изменено: флаг не читается, передаётся только `turnId` (`server.ts:871`, `:920-923`); eve гасил задачи сессии (`eve/packages/eve/src/execution/turn-control-receiver.ts:107-113`). Следствие: сейчас не задето — задач сессии в iva-core нет, инструменты идут внутри хода и получают его `abortSignal` (`tool-broker.ts:521-529`); запрос каскада в Иве (`agent/lib/eve-cancel.ts:29-33`, `agent/lib/helper-tick.ts:39`) ничего не делает. |

### 6. `eve/channels/eve` — `eveChannel`

**Что берёт Ива.** HTTP API сессий для своих клиентов с авторизацией `createEveAuth()`
(`agent/channels/eve.ts:1-6`).

**Машины и обещания eve.** Вход `eve/packages/eve/src/public/channels/eve.ts:1` реэкспортирует
`eve/packages/eve/src/eve-channel/index.ts`; `eveChannel` — `index.ts:97-611`, пути —
`eve/packages/eve/src/protocol/routes.ts:23-41`.

- Каждый маршрут сессии сначала проходит `routeAuth` (`eve-channel/index.ts:135-137`,
  `:289-291`, `:372-373`, `:408-409`, `:440-441`, `:472-473`, `:501-503`).
- `initiator` ставится один раз при создании сессии, `current` — на каждом ходе:
  `buildRunContext` задаёт оба (`eve/packages/eve/src/execution/runtime-context.ts:51-52`),
  доставка следующего хода переписывает только `AuthKey`
  (`eve/packages/eve/src/execution/workflow-steps.ts:186-190`).
- `POST /eve/v1/session/:id` принимает `turnPolicy` `queue`/`steer`
  (`eve-channel/request.ts:136-185`, `index.ts:324-337`) и `inputResponses` — ответ на запрос
  ввода через `respond()` (`index.ts:338-341`).

**iva-core.** `definitions.ts:333-346` хранит только `auth`; маршруты `/eve/v1/session*` —
`server.ts:998-1154`.

**Вердикты.**

| Обещание | Вердикт |
|---|---|
| Авторизация `/eve/v1/session*` | держит: `server.ts:999-1003`. |
| `initiator` и `current` у auth | изменено: каждый `send` перезаписывает оба (`server.ts:459-464`, `:1004`). Следствие: сессия помощника, продолженная другим клиентом, теряет признак «начал помощник» (`agent/lib/eve-auth.ts:58-62` читает оба). |
| `POST /eve/v1/session/:id` с `turnPolicy` | изменено (сверка T2347; было «держит», источник: T2346): eve на значение, кроме `queue`/`steer`, отвечает 400 (`eve/packages/eve/src/eve-channel/request.ts:387-394`), iva-core берёт любую строку без проверки и отвечает 202 (`server.ts:1028-1035`). Следствие: в Иве не задето — HTTP-клиент `turnPolicy` не шлёт, Telegram шлёт только `queue`/`steer` (`agent/lib/telegram-acceptance-wire.ts:24-28`). |
| `inputResponses` в `POST /eve/v1/session/:id` | ВЫКИНУТО: тело читается только как `message`/`turnPolicy`, вместо ответа ставится ход с пустым сообщением (`server.ts:1028-1029`). Следствие: HTTP-клиенты Ивы `inputResponses` не шлют (их шлёт только путь Telegram внутри процесса, вход 5) — сейчас не задето. |
| Поля создания HTTP-сессии (`context`, `mode`, `outputSchema`, `capabilities`, `callback`) | ВЫКИНУТО (источник: Neon): `POST /eve/v1/session` читает только `body.message` (`server.ts:1060-1069`). Следствие: HTTP-клиенты Ивы этих полей не шлют — сейчас не задето; внешний клиент eve получил бы молча проигнорированный контракт. |

### 7. `eve/channels/auth` — `extractBearerToken`, `UnauthenticatedError`, `localDev`, `placeholderAuth`, `vercelOidc`

**Что берёт Ива.** `agent/lib/eve-auth.ts:1-169`: bearer Ивы с атрибутами хода
(`eve-auth.ts:111-136`), `UnauthenticatedError` на неверном `x-iva-helper`
(`eve-auth.ts:129-131`), список стратегий: bearer → `vercelOidc()` → `localDev()` только при
`EVE_DEV=1` → `placeholderAuth()` (`eve-auth.ts:161-169`).

**Машины и обещания eve** (`eve/packages/eve/src/public/channels/auth.ts` на `951deb0c`).

- Обход `routeAuth`: стратегии по порядку, первая не-`null` побеждает; исключение с полем
  `response` (`UnauthenticatedError`) становится ответом, любое другое уходит сбоем маршрута;
  пустой обход — 401 с `www-authenticate` от объявленных схем и `error="invalid_token"`, если
  bearer был (`auth.ts:702-735`, `:743-765`).
- `UnauthenticatedError` — JSON `{ ok: false, code, error }` и `cache-control: no-store`
  (`auth.ts:486-494`, `:413-436`).
- `extractBearerToken` — `Bearer <token>` без учёта регистра, пустой — `null` (`auth.ts:330-337`).
- `localDev()` — свойство процесса, не запроса: принципал `principalType: "local-dev"` только
  под `eve dev` (`EVE_DEV=1`) или `vercel dev`; `Host` решения не меняет (`auth.ts:812-849`,
  флаг — `eve/packages/eve/src/internal/application/dev-environment.ts:5-7`).
- `placeholderAuth()` — при `VERCEL_ENV=production` намеренный 401
  `eve_production_auth_not_configured`, иначе `null` (`auth.ts:767-791`).
- `vercelOidc()` — проверка OIDC-токена Vercel со схемой `Bearer` (`auth.ts:1093-1110`,
  проверка — `:911-980`).

**iva-core.** `packages/iva-core/src/auth.ts:1-80`.

**Вердикты.**

| Обещание | Вердикт |
|---|---|
| `extractBearerToken` | держит: тот же разбор (`auth.ts:13-20`). |
| Bearer и атрибуты `iva_turn`/`iva_max_*` | держит: `auth.ts:13-20`, `server.ts:999-1004`. |
| Обход и ошибка стратегии | изменено: порядок и «первая не-`null`» те же (`auth.ts:68-71`), но любое исключение — и `UnauthenticatedError`, и сбой самой стратегии — даёт голый 401 `unauthorized` без JSON и `www-authenticate` (`auth.ts:72-79`). Следствие: неверный `x-iva-helper` (`eve-auth.ts:129-131`) — 401, как и задумано; клиенты Ивы смотрят только статус, но упавшая стратегия теперь неотличима от чужого токена. |
| `localDev()` | изменено: кроме `EVE_DEV=1` требует loopback в `Host` (`auth.ts:35-43`), путь `vercel dev` пропал, принципал `principalType: "developer"` вместо `local-dev` (`auth.ts:44-49`). Следствие: Ива включает `localDev()` только при `EVE_DEV=1` (`eve-auth.ts:165-166`), а его ставит лишь `eve dev` (`packages/iva-core/bin/eve.js:119`); под `eve dev` запрос с нелокальным `Host` (адрес в LAN, туннель) теперь получает 401, а `principalType` локального принципала в Иве никто не читает (`agent/lib/helper-tool.ts:34-35`, `agent/lib/colleague-tool.ts:126-127` ждут `user`). |
| `placeholderAuth()` | изменено: всегда `null` (`auth.ts:53-55`), намеренного 401 при `VERCEL_ENV=production` нет. Следствие: обход и так кончается 401 (`auth.ts:79`), а self-host `VERCEL_ENV` не задаёт — не задето. |
| `vercelOidc()` | изменено: всегда `null` (`auth.ts:57-59`). Следствие: bearer Ивы — не OIDC-токен Vercel, и в eve эта стратегия на нём тоже давала `null`; для self-host не задето. |

### 8. `eve/channels/telegram` — `telegramChannel` и помощники HITL

**Что берёт Ива.** Канал с событиями (`agent/channels/telegram.ts:589-1042`), обёртку
адаптера (`agent/channels/telegram.ts:1044-1075`), разбор апдейта (`agent/lib/telegram-acceptance.ts:10`),
проверку секрета (`agent/lib/telegram-cancel-route.ts:1`, `telegram-compact-route.ts:5`,
`telegram-reset-route.ts:2`, `telegram-stop.ts:6`), рендер вопроса и токен продолжения
(`agent/lib/telegram-question.ts:1-9`, `:312`, `:374`, `:495`).

**Машины и обещания eve.**

- Webhook: проверка секрета → разбор → `waitUntil(dispatch)`
  (`eve/packages/eve/src/public/channels/telegram/telegramChannel.ts:286-327`).
- Сообщения ботов отбрасываются (`telegramChannel.ts:603`).
- Reply на сообщение бота уходит в `respond()` (`telegramChannel.ts:643-669`); если
  ожидающего запроса нет, `deliver` превращает ответ обратно в сообщение
  (`telegramChannel.ts:746-766`).
- Кнопки HITL: префикс `eve:` → `answerCallbackQuery("Answer received.")` → `respond()`
  с сопоставлением по состоянию сессии (`telegramChannel.ts:703-723`,
  `public/channels/telegram/hitl.ts:56-188`).
- Кнопки авторизации связей (`telegramChannel.ts:689-701`).
- Якорь беседы в группах: первый ответ бота перепривязывает токен продолжения
  (`telegramChannel.ts:403-419`).
- Вложения: `fetchFile` и политика загрузки (`telegramChannel.ts:276-280`, `:622-626`).
- Проактивный вход `receive()` (`telegramChannel.ts:331-374`).

**iva-core.** `packages/iva-core/src/telegram.ts:854-1027`.

**Вердикты.**

| Обещание | Вердикт |
|---|---|
| Webhook, секрет, разбор апдейта | держит: `telegram.ts:887-904`, `:432-451`, `:347-388`. |
| Якорь беседы в группах | изменено (сверка T2347; было «держит», источник: T2346): перепривязка идёт на каждый ответ бота (`telegram.ts:771-780`), но прежний токен остаётся в карте (`sessions.ts:143-146`); eve прежний алиас снимал (`eve/packages/eve/src/execution/session-command-inbox.ts:308-328`). Следствие: reply на любое прежнее сообщение бота в группе продолжает ту же сессию, а в eve шёл мимо снятого алиаса; карта токенов растёт (P2). |
| Отбрасывание сообщений ботов | изменено: iva-core пропускает их в `onMessage` (`telegram.ts:906-985`). Следствие: держит фильтр входного пайплайна Ивы (`agent/lib/telegram-inbound.ts:251`). |
| Групповой `conversationId` | изменено (источник: Neon): в группе берётся `replyToMessage.messageId` без проверки, что reply адресован боту (`telegram.ts:913-917`); eve делал такую проверку. Следствие: ответ человека человеку может привязать ход к чужому разговору на прямом webhook. |
| Нарезка длинных ответов | изменено (источник: Neon): `...body` копируется в каждый чанк (`telegram.ts:754-768`), тогда как eve переносил `reply_markup`/reply parameters только в первый. Следствие: кнопки и цитата дублируются на каждом куске длинного ответа. |
| Reply на бота → `respond()` → обратно в сообщение | держит после T2572: reply на открытый вопрос уходит в `respond()` (`telegram.ts:955-973`) и закрывает его; без открытого вопроса Bridge перенаправляет reply новым сообщением (`telegram-acceptance.ts:683-777`), а прямой webhook по статусу `ignored`/`no_active_session` тоже возвращает его в обычный `send()` (`telegram.ts:966-981`, `server.ts:1488-1501`). |
| Кнопки HITL | Вернули в T2572: `telegram.ts:1000-1008` зовёт `respond()`, а сервер сопоставляет `eve:<n>` по `channelState` сессии через `resolveTelegramInputResponses` и съедает запись (`server.ts:676-684`, `:706-722`). До T2572 нажатие уходило в пустой `respond()` и терялось. |
| `input.requested`/`input.resolved` в канал | Вернули в T2572: парковка шлёт `input.requested`, ответ — `input.resolved` (`server.ts:579-611`, `:723-744`); после рестарта открытый вопрос публикуется заново из записи сессии (`server.ts:1239-1284`). Код Ивы `agent/channels/telegram.ts:616-655`, `telegram-question.ts` и наблюдатель Trace снова живые. |
| Авторизация связей (`authorization.*`) | ВЫКИНУТО: событий и кнопок нет. Следствие: обёртка адаптера Ивы для этих событий (`agent/channels/telegram.ts:1044-1047`) не нужна; связь, требующая входа, просто не работает. |
| Вложения через eve | изменено: `fetchFile` нет. Следствие: не задето — Ива ставит `uploadPolicy: "disabled"` и качает файлы сама (`agent/channels/telegram.ts:591-596`). |
| `receive()` | ВЫКИНУТО: у канала нет `receive`. Следствие: в Иве не используется. |

### 9. `eve/connections` — `defineMcpClientConnection`

**Что берёт Ива.** Связь userbot (`agent/connections/telegram-userbot.ts:36-45`, url + `auth.getToken`)
и связи MCP-серверов плагинов, которые пишет сборка
(`scripts/lib/plugin-build.ts:537-553`: url, `auth.getToken`, верхнеуровневые `headers`).

**Машины и обещания eve.** Клиент `@ai-sdk/mcp` по HTTP: одно подключение на связь с
`initialize` и сессией MCP (`eve/packages/eve/src/runtime/connections/mcp-client.ts:54-80`);
заголовки и токен; события `authorization.*` при отказе.

**iva-core.** `packages/iva-core/src/mcp-client.ts:18-111`; тип связи —
`types.ts:609-620`.

**Вердикты.**

| Обещание | Вердикт |
|---|---|
| Рукопожатие MCP | держит после T2369 (сверка T2377; было «ВЫКИНУТО»): клиент открывает `initialize` → `notifications/initialized`, носит `Mcp-Session-Id` и повторяет рукопожатие после 400/404 потери сессии (`mcp-client.ts:148-215`); ошибка `tools/list` пишется в журнал и отдаёт прошлый кеш (`mcp-client.ts:217-255`). |
| Верхнеуровневые `headers` связи | держит после T2369 (сверка T2377; было «ВЫКИНУТО»): тип знает `headers` (`types.ts:609-620`), клиент вызывает функции и кладёт их в каждый запрос (`mcp-client.ts:134-145`). |
| Имя MCP-связи с подчёркиванием | изменено (источник: Neon): инструмент публикуется как `connection__<name>__<tool>` (`mcp-client.ts:240-245`), а разбор принимает в `<name>` только символы без `_` (`tool-broker.ts:512-523`). Следствие: связь с `_` в имени видна в списке, но вызов падает как не configured/Unknown tool. |
| Фильтр `connection_search` | изменено (источник: Neon): eve принимал необязательный `connection` и ключевые слова (`execution/tools/connection-search.ts:43-58`), iva-core принимает только `{ query, limit }` (`tool-broker.ts:327-337`, `:479-496`). Следствие: модель не может сузить поиск к одной связи; текущие инструкции Ивы этого не требуют. |
| Кеш списка инструментов | новое: 30 с (`mcp-client.ts:228-255`). |
| Откат на SSE-транспорт (источник: T2346) | изменено: eve при 400/404/405 пробовал SSE (`eve/packages/eve/src/runtime/connections/mcp-client.ts:73-89`, `:292-295`), iva-core шлёт только POST (`mcp-client.ts:52-71`). Следствие: не задето — прокси плагинов и userbot работают по streamable HTTP (`services/mcp-proxy/proxy.ts:300-317`, `services/telegram-userbot/serve.py:269`). |

### 10. `eve/extension` — `defineExtension`

**Что берёт Ива.** Сборка плагина монтирует его extension в версию как
`agent/extensions/<ns>.ts` (`scripts/lib/plugin-build.ts:104`, `:455-470`); в git вход
используется только тестами (`scripts/lib/plugin-build-eve.test.ts:154`).
**eve.** Монтаж `extensions/<ns>.ts` находит discover (`eve/packages/eve/src/discover/extensions.ts:124-148`).
**iva-core.** `packages/iva-core/src/extension.ts:1-3` — только `defineExtension`;
после T2388 `loadAgentApp` читает папку `agent/extensions` (`server.ts:234-248`).
`packages/iva-core/bin/eve.js:60-101` пишет инструменты extension в `.eve/agent-summary.json`,
а `eve extension build` собирает их в `dist/index.mjs` (`packages/iva-core/bin/eve.js:160-205`).

**Вердикт.** изменено (сверка T2377; было «ВЫКИНУТО» до T2388): `loadAgentApp`
читает `agent/extensions/<ns>.ts` и регистрирует каждый инструмент как `<ns>__<tool>`
(`server.ts:234-248`), а `eve extension build` пишет `dist/index.mjs` с экспортом этих
инструментов (`packages/iva-core/bin/eve.js:160-205`). Отличие от eve остаётся в урезанной
сборке без полноценного `tsc`; контракт «инструменты extension доходят до модели» возвращён.

### 11. `eve/hooks` — `defineHook`, `HookContext`

**Что берёт Ива.** `agent/hooks/trace.ts:528-556` (`*`), `agent/hooks/usage.ts:127-170`
(`step.completed`, `subagent.event`), `agent/hooks/transcript.ts:13-17`
(`message.completed`), `agent/hooks/model-auth.ts:6-20` (`turn.failed`, `step.completed`).

**eve.** Хуки зовутся после канала и записи в поток, с ожиданием, по одному событию
(`eve/packages/eve/src/execution/workflow-steps.ts:430`); у события есть `meta.id`
(одна печать на событие, `protocol/message.ts:1694-1700`).

**iva-core.** `server.ts:359-371`, вызов — `void dispatchHooks` (`server.ts:499`).

**Вердикты.**

| Обещание | Вердикт |
|---|---|
| Хуки по типу и `*` | держит: `server.ts:361-368`. |
| Ожидание и порядок | изменено: без ожидания (`server.ts:499`). Следствие: строки Trace и расхода одного хода могут лечь не по порядку, а Trace о `turn.completed` — после следующего хода. |
| `meta` события | ВЫКИНУТО: `meta` не ставится (`types.ts:564`, необязательное). Следствие: в Иве `meta` не читается — не задето. |
| `subagent.event` | изменено: не шлётся, субагентов нет. Следствие: ветки `trace.ts:547-552` и `usage.ts:147-170` мертвы. |

### 12. `eve/instructions` — `defineDynamic`, `defineInstructions`

**Что берёт Ива.** 11 динамических инструкций на `turn.started`; две из них с
`role: "user"` (`agent/instructions/now.ts:38`, `agent/instructions/41-helper-outcomes.ts:11`).
**eve.** Новая карта на каждый ход, системные куски держатся до конца хода, куски `user`
ложатся в историю перед ходом
(`eve/packages/eve/src/context/dynamic-instruction-lifecycle.ts:100-165`,
`execution/workflow-steps.ts:520-524`).
**iva-core.** `server.ts:118-165`, вставка `user`-кусков перед сообщением хода —
`server.ts:526-531`.

**Вердикт.** держит для контракта Ивы: та же точка (`turn.started`), те же роли,
`user`-куски так же остаются в истории. Уточнение сверки T2377: eve тоже ограничивал
динамические инструкции границами session/turn (`eve/packages/eve/src/dynamic/definition.ts:28-34`),
поэтому претензия Neon снята как регрессия относительно eve; сам fallback `step.started`
в iva-core вызывается один раз на `turn.started` (`server.ts:184-187`), но текущие инструкции
Ивы слушают `turn.started`. При этом eve писал ошибку резолвера в журнал
(`eve/packages/eve/src/context/dynamic-instruction-lifecycle.ts:145-169`), а iva-core глотает
её молча (`server.ts:184-189`, источник: Neon).

### 13. `eve/instrumentation` — `defineInstrumentation`

**Что берёт Ива.** `agent/instrumentation.ts:39-117`: `recordInputs: false`,
`recordOutputs: false` (`:40-41`) — чтобы содержимое ходов не попало в телеметрию — и
`setup()` до приёма HTTP (`:42-116`: TZ, `ASSISTANT_DATA_DIR`, миграция расписаний после
проверки здоровья). OTel-экспортёр Ива не регистрирует (`agent/instrumentation.ts:22-26`).

**Машины и обещания eve.**

- `defineInstrumentation` помечает объявление
  (`eve/packages/eve/src/public/instrumentation/index.ts:199-203`); поля `functionId`,
  `events["step.started"]`, `recordInputs`/`recordOutputs` (по умолчанию `false`),
  `traceChannelRequests`, `setup` (`index.ts:146-182`).
- Сгенерированный плагин сервера на старте регистрирует конфиг и ждёт `setup(context)` до
  первого запроса, ошибку не перехватывает
  (`eve/packages/eve/src/internal/application/compiled-artifacts.ts:511-526`,
  `eve/packages/eve/src/instrumentation/config.ts:15-35`).
- `recordInputs`/`recordOutputs` уходят в `experimental_telemetry` каждого вызова модели с
  `isEnabled: true` (`config.ts:24-29`, `eve/packages/eve/src/instrumentation/runtime.ts:349-362`,
  `:383-395`); без экспортёра спаны никуда не пишутся.

**iva-core.** `defineInstrumentation` — `packages/iva-core/src/definitions.ts:236-240` (тип
знает только `setup`); загрузка — `server.ts:263-268`; вызов — `server.ts:343-347`.

**Вердикты.**

| Обещание | Вердикт |
|---|---|
| `setup()` до приёма запросов | держит: `await` до `listen` (`server.ts:343-347`); аргумента `context` нет, `setup()` Ивы его не берёт. |
| Ошибка `setup()` | изменено: пишется в журнал, сервер стартует (`server.ts:344-346`). Следствие: не задето — `setup()` Ивы ловит свои ошибки сам (`agent/instrumentation.ts:73-116`). |
| `recordInputs: false`, `recordOutputs: false` | держит: поля не читаются, телеметрии AI SDK нет вовсе — в `streamText` нет `experimental_telemetry` (`tool-loop.ts:355-361`). Содержимое ходов никуда не пишется, как Ива и задумала. |
| Телеметрия вызова модели (`isEnabled`, `functionId`, `events["step.started"]`, `traceChannelRequests`) | изменено: ничего из этого нет. Следствие: Ива этих полей не задаёт — сейчас не задето; подключить OTel-экспортёр к ходам модели теперь нечем. |

### 14–15. `eve/sandbox`, `eve/sandbox/just-bash` — `defineSandbox`, `justbash`

**Что берёт Ива.** `agent/sandbox.ts:9-11`: песочница just-bash «только для стейджинга
вложений и сидинга файлов скиллов» (`agent/sandbox.ts:4-8`).
**eve.** `execution/sandbox/*`; файлы динамических скиллов лежат в песочнице
(`eve/packages/eve/src/execution/tools/load-skill.ts:31-38`).
**iva-core.** `definitions.ts:119-234` описывает just-bash, но `loadAgentApp` файл
`agent/sandbox.ts` не грузит и `create()` никто не зовёт; `getSandbox` всегда отказывает
(`server.ts:494`).

**Вердикт.** изменено: песочницы нет. Следствие: вложения не задеты (вход 8), файлы
скиллов не сеются (вход 17).

### 16. `eve/schedules` — `defineSchedule`

**Что берёт Ива.** Четыре расписания с `run({ waitUntil })`:
`agent/schedules/jobs-watchdog.ts:10-14`, `memory-night.ts:6-9`, `proactive.ts:17-21`,
`reminders.ts:16-22`.

**eve.** Расписание — задача Nitro. Диспетчер ждёт все `waitUntil` до конца задачи
(`eve/packages/eve/src/internal/nitro/routes/schedule-task.ts:58-62`,
`channel/schedule.ts:84-115`). Nitro не запускает задачу с тем же именем, пока прошлая жива
(`node_modules/nitro/dist/runtime/internal/task.mjs:13-39`, nitro 3.0.260610-beta, вне git).

**iva-core.** `croner` без защиты, `waitUntil` — `void` (`server.ts:1176-1193`); при
`IVA_HEALTH_PROBE` расписания не стартуют (`server.ts:1178`).

**Вердикт.** изменено: наложение запусков движок больше не запрещает. Следствие: держат
только собственные замки Ивы — бронь Job (`JobRun.tla`, `agent/lib/schedule-runner.ts`) и
сериализация тика напоминаний (`agent/schedules/reminders.ts:25`); расписание без
своего замка стартует поверх живого.

Расписания `markdown` и `to(channel).send(...)` (источник: T2346): тип iva-core знает только
`cron` и `run` (`packages/iva-core/src/types.ts:603-607`), в eve оба пути были
(`eve/packages/eve/src/channel/schedule.ts:42-48`, `:82-90`). Изменено; не задето — все четыре
расписания Ивы — `run({ waitUntil })`.

### 17. `eve/skills` — `defineDynamic`, `defineSkill`

**Что берёт Ива.** Живые скиллы владельца и плагинов на каждый ход
(`agent/skills/custom.ts:67-75`); у записи поля `description`, `markdown`, `files`
(`agent/lib/custom-skills.ts:29-34`).
**eve.** `load_skill` для динамического скилла читает пакет из песочницы, для авторского —
`markdown` (`eve/packages/eve/src/execution/tools/load-skill.ts:21-46`).
**iva-core.** Каталог в system-части — `server.ts:560-588`; `load_skill` отдаёт
`skill.content` и имена файлов (`tool-broker.ts:435-451`).

**Вердикт.** изменено (сверка T2377; было «ВЫКИНУТО» до T2368): `markdown` динамического
скилла разбирается в `content` (`server.ts:152-172`, `:560-571`), поэтому текст скилла доходит.
Остаются отличия, подтверждённые списком Neon: параметр `load_skill` называется `name`, а не
`skill` (`tool-broker.ts:303-311`, `:435-451`), файлы пакета возвращаются только именами, а
`normalizeSkillPackage` в рантайме не вызывается (`skills.ts:6-29`).

### 18. `eve/core/tool-loop` — `getActiveBrokerEnv` (в тестах ещё `runToolLoop`, `createToolLoopHarness`, `classifyModelCallError`, `emitRecoverableFailedTurn`)

**Что берёт Ива.** ACP-модель берёт адрес и токен брокера, эпоху свёртки и колбэк прогресса
из `AsyncLocalStorage` текущего шага (`agent/provider.ts:56`, `:993-1003`, `:1078-1081`).
**В eve** входа не было; цикл шагов был `eve/packages/eve/src/harness/tool-loop.ts`.
**iva-core.** `tool-loop.ts:21-27`, установка — `tool-loop.ts:345-353`.
**Вердикт.** новое. Машина цикла шагов — P2.

### 19. `eve/core/compaction` — `compactMessages`, `renderResumptionReplay` (только тесты)

**В eve** входа не было; свёртка — `eve/packages/eve/src/harness/compaction.ts`,
фоновая — `harness/background-compaction.ts`.
**iva-core.** `packages/iva-core/src/compaction.ts`.
**Вердикт.** новое. Отличия от eve, которые задевают Иву:

| Обещание eve | Вердикт |
|---|---|
| Прошлый пересказ идёт отдельным блоком (`harness/compaction.ts:370-391`) | изменено: блок всегда `(none)` (`compaction.ts:436-438`), прошлый пересказ попадает в стенограмму как обычное сообщение и режется до 3 800 знаков (`compaction.ts:253`). Следствие: каждая свёртка теряет хвост прошлого пересказа — факты старше двух свёрток тают. Вернули в T2383: прошлый пересказ — блоком целиком, инвариант `PriorCheckpointWhole` (`specs/CompactionTranscript.tla`). |
| Хвост без следов инструментов (`harness/compaction.ts:398-420`) | изменено: хвост хранит `tool`-сообщения, режется только по границе `tool` (`compaction.ts:217-225`). Следствие: держит пары вызов/результат, хвост тяжелее. |
| Фоновый пересказ сверяется отпечатком истории (`harness/background-compaction.ts:63-67`) | изменено: сверка по эпохе и числу сообщений (`tool-loop.ts:29-64`, `:508`). Следствие: покрыто `specs/AcpCompactionRotation.tla`. |
| Описание в `CONTEXT.md`: «`/compact` ставит пометку, своей свёртки между ходами у Ивы нет» | изменено: `/compact` сворачивает сразу (`server.ts:703-860`), фоновая свёртка идёт между ходами (`tool-loop.ts:481-535`). Следствие: глоссарий отстал от кода. |
| Свёртка не задерживает шаг: готовое применяется, недоделанное только планируется (`harness/tool-loop.ts:1184-1187`, `:3643-3645`) (источник: T2346) | изменено: перед шагом iva-core сворачивает синхронно (`tool-loop.ts:273-316`, `await compactMessages` — `:288`). Следствие: ответ владельцу ждёт вызова модели-пересказчика. |
| Неудачный пересказ отклоняется, история остаётся (`harness/tool-loop.ts:3620-3626`) (источник: T2346) | изменено: автоматическая свёртка шла с `allowFallback` по умолчанию (`compaction.ts:374`; вызовы — `tool-loop.ts:288-293`, `:502`), ошибка или пустой ответ модели давали детерминированный пересказ (`compaction.ts:448-457`); строгая была только `/compact` (`server.ts:787`). Вернули в T2386: строгий режим по умолчанию (`allowFallback = false`), сбой или «Стоп» оставляют историю и ждут роста (`failedAttemptInputTokens`), инварианты `SummarizerFailureKeepsHistory`, `CancelDuringCompactionKeepsHistory`, `NoRetryWithoutGrowth` (`specs/CompactionFailure.tla`). |

### 20. `eve/core/tool-broker` — `ToolBroker`, `createActionResultEvent` (только тесты)

**В eve** входа не было; инструменты собирались в `harness/tools.ts` и
`execution/node-step.ts`. ACP-агент ходит в брокер по HTTP `/iva/v1/broker/*`
(`server.ts:958-986`) с токеном из входа 18.
**Вердикт.** новое; машина грантов — P2.

### 21. `eve/core/server` — `startIvaServer` (только тесты)

**В eve** входа не было: хостом был Nitro, сессией — durable workflow
(`eve/packages/eve/src/execution/*`). Боевой вход сервера пишет `packages/iva-core/bin/eve.js:103-114`.
**Вердикт.** новое; машины сессий, очереди и потока — P2.

### 22. `eve/core/mcp-client` — `rankConnectionTools` (только тест)

**В eve** входа не было; поиск связей — `eve/packages/eve/src/execution/tools/connection-search.ts`.
**Вердикт.** новое; клиент — вход 9.

## Класс T2334: граница хода и запрос ввода

Обещание eve: поток хода кончается на `session.waiting`, `session.completed` или
`session.failed` (`eve/packages/eve/src/protocol/message.ts:797-804`); каждый исход хода
заканчивается одним из них (`harness/emission.ts:166-240`, `harness/cancelled-turn-emission.ts:25`);
ход, ждущий человека, шлёт `input.requested`, ответ — `input.resolved`
(`protocol/message.ts:268-305`); ход на пределе сессии паркуется запросом ввода
`kind: "session-limit"` (`harness/session-limit-continuation.ts:15-18`).

Кто в Иве на это опирается:

- `scripts/lib/reminder-turn.ts:296-310` (граница), `:249-263` (`session-limit`), `:461-469`
  («stream ended without a session boundary»);
- `agent/lib/helper-snapshot.ts:18-26` (`input.requested` → `failed`, «помощник ждал
  ответа»), `:49` (`sequence` у `turn.*`);
- `agent/channels/telegram.ts:616-655` (вопрос и его закрытие), `:732-746` (`session.waiting`);
- `agent/lib/run-status.ts:580` и `agent/lib/telegram-acceptance.ts:694` (открытые запросы
  решают, reply — ответ или новое сообщение);
- `agent/hooks/trace.ts:221-234` (учёт открытых запросов).

| Событие | eve, 951deb0c | iva-core, 03895940 | iva-core, c3835f97 | Вердикт на c3835f97 |
|---|---|---|---|---|
| `session.waiting` после `turn.completed` | да | да | да (`server.ts:608-612`) | держит |
| `session.waiting` после `turn.cancelled` | да | нет | да (`server.ts:591-595`, `:628-632`) | держит |
| `session.failed` после `turn.failed` | да или `session.waiting` | нет | да, всегда (`server.ts:645-654`) | изменено: восстановимый провал тоже терминальный. Следствие: сбой модели снимает очередь и исходы помощников всей сессии (вход 1) |
| Поток ждёт границу `session.*` | да | закрывался на `turn.*` | да (`server.ts:1068-1113`) | держит |
| `sequence` у `turn.*` | да | нет у `completed`/`cancelled`/`failed` | да | держит (сдвиг на единицу — вход 1) |
| `input.requested` / `input.resolved` | да | нет | нет на c3835f97 | Вернули в T2572: есть для HITL `ask_question` (`server.ts` `inputRequestedEvent`, `acceptInputResponses`). Ветка `kind: "session-limit"` остаётся выкинутой намеренно отдельной строкой ниже |
| `input.requested` `kind: "session-limit"` | да | нет | нет | ВЫКИНУТО намеренно (`d86a661a`): предела сессии нет. Следствие: ветка `reminder-turn.ts:249-263` мертва, её можно снять |

На `03895940` (после отката `7acd039a`) iva-core слал `session.waiting` только после
`turn.completed`, а поток закрывался на `turn.*`. Отменённый и проваленный ход напоминания
падал с «stream ended without a session boundary»; `03895940` обходил это в `reminder-turn`,
принимая `turn.completed` за границу, и спасал только завершённый ход. Потом `ce04b4f2`
откатил обход, а `c3835f97` заново применил `cc10e9d8`: iva-core шлёт `session.*` на всех
исходах, поток ждёт границу. Хвост класса на `c3835f97` — запрос ввода: его нет.

## P2. Новые неявные машины iva-core

Каждая — состояние, которое iva-core держит само и которого в eve не было в таком виде.

### Сессия — `SessionManager.status`

`packages/iva-core/src/sessions.ts:14-26`. Состояния: `idle`, `running`, `waiting`, `reset`.

- `idle → running` — `beginTurn` (`sessions.ts:196-208`); `running → idle` — `endTurn`
  (`sessions.ts:210-220`); любое → `reset` — `reset` (`sessions.ts:243-259`).
- `waiting` объявлено и нигде не ставится.
- Холодная загрузка после рестарта: `running → idle`, `backgroundInFlight → false`
  (`sessions.ts:84-93`).
- Файл с `status: "reset"` читается как «сессии нет» (`sessions.ts:83`).
- Сверка T2377: гонка одного `.tmp` имени из списка Neon не подтверждена —
  `writeFileSync`+`renameSync` в одном процессе не переплетаются (`sessions.ts:36-40`), а у разных
  процессов различается pid. Подтверждённая часть (источник: Neon): `save()` после `reset()`
  может создать файл заново (`sessions.ts:148-158`, `:243-259`).
- Инварианты-кандидаты: один активный ход на сессию; после `reset` ни один ход не
  пишет историю сессии; `status = running` ⇒ ход есть в `activeTurns`.

### Активный ход и отмена — `activeTurns`

`sessions.ts:28-32`, `:46`. `cancelTurn` (`sessions.ts:222-233`): нет сессии →
`no_active_session`; нет хода → `no_active_turn`; чужой `turnId` → `already_settled`;
иначе отзыв гранта и `abort` → `cancelling`. Счётчик ходов `turnSeq` растёт до создания
`turnId` (`sessions.ts:203`).

### Очередь сессии — `sessionQueues`

`server.ts:664-694`. Цепочка промисов на сессию: ходы и `/compact` (`server.ts:707`)
идут строго по одному, ошибка не рвёт цепочку, хвост удаляется, когда цепочка пуста.
`cancel`/`steer` сначала отменяют текущий ход (`server.ts:686-688`). Склейки нет (вход 5).

### Токены продолжения — `continuations.json`

`sessions.ts:48-69`, `:131-146`, `:254-257`. Карта «токен → сессия» на диске. `rekey`
добавляет токен, старые не убирает (`sessions.ts:143-146`); сброс удаляет все токены
сессии. В группах каждый ответ бота добавляет запись (`packages/iva-core/src/telegram.ts:771-780`),
карта растёт без предела. В eve перепривязка снимала прежний алиас
(`eve/packages/eve/src/execution/session-command-inbox.ts:308-328`), здесь все алиасы живы
(сверка T2347, источник: T2346; вход 8).

### Журнал и поток событий

`sessions.ts:161-194`, `server.ts:1044-1114`. В журнале не больше 400 событий
(`sessions.ts:34`), дельты `message.appended`/`reasoning.appended` не хранятся
(`sessions.ts:164-169`). Поток закрывается, когда одновременно: сессия не `running`,
очереди нет, в журнале есть граница (`server.ts:1122-1131`, `:1148-1159`); живой подписчик
закрывается на первой новой границе (`server.ts:1141-1147`). Сверка T2377: проверка действительно
смотрит весь сохранённый журнал (`server.ts:1122-1127`), но риск Neon о преждевременном закрытии
нового хода не подтверждён — `beginTurn` ставит `running` до ответа `/send` (`server.ts:516-520`),
а очередной ход удерживает `sessionQueues` (`server.ts:718-747`); для уже завершённого хода
закрытие после переигровки буфера является штатным исходом этого протокола.

### Гранты брокера — `ToolBroker.grants`

`packages/iva-core/src/tool-broker.ts:230`, `:246-281`. Грант выдаётся на ход
(`server.ts:541-550`), отзывается в `finally` (`server.ts:657`) и при отмене
(`sessions.ts:230`). Отзыв делает `abort` контроллера хода (`tool-broker.ts:258-264`).
Срок — 30 минут (`tool-broker.ts:252`); `verifyGrant` удаляет протухшие при проверке
(`tool-broker.ts:266-281`). Следствие: ход ACP дольше 30 минут получает 401 на вызовы
инструментов через HTTP-брокер, хотя ход жив; вызовы из AI SDK идут мимо проверки
(`tool-loop.ts:197-199`).

### Свёртка — `SessionCompactionState`

`tool-loop.ts:86-96`, `:23` (`activeBackgroundCompactions`, память процесса). Поля:
`compactionEpoch`, `manualRequested`, `backgroundInFlight` (в файл не пишется,
`sessions.ts:153-154`), `pendingSummary`/`pendingCompactedCount`/`pendingAtMessageCount`,
`lastKnown*`. Переходы: пересказ перед шагом (`tool-loop.ts:270-316`), фоновый пересказ
после хода (`tool-loop.ts:481-535`), применение готового (`tool-loop.ts:29-64`), `/compact`
сразу (`server.ts:703-860`), ожидание фонового при `/compact` (`tool-loop.ts:259-268`).
Модель: `specs/AcpCompactionRotation.tla`. `sessions.requestCompaction`
(`sessions.ts:235-241`) нигде не зовётся. Сверка T2377 (источник: Neon): фоновый вызов
`compactMessages` идёт без `abortSignal` (`tool-loop.ts:502-506`), поэтому переживает reset/close;
применённый фоновый чекпоинт имеет маркер `<!-- eve:compaction-checkpoint -->` (`tool-loop.ts:43-55`),
а ручной `/compact` ждёт пару сообщений с `COMPACTION_CHECKPOINT_MARKER` (`server.ts:750-756`),
поэтому ручной путь не понимает формат фонового чекпоинта.

### Цикл шагов

`tool-loop.ts:230-538`. Шаг: отмена? → модель → свёртка перед шагом → `step.started` →
до трёх попыток вызова модели с паузами 5 и 10 с (`tool-loop.ts:338-427`, классификатор —
`:142-181`) → история → `step.completed` → `message.completed`, если был текст → выход,
если `finishReason` не `tool-calls`. Точки отмены: `tool-loop.ts:231`, `:264`, `:339`, `:363`.
Повторная попытка шлёт дельты заново: канал получает текст прерванной попытки дважды
(`tool-loop.ts:342`, `:379-383`). Инструменты AI SDK выполняет внутри потока
(`tool-loop.ts:197-199`), поэтому сбой потока после вызова инструмента повторит и вызов —
проверить в B на инструментах с побочным действием (отправка, запись в Vault). Сверка T2377
(источник: Neon): пауза между попытками — голый `setTimeout` без подписки на abort
(`tool-loop.ts:421-425`), поэтому `/stop` может ждать до 10 секунд.

### Список дел — `grant.todos`

`tool-broker.ts:45`, `:453-477`. Живёт ровно один ход (вход 3).

### Кеш MCP

`mcp-client.ts:124-262`. После T2369 это сессионная машина Streamable HTTP: общее
`initialize`-рукопожатие (`mcp-client.ts:148-185`), повтор после потери сессии (`:187-215`),
кеш списка на 30 с (`:228-255`) и дедупликация записи об ошибке на 10 минут (`:217-223`).
При ошибке после первого успеха модель продолжает видеть прошлый `cachedTools` (`:251-255`;
сверка T2377, источник: Neon).

### Сброс крупных ответов инструментов — `capToolOutputWithSpill` (источник: Neon)

`tool-broker.ts:14-16`, `:131-159`, `:396-399`. Ответ больше 24 KiB заменяется объектом
`{ truncated, originalBytes, fullOutputFile, hint, head, tail }` и пишется в
`data/tool-outputs/`. Файлы не удаляются самим iva-core, а потребитель, который ждёт исходную
схему результата и не проверяет `truncated`, получает обёртку вместо неё.

### Процессный ESM-резолвер `.js` → `.ts` (источник: Neon)

`server.ts:8-32`, `:199-200`. Модульный флаг `tsResolveHookInstalled` и `registerHooks`
подменяют отсутствующие `.js`-спецификаторы соседними `.ts` один раз на процесс перед загрузкой
`agent/`. Это процессное состояние вне сессии; ошибочная подмена затрагивает все импортированные
модули агента.

### Расписания

`server.ts:1176-1201`. `croner` на каждое расписание; остановка — `close()`; без защиты от
наложения (вход 16).

### Состояние канала в сессии

`server.ts:513-515`, `:421-459`. `channelState` сливается с `opts.state` на каждом `send`;
обработчик события получает тот же объект и сохраняет сессию после себя
(`server.ts:438-456`). Параллельные обработчики пишут один объект без порядка (вход 5).
Сверка T2377 (источник: Neon): токен продолжения не неймспейсируется именем канала
(`server.ts:934-981`; eve использовал `${channelName}:${token}`), `ctx.channel.metadata`
не заполняется, а `opts.attachments` в `runSessionTurn` не читается (`server.ts:502-515`).
Хуже того, webhook Telegram каждый раз поднимает `initialTelegramState` с пустыми
`hitlCallbacks`, `pendingAuthMessageIds` и `pendingFreeformReplies` (`telegram.ts:732-742`,
`:909-919`), а поверхностное слияние в `runSessionTurn` затирает накопленные поля состояния.

## P3. Подсистемы с состоянием и модели в specs/

Вход для задач B. «Модель есть» — файл в `specs/`; «расходится» — модель описывает eve или
код до R277, и её надо сверить с iva-core.

| Подсистема с состоянием | Код | Модель в specs/ | Что сверить или смоделировать |
|---|---|---|---|
| Машина событий хода и граница | `server.ts:454-662`, `tool-loop.ts:207-541` | `SessionTurn.tla` (T2337, сторона iva-core), `TurnLifecycle.tla` (сторона клиента), `ReminderSilence.tla` | Смоделировано: находки F1–F12 — `docs/state-machines/findings/session-turn.md` |
| Итог фонового хода | `server.ts` (`turn.completed/failed/cancelled`), читатель `scripts/lib/reminder-turn.ts` | `BackgroundTurnResult.tla`, `specs/background-turn-result-check.sh` | смоделировано в T2392: у хода один итог ядра — `text`, `iva:none` или провал с причиной; before и мутанты ломают `ReadMatchesTruth`/`FailureNamed` |
| Восстановимый провал хода (источник: R286 D7) | `server.ts:656-683` (`catch` хода), классификатор `tool-loop.ts:142-181`; читатель `scripts/lib/reminder-turn.ts:276-283` | `SessionTurn.tla`: `SessionTurn.cfg`, мутант `SessionTurn-mut-recoverable-fails` | вернули в T2387, инвариант `RecoverableFailureWaits`: временный сбой модели — `turn.failed` → `session.waiting`, `session.failed` только на терминальном провале |
| Сессия, активный ход, отмена, сброс | `sessions.ts`, `server.ts` (`enqueueSessionTurn`) | `SessionTurn.tla` (T2337); Ива-сторона сброса — `ResetEpoch.tla` | Смоделировано: `status`, `activeTurns`, `reset` посреди хода, холодная загрузка; I-78 и F12 (I-08) — вернули в T2439, инвариант `QueuedTurnEndsVisibly`, `NoFileAfterReset` (`SessionTurn.cfg`; мутанты `-mut-reset-race`, `-mut-save-after-reset`) |
| Очередь сессии и политика хода | `server.ts` (`enqueueSessionTurn`, `resumePendingTurns`), `sessions.ts` (`pendingTurns`) | `SessionInbox.tla`, `specs/session-inbox-check.sh`; `QueueDrain.tla` (Bridge) | Смоделировано в T2338 (`findings/inbox.md`); I-11 (F1) — вернули в T2468, инвариант `NoLoss` (`SessionInbox-durable-inbox.cfg`; откат правки — `SessionInbox-crash.cfg`) |
| Доставка событий каналу и хукам | `server.ts:381-457`, `:544-553` | `ChannelDelivery.tla` (R280-B; режим `queue` — T2382), `specs/channel-delivery-check.sh`; сторона Ивы — `TelegramProgress.tla`, `ProgressMessage.tla`, `ChatRecord.tla`, `DraftStop.tla` | вернули в T2382, инвариант `OutcomeNotRetold` (и `HelperMarkedAfterReply`, `LiveTurnClaimed`, `DraftOfLiveTurn` в `ChannelDelivery-queue.cfg`) |
| Вопрос владельцу (HITL) | `tool-loop.ts` (`extractAskQuestionCalls`), `server.ts` (`pendingInputs`, `respond`, freeform), `agent/lib/telegram-question.ts`, `agent/channels/telegram.ts:616-655` | `InputQuestion.tla`, `specs/input-question-check.sh`, `specs/input-question-replay.ts` | вернули в T2572, инварианты `NoGuessWhenAsking`, `AnswerNotLost`, `AnswerOnce`, `NoLiveButtonsAfterAnswer`, `ReplyIsAnswer`; P1–P3 — `scripts/iva-core-input-question.test.ts` |
| Предел хода и последний шаг | `server.ts:601-605`, `:655`, `tool-loop.ts:232`, `:327-332`, `:547` | `TurnLimitCompaction.tla` (режим iva-core), `AcpCompactionRotation.tla` (`LimitTurnEndsWithText`), `SessionTurn.tla`; `HelperRun.tla` | вернули в T2385, инвариант `NoDanglingToolCalls`, `LimitNamed` (`SessionTurn.cfg`), `LimitTurnEndsWithText` (`AcpCompactionRotation.cfg`) |
| Свёртка и ротация ACP | `tool-loop.ts:23-96`, `:259-316`, `:481-535`, `compaction.ts`, `server.ts:703-860` | `AcpCompactionRotation.tla` (расширена в T2340), `AcpSessionLifecycle.tla` | Сверено в T2340: находки 1–3 и 5 в `findings/limit-compaction.md`; скилл `specs/skills/iva-verify-limit-compaction`; находка 2 (D3) — вернули в T2384, инвариант `CoreKeepsNewestCheckpoint` (мутант `-prestep-keeps-pending`); L1 — вернули в T2398 (страж `isSessionActive` в обработчике фоновой свёртки, тест `scripts/core-reset-ghost.test.ts`; сброса в `AcpCompactionRotation.tla` нет — D4682); I-72 — вернули в T2434, инвариант `UnifiedCheckpointMarker` (мутант `-split-checkpoint-marker`, повтор в `specs/limit-compaction-replay.ts`, тест `scripts/core-checkpoint-marker.test.ts`) |
| Стенограмма пересказчика и прошлый пересказ | `compaction.ts`: `formatTranscriptForSummary`, `splitPreviousCheckpoint`, `compactMessages` | `CompactionTranscript.tla` (T2383) | вернули в T2383, инварианты `EveryOlderMessageSummarized` (D2), `PriorCheckpointWhole` (D4) |
| Сбой и «Стоп» пересказчика (D6) | `compaction.ts`: `compactMessages`, `shouldCompact`; `tool-loop.ts`: pre-step и фоновая свёртка; `server.ts`: `compactSessionNow` | `CompactionFailure.tla` (T2386) | вернули в T2386, инварианты `SummarizerFailureKeepsHistory`, `CancelDuringCompactionKeepsHistory`, `NoRetryWithoutGrowth` |
| Гранты брокера | `tool-broker.ts:246-281` | нет | Новая модель: срок 30 минут против долгого хода ACP, отзыв и `abort` |
| Токены продолжения | `sessions.ts:131-146`, `telegram.ts:771-780` | `GroupAndAssignments.tla` (группы со стороны Ивы) | Новая модель: рост карты, сброс, `rekey` в группах |
| Расписания | `server.ts:1176-1193` | `JobRun.tla`, `ScheduleTool.tla`, `Proactive.tla`, `ReminderLifecycle.tla` | Сверить, что каждое расписание держит свой замок без защиты Nitro |
| MCP-связи | `mcp-client.ts` | `UserbotLogin.tla` (вход userbot), `PluginMode.tla` | Проверить `initialize`; модель не нужна, нужна правка или тест |
| Скиллы и `load_skill` | `server.ts:513-538`, `tool-broker.ts:435-451` | нет | Модель не нужна: правка поля `markdown` и тест |
| Монтаж кодового плагина: инструменты extension (D9) | `server.ts:234-248` (`agent/extensions/<ns>.ts`), `:28-36` (папка пакета в mount), `bin/eve.js:180-191` (`extension build`) | нет | Модель не нужна: загрузка без состояния, как `load_skill`. Вернули в T2388, инвариант ExtensionToolsLoaded: каждый инструмент extension есть в `LoadedAgentApp.tools` как `<ns>__<tool>`, битый mount снимает только свой плагин. Проверка — `node --test scripts/lib/plugin-build-eve.test.ts`, `node docs/state-machines/findings/repro/extension-mount.ts` (выход 0) |
| Список дел `todo` | `tool-broker.ts:453-477` | нет | Решить, нужен ли список сессии |
| Помощник: снимок и отмена | `agent/lib/helper-tick.ts`, `helper-snapshot.ts`, `client.ts:258-338` | `HelperRun.tla`, `HelperOutcome.tla` | Сверить статусы отмены и окно журнала в 400 событий |
| Запись чата и Bridge | `agent/lib/run-status.ts`, `scripts/poller/*` | `ChatRecord.tla`, `QueueDrain.tla`, `MultiBotPoll.tla`, `RestartRecovery.tla`, `DeferredRestart.tla` | Сверить `RestartRecovery.tla`: карантина workflow-хранилища больше нет |
| Ход напоминания в записи чата при остановке сервиса (источник: R284) | `scripts/reminders/fire.ts` `chatWatch`, `releaseChat`; `agent/lib/telegram-turn-start.ts:94` `chatTakeOverPatch`; `scripts/lib/wf-store.ts:215`; `scripts/poller/queue.ts:1338` `reapStaleRuns` | `ChatRecord.tla`: `NoRetryOfClosedTurn`, `RetryAfterRestart` | Новая, в описи и находках T2337/T2342 не было: захват чата напоминанием сохраняет отметку `turnQuestion` прошлого хода, а SIGTERM остановки убивал ребёнка до снятия записи — жнец предлагал «Повторить» на отвеченный вопрос. Закрыто в T2370 (`releaseOnStop`); разбор — `findings/r284-false-retry.md`. Остаток: остановка без SIGTERM и ход напоминания, молчащий больше 30 минут на долгом инструменте; рядом F4 T2342 (`ReplyBeforeIdle`) |

## Сверка с независимым списком T2346

Сверка T2347 (W1093 п. 3). **A** — опись этого файла (T2336). **E** — независимое сравнение
`docs/state-machines/HIDDEN-SM.swe.md` (T2346, писалось вслепую к A), машины №1–№11 и N1, N2.
Код: eve — `951deb0c`, iva-core — база задачи `75548b70`; код iva-core на ней тот же, что на
`c3835f97` (между ними правились только файлы `docs/state-machines/`:
`git diff --stat c3835f97 75548b70`). Ссылки без пути — от `packages/iva-core/src/`; ссылки eve
— от `eve/packages/eve/src/` на `951deb0c`.

**Единицы счёта.** Строка A — строка таблицы вердиктов или вердикт входа целиком с итогом
«изменено» или «ВЫКИНУТО» (63), и ещё четыре строки «держит», которые задевает E: потолок
сессии, поток с границей, `turnPolicy` в `POST /eve/v1/session/:id`, якорь беседы. Всего 67.
Находка E — отдельное утверждение внутри машины E: 13 машин дают 28 находок.

| | Строки A | Находки E |
|---|---|---|
| всего | 67 | 28 |
| совпало | 15 | 12 |
| расходится | 6 | 7 |
| только у одной стороны | 46 (только у A) | 9 (только у E) |

Совпавшие строки A и находки E связаны «многие к одному»: шесть строк A про HITL — одна
находка E №6. Седьмое расхождение E (N1) спорит с машиной A из P2 «Гранты брокера», которая
в 67 строк не входит: её вердикт «новое».

**Что изменила сверка.**

- Вердикт исправлен у четырёх строк A: потолок сессии — «держит» → «ВЫКИНУТО намеренно»;
  `sessionTimeoutMs` — «изменено» → «ВЫКИНУТО»; `turnPolicy` в `POST /eve/v1/session/:id` —
  «держит» → «изменено»; якорь беседы — «держит» → «изменено». Строки в разделах входов
  исправлены, у них стоит пометка «сверка T2347».
- Семь находок только у E подтвердились кодом и внесены во входы 1, 5, 9, 16, 19 с пометкой
  «источник: T2346»: E2a, E5c, E7b, E9b, E9c, E10b, E11b.
- Две находки E сняты со ссылкой на код: E3b и E5b. Две поправлены в факте: E6b и N1.
  Вердикт E по MCP-рукопожатию («изменено») заменён вердиктом A («ВЫКИНУТО»).
- Все 46 строк только у A проверены по коду, ни одна не снята (таблица ниже).

### Машины E и их пары в A

| № | Машина или обещание | Что сказал A | Что сказал E | Решение по коду | Вердикт | Статус |
|---|---|---|---|---|---|---|
| E1 | Граница хода: поток кончается на `session.*` | держит (вход 2, класс T2334) | держит (№1) | eve `protocol/message.ts:798-804`; iva-core закрывает поток на `session.*` (`server.ts:1068-1077`, `:1087-1092`) и шлёт `session.*` после каждого исхода (`server.ts:591-595`, `:608-612`, `:628-632`, `:645-654`). | держит | совпало |
| E2a | Durable-водитель сессии и ящик команд exactly-once | отдельной строки нет; в P3 — «карантина workflow-хранилища больше нет» | ВЫКИНУТО (№2): рестарт теряет ход, отмену и очередь | Движок: eve хранит сессию durable-снимком (`execution/durable-session-store.ts:1-17`), команды читает ровно раз (`execution/session-command-inbox.ts:81-88`); в iva-core — очередь промисов в памяти (`server.ts:664-694`). Вред для Ивы уже, чем у E: при eve Ива сама уводила хранилище workflow в карантин после оборванного хода (`scripts/lib/wf-store.ts:275-303`, `specs/RestartRecovery.tla:2-5`), то есть возобновления хода у неё не было и тогда. Очередь Telegram живёт в Bridge и переживает рестарт (`scripts/lib/wf-store.ts:306-308`; Bridge копит сообщения, пока чат занят: `scripts/poller/routing.ts:390-395`). Файл сессии iva-core остаётся (`server.ts:349`), сообщение хода уже в истории (`server.ts:487-489`), `running` при загрузке становится `idle` (`sessions.ts:84-88`). Пропадает только то, что уже лежало в `sessionQueues`. | ВЫКИНУТО на уровне движка; для Ивы — потеря очереди в памяти | только у E → вход 5 |
| E2b | Холодная загрузка: `running → idle`, сброс флага фоновой свёртки | P2 «Сессия» | то же (№2) | `sessions.ts:84-93` | новое (P2) | совпало |
| E3a | Перепривязка токена продолжения (`rekey`) | якорь беседы — держит (вход 8); в P2 — старые токены не убираются | изменено (№3): старый алиас не уходит в отставку | eve снимает прежний алиас: `execution/session-command-inbox.ts:308-328` (`disposeHook` — `:316`, `retired` — `:327`). iva-core только добавляет `newToken → sessionId` (`sessions.ts:143-146`); в группе токен появляется на каждый ответ бота (`telegram.ts:771-780`), reply идёт по токену того сообщения, на которое ответили (`telegram.ts:913-916`, `:937-941`). | изменено | расходится → вход 8 |
| E3b | Гонка двух запусков за один токен | — | №2, №3: у гонки нет арбитра | eve решал гонку нескольких workflow-ранов владением hook (`execution/workflow-entry.ts:208-228`). В iva-core один процесс: `resolveByToken(token) ?? create(...)` идёт без `await` (`server.ts:890-897`), второй запрос с тем же токеном находит уже созданную сессию. | гонки нет | только у E, снято по коду |
| E4a | `steer` во время хода | изменено: `steer` и `cancel` неразличимы (вход 5) | изменено (№4) | `server.ts:686-688` | изменено | совпало |
| E4b | `reject` | ВЫКИНУТО: есть в типе, нигде не обрабатывается (вход 5) | №4: «принимается» и идёт как `queue` | `types.ts:106`; всё, кроме `cancel` и `steer`, уходит в очередь (`server.ts:686-694`) | ВЫКИНУТО; в Иве не используется | совпало |
| E4c | Проверка `turnPolicy` в HTTP | держит (вход 6) | №4: eve принимает только `queue`/`steer`, iva-core всегда отвечает 202 | eve на чужое значение отвечает 400 (`eve-channel/request.ts:387-394`); iva-core берёт любую строку без проверки и отвечает 202 (`server.ts:1028-1035`). `send` к несуществующей сессии даёт 404 (`server.ts:1023-1026`), а не `session_not_active` (eve `execution/workflow-runtime.ts:378-386`). HTTP-клиент iva-core `turnPolicy` не шлёт (в `client.ts` совпадений нет), путь Telegram шлёт только `queue` и `steer` (`agent/lib/telegram-acceptance-wire.ts:24-28`). | изменено; в Иве не задето | расходится → вход 6 |
| E5a | Сброс посреди хода | изменено: сессия удаляется сразу, ход дописывает файл-призрак (вход 5) | изменено (№5): `/new` отвечает до остановки | eve для `reset` ждёт освобождения hook (`execution/workflow-runtime.ts:358-360`); iva-core — `sessions.ts:243-259`, роут `server.ts:1130-1132`, дописывание файла — `server.ts:583-584` | изменено | совпало |
| E5b | Отмена отвечает до фактической остановки | изменено — только имена статусов (вход 2; `/stop` во входе 5) | №5: `/stop` может вернуть успех до остановки | Это не новое: eve на `cancel` тоже отвечал сразу, ждал только `reset` (`execution/workflow-runtime.ts:358-362`), `cancel` давал `accepted` (`:372-373`). iva-core тоже отвечает сразу (`sessions.ts:230-232`). | держит по времени ответа; меняется имя статуса (строки A) | только у E, снято по коду |
| E5c | Каскад отмены на задачи (`tasks: true`) | — | №5: дочерние задачи не получают отмену | Ива просит каскад (`agent/lib/eve-cancel.ts:29-33`, `agent/lib/helper-tick.ts:39`); eve гасил задачи сессии (`execution/turn-control-receiver.ts:107-113`); iva-core флаг не читает, передаёт только `turnId` (`server.ts:871`, `:920-923`). Задач сессии в iva-core нет: инструменты идут внутри хода и получают его `abortSignal` (`tool-broker.ts:521-529`). | изменено; сейчас не задето | только у E → вход 5 |
| E6a | Вопрос владельцу и HITL | ВЫКИНУТО (входы 3, 5, 6, 8; класс T2334) | ВЫКИНУТО (№6) | `input.requested`/`input.resolved` есть только в типах (`types.ts:434-445`); `respond()` пуст (`server.ts:870`, `:901-910`); reply и кнопки Telegram уходят в него (`telegram.ts:954-972`, `:1000-1008`). | ВЫКИНУТО | совпало |
| E6b | Видит ли модель `ask_question` | не видит, вызов дал бы «Unknown tool» (вход 3) | №6: вызывает и получает ошибку вместо кнопок | В списке для модели (`tool-broker.ts:301-338`) `ask_question` нет, есть только описание (`tool-broker.ts:72`); ветке вызова нужен `grant.onAskQuestion` (`:498`), сервер его не задаёт (`server.ts:541-549`); вызов по имени — `Unknown tool` (`tool-broker.ts:526`). Прав A. | ВЫКИНУТО | расходится, решено в пользу A |
| E7a | Потолок входных токенов сессии и парковка `session-limit` | держит: Ива снимает потолок (вход 1); в классе T2334 — «ВЫКИНУТО намеренно (`d86a661a`)» | ВЫКИНУТО (№7) | На `951deb0c` Ива потолок не снимала: в `limits` нет `maxInputTokensPerSession` (`git show 951deb0c:agent/agent.ts`, строка 128). Значит, корневая сессия жила с потолком 40 млн (eve `execution/session.ts:15`, `:344-349`) и машиной парковки (`harness/session-limit-enforcement.ts:104-125`). Потолок снял `d86a661a` на линии iva-core (он не потомок `951deb0c`): `agent/agent.ts:131`. В iva-core поле есть только в типе (`types.ts:589`). | ВЫКИНУТО намеренно | расходится → вход 1 |
| E7b | Автопродолжение владельца на потолке сессии | — | №7: auto-continue с ручной свёрткой | eve: `harness/tool-loop.ts:1663-1684` по атрибуту `iva_session_limit_auto_continue`. Ива атрибут ставит до сих пор (`agent/lib/telegram-inbound.ts:371`), iva-core его не читает (в `packages/iva-core/src` совпадений нет). | ВЫКИНУТО намеренно, вместе с потолком | только у E → вход 1 |
| E8 | Срок жизни сессии `sessionTimeoutMs` | изменено: поле не читается (вход 1) | ВЫКИНУТО (№8): нет таймера, сигнала и rollover | eve: срок по умолчанию 30 суток (`execution/session-timeout.ts:2`), дедлайн ставится при старте (`execution/workflow-entry.ts:273-279`), workflow спит до него (`execution/session-timeout-workflow.ts:11-16`), приёмник превращает сигнал в `expired` (`execution/turn-control-receiver.ts:103-106`). В iva-core поле есть только в типе (`types.ts:587`). Ива ставит сутки (`agent/agent.ts:130`) и ждёт свежую сессию (`agent/agent.ts:123-127`). Механизма нет целиком, а Ива его настраивает — это определение «ВЫКИНУТО». Причина суток (реплей durable workflow) ушла вместе с workflow, поэтому вред — бессрочная сессия, а не зависший ход. | ВЫКИНУТО | расходится → вход 1 |
| E9a | Применение готового фонового пересказа | изменено: сверка по эпохе и числу сообщений (вход 19) | изменено (№9): нет hash и проверки префикса | eve сверяет длину и отпечаток префикса (`harness/tool-loop.ts:3601-3610`); iva-core — только число сообщений (`tool-loop.ts:34-42`) | изменено | совпало |
| E9b | Свёртка блокирует шаг модели | — (в P2 «пересказ перед шагом» без сравнения) | №9: ход ждёт суммаризацию | eve перед шагом только применяет готовое и не ждёт (`harness/tool-loop.ts:1184-1187`, `:3643-3645`); iva-core сворачивает перед шагом синхронно (`tool-loop.ts:273-316`, `await compactMessages` — `:288`). | изменено | только у E → вход 19 |
| E9c | Ошибка модели свёртки | — | №9: её скрывает детерминированный пересказ | В автоматической свёртке `allowFallback` по умолчанию `true` (`compaction.ts:374`; вызовы без флага — `tool-loop.ts:288-293`, `:502`): ошибка или пустой ответ модели дают `deterministicFallbackSummary` (`compaction.ts:448-457`). Строгая только `/compact` (`server.ts:787`). eve неудачный пересказ отклонял и ждал роста истории (`harness/tool-loop.ts:3620-3626`). | изменено | только у E → вход 19 |
| E9d | `todo` и read-before-write после свёртки | `todo` живёт один ход (вход 3) | №9: после checkpoint не восстанавливаются | eve после свёртки сбрасывает read-before-write и заново вставляет `todo` (`execution/compaction.ts:18-21`, вызов — `execution/node-step.ts:112`); в iva-core `todo` — поле гранта хода (`tool-broker.ts:251`), слежения read-before-write нет (в `packages/iva-core/src` совпадений нет) | изменено | совпало |
| E10a | MCP-рукопожатие | ВЫКИНУТО для прокси плагинов (вход 9) | изменено (№10) | `tools/list` и `tools/call` уходят без `initialize` (`mcp-client.ts:18-52`); прокси плагинов отвечает 400 «Server not initialized» (`services/mcp-proxy/proxy.ts:309-315`); `listTools` глотает ошибку (`mcp-client.ts:95-97`). Обещания eve (`runtime/connections/mcp-client.ts:54-89`) для плагинов нет, а Ива на него опирается. Userbot: `services/telegram-userbot/serve.py:259-269` не включает `stateless_http`, по умолчанию FastMCP его тоже не включает (библиотека вне git) — проверить живьём. | ВЫКИНУТО | расходится, решено в пользу A |
| E10b | Откат на SSE-транспорт | — | №10 | eve пробует SSE при 400, 404 и 405 (`runtime/connections/mcp-client.ts:73-89`, `:292-295`); iva-core шлёт только POST (`mcp-client.ts:25-34`). | изменено; не задето: прокси плагинов и userbot работают по streamable HTTP (`services/mcp-proxy/proxy.ts:300-317`, `services/telegram-userbot/serve.py:269`) | только у E → вход 9 |
| E10c | Ошибка списка инструментов | P2 «Кеш MCP»: прошлый кеш или пустой список | то же (№10) | `mcp-client.ts:75`, `:95-97` | изменено | совпало |
| E10d | Отказ токена и повторная авторизация | ВЫКИНУТО: `authorization.*` нет (вход 8) | №10: 401 не запускает повторную авторизацию | eve на 401 сбрасывает токен и бросает `ConnectionAuthorizationRequiredError` (`runtime/connections/mcp-client.ts:234-245`); iva-core бросает «HTTP 401» как обычную ошибку (`mcp-client.ts:36`), событий `authorization.*` не шлёт | ВЫКИНУТО | совпало |
| E11a | Запуск расписания и `waitUntil` | изменено: наложение не запрещено, `waitUntil` — `void` (вход 16) | изменено (№11) | eve ждёт `waitUntil` до конца задачи (`internal/nitro/routes/schedule-task.ts:58-62`); iva-core — `server.ts:1180-1189` | изменено | совпало |
| E11b | Расписания `markdown` и `to(...).send` | — | №11: больше не исполняются | Тип iva-core знает только `cron` и `run` (`types.ts:603-607`); в eve — `channel/schedule.ts:42-48`, `:82-90`. Все четыре расписания Ивы — `run({ waitUntil })` (`agent/schedules/jobs-watchdog.ts:12`, `memory-night.ts:8`, `proactive.ts:19`, `reminders.ts:18`). | изменено; в Иве не задето | только у E → вход 16 |
| N1 | Гранты брокера | P2: срок 30 минут бьёт по HTTP-брокеру ACP, вызовы AI SDK идут мимо проверки | новая (N1): любой инструмент дольше хода или 30 минут теряет доступ | Срок проверяет только `verifyGrant` HTTP-брокера (`tool-broker.ts:266-281`, `server.ts:958-964`). Путь AI SDK зовёт `executeTool` напрямую (`tool-loop.ts:197-199`), а тот смотрит только на отмену (`tool-broker.ts:361`). Конец хода гасит оба пути (`tool-broker.ts:258-264`, `server.ts:657`). Прав A. | новое; 30 минут — только для ACP | расходится, решено в пользу A |
| N2 | Очередь сессии в памяти | P2 «Очередь сессии» | новая (N2) | `server.ts:664-694` | новое | совпало |

### Строки A с парой в E

| Вход | Обещание A | Пара в E | Статус |
|---|---|---|---|
| 1 | Потолок сессии `maxInputTokensPerSession: false` (был «держит») | E7a | расходится |
| 1 | Срок жизни сессии `sessionTimeoutMs` | E8 | расходится |
| 2 | Поток хода с границей `session.*` (держит) | E1 | совпало |
| 3 | `ask_question` | E6b | расходится |
| 3 | `todo` сессии | E9d | совпало |
| 5 | `steer` | E4a | совпало |
| 5 | `reject` | E4b | совпало |
| 5 | `respond()` | E6a | совпало |
| 5 | Сброс посреди хода | E5a | совпало |
| 6 | `POST /eve/v1/session/:id` с `turnPolicy` (был «держит») | E4c | расходится |
| 6 | `inputResponses` в `POST /eve/v1/session/:id` | E6a | совпало |
| 8 | Якорь беседы в группах (был «держит») | E3a | расходится |
| 8 | Reply на бота → `respond()` → обратно в сообщение | E6a | совпало |
| 8 | Кнопки HITL | E6a | совпало |
| 8 | `input.requested`/`input.resolved` в канал | E6a | совпало |
| 8 | Авторизация связей (`authorization.*`) | E10d | совпало |
| 9 | Рукопожатие MCP | E10a | расходится |
| 16 | Расписания: наложение запусков и `waitUntil` | E11a | совпало |
| 19 | Фоновый пересказ сверяется отпечатком истории | E9a | совпало |
| T2334 | `input.requested`/`input.resolved` | E6a | совпало |
| T2334 | `input.requested` `kind: "session-limit"` | E7a | совпало |

### Строки, которые есть только у A: проверка по коду

E этих обещаний не называл. Каждое проверено по коду на тех же коммитах; вердикт A держится во
всех 46 строках.

| Вход | Обещание | Вердикт A | Проверка по коду |
|---|---|---|---|
| 1 | `compaction.thresholdPercent` агента | изменено | порог берётся из ответа резолвера (`server.ts:432-438`); `thresholdPercent` в `server.ts` и `tool-loop.ts` не читается (совпадений нет) |
| 1 | `reasoning` | ВЫКИНУТО | `streamText` без `reasoning` (`tool-loop.ts:355-361`); eve передавал его (`harness/tool-loop.ts:1511`) |
| 1 | Предел шагов `iva_max_steps` | изменено | без атрибута — 60 (`server.ts:552-556`); в eve без атрибута предела нет (`harness/tool-loop.ts:1142-1143`) |
| 1 | Последний шаг без инструментов | ВЫКИНУТО | цикл кончается на `maxSteps` (`tool-loop.ts:230`), инструменты в каждом шаге (`tool-loop.ts:359`); eve снимал их и давал указание (`harness/tool-loop.ts:1361-1371`) |
| 1 | Предел входных токенов `iva_max_input_tokens` | ВЫКИНУТО | в `packages/iva-core/src` совпадений нет; eve — `harness/tool-loop.ts:1144-1150` |
| 1 | `turn.completed.reason = "step-limit"` | ВЫКИНУТО | `server.ts:597-607` поля не шлёт; ждёт его `agent/lib/helper-snapshot.ts:83-86` |
| 1 | `session.started` | ВЫКИНУТО | есть только в `types.ts`, эмиссии нет |
| 1 | `message.received` | ВЫКИНУТО | есть только в `types.ts`, эмиссии нет |
| 1 | `step.failed` и восстановимый провал | изменено | ошибка хода — `turn.failed` + `session.failed` (`server.ts:633-655`); `step.failed` в `tool-loop.ts` только текст ошибки (`:432`) |
| 1 | `turnId` ↔ `sequence` | изменено | `turn_${turnSeq++}` (`sessions.ts:203`), `sequence` берётся после инкремента (`server.ts:473`) |
| 1 | `step.started.modelId` | изменено | шлётся `providerModelId` (`tool-loop.ts:318-322`); читается `modelId` (`agent/lib/helper-snapshot.ts:59-60`) |
| 2 | Индекс потока между ходами | изменено | GET `/stream` пишет все события сессии (`server.ts:1060-1067`), клиент индекса не шлёт (`client.ts:228`) |
| 2 | Снимок помощника | изменено | 400 событий (`sessions.ts:34`, `:150-152`), дельты не хранятся (`sessions.ts:164-169`) |
| 2 | Отмена `accepted`/`no_active_turn` | изменено | iva-core — `cancelling`/`already_settled`/`no_active_session` (`sessions.ts:222-233`); помощник ждёт `accepted` (`agent/lib/helper-tick.ts:131-133`) |
| 2 | `/compact` | изменено | свёртка сразу через очередь (`server.ts:703-711`, `:874`) |
| 3 | `stepIndex` и `sequence` действий | изменено | `stepIndex: 0` (`tool-broker.ts:370`) |
| 4 | Редиректы | изменено | на 3xx — исключение (`web-fetch.ts:179-185`) |
| 4 | Проверенный адрес = адрес соединения | изменено | `lookup` (`web-fetch.ts:90-96`), потом отдельный `fetch` по имени (`web-fetch.ts:170`) |
| 4 | Ответ не 2xx результатом | изменено | исключение без тела (`web-fetch.ts:186-188`) |
| 4 | Браузерный User-Agent | изменено | `Iva/1.0` (`web-fetch.ts:175`) |
| 5 | Порядок и ожидание обработчиков канала | ВЫКИНУТО | `void dispatchChannelEvent` (`server.ts:497-503`); eve ждал обработчик до записи в поток (`execution/workflow-steps.ts:395-408`) |
| 5 | Склейка сообщений во время хода | ВЫКИНУТО | каждое `send()` — отдельный ход (`server.ts:681-694`); eve склеивал буфер в одну доставку (`execution/parked-delivery-wait.ts:270-298`) |
| 5 | Политика по умолчанию | изменено | без `turnPolicy` — очередь (`server.ts:686`); в eve по умолчанию `steer` (`channel/types.ts:200`); прямой webhook передаёт `config.turnPolicy` (`telegram.ts:980`) |
| 5 | `clear()` | ВЫКИНУТО | `server.ts:872`, `:911` |
| 5 | Отмена хода из `/stop` | изменено | ответ `cancelling` (`sessions.ts:232`); клиент принимает только `accepted`/`no_active_turn` (`agent/lib/telegram-cancel-client.ts:49-53`) |
| 6 | `initiator` и `current` у auth | изменено | `send` переписывает оба (`server.ts:459-464`, `:1004`) |
| 7 | Обход и ошибка стратегии | изменено | любое исключение — голый 401 (`auth.ts:68-79`) |
| 7 | `localDev()` | изменено | нужен loopback в `Host`, `principalType: "developer"` (`auth.ts:35-50`) |
| 7 | `placeholderAuth()` | изменено | всегда `null` (`auth.ts:53-55`) |
| 7 | `vercelOidc()` | изменено | всегда `null` (`auth.ts:57-59`) |
| 8 | Отбрасывание сообщений ботов | изменено | отсеиваются только каналы (`telegram.ts:908`), боты идут в `onMessage` (`telegram.ts:906-922`) |
| 8 | Вложения через eve | изменено | `fetchFile` есть только в `types.ts` |
| 8 | `receive()` | ВЫКИНУТО | в `telegram.ts` нет (совпадение только `receiver_user_id`) |
| 9 | Верхнеуровневые `headers` связи | ВЫКИНУТО | тип знает только `auth.headers` (`types.ts:616-619`), заголовки собираются из них (`mcp-client.ts:61-67`) |
| 10 | Extension-монтаж | ВЫКИНУТО | `server.ts` про `agent/extensions` не знает (совпадений `extensions` нет) |
| 11 | Ожидание и порядок хуков | изменено | `void dispatchHooks` (`server.ts:499`); eve ждал (`execution/workflow-steps.ts:430`) |
| 11 | `meta` события | ВЫКИНУТО | поле необязательное (`types.ts:564`) и не ставится |
| 11 | `subagent.event` | изменено | есть только в `types.ts` |
| 13 | Ошибка `setup()` | изменено | пишется в журнал, сервер стартует (`server.ts:343-347`) |
| 13 | Телеметрия вызова модели | изменено | `experimental_telemetry` в `packages/iva-core/src` нет; `streamText` — `tool-loop.ts:355-361` |
| 14–15 | Песочница | изменено | `getSandbox` всегда отказывает (`server.ts:494`) |
| 17 | Тело динамических скиллов | ВЫКИНУТО | `load_skill` отдаёт `skill.content` (`tool-broker.ts:445-450`), у скилла владельца поле `markdown` (`agent/lib/custom-skills.ts:29-34`), динамические скиллы кладутся как есть (`server.ts:513-523`) |
| 19 | Прошлый пересказ отдельным блоком | изменено → вернули в T2383 | было: блок всегда `(none)` (`compaction.ts:436-438`), прошлый пересказ резался как сообщение (`compaction.ts:253`); инвариант `PriorCheckpointWhole` |
| 19 | Хвост без следов инструментов | изменено | граница хвоста сдвигается только мимо `tool` (`compaction.ts:217-219`) |
| 19 | Описание свёртки в `CONTEXT.md` | изменено | `CONTEXT.md:133-137` против `/compact` сразу (`server.ts:703-860`) и фоновой свёртки (`tool-loop.ts:481-535`) |
| T2334 | `session.failed` после `turn.failed` | изменено | `server.ts:645-654` |

## Сверка со списком Neon

Сверка T2377 (R285-B, W1108). **A** — опись этого файла. **N** — независимый список
`docs/state-machines/HIDDEN-SM.neon.md` (T2376), 31 машина P1 и 10 новых машин P2. Код:
eve — `951deb0c`; Ива и iva-core — база этой задачи `ff55910d`. На ней уже лежат исправления
T2368 (`load_skill`), T2369 (MCP handshake/headers), T2387 (recoverable failure) и T2388
(extension tools), поэтому часть формулировок N о состоянии `1769793c` сверена как исторически
верная, но снятая текущим кодом. После `ff55910d` в `origin/beta` уже вошли T2382–T2384
(доставка событий и стенограмма свёртки); они в пины этой сверки не входят и здесь не
переоцениваются. Ссылки без пути — от `packages/iva-core/src/`; ссылки eve —
от `eve/packages/eve/src/` на `951deb0c`.

**Единицы счёта.** Одна строка на одну машину N: SM-01…SM-31 и NEW-01…NEW-10, всего 41.
Статусы: «совпало» — A уже несёт суть находки; «дополнено» — суть была у A частично, а
подтверждённая деталь N внесена в этот файл с пометкой «источник: Neon»; «только у N» —
находки в описи не было и она внесена; «снято» — утверждение N противоречит коду на `ff55910d`
или самому eve на `951deb0c`; «расходится» — вердикт A исправлен.

**Что изменила сверка.**

- Исправлены устаревшие строки A: `step.failed`/восстановимый сбой после T2387, рукопожатие
  и верхнеуровневые `headers` MCP после T2369, монтаж extension после T2388, текст динамических
  скиллов после T2368, ошибка динамических инструкций. У исправленных строк стоит «сверка T2377».
- Подтверждённые находки N внесены с пометкой «источник: Neon»: отсутствующий `session.completed`,
  плоская семантика сбоя модели, маркеры кэширования промпта, ручная семантика `action.result`,
  откат при отмене, гонка reset с очередью, игнорируемые поля создания HTTP-сессии и `turnPolicy`
  в `/send`, имя MCP-связи с `_`, фильтр `connection_search`, групповой `conversationId`,
  повтор `reply_markup` при нарезке, раздвоение маркера свёртки и фоновая свёртка без abort,
  spill крупных ответов инструментов, процессный TS-резолвер, непрерываемый backoff ретрая.
- Снятые или уточнённые части N: динамические инструкции на `step.started` не были контрактом eve;
  монтаж extension восстановлен T2388; «любой сбой — `session.failed`» устарело после T2387;
  преждевременное закрытие stream по границе прошлого хода и гонка одного `.tmp` имени не
  подтвердились. Ссылки на код — в строках таблицы.

### Машины Neon и решение по коду

| ID | Находка Neon | Строка A | Решение по коду | Статус |
|---|---|---|---|---|
| SM-01 | HITL `ask_question`/`input.*`/пустой `respond()` выкинуты | входы 3, 5, 8; класс T2334 | `ask_question` вызывается только при `grant.onAskQuestion` (`tool-broker.ts:498-510`), а грант его не получает (`server.ts:590-598`); `respond()` — заглушка (`server.ts:924`, `:955-963`). | совпало |
| SM-02 | События жизненного цикла выпали; любой сбой — `session.failed` | вход 1, строки `session.started`, `message.received`, `step.failed`, `step.started.modelId` | `session.started`/`message.received` не испускаются: ход начинается сразу `turn.started` (`server.ts:553-558`); `providerModelId` — `tool-loop.ts:318-322`. После T2387 временный сбой даёт `session.waiting`, terminal — `session.failed` (`server.ts:683-708`), поэтому часть «любой сбой» снята; отсутствие `step.failed` и `session.completed` остаётся. | дополнено; часть снята |
| SM-03 | FIFO-барьер доставки заменён fire-and-forget | вход 5 «порядок и ожидание», вход 11 «ожидание хуков» | `emit` пишет событие и запускает хуки/канал через `void` (`server.ts:545-550`); обработчики асинхронно сохраняют один record (`server.ts:421-459`). | совпало |
| SM-04 | Статусы отмены несовместимы, `tasks` игнорируется, отката нет | вход 2 «отмена», вход 5 «/stop» и `tasks: true` | Статусы — `sessions.ts:222-233`; HTTP `/cancel` читает только `turnId` (`server.ts:1179-1182`). Подтверждённый N пробел про откат внесён: сообщение пишется до цикла (`server.ts:535-537`), отменяемая ветка историю не откатывает (`server.ts:663-681`). | дополнено |
| SM-05 | `turnPolicy` реализован неполно; склейки нет | вход 5 `steer`, умолчание, `reject`; вход 6 `turnPolicy` | `steer`/`cancel` безусловно зовут `cancelTurn` и ставят отдельный ход (`server.ts:735-747`); `reject` есть только в типе (`types.ts:106`). N добавил пробел `/send`: маршрут игнорирует поле (`server.ts:1196-1204`), клиент его не шлёт (`client.ts:272-278`). | дополнено |
| SM-06 | reset не изолирован от активного и очередного хода | вход 5 «сброс посреди хода» | `reset` удаляет файл и cache, но не `sessionQueues` (`sessions.ts:243-259`, `server.ts:718-747`); `save()` не проверяет reset (`sessions.ts:148-158`). | дополнено |
| SM-07 | `session.clear` — заглушка | вход 5 `clear()` | `clear` возвращает `cleared` без очистки (`server.ts:926`, `:965`). | совпало |
| SM-08 | `sessionTimeoutMs` выкинут | вход 1 «срок жизни сессии» | Поле есть только в типе (`types.ts:587`); таймера и rollover в `server.ts`/`sessions.ts` нет, reset — единственный конец (`sessions.ts:243-259`). | совпало |
| SM-09 | Лимит шагов есть, сигнал `step-limit` потерян | вход 1 `iva_max_steps`, последний шаг, `turn.completed.reason` | Лимит читается (`server.ts:601-605`), цикл просто выходит по `maxSteps` (`tool-loop.ts:230`, `:540`), а `turn.completed` шлёт только `finishReason/steps` (`server.ts:646-655`). | совпало |
| SM-10 | Накопительные лимиты токенов и парковка `session-limit` выкинуты | вход 1 потолок сессии, `iva_max_input_tokens`, автопродолжение | Поля только в типе (`types.ts:589-590`); `iva_max_input_tokens` в `packages/iva-core/src` не читается, вызов модели не проверяет накопительный расход (`tool-loop.ts:355-361`). | совпало |
| SM-11 | Структурная семантика ошибок модели заменена строкой | отдельной строки не было | Подтверждено: классификатор возвращает только класс (`tool-loop.ts:142-181`), `turn.failed`/`session.failed` несут строку без `details` (`server.ts:683-708`). Внесено во вход 1. | только у N → вход 1 |
| SM-12 | Компактация изменена: порог, формат чекпоинта, фон без abort | вход 19 и P2 «свёртка» | Порог и синхронная свёртка уже у A. N подтвердил разные форматы: фон применяет один блок `<!-- eve:compaction-checkpoint -->` (`tool-loop.ts:43-55`), ручная проверка знает только пару с `COMPACTION_CHECKPOINT_MARKER` (`server.ts:750-756`); фоновый вызов без `abortSignal` (`tool-loop.ts:502-506`). | дополнено |
| SM-13 | `reasoning` и prompt-cache выкинуты | вход 1 `reasoning`; prompt-cache отсутствовал | `streamText` без `reasoning` и `providerOptions` (`tool-loop.ts:355-361`); eve передавал reasoning (`harness/tool-loop.ts:1511`) и cache markers (`harness/prompt-cache.ts:69-100`). Пробел prompt-cache внесён. | дополнено |
| SM-14 | `action.result` не признаёт `isError`/`{code,message}` без throw | отдельной строки не было | `createActionResultEvent` умеет разбор (`tool-broker.ts:161-225`), но `executeTool` обходит его и ставит failed только после исключения (`tool-broker.ts:387-418`). Внесено во вход 3. | только у N → вход 3 |
| SM-15 | Динамическая модель на `step.started` держит | вход 1 «модель из резолвера» | Резолвер вызывается перед каждым шагом (`server.ts:462-491`, `:607-620`); окно и порог берутся из ответа (`server.ts:480-490`). | совпало |
| SM-16 | Инструкции не пересчитываются на `step.started`, ошибки молча проглатываются | вход 12 | Претензия снята как регрессия относительно eve: eve разрешал инструкции только на `session.started`/`turn.started` (`eve/packages/eve/src/dynamic/definition.ts:28-34`); в iva-core есть лишь одноразовый fallback `step.started` на `turn.started` (`server.ts:184-187`). Молчаливое проглатывание ошибок подтверждено (`server.ts:184-189`) и отмечено во входе 12; eve такие ошибки писал в журнал (`eve/packages/eve/src/context/dynamic-instruction-lifecycle.ts:145-169`). | частично снято, часть дополнена |
| SM-17 | `load_skill`: параметр `name`, файлы только именами, нет `normalizeSkillPackage` | вход 17 | Текст скилла уже возвращается после T2368 (`server.ts:152-172`, `:560-571`), поэтому старый вердикт A «ВЫКИНУТО» исправлен на «изменено»; параметр `name` и файлы-имена подтверждены (`tool-broker.ts:303-311`, `:435-451`), `normalizeSkillPackage` не вызывается (`skills.ts:6-29`). | расходится, решено по коду |
| SM-18 | `todo` эфемерно и не переживает ход/компактацию | вход 3 `todo`, P2 `grant.todos` | `todos` создаётся в гранте (`tool-broker.ts:246-253`) и живёт до revoke; обработчик меняет только этот массив (`tool-broker.ts:453-477`). | совпало |
| SM-19 | Песочница выкинута | вход 14–15 | `getSandbox` всегда reject (`server.ts:542`); `loadAgentApp` не читает `agent/sandbox.ts` (загрузка — `server.ts:199-331`). | совпало |
| SM-20 | Extension build/runtime выкинуты | вход 10 | На базе N было верно, на `ff55910d` снято T2388: extensions загружаются и инструменты регистрируются (`server.ts:234-248`), builder экспортирует их (`packages/iva-core/bin/eve.js:160-205`). Остаток — урезанная сборка без полного `tsc`. | снято текущим кодом; вердикт A исправлен |
| SM-21 | MCP: SSE/OAuth выкинуты; имя с `_` и фильтр search ломаются | вход 9, вход 8 `authorization.*` | Handshake и headers уже есть (`mcp-client.ts:134-215`), поэтому устаревшие строки A исправлены; SSE по-прежнему нет (`post` делает только POST — `mcp-client.ts:52-71`), OAuth-событий нет. Имя с `_` не проходит regex (`tool-broker.ts:512-523`), фильтра нет (`tool-broker.ts:327-337`). | дополнено; устаревшие строки A исправлены |
| SM-22 | Субагенты и `subagent.event` выкинуты | вход 11 `subagent.event` | В `hookCtx.session` нет parent (`server.ts:539-543`), генерации `subagent.event` нет; ветки хуков мертвы. | совпало |
| SM-23 | `web_fetch`: редиректы запрещены, DNS rebinding остаётся | вход 4 | Отдельный `lookup` (`web-fetch.ts:90-96`), затем обычный `fetch` (`web-fetch.ts:169-178`); 3xx — исключение (`web-fetch.ts:179-185`). | совпало |
| SM-24 | `channelState`, токен, metadata/attachments изменены | P2 «состояние канала», вход 8 вложения | `opts.state` сливается на каждом send (`server.ts:513-515`), а Telegram подаёт туда свежий `initialTelegramState` с пустыми HITL/freeform полями (`telegram.ts:732-742`, `:909-919`); токен без channel namespace (`server.ts:934-981`); `ctx.channel` содержит только kind (`server.ts:442-449`), attachments не читаются (`server.ts:502-515`). | дополнено |
| SM-25 | Боты, групповой conversationId и нарезка Telegram изменены | вход 8 боты/якорь; деталей не было | Проверки `msg.from.isBot` нет перед `onMessage` (`telegram.ts:906-922`); reply любого сообщения задаёт conversationId (`telegram.ts:913-917`); `...body` копируется в каждый чанк (`telegram.ts:754-768`). Две детали внесены. | дополнено |
| SM-26 | HTTP API/client: нет cursor/reconnect, старые ходы в stream, поля создания игнорируются | вход 2, вход 6, NEW-08 | Клиент открывает stream без `startIndex` и без reconnect (`client.ts:225-239`); сервер переигрывает весь `rec.events` (`server.ts:1114-1127`); create читает только `message` (`server.ts:1060-1069`). Поля создания внесены. | дополнено |
| SM-27 | auth: исключения маскируются в 401, нет WWW-Authenticate/OIDC | вход 7 | Любое исключение стратегии — голый 401 (`auth.ts:68-79`); `vercelOidc` и `placeholderAuth` — `null` (`auth.ts:53-59`). | совпало |
| SM-28 | instrumentation `setup()` до listen держит | вход 13 | `await app.instrumentationSetup()` до `server.listen` (`server.ts:390-395`, `:1221-1228`) и до запуска cron (`server.ts:1230-1247`). | совпало |
| SM-29 | Расписания: overlap не запрещён, waitUntil не ждётся при close | вход 16, P2 «расписания» | `new Cron` без protect (`server.ts:1230-1247`), `waitUntil` только catch (`server.ts:1237-1239`), `close` останавливает jobs без ожидания (`server.ts:1249-1255`). | совпало |
| SM-30 | Проверка Telegram secret token держит | вход 8 webhook | `timingSafeEqual` и `webhookVerifier` сохранены (`telegram.ts:432-451`). | совпало |
| SM-31 | Контракт схем инструментов держит | вход 3 «авторские инструменты» | `defineTool`/schema support в `tools.ts:4-47`, вызов валидирует вход (`tool-broker.ts:525-538`); disabled sentinel и serializers — `definitions.ts:43-67`. | совпало |
| NEW-01 | `sessionQueues` — очередь промисов в RAM | P2 «очередь сессии» | Цепочка и самоочистка — `server.ts:718-733`; используется ходами и `/compact` (`server.ts:743-747`, `:757-765`). Риск reset учтён в SM-06. | совпало |
| NEW-02 | Файловый SessionManager, cold recovery, гонка `.tmp` | P2 «сессия», «токены продолжения» | Cold load и `running→idle` — `sessions.ts:76-99`; save после reset не запрещён (`sessions.ts:148-158`). Гонка одного `.tmp` имени снята: синхронные write/rename в одном процессе не переплетаются, а pid различает процессы (`sessions.ts:36-40`). | дополнено; часть снята |
| NEW-03 | ToolBroker grants с TTL 30 минут | P2 «гранты брокера» | TTL — `tool-broker.ts:246-253`; `verifyGrant` чистит протухшие (`tool-broker.ts:266-281`); прямой AI SDK идёт мимо verify (`tool-loop.ts:324-325`, `tool-broker.ts:355-363`). | совпало |
| NEW-04 | Spill больших ответов инструментов растёт на диске и меняет схему | не было | Подтверждено: spill вызывается на каждом результате (`tool-broker.ts:396-399`), файлы пишутся в spillDir (`tool-broker.ts:131-159`) и не удаляются iva-core. Внесено в P2. | только у N → P2 |
| NEW-05 | Эпохальная машина компактации | P2 «свёртка» | Поля и переходы — `tool-loop.ts:86-96`, `:256-316`, `:481-535`; риски abort/маркера подтверждены и внесены. | дополнено |
| NEW-06 | Сессионный MCP client с handshake/cache | P2 «кеш MCP» (устарело) | Рукопожатие и повтор после 400/404 — `mcp-client.ts:148-215`; cache 30 с и возврат stale list — `mcp-client.ts:228-255`. | расходится, A исправлено |
| NEW-07 | Внутришаговый retry 3 попытки | P2 «цикл шагов» | Три попытки и backoff — `tool-loop.ts:338-427`; пауза без abort подтверждена (`tool-loop.ts:421-425`) и внесена. | дополнено |
| NEW-08 | NDJSON stream и гонка закрытия | P2 «журнал и поток», вход 2 | Весь сохранённый журнал переигрывается (`server.ts:1114-1127`), close смотрит любую старую границу (`server.ts:1122-1131`, `:1148-1159`). Но риск преждевременного закрытия нового хода снят: `running` ставится до ответа `/send` (`server.ts:516-520`), а очередь удерживает `sessionQueues` (`server.ts:718-747`). | частично снято |
| NEW-09 | Процессный TS resolver `.js`→`.ts` | не было | Подтверждено: модульный hook регистрируется один раз (`server.ts:8-32`) перед загрузкой приложения (`server.ts:199-200`). Внесено в P2. | только у N → P2 |
| NEW-10 | Процессные cron jobs с гейтом health probe | P2 «расписания» | `jobs` создаются при `!IVA_HEALTH_PROBE` (`server.ts:1230-1247`) и останавливаются в `close` (`server.ts:1249-1255`). | совпало |
