# Скрытые машины состояний: eve `951deb0c` против `iva-core`

Независимое сравнение для T2346. База `iva-core`: `c3835f972866a25be74583b2b78887c4d2ffa0d7` (`origin/beta` на момент взятия задачи). Старый движок: `eve/packages` на `951deb0c`.

Работа сделана вслепую к T2336: `docs/state-machines/ENGINE.md`, ветка `factory/T2336` и её записи в книге не открывались.

Формат чтения: «состояния → переходы» — это поведенческая машина, выведенная из кода, а не обязательно класс или enum в источнике. В список включены машины, которые меняют наблюдаемое поведение Ивы; граница хода добавлена отдельно по критерию приёмки. Существующие формальные модели проекта (`specs/TurnLifecycle.tla`, `specs/TurnLimitCompaction.tla`, `specs/AcpSessionLifecycle.tla`, `specs/ResetEpoch.tla`) используются как имена уже известных контрактов и здесь не дублируются.

## P1. Машины eve, от которых зависит поведение Ивы

### 1. Граница хода в потоке событий

- **В eve:** границей текущего хода считаются только `session.completed`, `session.failed`, `session.waiting`; `turn.completed` сам по себе границей не является. См. `eve/packages/eve/src/protocol/message.ts:798-803`. Клиентский стор ждёт такую границу и отдельно не принимает `session.waiting`, пока есть незакрытые авторизации: `eve/packages/eve/src/client/eve-agent-store.ts:365-366`.
- **В iva-core:** стрим тоже закрывается только на `session.waiting`, `session.completed`, `session.failed`: `packages/iva-core/src/server.ts:1068-1075`, `packages/iva-core/src/server.ts:1087-1092`; сервер после успеха и отмены эмитит `turn.completed`/`turn.cancelled`, а затем `session.waiting`: `packages/iva-core/src/server.ts:585-612`.
- **Вердикт: держит.** Состояния `внутри хода → граница хода → стрим закрыт` совпадают; `turn.completed` остаётся событием внутри пути, а не концом ожидания.
- **Следствие для Ивы:** клиенты не завершают чтение хода раньше финального `session.*`, поэтому класс ошибок «стрим закрылся до terminal session event» здесь не воспроизводится.

### 2. Durable session driver и командный inbox

- **В eve:** состояния `создание сессии → владение stable/continuation/authorization hooks → активный driver loop → ожидание команд → завершение/reset`. История, state, лимиты, sandboxState и continuationToken хранятся как версионируемый durable snapshot: `eve/packages/eve/src/execution/durable-session-store.ts:1-17`, `eve/packages/eve/src/execution/durable-session-store.ts:73-99`. Команды `send/cancel/compact/clear/reset` приходят в durable hook и читаются driver'ом exactly once: `eve/packages/eve/src/execution/session-command-inbox.ts:45-74`, `eve/packages/eve/src/execution/session-command-inbox.ts:81-88`. Даже конфликт двух запусков за один continuation разрешается владением hook: проигравший пересылает `send` владельцу и выходит: `eve/packages/eve/src/execution/workflow-entry.ts:208-228`.
- **В iva-core:** состояния `idle/running/waiting/reset` лежат в одном JSON-файле, а активный ход и очередь — только в памяти процесса: `packages/iva-core/src/sessions.ts:14-31`, `packages/iva-core/src/server.ts:664-694`. При холодной загрузке `running` молча превращается в `idle`, а флаг фоновой компакции сбрасывается: `packages/iva-core/src/sessions.ts:84-93`.
- **Вердикт: ВЫКИНУТО.** Дurable driver, exactly-once inbox и арбитраж владения сессией не перенесены; осталась локальная очередь promise.
- **Следствие для Ивы:** перезапуск или падение процесса во время хода теряет сам ход, cancellation handle и все ещё не начавшиеся queued-сообщения, хотя файл сессии выглядит готовой к новому вводу.

### 3. Владение continuation token и rekey

- **В eve:** состояния `continuation alias активен → rekey кандидат создан → старый alias retired, но уже committed payload дочитывается → новый alias владеет сессией`. Старый hook не просто заменяется: он выключается после переноса, а уже принятые сообщения не теряются: `eve/packages/eve/src/execution/session-command-inbox.ts:296-329`. Публичный `ctx.session.continuation.rekey()` именно откладывает перепривязку до границы шага runtime: `eve/packages/eve/src/channel/session.ts:79-91`.
- **В iva-core:** rekey — это просто добавление `newToken -> sessionId` в общий JSON; старый токен не удаляется и не устаревает: `packages/iva-core/src/sessions.ts:131-146`. Токен Telegram по-прежнему собирается из `chatId:thread:conversation`: `packages/iva-core/src/telegram.ts:390-397`.
- **Вердикт: изменено.** Состояния `rekeying/retired` исчезли; оба alias одновременно указывают на одну сессию без конфликта и без exactly-once переноса.
- **Следствие для Ивы:** устаревшая ссылка, старый thread или повторный webhook после rekey могут продолжать писать в ту же сессию, а гонка двух continuation не имеет владельца-арбитра.

### 4. Политика входящего сообщения во время активного хода

- **В eve:** wire принимает только `turnPolicy: "queue" | "steer"`: `eve/packages/eve/src/eve-channel/request.ts:387-394`. Доставка складывается в durable buffer; `steer` с сообщением сначала отменяет активный turn, а `queue` ждёт: `eve/packages/eve/src/execution/turn-control-receiver.ts:140-148`. Команда к неактивной сессии возвращает `session_not_active`, а не молчаливое принятие: `eve/packages/eve/src/execution/workflow-runtime.ts:378-386`.
- **В iva-core:** тип допускает уже `cancel | queue | steer | reject`: `packages/iva-core/src/types.ts:106`. Реально `cancel` и `steer` вызывают один и тот же abort, а всё остальное, включая `reject` и `queue`, просто ставится в in-memory FIFO: `packages/iva-core/src/server.ts:681-694`; HTTP всегда отвечает `202 accepted` после постановки: `packages/iva-core/src/server.ts:1028-1035`.
- **Вердикт: изменено.** Машина `queue/steer/reject` сведена к двум исходам: «abort текущего» или «FIFO», а `reject` не имеет rejecting-состояния.
- **Следствие для Ивы:** отправитель не может отличить принятую очередь от отказа по занятости, а политика `reject` внешне «принимается» и исполняется позже как `queue`.

### 5. Cancel/reset как кооперативное завершение дерева работы

- **В eve:** `cancel` идёт через session inbox, может нести `turnId`, `taskId` и флаг `tasks`; receiver сначала отменяет indexed tasks, потом forwarding cancellation в активный turn: `eve/packages/eve/src/execution/turn-control-receiver.ts:91-128`. `reset` тоже сначала отменяет ход и только затем складывает reset control: `eve/packages/eve/src/execution/turn-control-receiver.ts:129-135`; runtime ждёт освобождения command hook для reset: `eve/packages/eve/src/execution/workflow-runtime.ts:358-360`.
- **В iva-core:** cancel — мгновенный локальный `AbortController.abort()` плюс revoke broker token: `packages/iva-core/src/sessions.ts:222-233`. Reset немедленно удаляет файл сессии, cache и continuation mappings: `packages/iva-core/src/sessions.ts:243-259`; роут возвращает результат без ожидания финализации хода: `packages/iva-core/src/server.ts:1130-1132`.
- **Вердикт: изменено.** Исчезли состояния `cancelling → settled → reset finalized` и отмена дочерних задач; остался только локальный abort.
- **Следствие для Ивы:** `/stop` и `/new` могут вернуть успех до фактической остановки модели/инструментов, а запущенные фоновые помощники и задачи не получают старый каскад отмены.

### 6. HITL/`ask_question` pending-input machine

- **В eve:** состояния `нет batch → input requested/parked → частично или полностью resolved → ignored/answered/approved/denied/invalid → продолжение шага`. Batch durable хранит requests, responseMessages и координаты события: `eve/packages/eve/src/harness/pending-input-batches.ts:24-33`; добавление batch не затирает прежние: `eve/packages/eve/src/harness/pending-input-batches.ts:145-164`. Разрешение ответов идёт по доменам `session-limit/approval/question`: `eve/packages/eve/src/harness/input-requests.ts:55-130`, а исходы фиксированы в `eve/packages/eve/src/harness/input-request-resolution.ts:9-18`. При парковке eve эмитит `input.requested`: `eve/packages/eve/src/harness/tool-loop.ts:2840-2891`. Stale approval не может авторизовать старый вызов: он превращается в обычный пользовательский текст или отбрасывается для session-limit: `eve/packages/eve/src/harness/stale-input-responses.ts:21-31`, `eve/packages/eve/src/harness/stale-input-responses.ts:58-70`.
- **В iva-core:** события `input.requested/input.resolved` есть только в типах: `packages/iva-core/src/types.ts:434-445`; ни одной эмиссии в runtime нет. `ask_question` описан как встроенный инструмент, но исполняется только если у grant есть `onAskQuestion`: `packages/iva-core/src/tool-broker.ts:498-509`; сервер этот callback не выдаёт при `issueGrant`: `packages/iva-core/src/server.ts:541-550`. Telegram умеет строить `inputResponses` из reply и отправлять `respond`: `packages/iva-core/src/telegram.ts:954-970`, но ядру нечего с ними разрешать.
- **Вердикт: ВЫКИНУТО.** Паркующаяся машина вопросов и approvals отсутствует; остались типы и каналовая оболочка.
- **Следствие для Ивы:** модель может вызвать `ask_question`, но получает ошибку неизвестного/неподключённого инструмента вместо кнопок и ожидания ответа, а существующие Telegram-ответы ввода не возобновляют parked turn.

### 7. Лимит токенов сессии и continuation grant

- **В eve:** состояния `в пределах бюджета → violation → parked на deterministic prompt | fail fast → continue grants fresh window | stop cancels tree`. Конфиг лимита разрешается при создании сессии и сохраняется в durable snapshot: `eve/packages/eve/src/execution/session.ts:15-25`, `eve/packages/eve/src/execution/session.ts:338-375`. Перед каждым model call нарушение паркует conversation на deterministic prompt или завершает task без HITL: `eve/packages/eve/src/harness/session-limit-enforcement.ts:1-13`, `eve/packages/eve/src/harness/session-limit-enforcement.ts:96-125`. Prompt имеет deterministic requestId по использованному бюджету и опции `continue/stop`: `eve/packages/eve/src/harness/session-limit-continuation.ts:14-21`, `eve/packages/eve/src/harness/session-limit-continuation.ts:27-79`. Для владельца Ивы в eve есть auto-continue с одновременной ручной компакцией: `eve/packages/eve/src/harness/tool-loop.ts:1663-1684`. Контракт уже формализован в `specs/TurnLimitCompaction.tla`.
- **В iva-core:** поля `maxInputTokensPerSession` и `maxOutputTokensPerSession` остались только в публичном типе: `packages/iva-core/src/types.ts:586-591`; единственный реально читаемый лимит — `maxStepsPerTurn`: `packages/iva-core/src/server.ts:552-556`. В `packages/iva-core/src` нет потребления token usage для лимита сессии.
- **Вердикт: ВЫКИНУТО.** Машины «parked on session-limit», continuation grant и auto-continue нет.
- **Следствие для Ивы:** защита от дефектного долгого хода не срабатывает ни как вопрос владельцу, ни как fail-fast, а `maxInputTokensPerSession: false` в `agent/agent.ts` стал декларацией без enforcement.

### 8. Абсолютный срок жизни сессии / rollover по timeout

- **В eve:** состояния `активна до deadline → timeout workflow просыпается → signalSessionTimeout в driver → expired control`. У каждой durable session есть абсолютный срок жизни, по умолчанию 30 суток: `eve/packages/eve/src/execution/session-timeout.ts:1-2`; отдельный workflow спит до deadline и сигналит driver: `eve/packages/eve/src/execution/session-timeout-workflow.ts:5-16`. Приёмник превращает `session-timeout` в buffered control `expired`: `eve/packages/eve/src/execution/turn-control-receiver.ts:99-106`.
- **В iva-core:** поле `sessionTimeoutMs` объявлено в типе: `packages/iva-core/src/types.ts:586-588`, и Ива выставляет 24 часа в `agent/agent.ts:130`, но в `packages/iva-core/src` оно нигде не читается.
- **Вердикт: ВЫКИНУТО.** Таймер, expiry signal и rollover-состояние отсутствуют.
- **Следствие для Ивы:** личная сессия не завершается через сутки штатно, поэтому старый контекст, continuation и накопленные события живут до ручного `/new` или сбоя.

### 9. Фоновая компакция контекста

- **В eve:** состояния `не нужна → pending detached pass → ready/failed → применить только если snapshot совпадает → снова наблюдать рост`. Пасс запускается над immutable snapshot и не блокирует ход: `eve/packages/eve/src/harness/background-compaction.ts:129-148`; повторный запуск при `pending/ready` запрещён: `eve/packages/eve/src/harness/background-compaction.ts:149-153`. Готовый результат применяется только после проверки длины и hash исходного prefix: `eve/packages/eve/src/harness/tool-loop.ts:3601-3640`. Решение читает model-reported `lastKnownInputTokens` и гасит повторные неудачи через `failedAttemptInputTokens`: `eve/packages/eve/src/harness/tool-loop.ts:3467-3515`. Сам алгоритм сначала пытается обрезать большие tool-results без LLM, потом делает checkpoint summary и сохраняет resumption guard: `eve/packages/eve/src/harness/compaction.ts:117-176`, `eve/packages/eve/src/harness/compaction.ts:225-258`, `eve/packages/eve/src/harness/compaction.ts:310-337`. После применения eve заново вводит framework state (todo/read-before-write): `eve/packages/eve/src/execution/compaction.ts:6-21`.
- **В iva-core:** машина есть, но другая: `pendingSummary/pendingCompactedCount/backgroundInFlight/compactionEpoch` в `packages/iva-core/src/tool-loop.ts:86-97`; готовый summary применяется позже по одному числовому срезу без snapshot hash/prefix proof: `packages/iva-core/src/tool-loop.ts:29-64`. Перед шагом компакция может выполняться синхронно и блокировать модельный вызов: `packages/iva-core/src/tool-loop.ts:250-316`; фоновая компакция запускается на 85% порога после шага: `packages/iva-core/src/tool-loop.ts:480-535`. В `compactMessages` появился deterministic fallback вместо reject-гейта eve: `packages/iva-core/src/compaction.ts:425-470`.
- **Вердикт: изменено.** Назначение сохранено, но состояния применения, доказательство свежести snapshot, поведение ошибки и блокируемость хода другие.
- **Следствие для Ивы:** пользовательский ход может ждать суммаризацию, ошибка модели компакции может быть скрыта deterministic fallback’ом, а todo/read-before-write состояние после применения checkpoint не восстанавливается.

### 10. MCP connection lifecycle

- **В eve:** состояния `нет клиента → connecting shared promise → connected http | fallback sse → tools cached → 401 evict token + close + reauth`. Клиент лениво создаётся один раз на connection/session, конкурентные вызовы делят promise: `eve/packages/eve/src/runtime/connections/mcp-client.ts:30-71`; HTTP transport имеет SSE fallback только на 400/404/405: `eve/packages/eve/src/runtime/connections/mcp-client.ts:73-89`, `eve/packages/eve/src/runtime/connections/mcp-client.ts:279-295`; metadata/tools кэшируются через shared in-flight promise: `eve/packages/eve/src/runtime/connections/mcp-client.ts:91-113`; 401 закрывает соединение и переводит ошибку в re-authorization flow: `eve/packages/eve/src/runtime/connections/mcp-client.ts:225-245`.
- **В iva-core:** каждый вызов — stateless JSON-RPC POST без initialize handshake и без SSE fallback: `packages/iva-core/src/mcp-client.ts:18-52`; список tools кэшируется на 30 секунд, а ошибка list молча возвращает старый или пустой список: `packages/iva-core/src/mcp-client.ts:54-110`.
- **Вердикт: изменено.** Постоянная машина соединения и re-auth заменена короткоживущим HTTP-клиентом с lenient cache.
- **Следствие для Ивы:** строгий MCP-сервер может не отвечать вообще, временное падение userbot скрывается как «нет инструментов», а отозванный токен не запускает восстановление авторизации.

### 11. Authored schedules

- **В eve:** состояния `registered stable task → trigger → authored run | markdown task-mode session → waitUntil settle`. Регистрация имеет stable task name и отказывает на дубликатах: `eve/packages/eve/src/runtime/schedules/register.ts:54-75`. Dispatcher для `run` предоставляет `to(channel).send`, собирает sessions и `waitUntilTasks`; для `markdown` создаёт task-mode session: `eve/packages/eve/src/channel/schedule.ts:42-61`, `eve/packages/eve/src/channel/schedule.ts:82-126`.
- **В iva-core:** cron — просто in-process `new Cron`, который вызывает `sched.run({waitUntil})`; `waitUntil` только подписывает лог ошибки и не удерживает задачу/процесс: `packages/iva-core/src/server.ts:1176-1193`. Тип schedule не содержит ни markdown, ни cross-channel `to`: `packages/iva-core/src/types.ts:603-607`.
- **Вердикт: изменено.** Stable durable trigger и lifecycle ожидания заменены локальным cron callback.
- **Следствие для Ивы:** markdown-расписания и cross-channel `to(...).send(...)` больше не исполняются, а `waitUntil` перестал быть частью наблюдаемого результата scheduled run.

## P2. Машины, которые есть только в iva-core

### N1. Broker grant для инструментов хода

- **В eve:** отдельной машины broker token не было; инструменты исполнялись в harness с контекстом durable session.
- **В iva-core:** состояния `grant issued → valid → revoked at turn end/cancel | expired after TTL → invalid`. Токен создаётся на ход с TTL 30 минут: `packages/iva-core/src/tool-broker.ts:246-256`; revoke одновременно abort'ит grant и удаляет его: `packages/iva-core/src/tool-broker.ts:258-264`; проверка токена лениво вычищает просроченные grants: `packages/iva-core/src/tool-broker.ts:266-280`.
- **Вердикт: новая.** Она нужна для внешнего broker API и helper-процессов, но не имеет аналога в eve.
- **Следствие для Ивы:** любой инструмент, живущий дольше хода или 30 минут, теряет доступ к broker even если сама работа ещё не завершена.

### N2. In-memory per-session promise queue

- **В eve:** очередь была следствием durable session inbox и workflow driver, а не отдельной локальной машиной.
- **В iva-core:** состояния `нет tail → active promise chain → tail удалён после settle`. Все операции сессии сериализуются через `sessionQueues`: `packages/iva-core/src/server.ts:664-679`; новые ходы только добавляются в эту цепочку: `packages/iva-core/src/server.ts:681-694`.
- **Вердикт: новая.** Это локальный заменитель durable inbox, а не перенос старой машины.
- **Следствие для Ивы:** порядок сообщений в одном процессе стал предсказуемым, но вся очередь недолговечна и невидима после перезапуска.

## Короткий итог

Самое опасное расхождение не в одной границе хода — она сохранена, — а в замене durable control plane eve на локальные JSON+promise: из iva-core исчезли parked HITL, token-limit continuation, session timeout rollover, exactly-once continuation/cancel/reset semantics и durable schedules. Компакция и MCP остались по названию, но их автоматы и гарантии свежести/восстановления другие.
