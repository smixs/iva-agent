# Мелкие расхождения движка: оценка 1–5

Записанные решения свода `docs/state-machines/FINDINGS.md` (R280-D, T2344): каждое
расхождение iva-core с обещанием eve с оценкой 1–5. Отдельных задач починки по ним не ставим;
крупные (6–10) — в `FINDINGS.md`. Здесь ничего не чинилось.

Коммиты, шкала оценки и как повторять — `FINDINGS.md`, раздел «Коммиты и как повторять».
Коротко: ссылки iva-core и Ивы — на базу `1769793c`, eve — `951deb0c`
(`eve/packages/eve/src/…`); повторам на коде нужен `node_modules` (`npm ci`), TLC — на mini или
zenbook. Где находка взята из `findings/*.md`, повтор — её проверка оттуда; где только из
`ENGINE.md` и без модели — команда чтения кода, которая показывает расхождение на базе.

Поля каждой записи: **Для Сергея** — что меняется одной фразой; **Код** — контрпример словами
кода со ссылками; **Повтор**; **Источник** — строка `ENGINE.md` или находка R280-B.

## Жизнь сессии и хода

### I-01. Нет `step.failed`: Ива теряет код провала — 5

- **Для Сергея.** При провале модели Ива не узнаёт «упёрся в предел» и «модель вернула
  пустоту» и пишет общий текст ошибки.
- **Код.** `send()` → `turn.started` → `step.started` (`packages/iva-core/src/tool-loop.ts:318-322`)
  → вызов модели бросает после трёх попыток (`tool-loop.ts:416-433`) → `catch` хода сразу шлёт
  `turn.failed` и `session.failed` (`packages/iva-core/src/server.ts:637-678`); `step.failed` с
  `code` не шлёт никто. Его ждут `scripts/lib/reminder-turn.ts:274-275`,
  `agent/lib/helper-snapshot.ts:44`, а `failureInfo.code` смотрят `agent/lib/helper-tick.ts:48-49`,
  `scripts/proactive/tick.ts:917-922`, `scripts/reminders/fire.ts:446`.
- **Повтор.** `ONLY=SessionTurn-find-F1-step-failed sh specs/session-turn-check.sh`;
  `node --test docs/state-machines/findings/session-turn.repro.test.mjs` (тест «F1 F3»).
- **Источник.** session-turn F1; ENGINE вход 1 «`step.failed` и восстановимый провал» (вместе с D7).
- **Закрыто в T2391** как мёртвая цепочка: отправителя `step.failed` в iva-core нет, поэтому
  `failureInfo`, `stepLimitNotice` и `isEmptyModelResponse` сняты; причина идёт из `turn.failed`.

### I-02. Сессия живёт после `session.failed` — 5

- **Для Сергея.** Потребители считают сессию законченной (итоги помощников выброшены, D7), а
  следующий ход идёт в ней же; сессия с неверным ключом продолжает принимать ходы и падать.
- **Код.** После `session.failed` запись остаётся `idle` (`packages/iva-core/src/sessions.ts:210-220`),
  токен продолжения на месте (`sessions.ts:131-141`); ход 2, вставший в `sessionQueues`
  (`server.ts:687-702`), стартует после провала хода 1 и шлёт `turn.started` той же сессии.
  eve: `session.failed` терминален (`harness/emission.ts:162-170`).
- **Повтор.** `ONLY=SessionTurn-find-F3-failed-final sh specs/session-turn-check.sh`; тест «F1 F3».
- **Источник.** session-turn F3; ENGINE вход 1 «`step.failed` и восстановимый провал».

### I-03. Предел не назван: нет `reason: "step-limit"` — 5

- **Для Сергея.** Помощник, упёршийся в предел шагов, выглядит законченным или пустым — владелец
  не узнаёт, что работа оборвана.
- **Код.** `turn.completed` несёт `finishReason` и `steps`, `reason` нет
  (`packages/iva-core/src/server.ts:619-630`); исход `ceiling` ставится только по
  `reason === "step-limit"` (`agent/lib/helper-snapshot.ts:83-86`). eve — `harness/emission.ts:214-226`.
- **Повтор.** `ONLY=SessionTurn-find-F5-limit-named sh specs/session-turn-check.sh`; тест «F4 F5».
- **Источник.** session-turn F5; ENGINE вход 1 «`turn.completed.reason = "step-limit"`». Чинить
  вместе с D5.
- **Закрыто в T2385** (`50227d34`) вместе с D5: `turn.completed` хода на пределе несёт
  `reason: "step-limit"` (`packages/iva-core/src/server.ts:655`); инвариант `LimitNamed` в
  `specs/SessionTurn.cfg`, мутант `SessionTurn-mut-no-limit-reason`. Остаток (3): пустой итог
  последнего шага не даёт сообщения «остановилась на N шагах» — eve слал `STEP_LIMIT_REACHED`
  (`harness/tool-loop.ts:1755-1756`), его читает `agent/lib/model-response.ts:10-21` через
  `failureInfo`, которого без `step.failed` нет (I-01).

### I-04. Отмена отвечает `cancelling` — 5

- **Для Сергея.** Ход по «Стоп» останавливается, но каждый «Стоп» пишет в журнал «invalid
  response»; при устаревшем ходе владелец видит «Останавливаю…» вместо «Сейчас ничего не
  выполняется»; отмена помощника ждёт следующего тика.
- **Код.** `cancelTurn` отвечает `cancelling`/`already_settled`/`no_active_session`/`no_active_turn`
  (`packages/iva-core/src/sessions.ts:222-233`); `agent/lib/telegram-cancel-client.ts:48-54` и
  `agent/lib/helper-tick.ts:131-133` принимают только `accepted`/`no_active_turn`
  (eve `protocol/cancel-turn.ts:7-9`); журнал — `agent/lib/telegram-stop.ts:205-212`.
- **Повтор.** `ONLY=SessionTurn-find-F10-cancel-answer sh specs/session-turn-check.sh`; тест «F10».
- **Источник.** session-turn F10; ENGINE вход 2 «Отмена `accepted`/`no_active_turn`», вход 5
  «Отмена хода из `/stop`».

### I-05. Бросок до `try` оставляет ход без конца — 4

- **Для Сергея.** Ошибка в новой инструкции, плагине или полный диск — и ход висит молча:
  сообщение о ходе и статус чата не закрываются до следующего хода, поток напоминания ждёт
  сторожа тишины.
- **Код.** Между `beginTurn` (`packages/iva-core/src/server.ts:492`) и `try` (`server.ts:584`)
  защиты нет: `sessions.save` (`:511`, `:553`), синхронный бросок динамического скилла (`:539` —
  `fn(...)` зовётся до `Promise.resolve`) или инструкции (`:177`). Бросок отвергает
  `runSessionTurn` до `finally` (`:679-682`): `endTurn` и отзыв гранта не зовутся, цепочка
  только пишет в журнал (`:713-715`); `status` остаётся `running`, ранний конец потока требует
  `status !== "running"` (`:1093-1100`, `:1117-1129`).
- **Повтор.** `ONLY=SessionTurn-find-F11-start-throws sh specs/session-turn-check.sh` (и
  `-hang`, `-stream`); тест «F11» (на `1769793c` журнал `[turn.started]`, `status: running`).
- **Источник.** session-turn F11 (опись её не знала).

### I-06. Поток второго хода повторяет первый — 3

- **Для Сергея.** Сейчас ничего: ход напоминания каждый раз открывает новую сессию. Второй
  ход через `Client` в той же сессии унаследовал бы текст, отмену или провал первого.
- **Код.** `GET /stream` отдаёт весь журнал сессии с начала (`packages/iva-core/src/server.ts:1088-1090`),
  индекса у клиента нет (`packages/iva-core/src/client.ts:225-257`); eve читал с запомненного
  индекса (`client/session.ts:188-241`). Тест `scripts/iva-core-stream-boundary.test.ts:486-525`
  закрепляет повтор.
- **Повтор.** `ONLY=SessionTurn-find-F9-stream-replay sh specs/session-turn-check.sh`; тест «F9».
- **Источник.** session-turn F9; ENGINE вход 2 «Индекс потока между ходами».

### I-07. `turn_0` идёт с `sequence: 1` — 2

- **Для Сергея.** Ничего: номер хода никто не сравнивает, ветка Trace, которая ждёт
  `sequence === 0` (`agent/hooks/trace.ts:197`), и так мертва (I-10).
- **Код.** `turnId = turn_${rec.turnSeq++}` (`packages/iva-core/src/sessions.ts:203`), `sequence`
  берётся после инкремента. eve: `turn_<sequence>` (`harness/emission.ts:83`).
- **Повтор.** `ONLY=SessionTurn-find-F8-turn-id sh specs/session-turn-check.sh`; тест «F6 F7 F8».
- **Источник.** session-turn F8; ENGINE вход 1 «`turnId` ↔ `sequence`».

### I-08. Файл-призрак после сброса посреди хода — 2

- **Для Сергея.** Каждый `/new` посреди хода оставляет на диске файл сброшенной сессии;
  поведение чата не меняется.
- **Код.** `reset` удаляет файл сразу (`packages/iva-core/src/sessions.ts:243-259`), ход ещё
  идёт; конец хода пишет запись снова (`server.ts:430` после обработчика канала, `:606-607`),
  со `status: "reset"`, а `get()` читает её как «сессии нет» (`sessions.ts:83`). eve ждал конца
  хода (`execution/turn-control-receiver.ts:129-136`).
- **Повтор.** `ONLY=SessionTurn-find-F12-ghost-file sh specs/session-turn-check.sh`; тест «F12».
- **Источник.** session-turn F12; ENGINE вход 5 «Сброс посреди хода».

### I-67. Отказ провайдера 401, 403, 404 паркует сессию, eve её хоронил — 2

- **Для Сергея.** После T2387 неверный или протухший ключ модели кончает ход ошибкой, но
  сессия ждёт следующего сообщения, а не умирает; после `iva login` беседа продолжается.
- **Код.** `catch` хода хоронит сессию только на `terminal` (`packages/iva-core/src/server.ts:670`);
  классификатор iva-core даёт 401/402/403/404 `recoverable` (`tool-loop.ts:170`), так же
  намеренно помечены протухшие ключи провайдеров Ивы (`agent/provider.test.ts:171`). eve
  делал любой не повторяемый 4xx, кроме 402, терминальным
  (`harness/model-call-error.ts:366-375`).
- **Повтор.** `sed -n 165,172p packages/iva-core/src/tool-loop.ts`;
  `git show 951deb0c:eve/packages/eve/src/harness/model-call-error.ts | sed -n 366,375p`.
- **Источник.** T2387 (D7): разница классификаторов, не чинилось.

I-09 и I-10 (оценка 1) — в таблице в конце файла.

## Входящий ящик и очередь сессии

### I-11. Перезапуск теряет сообщение, принятое за идущим ходом — 5

- **Для Сергея.** Если Ива упала посреди хода, сообщение, которое пришло во время хода и уже
  принято, пропадает: ни ответа, ни слова о нём.
- **Код.** Ход m1 идёт; m2 встаёт в цепочку промисов (`packages/iva-core/src/server.ts:693`),
  `send()` отвечает `accepted` (`:922`), приёмка пишет `update_id` в ledger и отдаёт Bridge 204
  (`agent/lib/telegram-acceptance.ts:792-828`). m2 только в замыкании цепочки — в
  `record.messages` его кладёт пролог хода (`server.ts:509-511`). Перезапуск: `sessionQueues`
  (`:687`) и `activeTurns` в памяти, холодная загрузка `running → idle` (`sessions.ts:84-88`);
  Bridge не перешлёт — `update_id` в ledger. eve: durable-ящик
  (`execution/durable-session-store.ts:1-17`, `session-command-inbox.ts:81-88`).
- **Повтор.** `bash specs/session-inbox-check.sh` → `SessionInbox-crash: NoLoss violated`;
  `node specs/repro/session-inbox-repro.mjs F1` → `REPRODUCED F1`.
- **Источник.** inbox F1; ENGINE вход 5 «Durable-ящик и водитель сессии».

### I-12. Склейки нет: два сообщения за ход — два хода — 3

- **Для Сергея.** Сообщения во время хода вне очереди Bridge (reply на бота, «Перебивать»)
  получают каждое свой ход и ответ; лишний ответ, без потери.
- **Код.** Каждое `send()` — отдельный ход в цепочке (`packages/iva-core/src/server.ts:704-717`);
  eve склеивал буфер (`execution/parked-delivery-wait.ts:163-171`, `:270-298`).
- **Повтор.** `SessionInbox-coalesce: Coalesced violated`; `node specs/repro/session-inbox-repro.mjs F2`.
- **Источник.** inbox F2; ENGINE вход 5 «Склейка сообщений во время хода».

### I-13. `steer` не перебивает ход, ждущий в цепочке — 3

- **Для Сергея.** В режиме «Перебивать» третье сообщение, пришедшее пока отменённый ход
  сворачивается, не отменяет ход со вторым: модель отвечает на 1+2, не видя 3.
- **Код.** `steer` отменяет только ход в `activeTurns` (`server.ts:709-711` →
  `sessions.ts:222-233`); пока отменённый ход не дошёл до `endTurn` (`sessions.ts:210-214`),
  abort уходит ему же. eve — `turn-control-receiver.ts:140-148`. Заодно `cancel` и `steer`
  неразличимы (ENGINE вход 5 «`steer`»).
- **Повтор.** `SessionInbox-steer: SteerPreempts violated`; `node specs/repro/session-inbox-repro.mjs F3`.
- **Источник.** inbox F3; ENGINE вход 5 «`steer`».

### I-14. Без `turnPolicy` ход не перебивается — 2

- **Для Сергея.** Сейчас ничего: Bridge задаёт политику явно, прямой webhook выключен. Вред
  появится, если webhook вернут.
- **Код.** Без политики — очередь (`server.ts:709`); eve по умолчанию `steer`
  (`channel/types.ts:197-200`). Без политики шлют прямой webhook
  (`packages/iva-core/src/telegram.ts:975-981`) и `POST /eve/v1/session/:id` (`server.ts:1051-1052`).
- **Повтор.** `SessionInbox-nopolicy: SteerCancelsActive violated`; `node specs/repro/session-inbox-repro.mjs F4`.
- **Источник.** inbox F4; ENGINE вход 5 «Политика по умолчанию».

## Вопрос владельцу (HITL)

Общее решение для I-15…I-19: вопрос с кнопками выкинут целиком, а код Ивы под него жив
(`agent/channels/telegram.ts:616-655`, `agent/lib/telegram-question.ts:312-505`,
`agent/hooks/trace.ts:221-237`, `agent/lib/telegram-acceptance.ts:727-756`). Сейчас вред мал —
инструкции Ивы `ask_question` не упоминают. Нужно решение владельца: вернуть HITL целиком
(тогда I-16 и I-17 становятся 8 — без них каждый ответ теряется молча) или снять мёртвый код.

### I-15. Ива не может спросить с кнопками: `ask_question` выкинут — 5

- **Для Сергея.** Ива спрашивает обычным текстом, ответ приходит новым ходом без связи с
  вопросом; кнопок выбора нет.
- **Код.** `ask_question` нет в списке инструментов хода (`packages/iva-core/src/tool-broker.ts:301-338`);
  грант без `onAskQuestion` (`server.ts:564-572`), вызов — «Unknown tool» (`tool-broker.ts:498`,
  `:526`); `input.requested`/`input.resolved` есть только в типах (`types.ts:434-445`). eve —
  `harness/tools.ts:61-70`, `harness/tool-loop.ts:2840-2892`.
- **Повтор.** `sh specs/input-question-check.sh` → `FINDING F1 InputQuestion: NoGuessWhenAsking violated`;
  `node specs/input-question-replay.mjs` → `REPRODUCED F1`.
- **Источник.** input-question F1; ENGINE вход 3 «`ask_question`», вход 8
  «`input.requested`/`input.resolved`», класс T2334 «`input.requested` / `input.resolved`».

### I-16. `respond()` подтверждает и выбрасывает ответ — 4 (8 при возврате HITL)

- **Для Сергея.** Нажатие старой кнопки `eve:` и reply на сообщение Ивы при прямом webhook
  гасят спиннер и пропадают молча.
- **Код.** `respond: () => Promise.resolve({ status: "accepted", sessionId })`
  (`packages/iva-core/src/server.ts:893`, роут — `:924-933`); reply и кнопки Telegram уходят в
  него (`packages/iva-core/src/telegram.ts:955-973`, `:1000-1008`). eve —
  `channel/channel-address.ts:169-174`, `harness/hitl/question-input-requests.ts:71-87`.
- **Повтор.** `FINDING F2 InputQuestion-respond: AnswerNotLost violated`; `REPRODUCED F2`
  (`acks:1, messages:0, events:0`).
- **Источник.** input-question F2; ENGINE вход 5 «`respond()`», вход 8 «Reply на бота →
  `respond()`».

### I-17. Кнопка `eve:<n>` не сопоставляется с вопросом — 3 (8 при возврате HITL)

- **Для Сергея.** Сейчас ничего (вопросов нет); при возврате HITL каждое нажатие ушло бы с
  чужим `requestId`.
- **Код.** Колбэк берёт свежий `initialTelegramState` (`packages/iva-core/src/telegram.ts:989-997`),
  `deliver` — тождество (`:1024`), `resolveTelegramInputResponses` (`:660-687`) никто не зовёт.
  eve — `public/channels/telegram/telegramChannel.ts:746-762`, `hitl.ts:132-158`.
- **Повтор.** `FINDING F3 InputQuestion-state: AnswerNotLost violated`; `REPRODUCED F3`.
- **Источник.** input-question F3; ENGINE вход 8 «Кнопки HITL».

### I-18. Нажатие в чате без сессии заводит пустую сессию — 2

- **Для Сергея.** Старая кнопка `eve:` в чате, где сессия сброшена, заводит пустую сессию;
  следующее сообщение идёт в неё. Вреда данным нет.
- **Код.** `respond()` для токена без сессии создаёт новую (`packages/iva-core/src/server.ts:924-932`);
  eve бросал «target session was not found» (`channel/channel-address.ts:124-127`).
- **Повтор.** `node specs/input-question-replay.mjs` → `REPRODUCED F4`.
- **Источник.** input-question F4 (вне описи).

## Предел, свёртка, модель

### I-20. `/compact` идёт одновременно с фоновой свёрткой — 3

- **Для Сергея.** Двойной вызов пересказчика; у Antigravity ACP новая сессия после ротации
  может получить фоновый пересказ вместо пересказа `/compact` (оба — об одной истории).
- **Код.** `compactSessionNow` идёт в очередь сессии (`packages/iva-core/src/server.ts:726-730`),
  фоновая свёртка в ней не стоит, карта `activeBackgroundCompactions` закрыта в
  `tool-loop.ts:23`; `compactMessages` зовётся (`server.ts:806-813`), пока фоновая идёт. Код сам
  обещает обратное (`tool-loop.ts:256-258`).
- **Повтор.** `sh specs/limit-compaction-check.sh` →
  `OK AcpCompactionRotation-finding-compact-overlap: SingleCompactionPerSession violated`.
- **Источник.** limit-compaction 5.

### I-70. Фоновая свёртка не отменяется при `/new` (лишний вызов пересказчика) — 2

- **Для Сергея.** После `/new` во время фонового пересказа старой сессии файл-призрак больше не
  появляется (T2398), но запущенный запрос к модели-пересказчику дорабатывает до конца впустую.
- **Код.** Фоновая `compactMessages` (`packages/iva-core/src/tool-loop.ts:508-512`) зовётся без
  `abortSignal`, а `SessionManager.reset` (`packages/iva-core/src/sessions.ts:243-259`) отменяет
  только активный ход (`activeTurns`) и не знает о `activeBackgroundCompactions`; страж
  `isSessionActive` (`tool-loop.ts:515`, `server.ts:645-648`) отбрасывает итог уже после ответа
  модели.
- **Повтор.** `node --test scripts/core-reset-ghost.test.ts` (пересказчик дорабатывает до конца,
  после чего его итог отбрасывается).
- **Источник.** R286 T2389 (L1); вынесено вне объёма при починке T2398.

### I-21. Предел входных токенов хода `iva_max_input_tokens` не действует — 5

- **Для Сергея.** Помощник (до 80 шагов) и фоновые ходы больше не останавливаются на 4 млн
  входных токенов: худший ход стоит в разы дороже.
- **Код.** Ива пишет атрибут (`agent/lib/eve-auth.ts:37`, `:125`), iva-core его не читает; ход
  ограничен только шагами (`packages/iva-core/src/server.ts:575-579`), а вход шага — порогом
  свёртки до 300 000 токенов (`server.ts:460`): 80 × 300 000 = 24 млн против 4 млн. eve —
  `harness/tool-loop.ts:1144-1150`.
- **Повтор.** `git grep -n iva_max_input_tokens 1769793c -- packages/iva-core/src` — пусто;
  `git grep -n iva_max_input_tokens 1769793c -- agent/lib/eve-auth.ts` — `:125`.
- **Источник.** ENGINE вход 1 «Предел входных токенов `iva_max_input_tokens`».

### I-22. Свёртка задерживает шаг — 3

- **Для Сергея.** Ответ в длинной беседе ждёт вызова модели-пересказчика перед шагом.
- **Код.** Перед шагом iva-core сворачивает синхронно: `await compactMessages`
  (`packages/iva-core/src/tool-loop.ts:273-316`, `:288`); eve только применял готовое
  (`harness/tool-loop.ts:1184-1187`, `:3643-3645`).
- **Повтор.** `sed -n 270,300p packages/iva-core/src/tool-loop.ts` — `await compactMessages`
  до `step.started` (`:318-322`).
- **Источник.** ENGINE вход 19 «Свёртка не задерживает шаг» (E9b).

### I-23. Срок жизни сессии `sessionTimeoutMs` не действует — 3

- **Для Сергея.** Чат Telegram ведёт одну сессию бессрочно, историю держит только свёртка —
  это усиливает потери D2–D4, D6.
- **Код.** Поле есть только в типе (`packages/iva-core/src/types.ts:587`), Ива задаёт сутки
  (`agent/agent.ts:130`); сессия живёт до сброса (`sessions.ts:243-259`). eve —
  `execution/workflow-entry.ts:273-279`, `session-timeout-workflow.ts:11-16`.
- **Повтор.** `git grep -n sessionTimeoutMs 1769793c -- packages/iva-core/src` — только `types.ts`.
- **Источник.** ENGINE вход 1 «Срок жизни сессии `sessionTimeoutMs`».

### I-37. `/think` не доходит до части моделей — 4

- **Для Сергея.** Уровень размышлений из `/think` и `/model` для Ollama Cloud, OpenCode Go и
  custom с `CUSTOM_REASONING=1` молча не действует; Codex держит (через `providerOptions`).
- **Код.** Ива задаёт `reasoning: compatibleThinkingEffort` (`agent/agent.ts:114`,
  `agent/provider.ts:277-296`), поле объявлено (`packages/iva-core/src/types.ts:580`) и не
  читается: `streamText` без него (`tool-loop.ts:355-361`). eve — `harness/tool-loop.ts:1511`.
- **Повтор.** `sed -n 355,361p packages/iva-core/src/tool-loop.ts` — параметры вызова без
  `reasoning`; `git grep -n "reasoning?" 1769793c -- packages/iva-core/src/types.ts`.
- **Источник.** ENGINE вход 1 «`reasoning`».

### I-38. `step.started.modelId` — не та модель — 2

- **Для Сергея.** Ничего видимого: снимок помощника не видит модель на старте шага и берёт её
  из `step.completed`.
- **Код.** Шлётся `providerModelId` (`packages/iva-core/src/tool-loop.ts:318-322`), читается
  `modelId` (`agent/lib/helper-snapshot.ts:59-60`).
- **Повтор.** `sed -n 318,322p packages/iva-core/src/tool-loop.ts`.
- **Источник.** ENGINE вход 1 «`step.started.modelId`».

### I-39. Снимок помощника — 400 событий без дельт — 3

- **Для Сергея.** У долгого помощника снимок теряет ранние шаги и недосчитывает токены до
  Ceiling.
- **Код.** Журнал сессии — не больше 400 событий (`packages/iva-core/src/sessions.ts:34`,
  `:150-152`), дельты не хранятся (`:164-169`); снимок — `client.ts:307-338`.
- **Повтор.** `sed -n 34p packages/iva-core/src/sessions.ts; sed -n 150,169p packages/iva-core/src/sessions.ts`.
- **Источник.** ENGINE вход 2 «Снимок помощника».

## Доставка в канал, хуки, брокер

### I-29. Начало хода публикуется после его конца — 5

- **Закрыто в T2382.** Одна очередь доставки событий сессии (`packages/iva-core/src/server.ts:436-457`,
  `:553`); повтор выше выходит 0, модель — `ChannelDelivery-queue.cfg`.
- **Для Сергея.** Ива ответила, но чат «занят» мёртвым ходом: Bridge копит сообщения, пока
  запись не протухнет (30 минут) или её не заберёт новое сообщение; черновик держит «печатает».
- **Код.** Обработчик `turn.started` сперва ждёт `retireProgressMessage` до 3 с
  (`agent/channels/telegram.ts:663-666`, `:250`); короткий ход за это время кончился, его
  `turn.completed`/`session.waiting` отработали по пустой записи, потом
  `publishTelegramTurnStarted` ставит `running` закончившегося хода. Корень — `void` доставка
  (`packages/iva-core/src/server.ts:519-525`); срок записи — `agent/lib/run-status.ts:446-448`.
- **Повтор.** `node docs/state-machines/delivery-auth-hooks/replay-left-running.ts` →
  `F3 reproduced …`, выход 1; `sh specs/channel-delivery-check.sh` → `ChannelDelivery-left-running`.
- **Источник.** delivery F3; ENGINE вход 5 «Порядок и ожидание обработчиков канала».

### I-30. Чат свободен раньше, чем ушёл ответ — 4

- **Закрыто в T2382.** Одна очередь доставки событий сессии (`packages/iva-core/src/server.ts:436-457`,
  `:553`); повтор выше выходит 0, модель — `ChannelDelivery-queue.cfg`.
- **Для Сергея.** Следующее сообщение может начать ход до того, как дошёл ответ на прошлое; при
  паузе Outbox (429) ответы могут прийти не по порядку; замер `telegram_turn_latency` теряется.
- **Код.** `session.waiting` снимает статус (`agent/lib/telegram-draft.ts:820-831`), пока
  обработчик `message.completed` ещё шлёт ответ; замер — `agent/lib/telegram-turn-start.ts:487-523`.
- **Повтор.** `node docs/state-machines/delivery-auth-hooks/replay-helper-mark.ts` — строки 3–5
  (`session.waiting` раньше `Outbox sends the reply`); `ChannelDelivery-reply-before-idle`.
- **Источник.** delivery F4; ENGINE вход 5 «Порядок и ожидание обработчиков канала».

### I-31. Ход ACP дольше 30 минут теряет инструменты брокера — 5

- **Для Сергея.** Долгий ход на модели ACP посреди дела перестаёт видеть инструменты Ивы:
  память, задачи, отправку файлов.
- **Код.** Грант хода живёт 30 минут (`packages/iva-core/src/tool-broker.ts:252`); `verifyGrant`
  удаляет протухший, маршрут брокера отвечает 401 (`tool-broker.ts:266-281`,
  `server.ts:981-987`), хотя ход жив. Путь AI SDK идёт мимо проверки (`tool-loop.ts:197-199`).
- **Повтор.** `node docs/state-machines/delivery-auth-hooks/replay-broker-grant.ts` →
  `F5 reproduced …`; `sh specs/broker-grant-check.sh` → `BrokerGrant-live-ttl: LiveCallServed`.
- **Источник.** delivery F5; ENGINE P2 «Гранты брокера».

### I-32. Список дел `todo` живёт один ход — 3

- **Для Сергея.** План многоходовой работы модель теряет на границе хода, хотя описание
  инструмента обещает «surviving compaction».
- **Код.** Список в гранте хода (`packages/iva-core/src/tool-broker.ts:45`, `:251`, `:453-477`;
  описание — `:69`); eve — `execution/tools/todo.ts:18-60`.
- **Повтор.** `replay-broker-grant.ts` → `F6 reproduced …`; `BrokerGrant-todo: TodoKept`.
- **Источник.** delivery F6; ENGINE вход 3 «`todo` сессии».

### I-33. Trace получает события хода не по порядку — 2

- **Закрыто в T2382.** Хуки получают события сессии из той же очереди доставки, по одному
  (`packages/iva-core/src/server.ts:436-457`); `replay-hook-order.ts` выходит 0 («trace got the emit
  order»). `HookOrder.tla` описывает код до T2382.
- **Для Сергея.** Ничего: строки Trace одного хода лежат не в порядке событий.
- **Код.** `dispatchHooks` зовётся через `void` (`packages/iva-core/src/server.ts:521`), хуки
  обходятся по файлам (`server.ts:381-393`); `step.completed` и `message.completed` уходят в
  одном куске (`tool-loop.ts:454-477`), `model-auth.ts` стоит раньше `trace.ts`.
- **Повтор.** `node docs/state-machines/delivery-auth-hooks/replay-hook-order.ts` → `F7 reproduced …`;
  `sh specs/hook-order-check.sh` → `HookOrder: PerHookOrder`.
- **Источник.** delivery F7; ENGINE вход 11 «Ожидание и порядок».

### I-34. Подсказки инструментов пропадают из черновика — 2

- **Для Сергея.** После первого шага с текстом черновик не показывает «ищу в памяти…» и другие
  подсказки инструментов.
- **Код.** `actions.requested` со `stepIndex: 0` (`packages/iva-core/src/tool-broker.ts:365-371`),
  `message.appended` — с настоящим шагом (`tool-loop.ts:378-383`); черновик отбрасывает действия
  прошлого шага (`agent/lib/telegram-draft.ts:538-540`).
- **Повтор.** `sed -n 365,371p packages/iva-core/src/tool-broker.ts` (`stepIndex: 0`).
- **Источник.** delivery F8; ENGINE вход 3 «`stepIndex` и `sequence` действий».

## web_fetch

### I-40. Страница за редиректом не открывается — 4

- **Для Сергея.** Ссылка с редиректом (`www`, косая черта, короткая ссылка) даёт модели ошибку
  с адресом; модель должна сама звать `web_fetch` второй раз.
- **Код.** На 3xx с `Location` — исключение «URL redirected to …»
  (`packages/iva-core/src/web-fetch.ts:179-185`); eve шёл до 10 переходов с проверкой каждого
  (`execution/web-fetch/request.ts:9-10`, `:38-58`).
- **Повтор.** `sed -n 179,185p packages/iva-core/src/web-fetch.ts`.
- **Источник.** ENGINE вход 4 «Редиректы».

### I-41. Проверенный адрес ≠ адрес соединения (DNS rebinding) — 4

- **Для Сергея.** Защита от запросов во внутреннюю сеть, на которую ссылается обёртка Ивы
  (`agent/tools/web_fetch.ts:11-13`), обходится именем, сменившим адрес между двумя запросами
  DNS.
- **Код.** Адрес проверяет отдельный `lookup` (`packages/iva-core/src/web-fetch.ts:90-96`), а
  `fetch` резолвит имя заново (`web-fetch.ts:170`); eve соединял сокет ровно с проверенными
  адресами (`execution/web-fetch/request.ts:132-150`).
- **Повтор.** `sed -n 90,96p packages/iva-core/src/web-fetch.ts; sed -n 170p packages/iva-core/src/web-fetch.ts`.
- **Источник.** ENGINE вход 4 «Проверенный адрес = адрес соединения».

### I-42. Ответ не 2xx — исключение без тела — 2

- **Для Сергея.** Модель не видит текст страницы ошибки (404, 403), только код.
- **Код.** «Request failed with status code: N» (`packages/iva-core/src/web-fetch.ts:186-188`),
  обёртка Ивы превращает его в `{ error }` (`agent/tools/web_fetch.ts:55-61`); eve —
  `execution/web-fetch/execute.ts:116-137`.
- **Повтор.** `sed -n 186,188p packages/iva-core/src/web-fetch.ts`.
- **Источник.** ENGINE вход 4 «Ответ не 2xx результатом».

### I-43. User-Agent `Iva/1.0` — 2

- **Для Сергея.** Сайты, отдающие ботам урезанную страницу или отказ, отдают их Иве.
- **Код.** `Iva/1.0`, повтора для Cloudflare нет (`packages/iva-core/src/web-fetch.ts:175`);
  eve — браузерный UA и повтор (`execution/web-fetch/execute.ts:17-18`, `:87-99`).
- **Повтор.** `sed -n 175p packages/iva-core/src/web-fetch.ts`.
- **Источник.** ENGINE вход 4 «Браузерный User-Agent».

## Канал, auth, связи

### I-47. `send` переписывает `initiator` у auth — 2

- **Для Сергея.** Сессия помощника, продолженная другим клиентом, теряет признак «начал
  помощник».
- **Код.** Каждый `send` ставит оба поля (`packages/iva-core/src/server.ts:481-486`, `:1027`);
  Ива читает оба (`agent/lib/eve-auth.ts:58-62`). eve — `execution/runtime-context.ts:51-52`,
  `workflow-steps.ts:186-190`.
- **Повтор.** `sed -n 481,486p packages/iva-core/src/server.ts; sed -n 1027p packages/iva-core/src/server.ts`.
- **Источник.** ENGINE вход 6 «`initiator` и `current` у auth».

### I-53. Прежние токены беседы в группе живут вечно — 3

- **Для Сергея.** В группе reply на любое прежнее сообщение Ивы продолжает ту же сессию; карта
  токенов растёт без предела.
- **Код.** `rekey` добавляет токен и старые не убирает (`packages/iva-core/src/sessions.ts:143-146`),
  в группе — на каждый ответ бота (`packages/iva-core/src/telegram.ts:771-780`); eve снимал
  прежний алиас (`execution/session-command-inbox.ts:308-328`).
- **Повтор.** `sed -n 143,146p packages/iva-core/src/sessions.ts`.
- **Источник.** ENGINE вход 8 «Якорь беседы в группах», P2 «Токены продолжения».

### I-55. Связь, требующая входа, не работает — 2

- **Для Сергея.** MCP-связь, которой нужна авторизация владельца, отвечает ошибкой без кнопки
  входа; в Иве таких связей сейчас нет (userbot и прокси плагинов берут токен сами).
- **Код.** Событий и кнопок `authorization.*` нет (только типы, `packages/iva-core/src/types.ts:466-479`);
  401 — обычная `McpHttpError` (`packages/iva-core/src/mcp-client.ts:69`); eve сбрасывал токен и бросал
  `ConnectionAuthorizationRequiredError` (`runtime/connections/mcp-client.ts:234-245`).
- **Повтор.** `git grep -n "authorization\." 1769793c -- packages/iva-core/src` — только `types.ts:466`, `:473`.
- **Источник.** ENGINE вход 8 «Авторизация связей», E10d.

### I-59. Ошибка `tools/list` — прошлый кеш или пустой список — 2

- **Для Сергея.** Упавший MCP-сервер плагина на 30 с отдаёт старый список или пустой; после
  T2369 ошибка хотя бы видна в журнале.
- **Код.** Кеш 30 с (`packages/iva-core/src/mcp-client.ts:128-129`, `:231`), ошибка пишется
  (`:222`) и даёт `cachedTools ?? []` (`:251-254`).
- **Повтор.** `sed -n 251,254p packages/iva-core/src/mcp-client.ts`.
- **Источник.** ENGINE P2 «Кеш MCP», E10c.

## Песочница, расписания, цикл шагов

### I-62. Файлы пакета живого скилла — только имена — 3

- **Для Сергея.** Модель видит, что у скилла владельца или плагина есть `scripts/` и
  `references/`, но прочитать их через движок не может; текст SKILL.md после X1 доходит.
- **Код.** `load_skill` отдаёт `files: Object.keys(skill.files)` (`packages/iva-core/src/tool-broker.ts:445-450`);
  песочницы нет: `agent/sandbox.ts` не грузится, `getSandbox` отказывает
  (`packages/iva-core/src/server.ts:516`). eve сеял файлы в песочницу
  (`execution/tools/load-skill.ts:31-38`).
- **Повтор.** `sed -n 445,450p packages/iva-core/src/tool-broker.ts; sed -n 516p packages/iva-core/src/server.ts`.
- **Источник.** ENGINE входы 14–15 «Песочница», остаток входа 17 после X1.

### I-63. Пустой успех тика proactive закрывает провал по сроку — 4

- **Для Сергея.** Провал зависшего proactive («killed by SIGTERM») пропадает из незакрытых: его
  не видят Brief, doctor и дневной сторож.
- **Код.** iva-core зовёт `run()` на каждом срабатывании без слияния
  (`packages/iva-core/src/server.ts:1199-1216`); в :30 бронь A «истекла»
  (`agent/lib/job-state.ts:103`), SIGTERM A (`agent/lib/schedule-runner.ts:568-575`), ребёнок B
  находит `proactive.lock` занятым и выходит 0 (`scripts/proactive/tick.ts:1557-1564`), политика
  `after-failure` пишет успех (`agent/lib/job-facts.ts:258-262`). Nitro сливал срабатывание в
  живую задачу (`node_modules/nitro/dist/runtime/internal/task.mjs:16-18`, вне git).
- **Повтор.** `specs/schedule-host-check.sh` → `FINDING ScheduleHost-core-falseclose`;
  `node docs/state-machines/findings/schedules/repro-falseclose.mjs` → «РЕЗУЛЬТАТ: провал A
  закрыт «успехом» B…».
- **Источник.** schedules S2; ENGINE вход 16 (вердикт входа).

### I-64. Тик напоминаний после паузы процесса — два хода на срабатывание — 2

- **Для Сергея.** После сна машины дольше 30 минут ровно в окне миллисекунд одно напоминание
  может дать два хода и, редко, два текста.
- **Код.** Тик B закрывает взятое тиком A срабатывание как брошенное
  (`agent/lib/reminder-tick.ts:406-408` → `agent/lib/reminder-store.ts:1203-1222`), тик A
  запускает и обычный ход, и ход повтора (`reminder-tick.ts:426-428`). Поправка к описи:
  `agent/schedules/reminders.ts:25` — обслуживание раз в минуту, у тика доставки (`:22`)
  сериализации нет.
- **Повтор.** `specs/schedule-host-check.sh` → `FINDING ScheduleHost-core-twotexts`;
  `node docs/state-machines/findings/schedules/repro-closelive.mjs`.
- **Источник.** schedules S1; ENGINE вход 16 (вердикт входа).

### I-66. Повтор шага после сбоя потока повторяет вызов инструмента и текст — 3

R280-B это не проверял (ENGINE P2 «Цикл шагов»: «проверить в B»); здесь — чтение кода, повтора
на коде нет.

- **Для Сергея.** Если поток модели оборвался после вызова инструмента с побочным действием
  (отправка, запись в Vault), повтор шага может выполнить действие второй раз; в черновике
  текст прерванной попытки виден дважды.
- **Код.** Инструменты AI SDK исполняет внутри потока (`packages/iva-core/src/tool-loop.ts:197-199`);
  на ошибке потока (`:364-369`) цикл попыток (`:338-427`) зовёт `streamText` заново с теми же
  `messages` — результата инструмента в них нет, модель может позвать его снова; дельты
  `message.appended` прерванной попытки уже ушли (`:376-383`), `stepText` сброшен (`:342`).
  Окно узкое: обрыв между исполнением инструмента и концом шага.
- **Повтор.** `sed -n 338,346p packages/iva-core/src/tool-loop.ts; sed -n 414,427p packages/iva-core/src/tool-loop.ts`.
- **Источник.** ENGINE P2 «Цикл шагов».

### I-68. Настройки кодового плагина не доходят до его инструментов — 4

Найдено в T2388 (D9 вернули: инструменты extension грузятся); не чинилось.

- **Для Сергея.** Инструмент кодового плагина теперь виден модели, но настройки владельца
  (`<name>.config.json`) он не получает: плагин, которому нужен ключ или город, работает
  с пустыми настройками.
- **Код.** Mount зовёт `extension(readPluginConfig("<name>"))` (`scripts/lib/plugin-build.ts:465-468`),
  а собранный вход — `function extension()` без параметра; `extension/extension.ts` автора он
  не импортирует (`packages/iva-core/bin/eve.js:181-191`); `defineExtension` iva-core — простой
  объект (`packages/iva-core/src/definitions.ts:244-247`). У eve вызов mount связывал настройки,
  инструменты читали их из `handle.config` (`eve/packages/eve/src/public/definitions/extension.ts:45-53`).
- **Повтор.** `sed -n 181,191p packages/iva-core/bin/eve.js; sed -n 244,247p packages/iva-core/src/definitions.ts`.
- **Источник.** ENGINE вход 10; D9.

## Оценка 1: не задето или мёртвый хвост

Все — поведение, которого Ива сейчас не видит. Повтор — команда чтения кода на `1769793c`.

| ID   | Для Сергея                                                           | Код (контрпример)                                                                                                                                                                                                                        | Повтор                                                                                                                | Источник                                       |
| ---- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| I-09 | ничего: `session.started` читает только Trace                        | первое событие сессии — `turn.started` (`packages/iva-core/src/server.ts:527-532`); eve — `harness/emission.ts:85-87`                                                                                                                    | `ONLY=SessionTurn-find-F6-session-started sh specs/session-turn-check.sh`                                             | session-turn F6; вход 1                        |
| I-10 | ничего: замер реплея в Trace мёртв, реплея нет                       | `message.received` не шлётся (`tool-loop.ts:318-322` идёт за `turn.started`); `agent/hooks/trace.ts:183-207`                                                                                                                             | `ONLY=SessionTurn-find-F7-message-received sh specs/session-turn-check.sh`                                            | session-turn F7; вход 1                        |
| I-19 | ничего: HTTP-клиенты Ивы `inputResponses` не шлют                    | тело читается как `message`/`turnPolicy`, вместо ответа — ход с пустым сообщением (`server.ts:1051-1052`)                                                                                                                                | `sed -n 1051,1052p packages/iva-core/src/server.ts`                                                                   | вход 6 «`inputResponses`»                      |
| I-24 | ничего: Ива задаёт порог в двух местах одинаково                     | статический `compaction.thresholdPercent` не читается, порог — из резолвера (`server.ts:454-460`); Ива — `agent/agent.ts:105`, `:121`                                                                                                    | `git grep -n thresholdPercent 1769793c -- packages/iva-core/src/server.ts packages/iva-core/src/tool-loop.ts` — пусто | вход 1                                         |
| I-25 | ничего: потолок сессии снят намеренно (`d86a661a`); мёртвые хвосты   | атрибут `iva_session_limit_auto_continue` (`agent/lib/telegram-inbound.ts:371`) не нужен; ветка `session-limit` в `scripts/lib/reminder-turn.ts` снята в T2391; `maxInputTokensPerSession` только в типе (`types.ts:589`)                     | `git grep -n iva_session_limit 1769793c -- packages/iva-core/src` — пусто                                             | вход 1 (2 строки), класс T2334 `session-limit` |
| I-26 | ничего: хвост тяжелее, пары вызов/результат целы                     | хвост хранит `tool`-сообщения (`compaction.ts:217-225`); eve — `harness/compaction.ts:398-420`                                                                                                                                           | `sed -n 217,225p packages/iva-core/src/compaction.ts`                                                                 | вход 19                                        |
| I-27 | ничего: глоссарий отстал от кода                                     | `CONTEXT.md:133-137` против `/compact` сразу (`server.ts:726-883`) и фоновой свёртки (`tool-loop.ts:481-535`)                                                                                                                            | `sed -n 133,137p CONTEXT.md`                                                                                          | вход 19                                        |
| I-28 | ничего: Ива переписана под ответ `compacted`/`nothing_to_compact`    | `/compact` сворачивает сразу (`server.ts:726-883`); `agent/lib/telegram-compact-route.ts:26-50`                                                                                                                                          | `sed -n 26,50p agent/lib/telegram-compact-route.ts`                                                                   | вход 2                                         |
| I-35 | ничего: Ива `meta` не читает                                         | `meta` не ставится (`types.ts:564`)                                                                                                                                                                                                      | `git grep -n "meta:" 1769793c -- packages/iva-core/src/server.ts` — пусто                                             | вход 11                                        |
| I-36 | ничего: ветки `subagent.event` мертвы                                | событие не шлётся; `agent/hooks/trace.ts:547-552`, `agent/hooks/usage.ts:147-170`                                                                                                                                                        | `git grep -n subagent.event 1769793c -- packages/iva-core/src` — только типы                                          | вход 11                                        |
| I-44 | ничего: Ива `reject` не шлёт                                         | значение в типе (`types.ts:106`), уходит как `queue` (`server.ts:709`)                                                                                                                                                                   | `git grep -n '"reject"' 1769793c -- agent scripts services bin`                                                       | вход 5                                         |
| I-45 | ничего: Ива `clear()` не зовёт                                       | отвечает `cleared` без действия (`server.ts:895`, `:934`)                                                                                                                                                                                | `sed -n 895p packages/iva-core/src/server.ts`                                                                         | вход 5                                         |
| I-46 | ничего: задач сессии в iva-core нет                                  | `tasks: true` не читается (`server.ts:894`, `:943-946`); Ива просит каскад (`agent/lib/eve-cancel.ts:29-33`)                                                                                                                             | `sed -n 943,946p packages/iva-core/src/server.ts`                                                                     | вход 5                                         |
| I-48 | ничего: Ива шлёт только `queue`/`steer`                              | любая строка `turnPolicy` — 202 (`server.ts:1051-1058`); eve — 400 (`eve-channel/request.ts:387-394`)                                                                                                                                    | `sed -n 1051,1058p packages/iva-core/src/server.ts`                                                                   | вход 6                                         |
| I-49 | ничего: клиенты смотрят только статус                                | любое исключение стратегии — голый 401 (`packages/iva-core/src/auth.ts:68-79`)                                                                                                                                                           | `sed -n 68,79p packages/iva-core/src/auth.ts`                                                                         | вход 7                                         |
| I-50 | ничего на бою: под `eve dev` нелокальный `Host` — 401                | `localDev` требует loopback в `Host`, `principalType: "developer"` (`auth.ts:35-50`)                                                                                                                                                     | `sed -n 35,50p packages/iva-core/src/auth.ts`                                                                         | вход 7                                         |
| I-51 | ничего: self-host `VERCEL_ENV` не задаёт                             | `placeholderAuth` всегда `null` (`auth.ts:53-55`)                                                                                                                                                                                        | `sed -n 53,55p packages/iva-core/src/auth.ts`                                                                         | вход 7                                         |
| I-52 | ничего: bearer Ивы не OIDC-токен                                     | `vercelOidc` всегда `null` (`auth.ts:57-59`)                                                                                                                                                                                             | `sed -n 57,59p packages/iva-core/src/auth.ts`                                                                         | вход 7                                         |
| I-54 | ничего: держит фильтр Ивы (`agent/lib/telegram-inbound.ts:251`)      | сообщения ботов идут в `onMessage` (`packages/iva-core/src/telegram.ts:906-922`)                                                                                                                                                         | `sed -n 906,922p packages/iva-core/src/telegram.ts`                                                                   | вход 8                                         |
| I-56 | ничего: Ива качает файлы сама (`agent/channels/telegram.ts:591-596`) | `fetchFile` только в типах                                                                                                                                                                                                               | `git grep -n fetchFile 1769793c -- packages/iva-core/src`                                                             | вход 8                                         |
| I-57 | ничего: Ива не использует                                            | у канала нет `receive`                                                                                                                                                                                                                   | `git grep -n "receive(" 1769793c -- packages/iva-core/src/telegram.ts` — пусто                                        | вход 8                                         |
| I-58 | ничего: прокси плагинов и userbot — streamable HTTP                  | клиент шлёт только `POST` (`packages/iva-core/src/mcp-client.ts:59`), ответ SSE читает, но на 400/404/405 на SSE-транспорт не переходит — 400/404 считаются потерей сессии (`:113-114`); eve — `runtime/connections/mcp-client.ts:73-89` | `sed -n 59p packages/iva-core/src/mcp-client.ts; sed -n 113,114p packages/iva-core/src/mcp-client.ts`                 | вход 9                                         |
| I-60 | ничего: `setup()` Ивы ловит ошибки сам                               | ошибка `setup()` пишется в журнал, сервер стартует (`server.ts:365-369`)                                                                                                                                                                 | `sed -n 365,369p packages/iva-core/src/server.ts`                                                                     | вход 13                                        |
| I-61 | ничего сейчас; OTel к ходам модели подключить нечем                  | `experimental_telemetry` нет (`tool-loop.ts:355-361`)                                                                                                                                                                                    | `git grep -n experimental_telemetry 1769793c -- packages/iva-core/src` — пусто                                        | вход 13                                        |
| I-65 | ничего: все четыре расписания Ивы — `run({ waitUntil })`             | тип знает только `cron` и `run` (`types.ts:604-608`); eve — `channel/schedule.ts:42-48`, `:82-90`                                                                                                                                        | `sed -n 604,608p packages/iva-core/src/types.ts`                                                                      | вход 16                                        |
| I-69 | ничего: `reasoning.completed` читает только Trace                    | iva-core шлёт только дельты `reasoning.appended` (`packages/iva-core/src/tool-loop.ts:396`), журнал сессии их не хранит (`sessions.ts:166`), итогового `reasoning.completed` нет; на c1 у eve 142 события, у iva-core 0                  | `ssh c1 python3 - < docs/state-machines/reconcile/live-c1.py` → `[T1]` `reasoning.completed: eve=142 core=0`          | сверка T2381, живая Ива                        |

Номера I-01…I-70 сквозные с `FINDINGS.md` и `RECONCILE.md`; пропусков нет: I-09, I-10 и остальные записи
оценки 1 (включая I-69) — в таблице выше, записи оценки 2–5 (включая I-67 из T2387, I-68 из T2388 и I-70 из
T2398) — блоками выше. I-69 добавила сверка T2381 (`RECONCILE.md`) по живой Иве.
