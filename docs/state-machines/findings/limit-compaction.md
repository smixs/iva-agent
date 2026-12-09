# Лимит сессии, свёртка и ротация: где iva-core не держит обещания eve

R280-B LIMIT-COMPACTION (T2340). Код iva-core — `75548b70` (origin/beta), eve — `951deb0c`.
Проверка одной командой: `sh specs/limit-compaction-check.sh`. Как читать и обновлять —
скилл `specs/skills/iva-verify-limit-compaction/SKILL.md`. Опись обещаний —
`docs/state-machines/ENGINE.md` (входы 1, 2, 19, раздел P2 «Свёртка», P3).

Каждая находка — нарушенное правило, контрпример словами кода (путь TLC прочитан скиллом
`/statechart`), повтор на настоящем коде iva-core и оценка вреда для Ивы от 1 до 10.
Повтор: `node specs/limit-compaction-replay.mjs` гоняет настоящие `runToolLoop`
(`packages/iva-core/src/tool-loop.ts`) и `compactMessages` (`compaction.ts`); подменён
только пакет `ai` (заглушка `specs/limit-compaction-ai-stub.mjs`: модель и пересказчик
отвечают по сценарию).

| # | Правило | Оценка | Модель или повтор | Коротко |
|---|---|---|---|---|
| 1 | `EveryOlderMessageSummarized` | 8 | повтор на коде; модель `CompactionTranscript.tla` | новейшая часть старой истории не попадает в пересказ — вернули в T2383 |
| 2 | `CoreKeepsNewestCheckpoint` | 7 | модель + повтор | пересказ старой истории ложится поверх более новой свёртки — вернули в T2384 |
| 3 | `PriorCheckpointWhole` | 7 | повтор на коде; модель `CompactionTranscript.tla` | прошлый пересказ режется до 3 800 знаков — вернули в T2383 |
| 4 | `LimitTurnEndsWithText` | 6 | модель + повтор | ход на пределе шагов кончается без итога — вернули в T2385 |
| 5 | `SingleCompactionPerSession` | 3 | модель | `/compact` идёт одновременно с фоновой свёрткой |

## 1. Новейшая часть старой истории не попадает в пересказ — 8/10

**Вернули в T2383:** повтор печатает `HOLDS EveryOlderMessageSummarized`; ниже — разбор кода до правки.

**Правило.** Каждое сообщение, которое свёртка убирает из истории, доходит до пересказчика.

**Обещание eve.** Стенограмма для пересказа сжимается с самых старых сообщений, и ни одно
не выбрасывается: `eve/packages/eve/src/harness/compaction-prompt.ts:85-126`
(`degradeOversizedTranscript`), бюджет — порог свёртки (`harness/compaction.ts:207-211`).

**Что делает iva-core.** `formatTranscriptForSummary` (`packages/iva-core/src/compaction.ts:247-263`)
идёт от старых сообщений к новым и на 180 000 знаках (`MAX_TRANSCRIPT_CHARS`, `compaction.ts:18`)
пишет «…[earlier transcript truncated…]…» и останавливается. Выпадают не ранние, а
**поздние** сообщения старой части — те, что между обрезом и сохранённым хвостом. Их нет ни
в пересказе, ни в хвосте (`compaction.ts:410-414`, `:499-500`): из беседы они пропадают.
Подпись «earlier transcript truncated» говорит обратное тому, что происходит.

**Контрпример словами кода.** История из 300 сообщений по 1 000 знаков, хвост 2 000 токенов
(как у свёртки перед шагом, `tool-loop.ts:251-254`). `splitOlderAndTail` отдаёт в старую часть
293 сообщения; стенограмма набирает 180 000 знаков на 178-м и обрывается; сообщения
`MSG-0179`…`MSG-0293` пересказчик не видит, а хвост начинается с `MSG-0294`.

**Повтор.** `node specs/limit-compaction-replay.mjs`, строка
`FINDING EveryOlderMessageSummarized: older region 293 messages; summarizer never saw 115 of them (MSG-0179..MSG-0293); kept tail starts at MSG-0294`.

**Следствие для Ивы.** Порог свёртки у Ивы до 300 000 токенов (`server.ts:438`), то есть
старая часть доходит до ~1 млн знаков, а в пересказ попадают первые 180 000. При каждой
свёртке Ива теряет середину и конец беседы до хвоста: недавние договорённости, факты и
задачи. Сессия Telegram живёт без срока (`sessionTimeoutMs` не читается, ENGINE.md вход 1),
так что историю держит только свёртка, и потеря копится.

## 2. Пересказ старой истории ложится поверх более новой свёртки — 7/10

**Правило** `CoreKeepsNewestCheckpoint` (`specs/AcpCompactionRotation.tla`): фоновый пересказ
заменяет только тот префикс истории, с которого снят.

**Обещание eve.** Готовый фоновый пересказ применяется, только если его снимок — всё ещё
префикс текущей истории (отпечаток sha256): `eve/packages/eve/src/harness/background-compaction.ts:129-134`,
`harness/tool-loop.ts:3604-3610`; иначе он выбрасывается.

**Что делает iva-core.** Сверка эпохи есть только в момент, когда фоновый пересказ готов
(`tool-loop.ts:508`). Свёртка перед шагом (`tool-loop.ts:270-300`) готовый `pendingSummary`
не сбрасывает, а `applyPendingBackgroundCheckpoint` (`tool-loop.ts:29-64`) сверяет одну длину
истории; поле `pendingAtMessageCount` пишется (`tool-loop.ts:512`) и нигде не читается.

**Контрпример словами кода** (кратчайший путь TLC, 22 шага, конфиг
`specs/AcpCompactionRotation-finding-stale-checkpoint.cfg`):

1. Ход 1 кончается с `finishReason: "stop"`; история выше 85 % порога, и
   `tool-loop.ts:484-506` запускает фоновую `compactMessages` по снимку истории (эпоха 0).
2. Приходит сообщение, ход 2 начинается (`server.ts:470`); `applyPendingBackgroundCheckpoint`
   (`tool-loop.ts:228`) ничего не делает — пересказ ещё не готов.
3. Пока ход 2 ждёт `resolveStepModel` (`tool-loop.ts:235`) — или ответ модели на прошлом шаге,
   если ход многошаговый, — фоновый пересказ готов: эпоха совпала (`tool-loop.ts:508`),
   `pendingSummary` и `pendingCompactedCount = k` записаны (`:510-513`), `backgroundInFlight`
   снят (`:528-533`).
4. Проверка свёртки перед шагом (`tool-loop.ts:271-282`): фоновой свёртки уже нет, история выше
   порога — новая свёртка, эпоха 1 (`:294-300`). `pendingSummary` остаётся.
5. Ход 2 кончается; новую фоновую свёртку не ставит занятый `pendingSummary` (`tool-loop.ts:485`).
6. Следующий ход: если `k < messages.length`, `applyPendingBackgroundCheckpoint` отрезает первые
   k сообщений — свежий пересказ и начало хвоста — и ставит на их место пересказ истории до
   хода 1 (`tool-loop.ts:42-55`). Если `k >= messages.length`, старый пересказ остаётся и ждёт,
   пока история снова отрастёт; всё это время фоновая свёртка выключена.

**Повтор.** `node specs/limit-compaction-replay.mjs`, строка
`FINDING CoreKeepsNewestCheckpoint: bg started=true; after T2 pendingSummary=S1-BACKGROUND-SUMMARY while epoch=1 stale=true; T3 left it pending=true; after T4 history has S1=true, S2=false, T2 message=false, messages=4` —
ход 3 оставил старый пересказ висеть, ход 4 применил его: пересказа хода 2 и самого
сообщения хода 2 в истории больше нет.

**Следствие для Ивы.** Ива забывает то, что вошло в последнюю свёртку и в начало хвоста:
недавний разговор подменяется пересказом более старой истории. Окно — время фонового
пересказа (секунды–минуты) при живом чате или многошаговом ходе; у Ивы ходы почти всегда
многошаговые. Пока старый пересказ висит, свёртки идут только перед шагом и задерживают ответ.

**Вернули в T2384.** Свёртка перед шагом сбрасывает готовый фоновый пересказ
(`tool-loop.ts:298-301`), как уже делал `/compact` (`server.ts:853-855`): других правок истории,
кроме дописывания и трёх свёрток, в iva-core нет, так что готовый пересказ всегда снят с
префикса текущей истории. Конфиг `-finding-stale-checkpoint.cfg` зелёный, рабочий конфиг держит
`CoreKeepsNewestCheckpoint`, мутант `-prestep-keeps-pending.cfg` (откат правки) красный; повтор
печатает `HOLDS CoreKeepsNewestCheckpoint`; обратный тест — `scripts/core-stale-checkpoint.test.ts`.

## 3. Прошлый пересказ режется до 3 800 знаков — 7/10

**Вернули в T2383:** повтор печатает `HOLDS PriorCheckpointWhole`; ниже — разбор кода до правки.

**Правило.** Прошлый пересказ доходит до пересказчика целым.

**Обещание eve.** Прошлый пересказ вынимается из истории и идёт отдельным блоком
`<previous-checkpoint>`, никогда не режется: `eve/packages/eve/src/harness/compaction.ts:370-388`,
`compaction-prompt.ts:59-63`.

**Что делает iva-core.** Блок `<previous-checkpoint>` всегда `(none)` (`compaction.ts:436-438`);
прошлый пересказ идёт в стенограмму обычным сообщением, а каждое сообщение длиннее 4 000 знаков
режется до первых 3 200 и последних 600 (`compaction.ts:253`). Пересказчика при этом просят
уложиться в 1 500 слов (`compaction.ts:13`) — это 9–10 тыс. знаков.

**Повтор.** Строка
`FINDING PriorCheckpointWhole: prior checkpoint 9041 chars; summarizer saw head=true, middle fact=false, tail=true; <previous-checkpoint> block="(none)"`.

**Следствие для Ивы.** Каждая свёртка теряет середину прошлого пересказа: факты старше двух
свёрток тают (ENGINE.md, вход 19, вердикт «изменено» — здесь подтверждён на коде).

## 4. Ход на пределе шагов кончается без итога — 6/10

**Исправлено в T2385** (`50227d34`): последний шаг без инструментов (`tool-loop.ts:327-332`).
`LimitTurnEndsWithText` держит `AcpCompactionRotation.cfg` (`EveLastStepNoTools = TRUE`), старый
код — мутант `AcpCompactionRotation-limit-tools-last-step.cfg`; повтор печатает
`HOLDS LimitTurnEndsWithText`. Ниже — находка на коде до правки.

**Правило** `LimitTurnEndsWithText`: ход, упёршийся в предел шагов, кончается итогом.

**Обещание eve.** На последнем шаге инструменты снимаются, модель получает указание написать
итог и назвать предел: `eve/packages/eve/src/harness/tool-loop.ts:1361-1363`, `:1371`, `:1429`;
определение Ceiling в `CONTEXT.md`.

**Что делает iva-core.** Цикл просто кончается на `maxSteps` (`tool-loop.ts:230`); последний шаг
идёт с инструментами (`:324-325`, `:355-361`), ход возвращает `finishReason: "tool-calls"` и
пустой `finalText` (`:540`); фоновая свёртка после такого хода не ставится (`:481`).

**Контрпример словами кода** (14 шагов, до T2385 — `specs/AcpCompactionRotation-limit-tools-last-step.cfg`,
`MaxSteps = 2`): шаг 0 — модель зовёт инструмент; шаг 1 — снова зовёт; `stepIndex` дошёл до
`maxSteps`, цикл кончился, `turn.completed` уходит без итога.

**Повтор.** Строка
`FINDING LimitTurnEndsWithText: steps=2, finishReason=tool-calls, finalText="", message.completed events=0, background compaction asked=false`.

**Следствие для Ивы.** Владелец не получает ни ответа, ни слов о пределе; помощник выглядит
завершённым или пустым (ENGINE.md, вход 1, «ВЫКИНУТО»). Предел по умолчанию — 60 шагов
(`server.ts:552-556`), его в eve не было.

## 5. `/compact` идёт одновременно с фоновой свёрткой — 3/10

**Правило** `SingleCompactionPerSession`: по сессии идёт не больше одной свёртки.

**Обещание.** Сам код iva-core: «Never launch a second concurrent compaction for the same
session» (`tool-loop.ts:256-258`); прежняя модель держала это правило зелёным, пока `/compact`
ставил пометку (`sessions.ts:235-241`).

**Что делает iva-core.** `compactSessionNow` (`server.ts:703-860`) идёт в очередь сессии вместе с
ходами (`server.ts:707`, `:664-679`), но фоновая свёртка в этой очереди не стоит, а карта
`activeBackgroundCompactions` закрыта внутри `tool-loop.ts:23` — сервер её не видит и не ждёт.
`sessions.requestCompaction` никто не зовёт.

**Контрпример словами кода** (9 шагов, `specs/AcpCompactionRotation-finding-compact-overlap.cfg`):
ход кончился и запустил фоновую свёртку (`tool-loop.ts:494-506`); владелец шлёт `/compact`;
`compactSessionNow` зовёт `compactMessages` (`server.ts:783-790`), пока фоновая ещё идёт.

**Повтор.** На коде не гонялся: нужен весь `startIvaServer`. Довод — чтение кода выше: в
`server.ts:703-860` нет ни `backgroundInFlight`, ни `activeBackgroundCompactions`.

**Следствие для Ивы.** Двойной вызов модели-пересказчика. Итог фоновой iva-core выбрасывает
сверкой эпохи (`tool-loop.ts:508`) — истории это не портит. У Antigravity ACP оба вызова пишут
`pendingCheckpointSummary` (`agent/lib/antigravity-acp.ts:2480-2508`), побеждает поздний:
новая ACP-сессия после ротации может получить фоновый пересказ вместо пересказа `/compact`
(оба — об одной истории).

## Обещания описи по этой подсистеме

| Обещание (ENGINE.md) | Где проверено |
|---|---|
| Потолок сессии `maxInputTokensPerSession: false` (вход 1, «держит») | `TurnLimitCompaction-iva-core.cfg`: `NeverParkedOnSessionLimit` зелёный; мутант `-iva-core-session-cap` красный |
| `input.requested` `kind: "session-limit"` (класс T2334, «ВЫКИНУТО намеренно») | то же: в iva-core парковки нет; `GrantSurvivesCancel`, `NoRepeatedSameLimit` — обещания eve, проверены в `TurnLimitCompaction.cfg` (режим eve) |
| Скрытая ACP-история: usage шага пишется, свёртка по нему (вход 1; T2277) | `TurnLimitCompaction-iva-core.cfg`: `HiddenUsageIsRecorded`, `HiddenBulkIsCompacted`; мутант `-iva-core-hide-usage` |
| Последний шаг без инструментов и итог (вход 1, «ВЫКИНУТО») | находка 4; вернули в T2385, инвариант `LimitTurnEndsWithText` |
| Предел шагов `iva_max_steps`, 60 по умолчанию (вход 1, «изменено») | `MaxSteps` модели; вред — в находке 4 |
| Фоновый пересказ сверяется со снимком (вход 19, «изменено») | находка 2 |
| Прошлый пересказ отдельным блоком (вход 19, «изменено») | находка 3 |
| `/compact` сворачивает сразу (входы 2 и 19, «изменено») | `CompactNowStart/Done/Nothing` в модели; находка 5 |
| Свёртка `SessionCompactionState`: эпоха, флаг фоновой, холодная загрузка (P2) | `AcpCompactionRotation.cfg`: `NoZombieBgInFlight`, `PostRestartTurnCompletes`, `TurnAlwaysCompletes`, мутанты `-persist-bg-flag`, `-stale-lock`, `-no-bg-guard` |
| Ротация ACP по эпохе, порогу и пересказу (P3) | `AcpCompactionRotation.cfg`: `RotationAfterCompactionOrThreshold`, `PendingSummaryDurableUntilDelivered`, `NoContextLoss`, `StoreNeverCorrupt`, `FreshSystemPromptContext` и их мутанты |
| `/compact` во время хода (P3) | очередь сессии ставит `/compact` после хода (`server.ts:707`): в модели `CompactNowStart` только при `turnPhase = "idle"` |
| Срок жизни сессии `sessionTimeoutMs` (вход 1, «изменено») | вне модели: срока нет, машины нет. Следствие усиливает находки 1–3 |
| Предел входных токенов хода `iva_max_input_tokens` (вход 1, «ВЫКИНУТО») | вне модели: в iva-core нет ни счётчика, ни перехода; сторона Ивы — `specs/HelperRun.tla` |
| `turn.completed.reason = "step-limit"` (вход 1, «ВЫКИНУТО») | вне охвата: договор событий хода — задача T2337 (SESSION-TURN) |
| `compaction.thresholdPercent` агента (вход 1, «изменено») | вне модели: настройка, а не состояние; Ива задаёт оба поля одинаково |
| Хвост хранит `tool`-сообщения (вход 19, «изменено») | вне модели: форма хвоста, не порядок шагов; пары вызов/результат держатся |
| Глоссарий `CONTEXT.md` о `/compact` (вход 19) | вне охвата: текст документа |

`specs/IdleCompaction.cfg` — сирота: `IdleCompaction.tla` удалён вместе с
`agent/lib/idle-compaction.ts` в `e88681ff` (ADR 0028). Его обещание — «чат занят, пока сессия
сворачивается между ходами» (ADR 0021) — было про сторону Ивы, кода больше нет. Свёртка между
ходами в iva-core — фоновая (`tool-loop.ts:481-535`); она в модели (`BgAcpWriteStart` …
`BgRecordSession`).

## Чего проверка не покрывает

- Модель — одна сессия, до 2–3 ходов по 2 шага, 1 рестарт, 2 эпохи свёртки. Зелёное значит:
  в этих пределах правило держится; больше — не проверено.
- Пересказы различаются номером поколения, а не текстом: отказ `/compact` после ответа ACP
  (`server.ts:812-825`) оставляет `pendingCheckpointSummary` на диске — модель этого не различает.
- Сброс сессии посреди свёртки (`sessions.ts:243-259`, `server.ts:800-804`) и отмена хода — в
  задаче T2337; здесь их нет.
- Устаревшая ветка `manualRequested` (`tool-loop.ts:259-268`) в модель не входит: флаг ставит
  только `sessions.requestCompaction`, который никто не зовёт.
- Повтор на коде подменяет пакет `ai`; сеть, настоящая модель и ACP не участвуют.
