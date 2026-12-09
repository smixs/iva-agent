# Свод находок по движку: где iva-core расходится с обещанием eve

R280-D, задача T2344; дополнено сверкой со списком Neon в R285-C, задача T2378. Вход — опись
`docs/state-machines/ENGINE.md` (73 исходные строки с вердиктом «изменено» или «ВЫКИНУТО» +
раздел «Сверка со списком Neon» T2377: 41 машина и 21 новая находка) и находки моделей R280-B в
`docs/state-machines/findings/*.md` (35 находок). Каждое расхождение, которое меняет поведение
Ивы, стало решением:

- **оценка 6–10** — находка ниже в этом файле, отдельная задача починки (список для pi — в конце
  раздела «Крупные»);
- **оценка 1–5** — запись в `docs/state-machines/ISSUES.md`;
- **уже починено** — раздел «Починено после описи».

Здесь ничего не чинилось: продуктовый код (`agent/`, `packages/`, `scripts/`, `bin/`,
`services/`) не менялся. Новое в этой задаче — свод, `ISSUES.md` и два скрипта повтора в
`docs/state-machines/findings/repro/`.

## Коммиты и как повторять

- **iva-core и Ива** — база T2344 `1769793c` (origin/beta), база дополнения T2378 `9c3671b5`
  (origin/beta, поверх починок T2382–T2388, T2398, T2399 и сверки T2377). Все ссылки `файл:строка`
  исходного свода T2344 без указания коммита — на `1769793c`; ссылки новых находок Neon
  (`I-71`…`I-91` и раздел сверки Neon) — на `9c3671b5`. Находки R280-B писались на `75548b70`; с
  тех пор к `1769793c` в `packages/iva-core/src` менялись только `server.ts` (починка T2368: +22
  строки после `:139`, +1 после `:518`), `mcp-client.ts` и `types.ts` (починка T2369),
  `definitions.ts`, `connections.ts`. Ссылки на `server.ts` в своде T2344 пересчитаны на `1769793c`;
  в файлах `findings/*.md` они остались на `75548b70`.
- **eve** — `951deb0c`, путь `eve/packages/eve/src/…`:
  `git show 951deb0c:eve/packages/eve/src/<путь> | sed -n '<строка>p'`.
- **Повтор на коде** нужен `node_modules`, где `eve` — `packages/iva-core`: в worktree
  `npm ci` (ссылка `node_modules/eve -> ../packages/iva-core`). Node 23.6+.
- **TLC** — на mini или zenbook (W1072), `JAVA_HOME=/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home`.

Все повторы прогнаны на `1769793c` 09.12 на mini: каждая находка R280-B воспроизводится, ни
одна не ушла; проверки моделей — `session-turn` 26 ok, `channel-delivery`, `broker-grant`,
`hook-order`, `limit-compaction`, `session-inbox` 12 ok, `input-question` 7 ok,
`schedule-host` 16 ok, все с выходом 0.

**Шкала оценки** (та же, что в `findings/delivery-auth-hooks.md`): 10 — владелец теряет данные
или Ива действует без спроса; 7–9 — видимая ошибка в каждом обычном ходе или потеря памяти
беседы на штатном пути; 4–6 — видимая ошибка при обычном, но не каждом стечении; 1–3 —
служебные данные, мёртвый код или редкий случай без вреда владельцу. Оценки R280-B сохранены;
где свод меняет оценку или сливает находки — сказано у находки.

## Сводка

| ID        | Оценка | Что меняется для Сергея                                                                                             | Источник                                                       | Повтор              |
| --------- | ------ | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------- |
| D1        | 8      | Ива снова и снова пересказывает один и тот же итог помощника, строки помощников копятся                             | delivery F1; ENGINE вход 5 «порядок обработчиков»; подтверждено Neon (SM-03)                 | скрипт + TLC        |
| D2        | 8      | При каждой свёртке Ива забывает середину и конец старой части беседы                                                | limit-compaction 1                                                                           | скрипт              |
| D3        | 7      | Пересказ поверх более новой свёртки: Ива подменяет свежий разговор пересказом старого                               | limit-compaction 2; ENGINE вход 19 «отпечаток»                                               | TLC + скрипт        |
| D4        | 7      | Прошлый пересказ режется до 3 800 знаков: факты старше двух свёрток тают                                            | limit-compaction 3; ENGINE вход 19 «отдельный блок»                                          | скрипт              |
| D5        | 7      | Длинная задача, упёршаяся в 60 шагов (у помощника 80), кончается молча: ни ответа, ни слов о пределе                | session-turn F4 + limit-compaction 4; ENGINE вход 1 (2 строки); подтверждено Neon (SM-09)    | TLC + тест + скрипт |
| D6        | 6      | Сбой модели-пересказчика или «Стоп» во время свёртки молча заменяет историю выжимкой из первых 260 знаков сообщений | ENGINE вход 19 «неудачный пересказ» (E9c)                                                    | новый скрипт        |
| D7        | 6      | Временный сбой провайдера стирает непрочитанные итоги помощников всей сессии                                        | session-turn F2; ENGINE вход 1 «step.failed», класс T2334; подтверждено Neon (SM-02)         | TLC + тест          |
| D8        | 6      | Конец прошлого хода снимает заявку следующего: новый ход идёт при «свободном» чате, `/stop` его не видит            | delivery F2; ENGINE вход 5 «порядок обработчиков»; подтверждено Neon (SM-03)                 | скрипт + TLC        |
| D9        | 6      | Инструменты кодовых плагинов (`sh.iva/`) до модели не доходят                                                       | ENGINE вход 10; подтверждено Neon (SM-20)                                                    | новый скрипт        |
| I-01…I-91 | 1–5    | см. `ISSUES.md` (включая 21 новую находку Neon `I-71`…`I-91`, T2378)                                                | ENGINE + R280-B + T2381/T2387/T2388/T2398 + Neon (T2377)                                     | см. `ISSUES.md`     |
| X1–X3     | —      | починено после описи (на `1769793c` уже держат, подтверждено Neon: SM-17, SM-21, NEW-06)                            | ENGINE входы 9, 17                                                                           | тесты               |

## Крупные: оценка 6–10

### D1. Итог помощника не помечается доставленным — 8

**Закрыто в T2382.** Очередь доставки событий сессии (`packages/iva-core/src/server.ts:436-457`,
`:553`); скрипт повтора выходит 0, модель — `ChannelDelivery-queue.cfg`, тест —
`scripts/iva-core-event-delivery.test.ts`. **Подтверждено Neon** (SM-03: fire-and-forget без
FIFO-барьера, гонка `message.completed` и `finishHelperOutcomes` в `turn.completed`/`session.waiting`).

**Для Сергея.** После каждого итога помощника Ива в следующих ходах снова рассказывает тот же
итог; недоставленные строки помощников копятся в лимите.

**Обещание eve.** Обработчик канала ждали по одному событию: обработчик `message.completed`
кончался раньше, чем начинался обработчик `turn.completed`
(`eve/packages/eve/src/execution/workflow-steps.ts:395-407`, хуки — `:430`).

**Контрпример словами кода.** Ход читает итог помощника — запись чтения `reply: false` →
модель пишет итог, `emit("message.completed")` (`packages/iva-core/src/tool-loop.ts:466-477`);
iva-core зовёт обработчик канала через `void` (`packages/iva-core/src/server.ts:519-525`), тот
закрывает черновик и ждёт Outbox (`agent/channels/telegram.ts:879-902`) → цикл выходит без
ввода-вывода, сервер шлёт `turn.completed` и `session.waiting` (`server.ts:619-635`) →
обработчик `turn.completed` первым синхронным шагом зовёт `finishHelperOutcomes`
(`agent/channels/telegram.ts:699-702`): `reply` ещё нет, запись удаляется без пометки
(`agent/lib/helper-outcome.ts:25-36`) → Outbox отправил ответ, `noteHelperReply` записи не
находит → `deliveredAt = null`, следующий ход получает в `agent/instructions/41-helper-outcomes.ts`
«прочитай helper outcome и расскажи»; `sweepHelpers` недоставленные не убирает
(`agent/lib/helper-store.ts:487-505`).

**Воспроизвести.**
`node docs/state-machines/delivery-auth-hooks/replay-helper-mark.ts` → строки 1–5 порядка
обработчиков, `helper … deliveredAt = null`, последняя строка
`F1 reproduced: the reply went out, the outcome stays undelivered and is offered again next turn`,
выход 1. Модель: `sh specs/channel-delivery-check.sh` →
`OK ChannelDelivery-helper-mark: HelperMarkedAfterReply (expected); exit=12`.

**Направление починки.** Ждать обработчик канала и хуки по одному событию на сессию, как eve
(очередь доставки в `server.ts:519-525`). Это же закрывает D8, I-29, I-30, I-33.

### D2. Новейшая часть старой истории не попадает в пересказ — 8

**Для Сергея.** При каждой свёртке длинной беседы Ива теряет середину и конец старой части —
недавние договорённости, факты и задачи до сохранённого хвоста. Сессия Telegram бессрочна
(I-23), поэтому потеря копится.

**Обещание eve.** Стенограмма сжимается с самых старых сообщений, ни одно не выбрасывается
(`eve/packages/eve/src/harness/compaction-prompt.ts:85-126`, бюджет —
`harness/compaction.ts:207-211`).

**Контрпример словами кода.** История 300 сообщений по 1 000 знаков, хвост 2 000 токенов
(свёртка перед шагом, `packages/iva-core/src/tool-loop.ts:251-254`). `splitOlderAndTail` отдаёт
в старую часть 293 сообщения; `formatTranscriptForSummary` (`packages/iva-core/src/compaction.ts:247-263`)
идёт от старых к новым и на 180 000 знаках (`MAX_TRANSCRIPT_CHARS`, `compaction.ts:18`) пишет
«earlier transcript truncated» и останавливается. `MSG-0179`…`MSG-0293` пересказчик не видит, а
хвост начинается с `MSG-0294`: их нет ни в пересказе, ни в истории. Порог свёртки у Ивы — до
300 000 токенов (`packages/iva-core/src/server.ts:460`), старая часть доходит до ~1 млн знаков.

**Воспроизвести.** `node specs/limit-compaction-replay.mjs` → строка
`FINDING EveryOlderMessageSummarized: older region 293 messages; summarizer never saw 115 of them (MSG-0179..MSG-0293); kept tail starts at MSG-0294`.
Подменён только пакет `ai` (`specs/limit-compaction-ai-stub.mjs`).

**Направление починки.** Сжимать стенограмму с самых старых сообщений (как
`degradeOversizedTranscript` в eve), а не обрывать с конца.

**Вернули в T2383.** Стенограмма сжимается с самых старых, ни одно сообщение не выпадает;
инвариант `EveryOlderMessageSummarized` в `specs/CompactionTranscript.tla`, повтор — `HOLDS`.

### D3. Фоновый пересказ ложится поверх более новой свёртки — 7

**Для Сергея.** Ива подменяет недавний разговор пересказом более старой истории: забывает то,
что вошло в последнюю свёртку, и начало хвоста. Окно — время фонового пересказа при живом чате
или многошаговом ходе; у Ивы ходы почти всегда многошаговые.

**Обещание eve.** Готовый фоновый пересказ применяется, только если его снимок — всё ещё
префикс истории (отпечаток sha256): `eve/packages/eve/src/harness/background-compaction.ts:129-134`,
`harness/tool-loop.ts:3604-3610`.

**Контрпример словами кода** (кратчайший путь TLC, 22 шага). Ход 1 кончается, история выше
85 % порога — фоновая `compactMessages` по снимку, эпоха 0 (`packages/iva-core/src/tool-loop.ts:484-506`)
→ ход 2 начался, пересказ ещё не готов (`tool-loop.ts:228`) → пока ход 2 ждёт
`resolveStepModel` (`tool-loop.ts:235`), фоновый готов: эпоха совпала (`tool-loop.ts:508`),
записаны `pendingSummary` и `pendingCompactedCount = k` (`:510-513`) → свёртка перед шагом:
история выше порога, новая свёртка, эпоха 1 (`tool-loop.ts:271-300`), `pendingSummary` не
сброшен → следующий ход: `applyPendingBackgroundCheckpoint` сверяет только длину
(`tool-loop.ts:29-64`; `pendingAtMessageCount` пишется в `:512` и нигде не читается) и
отрезает первые k сообщений — свежий пересказ и начало хвоста.

**Воспроизвести.** `sh specs/limit-compaction-check.sh` → строка
`OK AcpCompactionRotation-finding-stale-checkpoint: CoreKeepsNewestCheckpoint violated (expected, exit 12)`
(конфиг `specs/AcpCompactionRotation-finding-stale-checkpoint.cfg`); на коде
`node specs/limit-compaction-replay.mjs` →
`FINDING CoreKeepsNewestCheckpoint: … after T4 history has S1=true, S2=false, T2 message=false, messages=4`.

**Направление починки.** Сбрасывать `pendingSummary` при свёртке перед шагом или сверять
снимок префиксом, как eve.

### D4. Прошлый пересказ режется до 3 800 знаков — 7

**Для Сергея.** Каждая свёртка теряет середину прошлого пересказа: факты старше двух свёрток
тают.

**Обещание eve.** Прошлый пересказ идёт отдельным блоком `<previous-checkpoint>` целиком
(`eve/packages/eve/src/harness/compaction.ts:370-388`, `harness/compaction-prompt.ts:59-63`).

**Контрпример словами кода.** Блок `<previous-checkpoint>` всегда `(none)`
(`packages/iva-core/src/compaction.ts:436-438`); прошлый пересказ попадает в стенограмму
обычным сообщением, а сообщение длиннее 4 000 знаков режется до первых 3 200 и последних 600
(`compaction.ts:253`). Пересказчика просят уложиться в 1 500 слов (`compaction.ts:13`) —
9–10 тыс. знаков: середина пересказа выпадает при каждой свёртке.

**Воспроизвести.** `node specs/limit-compaction-replay.mjs` →
`FINDING PriorCheckpointWhole: prior checkpoint 9041 chars; summarizer saw head=true, middle fact=false, tail=true; <previous-checkpoint> block="(none)"`.

**Направление починки.** Вынимать прошлый пересказ из истории в блок `<previous-checkpoint>`
без обреза.

**Вернули в T2383.** Прошлый пересказ (свёртки перед шагом и фоновой) идёт блоком целиком;
инвариант `PriorCheckpointWhole` в `specs/CompactionTranscript.tla`, повтор — `HOLDS`.

### D5. Ход на пределе шагов кончается без итога — 7

**Вернули в T2385** (`50227d34`): последний шаг без инструментов с указанием назвать предел,
`turn.completed.reason = "step-limit"`. Инварианты `NoDanglingToolCalls`, `LimitNamed`
(`specs/SessionTurn.cfg`) и `LimitTurnEndsWithText` (`specs/AcpCompactionRotation.cfg`); старый
код — мутанты `SessionTurn-mut-no-limit-summary`, `-mut-no-limit-reason`,
`AcpCompactionRotation-limit-tools-last-step`; тест `scripts/iva-core-step-limit.test.ts`. Ниже —
находка на `1769793c`.

Слиты: `findings/session-turn.md` F4 (7) и `findings/limit-compaction.md` 4 (6); оценка — по
F4. Строки ENGINE вход 1: «Последний шаг без инструментов и итог» (ВЫКИНУТО) и «Предел шагов
`iva_max_steps`» (изменено: 60 по умолчанию). **Подтверждено Neon** (SM-09: выход цикла по
`maxSteps` с `finishReason: "tool-calls"` без финального итога и без сигнала предела).

**Для Сергея.** Длинная задача, упёршаяся в предел (чат — 60 шагов, помощник — 80,
`agent/lib/eve-auth.ts:28-36`), кончается молча: ни ответа, ни слов о пределе, вопреки
определению Ceiling в `CONTEXT.md`.

**Обещание eve.** На последнем шаге инструменты снимаются, модель получает указание написать
итог и назвать предел (патч Ивы, `eve/packages/eve/src/harness/tool-loop.ts:1361-1363`, `:1371`,
`:1387`, `:1429`); в eve предела без атрибута не было (`harness/tool-loop.ts:1142-1143`).

**Контрпример словами кода** (`MaxSteps = 2`). `send()` → `turn.started` → шаг 0:
`step.started`, модель зовёт инструмент (`finishReason: "tool-calls"`) → шаг 1 — то же
(инструменты даются на каждом шаге, `packages/iva-core/src/tool-loop.ts:324-325`, `:355-361`) →
цикл вышел по `stepIndex < maxSteps` (`tool-loop.ts:230`) → `turn.completed`,
`session.waiting` (`packages/iva-core/src/server.ts:619-635`), `finalText` пуст (`tool-loop.ts:540`).
Без атрибута предел — 60 (`server.ts:575-579`). Канал принимает последний текст с
`finishReason: "tool-calls"` за промежуточный (`agent/channels/telegram.ts:832-860`).

**Воспроизвести.**
`ONLY=SessionTurn-find-F4-dangling-tools sh specs/session-turn-check.sh` →
`OK SessionTurn-find-F4-dangling-tools: NoDanglingToolCalls violated (expected)`;
`node --test docs/state-machines/findings/session-turn.repro.test.mjs` → тест «F4 F5» проходит
(проходит, пока находка в коде); `node specs/limit-compaction-replay.mjs` →
`FINDING LimitTurnEndsWithText: steps=2, finishReason=tool-calls, finalText="", message.completed events=0`.

**Направление починки.** Последний шаг без инструментов с указанием назвать предел, как в патче
Ивы к eve; заодно `reason: "step-limit"` (I-03).

### D6. Сбой или отмена пересказчика молча заменяет историю выжимкой — 6

Новая проверка в своде: строка ENGINE вход 19 «Неудачный пересказ отклоняется, история
остаётся» (E9c, «изменено») в R280-B не моделировалась и не повторялась.

**Для Сергея.** Если модель-пересказчик упала (429, перегрузка, таймаут) или владелец нажал
«Стоп», пока шла свёртка, Ива без следа заменяет старую часть беседы выжимкой из первых
260 знаков каждого сообщения (до 8 000 знаков) — прошлый пересказ и почти все факты пропадают.
Оценка 6, а не выше: нужен сбой пересказчика или «Стоп» в окне свёртки; полная история
остаётся в дневных логах Vault (`memory_search`).

**Обещание eve.** Неудачный пересказ отклоняется, история остаётся и свёртка ждёт роста
истории (`eve/packages/eve/src/harness/tool-loop.ts:3620-3626`).

**Контрпример словами кода.** Автоматическая свёртка зовёт `compactMessages` без флага
(`packages/iva-core/src/tool-loop.ts:288-293` перед шагом, с `abortSignal` хода; `:502-506`
фоновая), а флаг по умолчанию `allowFallback = true` (`packages/iva-core/src/compaction.ts:374`).
`generateText` пересказчика отказывает (ошибка провайдера или отмена хода) → `catch` глотает
(`compaction.ts:448-451`) → `deterministicFallbackSummary(older)` (`compaction.ts:265-283`,
`:454-457`): по строке `- [role] <первые 257 знаков>…` на сообщение, пока не наберётся 8 000
знаков → история заменена (`tool-loop.ts:294-300`), эпоха растёт, ход идёт дальше как ни в чём
не бывало; при «Стопе» ход кончается `cancelled`, но `record.messages = result.messages`
уже записал выжимку (`packages/iva-core/src/server.ts:606-607`). Строгая только `/compact`
(`server.ts:810`, `allowFallback: false`).

**Воспроизвести.** `node docs/state-machines/findings/repro/compaction-fallback.mjs` (настоящие
`runToolLoop` и `compactMessages`, подменён только `ai` — заглушкой
`specs/limit-compaction-ai-stub.mjs`). Ожидаемо на `1769793c`, выход 1:

```text
FINDING SummarizerFailureKeepsHistory: summarizer threw; history replaced by deterministic summary=true; prior checkpoint middle fact kept=false; message facts gone from history 33 of 40 (MSG-001..MSG-033); turn finishReason=stop
FINDING CancelDuringCompactionKeepsHistory: stop during pre-step compaction; history replaced by deterministic summary=true; prior middle fact kept=false; message facts gone 33 of 40; turn finishReason=cancelled
CONTROL summarizer ok: deterministic summary=false, prior fact in summary=true
```

**Направление починки.** В автоматической свёртке `allowFallback: false` и оставлять историю
при отказе пересказчика; отмена хода не должна применять свёртку.

**Вернули в T2386.** По умолчанию в `compactMessages` и в обеих ветках автоматической свёртки
(`tool-loop.ts` перед шагом и в фоне) включён строгий режим (`allowFallback: false`); сбой
пересказчика или «Стоп» оставляют историю и не шлют `compaction.completed`, а следующий
автоматический проход ждёт роста истории (`failedAttemptInputTokens`). Инварианты
`SummarizerFailureKeepsHistory`, `CancelDuringCompactionKeepsHistory`, `NoRetryWithoutGrowth` в
`specs/CompactionFailure.tla`, повтор `compaction-fallback.mjs` — оба `HOLDS` (выход 0).

### D7. Восстановимый провал объявлен смертью сессии — 6

Строки ENGINE: вход 1 «`step.failed` и восстановимый провал» (изменено), класс T2334
«`session.failed` после `turn.failed`» (изменено). Соседние следствия того же кода — I-01
(нет `step.failed`) и I-02 (сессия живёт после `session.failed`).

**Для Сергея.** Временный сбой провайдера (429, перегрузка три раза подряд) стирает итоги
помощников всей сессии, которые владелец ещё не прочитал, и снимает статус очереди чата.

**Обещание eve.** Восстановимый провал — `turn.failed` → `session.waiting`
(`eve/packages/eve/src/harness/emission.ts:180-198`); терминальный — `session.failed`
(`:162-178`).

**Контрпример словами кода.** `send()` → `turn.started` → `step.started`
(`packages/iva-core/src/tool-loop.ts:318-322`) → вызов модели падает временной ошибкой три
раза (`tool-loop.ts:338-427`) → `catch` хода (`packages/iva-core/src/server.ts:637-678`) шлёт
`turn.failed` и всегда `session.failed` (`server.ts:668-677`). Канал на `session.failed`
зовёт `discardHelperOutcomes` для сессии и `dropQueuedStatus`
(`agent/channels/telegram.ts:932-967`).

**Воспроизвести.** `ONLY=SessionTurn-find-F2-recoverable sh specs/session-turn-check.sh` →
`OK SessionTurn-find-F2-recoverable: RecoverableFailureWaits violated (expected)`;
`node --test docs/state-machines/findings/session-turn.repro.test.mjs` → тест «F1 F2 F3».

**Направление починки.** Различать восстановимый провал (классификатор уже есть,
`tool-loop.ts:142-181`) и слать `session.waiting`; `step.failed` с кодом — I-01.

**Исправлено в T2387.** `server.ts:656-683`: после `turn.failed` терминальный провал по
`classifyModelCallError` — `session.failed`, иначе `session.waiting`. Модель: инвариант
`RecoverableFailureWaits` держит `SessionTurn.cfg`, конфиг находки стал мутантом
`SessionTurn-mut-recoverable-fails` (прежний код); тесты `scripts/iva-core-stream-boundary.test.ts`
P2 (терминальный) и P5 (временный); F1 и F3 теперь воспроизводит тест «F1 F3» терминальным провалом.
**Подтверждено Neon** (SM-02 на базе `1769793c`: любой сбой шёл в `session.failed` и звал
`dropQueuedStatus`; на базе сверки T2377 `ff55910d` снято починкой T2387).

### D8. Конец прошлого хода снимает заявку следующего — 6

**Закрыто в T2382.** Очередь доставки событий сессии (`packages/iva-core/src/server.ts:436-457`,
`:553`); скрипт повтора выходит 0, модель — `ChannelDelivery-queue.cfg`, тест —
`scripts/iva-core-event-delivery.test.ts`. **Подтверждено Neon** (SM-03: гонка обработчиков
`turn.started`/`message.completed`/`session.waiting` без очереди доставки).

**Для Сергея.** Если второе сообщение встало в очередь iva-core во время хода (reply на
сообщение бота мимо очереди Bridge, режим «Перебивать»), новый ход идёт при «свободной» записи
чата: Bridge не копит следующие сообщения (каждое — свой ход), «печатает» и черновик закрыты,
`/stop` видит пустой чат.

**Обещание eve.** `turn.started` следующего хода — не раньше, чем вернулся обработчик
`session.waiting` прошлого (`eve/packages/eve/src/execution/workflow-steps.ts:395-407`).

**Контрпример словами кода.** Очередь сессии запускает следующий ход сразу после `finally`
прошлого (`packages/iva-core/src/server.ts:679-682`, `:687-717`); обработчик `session.waiting`
прошлого хода ещё ждёт закрытия черновика (`agent/lib/telegram-draft.ts:628-649`, до 10 с) →
`turn.started` нового хода занимает запись и открывает черновик
(`agent/channels/telegram.ts:668-688`) → цикл `closeTelegramDraftTurn` старого обработчика
доходит до нового черновика (`telegram-draft.ts:771-784`) и закрывает его, CAS `{ sessionId }`
без `turnId` ставит `idle` поверх заявки нового хода (`telegram-draft.ts:820-831`).

**Воспроизвести.** `node docs/state-machines/delivery-auth-hooks/replay-next-turn-claim.ts` →
строка 5 `session.waiting of turn_0 finished; chat record: idle -`, последняя строка
`F2 reproduced: turn 2 runs while the chat record does not claim it`, выход 1. Модель:
`sh specs/channel-delivery-check.sh` → `OK ChannelDelivery-live-claim: LiveTurnClaimed`,
`OK ChannelDelivery-live-draft: DraftOfLiveTurn`.

**Направление починки.** То же, что D1 (доставка по одному событию); на стороне Ивы — снимать
статус по `turnId`.

### D9. Инструменты кодовых плагинов не доходят до модели — 6

**Для Сергея.** Плагин с кодом (`sh.iva/` — Extension на TypeScript, его Ива сама предлагает
писать для «инструмента, который модель зовёт сама», `agent/skills/make-plugin/SKILL.md:26-31`)
ставится и собирается, сводка сборки перечисляет его инструменты, а модель их не видит.
MCP-плагины работают (X2, X3). Оценка 6: ломается каждый кодовый плагин, но таких плагинов
меньше, чем скриптовых и MCP.

**Обещание eve.** Монтаж `agent/extensions/<ns>.ts` находит discover, инструменты extension
регистрируются (`eve/packages/eve/src/discover/extensions.ts:124-148`).

**Контрпример словами кода.** Сборка плагина пишет монтаж `agent/extensions/<ns>.ts`
(`scripts/lib/plugin-build.ts:104`, `:455-470`; `export default extension(readPluginConfig(…))`),
`packages/iva-core/bin/eve.js:60-90` записывает его инструменты в `.eve/agent-summary.json` →
сервер грузит версию через `loadAgentApp` (`packages/iva-core/src/server.ts:189-306`): читает
`agent/tools`, `skills`, `connections`, `hooks`, `channels`, `schedules`, а `agent/extensions`
не читает (в `server.ts` нет слова `extensions`) → инструментов extension нет в
`LoadedAgentApp.tools`, брокер их не отдаёт.

**Воспроизвести.** `node docs/state-machines/findings/repro/extension-mount.mjs` — временная
версия с контрольным инструментом в `agent/tools/` и монтажом в `agent/extensions/`, настоящий
`loadAgentApp`. Ожидаемо на `1769793c`, выход 1:

```text
loadAgentApp tools: ["authored_ping"]
LoadedAgentApp fields: ["agentConfig","channels","dynamicInstructions","dynamicSkills","eveChannelAuth","hooks","instrumentationSetup","mcpConnections","schedules","staticInstructions","staticSkills","tools"]
FINDING ExtensionToolsLoaded: agent/extensions/demo_plugin.ts mounted, its tool never reaches the tool list
```

Проверка без запуска: `git grep -n extensions -- packages/iva-core/src/server.ts` — пусто.

**Направление починки.** Грузить `agent/extensions/*.ts` в `loadAgentApp` и регистрировать
инструменты extension (имя с пространством плагина), или снять кодовые плагины из
`make-plugin` и сборки. **Подтверждено Neon** (SM-20 на базе `1769793c`; возвращено в T2388,
см. таблицу «Починено после описи»; остатки — I-68 и I-89).

### Список для pi: отдельные задачи починки

По строке на находку: оценка, суть, файл:строка, воспроизведение.

```text
D1 8 итог помощника не помечается доставленным, Ива пересказывает его каждый ход — packages/iva-core/src/server.ts:519-525 (void dispatchChannelEvent), agent/channels/telegram.ts:699-702 — node docs/state-machines/delivery-auth-hooks/replay-helper-mark.ts (выход 1, "F1 reproduced")
D2 8 свёртка теряет новейшую часть старой истории (обрез стенограммы с конца) — packages/iva-core/src/compaction.ts:247-263, :18 — node specs/limit-compaction-replay.mjs ("FINDING EveryOlderMessageSummarized")
D3 7 фоновый пересказ ложится поверх более новой свёртки — packages/iva-core/src/tool-loop.ts:29-64, :271-300, :508-513 — sh specs/limit-compaction-check.sh (AcpCompactionRotation-finding-stale-checkpoint), node specs/limit-compaction-replay.mjs ("FINDING CoreKeepsNewestCheckpoint")
D4 7 прошлый пересказ режется до 3 800 знаков, блок <previous-checkpoint> пуст — packages/iva-core/src/compaction.ts:253, :436-438 — node specs/limit-compaction-replay.mjs ("FINDING PriorCheckpointWhole")
D5 7 ход на пределе шагов (60/80) кончается без итога и слов о пределе — packages/iva-core/src/tool-loop.ts:230, :324-325; server.ts:575-579 — ONLY=SessionTurn-find-F4-dangling-tools sh specs/session-turn-check.sh; node specs/limit-compaction-replay.mjs ("FINDING LimitTurnEndsWithText")
D6 6 сбой или «Стоп» пересказчика молча заменяет историю выжимкой 260 знаков/сообщение — packages/iva-core/src/compaction.ts:374, :448-457; tool-loop.ts:288-300 — node docs/state-machines/findings/repro/compaction-fallback.mjs (выход 1, 2 × FINDING)
D7 6 временный сбой модели = session.failed, канал стирает итоги помощников сессии — packages/iva-core/src/server.ts:637-678; agent/channels/telegram.ts:932-967 — ONLY=SessionTurn-find-F2-recoverable sh specs/session-turn-check.sh; node --test docs/state-machines/findings/session-turn.repro.test.mjs — исправлено в T2387 (мутант SessionTurn-mut-recoverable-fails)
D8 6 «жду следующего» прошлого хода снимает заявку и черновик следующего — packages/iva-core/src/server.ts:687-717; agent/lib/telegram-draft.ts:771-784, :820-831 — node docs/state-machines/delivery-auth-hooks/replay-next-turn-claim.ts (выход 1, "F2 reproduced")
D9 6 инструменты кодовых плагинов (agent/extensions) не грузятся — packages/iva-core/src/server.ts:189-306; scripts/lib/plugin-build.ts:455-470 — node docs/state-machines/findings/repro/extension-mount.mjs (выход 1, "FINDING ExtensionToolsLoaded") — подтверждено Neon (SM-20), исправлено в T2388
```

**Дополнение сверки со списком Neon (R285-C, T2378):** крупных новых находок (оценка 6–10) сверх
D1–D9 нет — новых задач в список pi сверка Neon не добавляет. Все 21 новая находка, подтверждённая
по коду в T2377 (`9c3671b5`), оценены в 1–5 и внесены в `docs/state-machines/ISSUES.md`
(`I-71`…`I-91`). Ближайшие к порогу: `I-71` (5 — плоская семантика сбоя модели без `details` и
объекта `error.code`) и `I-72` (4 — раздвоение маркера чекпоинта свёртки, заметно на ACP c1 и в
`/compact`).

## Починено после описи

| ID  | Строка ENGINE                                       | Было                                                                            | Починка на базе                                                                                             | Проверка                                                                                                                    |
| --- | --------------------------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| X1  | вход 17 «Тело динамических скиллов» (ВЫКИНУТО)      | `load_skill` отдавал `content`, у живых скиллов — `markdown`: пустая инструкция | `cd23e7e0` (T2368): `normalizeSkillDefinition`, `packages/iva-core/src/server.ts:142-162`, вызов `:540-544` | `node --test scripts/iva-core-skill-load.test.ts`                                                                           |
| X2  | вход 9 «Рукопожатие MCP» (ВЫКИНУТО)                 | `tools/list` без `initialize`, прокси плагинов — 400, ошибка проглочена         | `5f64fd4a` (T2369): `packages/iva-core/src/mcp-client.ts`                                                   | `node --test scripts/iva-core-mcp-handshake.test.ts`                                                                        |
| X3  | вход 9 «Верхнеуровневые `headers` связи» (ВЫКИНУТО) | ключи плагинов не доходили до сервера                                           | `5f64fd4a` (T2369): `packages/iva-core/src/types.ts:624-625`, `definitions.ts:116`                          | тот же тест                                                                                                                 |
| D9  | вход 10 «Extension-монтаж» (ВЫКИНУТО)               | инструменты кодовых плагинов были только в сводке сборки                        | T2388: `packages/iva-core/src/server.ts:234-248`, `:28-36`; `packages/iva-core/bin/eve.js:180-191`          | `node --test scripts/lib/plugin-build-eve.test.ts`; `node docs/state-machines/findings/repro/extension-mount.mjs` (выход 0) |

Остаток X1: файлы пакета живого скилла модель получает только именами — I-62.
Прогон на `1769793c`: `node --test scripts/iva-core-skill-load.test.ts scripts/iva-core-mcp-handshake.test.ts` — `pass 5, fail 0`.

## Сверка: каждая строка ENGINE.md и каждая находка R280-B

### Строки ENGINE.md с вердиктом «изменено» или «ВЫКИНУТО» (73)

Номер — вход описи; «T2334» — класс T2334. 70 строк — разделы входов, 3 — таблица класса
T2334. Сверка: `awk 'NR>=118 && NR<=647' docs/state-machines/ENGINE.md` и строки таблиц с
«изменено»/«ВЫКИНУТО» в столбце вердикта.

| Вход  | Строка                                            | Вердикт            | Свод                |
| ----- | ------------------------------------------------- | ------------------ | ------------------- |
| 1     | `compaction.thresholdPercent` агента              | изменено           | I-24                |
| 1     | `reasoning`                                       | ВЫКИНУТО           | I-37                |
| 1     | Предел шагов `iva_max_steps`                      | изменено           | D5                  |
| 1     | Последний шаг без инструментов и итог             | ВЫКИНУТО           | D5                  |
| 1     | Потолок сессии `maxInputTokensPerSession: false`  | ВЫКИНУТО намеренно | I-25                |
| 1     | Автопродолжение на потолке сессии                 | ВЫКИНУТО намеренно | I-25                |
| 1     | Предел входных токенов `iva_max_input_tokens`     | ВЫКИНУТО           | I-21                |
| 1     | `turn.completed.reason = "step-limit"`            | ВЫКИНУТО           | I-03                |
| 1     | `session.started`                                 | ВЫКИНУТО           | I-09                |
| 1     | `message.received`                                | ВЫКИНУТО           | I-10                |
| 1     | `step.failed` и восстановимый провал              | изменено           | D7, I-01, I-02      |
| 1     | `turnId` ↔ `sequence`                             | изменено           | I-07                |
| 1     | `step.started.modelId`                            | изменено           | I-38                |
| 1     | Срок жизни сессии `sessionTimeoutMs`              | ВЫКИНУТО           | I-23                |
| 2     | Индекс потока между ходами                        | изменено           | I-06                |
| 2     | Снимок помощника                                  | изменено           | I-39                |
| 2     | Отмена `accepted`/`no_active_turn`                | изменено           | I-04                |
| 2     | `/compact`                                        | изменено           | I-28                |
| 3     | `ask_question`                                    | ВЫКИНУТО           | I-15                |
| 3     | `todo` сессии                                     | изменено           | I-32                |
| 3     | `stepIndex` и `sequence` действий                 | изменено           | I-34                |
| 4     | Редиректы                                         | изменено           | I-40                |
| 4     | Проверенный адрес = адрес соединения              | изменено           | I-41                |
| 4     | Ответ не 2xx результатом                          | изменено           | I-42                |
| 4     | Браузерный User-Agent                             | изменено           | I-43                |
| 5     | Порядок и ожидание обработчиков канала            | ВЫКИНУТО           | D1, D8, I-29, I-30  |
| 5     | Склейка сообщений во время хода                   | ВЫКИНУТО           | I-12                |
| 5     | `steer`                                           | изменено           | I-13                |
| 5     | Политика по умолчанию                             | изменено           | I-14                |
| 5     | `reject`                                          | ВЫКИНУТО           | I-44                |
| 5     | `respond()`                                       | ВЫКИНУТО           | I-16                |
| 5     | `clear()`                                         | ВЫКИНУТО           | I-45                |
| 5     | Отмена хода из `/stop`                            | изменено           | I-04                |
| 5     | Сброс посреди хода                                | изменено           | I-08                |
| 5     | Durable-ящик и водитель сессии                    | ВЫКИНУТО           | I-11                |
| 5     | Отмена с `tasks: true`                            | изменено           | I-46                |
| 6     | `initiator` и `current` у auth                    | изменено           | I-47                |
| 6     | `POST /eve/v1/session/:id` с `turnPolicy`         | изменено           | I-48                |
| 6     | `inputResponses` в `POST /eve/v1/session/:id`     | ВЫКИНУТО           | I-19                |
| 7     | Обход и ошибка стратегии                          | изменено           | I-49                |
| 7     | `localDev()`                                      | изменено           | I-50                |
| 7     | `placeholderAuth()`                               | изменено           | I-51                |
| 7     | `vercelOidc()`                                    | изменено           | I-52                |
| 8     | Якорь беседы в группах                            | изменено           | I-53                |
| 8     | Отбрасывание сообщений ботов                      | изменено           | I-54                |
| 8     | Reply на бота → `respond()` → обратно в сообщение | ВЫКИНУТО           | I-16                |
| 8     | Кнопки HITL                                       | ВЫКИНУТО           | I-17                |
| 8     | `input.requested`/`input.resolved` в канал        | ВЫКИНУТО           | I-15                |
| 8     | Авторизация связей `authorization.*`              | ВЫКИНУТО           | I-55                |
| 8     | Вложения через eve                                | изменено           | I-56                |
| 8     | `receive()`                                       | ВЫКИНУТО           | I-57                |
| 9     | Рукопожатие MCP                                   | ВЫКИНУТО           | X2                  |
| 9     | Верхнеуровневые `headers` связи                   | ВЫКИНУТО           | X3                  |
| 9     | Откат на SSE-транспорт                            | изменено           | I-58                |
| 10    | Extension-монтаж (вердикт входа)                  | ВЫКИНУТО           | D9                  |
| 11    | Ожидание и порядок хуков                          | изменено           | I-33                |
| 11    | `meta` события                                    | ВЫКИНУТО           | I-35                |
| 11    | `subagent.event`                                  | изменено           | I-36                |
| 13    | Ошибка `setup()`                                  | изменено           | I-60                |
| 13    | Телеметрия вызова модели                          | изменено           | I-61                |
| 14–15 | Песочница (вердикт входа)                         | изменено           | I-62                |
| 16    | Наложение запусков и `waitUntil` (вердикт входа)  | изменено           | I-63, I-64          |
| 16    | Расписания `markdown` и `to(...).send`            | изменено           | I-65                |
| 17    | Тело динамических скиллов (вердикт входа)         | ВЫКИНУТО           | X1 (остаток — I-62) |
| 19    | Прошлый пересказ отдельным блоком                 | изменено           | D4                  |
| 19    | Хвост без следов инструментов                     | изменено           | I-26                |
| 19    | Фоновый пересказ сверяется отпечатком             | изменено           | D3                  |
| 19    | Описание свёртки в `CONTEXT.md`                   | изменено           | I-27                |
| 19    | Свёртка не задерживает шаг                        | изменено           | I-22                |
| 19    | Неудачный пересказ отклоняется                    | изменено           | D6                  |
| T2334 | `session.failed` после `turn.failed`              | изменено           | D7                  |
| T2334 | `input.requested` / `input.resolved`              | ВЫКИНУТО           | I-15                |
| T2334 | `input.requested` `kind: "session-limit"`         | ВЫКИНУТО намеренно | I-25                |

Машины P2 описи (вердикт «новое») в 73 строки не входят; их находки — через модели R280-B
(гранты брокера — I-31, очередь сессии — I-11…I-14, свёртка — D2–D4, D6), а два кандидата P2,
которые R280-B не проверял, внесены отдельно: повтор шага после сбоя потока (I-66) и кеш MCP
после T2369 (I-59).

### Находки R280-B (35)

| Файл                     | Находка                                        | Оценка B                | Свод                         |
| ------------------------ | ---------------------------------------------- | ----------------------- | ---------------------------- |
| `session-turn.md`        | F1 нет `step.failed`                           | 5                       | I-01                         |
|                          | F2 восстановимый провал — смерть сессии        | 6                       | D7                           |
|                          | F3 сессия живёт после `session.failed`         | 5                       | I-02                         |
|                          | F4 ход на пределе без итога                    | 7                       | D5                           |
|                          | F5 предел не назван                            | 5                       | I-03                         |
|                          | F6 нет `session.started`                       | 1                       | I-09                         |
|                          | F7 нет `message.received`                      | 1                       | I-10                         |
|                          | F8 `turn_0` с `sequence: 1`                    | 2                       | I-07                         |
|                          | F9 поток второго хода повторяет первый         | 3                       | I-06                         |
|                          | F10 отмена отвечает `cancelling`               | 5                       | I-04                         |
|                          | F11 бросок до `try` оставляет ход без конца    | 4                       | I-05                         |
|                          | F12 файл-призрак после сброса                  | 2                       | I-08                         |
| `inbox.md`               | F1 перезапуск теряет принятое сообщение        | 5                       | I-11                         |
|                          | F2 склейки нет                                 | 3                       | I-12                         |
|                          | F3 `steer` не перебивает ход в цепочке         | 3                       | I-13                         |
|                          | F4 без `turnPolicy` ход не перебивается        | 2                       | I-14                         |
| `limit-compaction.md`    | 1 новейшая часть старой истории не в пересказе | 8                       | D2                           |
|                          | 2 пересказ поверх более новой свёртки          | 7                       | D3                           |
|                          | 3 прошлый пересказ режется                     | 7                       | D4                           |
|                          | 4 ход на пределе без итога                     | 6                       | D5 (слита с session-turn F4) |
|                          | 5 `/compact` одновременно с фоновой            | 3                       | I-20                         |
| `input-question.md`      | F1 `ask_question` выкинут                      | 5                       | I-15                         |
|                          | F2 `respond()` выбрасывает ответ               | 4 (8 при возврате HITL) | I-16                         |
|                          | F3 кнопка `eve:<n>` не сопоставляется          | 3 (8 при возврате HITL) | I-17                         |
|                          | F4 нажатие без сессии заводит пустую           | 2                       | I-18                         |
| `delivery-auth-hooks.md` | F1 итог помощника не помечен                   | 8                       | D1                           |
|                          | F2 конец хода снимает заявку следующего        | 6                       | D8                           |
|                          | F3 начало хода после его конца                 | 5                       | I-29                         |
|                          | F4 чат свободен раньше ответа                  | 4                       | I-30                         |
|                          | F5 ход ACP > 30 мин теряет инструменты         | 5                       | I-31                         |
|                          | F6 `todo` живёт один ход                       | 3                       | I-32                         |
|                          | F7 Trace получает события не по порядку        | 2                       | I-33                         |
|                          | F8 подсказки инструментов пропадают            | 2                       | I-34                         |
| `schedules.md`           | S2 пустой успех закрывает провал proactive     | 4                       | I-63                         |
|                          | S1 тик после паузы — два хода на срабатывание  | 2                       | I-64                         |

Сверка T2347 сняла по коду две находки независимого списка (`HIDDEN-SM.swe.md`): E3b (гонка за
токен) и E5b (отмена отвечает до остановки) — в своде их нет, причина — `ENGINE.md`, таблица
«Машины E». Путь напоминания (`reminder-path.md`) починен в `c3835f97` (класс T2334 держит) —
не находка.

### Сверка со списком Neon (T2377 / T2378: 41 машина и 21 новая находка)

Каждая из 41 строки раздела `ENGINE.md` «Сверка со списком Neon» (`SM-01`…`SM-31`, `NEW-01`…`NEW-10`)
и каждая подтверждённая находка с пометкой `источник: Neon` / `сверка T2377` сопоставлена со сводом
(`FINDINGS.md` и `ISSUES.md`) на базе `9c3671b5` (eve `951deb0c`):

| ID Neon | Суть в `ENGINE.md` («Сверка со списком Neon») | Вердикт T2377 | Свод (T2344 + T2378) |
| --- | --- | --- | --- |
| SM-01 | HITL `ask_question`/`input.*`/пустой `respond()`, пустая сессия при `respond()` | совпало | I-15, I-16, I-17, I-18 (все подтверждены Neon) |
| SM-02 | Выпали `session.started`, `message.received`, `step.failed`, `step.started.modelId`, **`session.completed`**; «любой сбой → `session.failed`» снято после T2387 | дополнено; часть снята | D7 (на `1769793c`; закрыто T2387), I-01, I-02, I-09, I-10, I-38 (подтверждены Neon); **новое: I-85** (`session.completed`, оц. 1) |
| SM-03 | FIFO-барьер доставки заменён fire-and-forget | совпало | D1, D8, I-29, I-30, I-33 (подтверждены Neon; закрыто T2382) |
| SM-04 | Статусы отмены, `tasks: true`, **откат незавершённого хода** | дополнено | I-04, I-46 (подтверждены Neon); **новое: I-77** (откат при отмене, оц. 2) |
| SM-05 | `turnPolicy` (`steer`, умолчание, `reject`, склейка) и **`turnPolicy` в `/send`** | дополнено | I-12, I-13, I-14, I-44 (подтверждены Neon); **новое: I-86** (`/send`, оц. 1) |
| SM-06 | `reset` не изолирован от активного и **очередного хода в `sessionQueues`** | дополнено | I-08 (подтверждено Neon); **новое: I-78** (гонка `reset` с `sessionQueues` и `sessions.save`, оц. 3) |
| SM-07 | `session.clear` — заглушка | совпало | I-45 (подтверждено Neon) |
| SM-08 | `sessionTimeoutMs` выкинут | совпало | I-23 (подтверждено Neon) |
| SM-09 | Лимит шагов: нет последнего шага и `reason: "step-limit"` / `STEP_LIMIT_REACHED` | совпало | D5, I-03 (подтверждены Neon; закрыто T2385, остаток I-03) |
| SM-10 | Накопительные лимиты токенов (`iva_max_input_tokens`, `maxInputTokensPerSession`, `session-limit`) | совпало | I-21, I-25 (подтверждены Neon; I-25 — выкинуто намеренно) |
| SM-11 | **Структурная семантика сбоя модели заменена строкой (`details`, `error.code`)** | только у N → вход 1 | **новое: I-71** (оц. 5) |
| SM-12 | Компактация: порог, `/compact`, **фоновая без abort**, **раздвоение маркера чекпоинта** | дополнено | I-24, I-28, I-70 (подтверждены Neon); **новое: I-72** (раздвоение маркера чекпоинта, оц. 4) |
| SM-13 | `reasoning` и **маркеры кэширования промпта (`prompt-cache`)** | дополнено | I-37 (подтверждено Neon); **новое: I-79** (`prompt-cache`, оц. 2) |
| SM-14 | **`action.result` не признаёт `isError`/`{ code, message }` без `throw`** | только у N → вход 3 | **новое: I-73** (оц. 3) |
| SM-15 | Динамическая модель на `step.started` держит | совпало | держит (не потеря) |
| SM-16 | Инструкции: `step.started` снято по eve; **ошибки резолвера глотаются молча** | частично снято, часть дополнена | **новое: I-80** (оц. 2) |
| SM-17 | `load_skill`: текст возвращён T2368 (X1), файлы — именами (I-62), **`name` вместо `skill`, нет `normalizeSkillPackage`** | расходится, решено по коду | X1 (держит после T2368), I-62 (подтверждено Neon); **новое: I-81** (`name` и `normalizeSkillPackage`, оц. 2) |
| SM-18 | `todo` эфемерно и не переживает ход/компактацию | совпало | I-32 (подтверждено Neon) |
| SM-19 | Песочница выкинута | совпало | I-62 (подтверждено Neon) |
| SM-20 | Extension build/runtime: снято T2388; **урезанная сборка без `tsc`** | снято текущим кодом; вердикт A исправлен | D9 (подтверждено Neon на `1769793c`; закрыто T2388), I-68; **новое: I-89** (сборка без `tsc`, оц. 1) |
| SM-21 | MCP: handshake/headers (T2369), SSE, OAuth, **имя с `_`**, **фильтр `connection_search`** | дополнено; устаревшие строки A исправлены | X2, X3 (держат после T2369), I-55, I-58 (подтверждены Neon); **новое: I-75** (имя с `_`, оц. 3), **I-88** (фильтр `connection_search`, оц. 1) |
| SM-22 | Субагенты и `subagent.event` / `ctx.session.parent` выкинуты | совпало | I-36 (подтверждено Neon) |
| SM-23 | `web_fetch`: редиректы запрещены, DNS rebinding остаётся | совпало | I-40, I-41 (подтверждены Neon) |
| SM-24 | **`channelState` затирается `initialTelegramState`**, **токен без канала**, **`metadata`/`attachments`**, `fetchFile`/`receive` | дополнено | I-17, I-56, I-57 (подтверждены Neon); **новое: I-82** (затирание `channelState`, оц. 2), **I-90** (неймспейс токена, `metadata`, `attachments`, оц. 1) |
| SM-25 | Боты, **групповой `conversationId`**, **нарезка длинных ответов (`...body`)** | дополнено | I-54 (подтверждено Neon); **новое: I-83** (групповой `conversationId`, оц. 2), **I-84** (нарезка `...body`, оц. 2) |
| SM-26 | HTTP API/client: нет `startIndex`/reconnect, 400 событий, **поля создания HTTP-сессии** | дополнено | I-06, I-39 (подтверждены Neon); **новое: I-87** (поля `POST /eve/v1/session`, оц. 1) |
| SM-27 | auth: исключения → 401 без `WWW-Authenticate`, `placeholderAuth`/`vercelOidc` — `null` | совпало | I-49, I-51, I-52 (подтверждены Neon) |
| SM-28 | `instrumentation.setup()` до listen держит; OTel не используется | совпало | держит; I-61 (подтверждено Neon) |
| SM-29 | Расписания: overlap не запрещён, `waitUntil` не ждётся при `close` | совпало | I-63, I-64 (подтверждены Neon) |
| SM-30 | Проверка Telegram secret token держит | совпало | держит (не потеря) |
| SM-31 | Контракт схем инструментов держит | совпало | держит (не потеря) |
| NEW-01 | `sessionQueues` — очередь промисов в RAM | совпало | I-11 (подтверждено Neon), I-78 (гонка reset) |
| NEW-02 | Файловый `SessionManager`, cold recovery, `save()` после `reset()`; гонка `.tmp` снята | дополнено; часть снята | I-08 (подтверждено Neon), I-78; гонка `.tmp` снята в T2377 |
| NEW-03 | `ToolBroker` grants с TTL 30 минут | совпало | I-31 (подтверждено Neon) |
| NEW-04 | **Spill крупных ответов инструментов (`capToolOutputWithSpill`) растёт на диске и меняет схему** | только у N → P2 | **новое: I-74** (оц. 3) |
| NEW-05 | Эпохальная машина компактации: перекрытие `/compact`, фон без abort, раздвоение маркера | дополнено | I-20, I-70 (подтверждены Neon), I-72 |
| NEW-06 | Сессионный MCP client с handshake/cache | расходится, A исправлено | X2 (держит после T2369), I-59 (подтверждено Neon) |
| NEW-07 | Внутришаговый retry 3 попытки: дубль тулов/дельт и **непрерываемый backoff без abort** | дополнено | I-66 (подтверждено Neon); **новое: I-76** (backoff до 10 с, оц. 3) |
| NEW-08 | NDJSON stream: весь журнал переигрывается; преждевременное закрытие нового хода снято | частично снято | I-06 (подтверждено Neon); гонка закрытия нового хода снята в T2377 |
| NEW-09 | **Процессный ESM-резолвер `.js` → `.ts` (`ensureTsResolveHook`)** | только у N → P2 | **новое: I-91** (оц. 1) |
| NEW-10 | Процессные cron jobs с гейтом `IVA_HEALTH_PROBE` | совпало | I-63, I-64 (подтверждены Neon) |

Итог сверки Neon: из 41 машины — 3 «держит» (SM-15, SM-30, SM-31), 3 снятых/уточнённых по коду
части (гонка `.tmp` в NEW-02, гонка закрытия потока в NEW-08, `step.started` инструкций в SM-16;
устаревшие до T2368/T2369/T2387/T2388 формулировки учтены по факту), **5 крупных (`D1`, `D5`, `D7`,
`D8`, `D9`) и 51 мелкая** ранее записанная находка отмечены «подтверждено Neon» без дублей, внесена
**21 новая находка** (`I-71`…`I-91`, оценки 1–5; крупных ≥6 новых нет).
