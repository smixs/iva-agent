---
name: iva-verify-limit-compaction
description: Проверка лимита сессии, свёртки истории и ротации ACP-сессии в iva-core (packages/iva-core/src/compaction.ts, tool-loop.ts, sessions.ts, server.ts compactSessionNow) и agent/lib/antigravity-acp.ts. Использовать, когда правка задевает свёртку (compactMessages, shouldCompact, applyPendingBackgroundCheckpoint, фоновую свёртку, /compact), предел шагов хода, SessionCompactionState, холодную загрузку сессии или ротацию ACP; и перед сдачей такой правки.
---

# Проверка: лимит сессии, свёртка и ротация в iva-core

Свёртка заменяет старую часть истории пересказом. Если пересказ теряет сообщения или ложится
не на ту историю, Ива молча забывает разговор. Тесты такие случаи почти не ловят: нужен
редкий порядок шагов — фоновый пересказ дозревает посреди хода, `/compact` приходит во время
фоновой свёртки, процесс падает между записями. Эта проверка перебирает все порядки шагов в
малой модели и гоняет находки на настоящем коде.

## Одна команда

```sh
sh specs/limit-compaction-check.sh
```

Из корня репозитория. Нужны `tlc` (из `PATH`, иначе `~/.local/bin/tlc`; другой — `TLC=/путь`),
Java 11+ и Node 23.6+ (снимает типы `.ts` сам, `node_modules` не нужен). Потоки TLC —
`TLC_WORKERS` (по умолчанию 2). Один прогон без очереди — около минуты; на машинах фабрики
`tlc` идёт через общую очередь проверок и ждёт дольше. Тяжёлые прогоны — на mini или zenbook.

Она заменила прежний `specs/acp-compaction-rotation-check.sh` (удалён в T2340).

## Что проверяется

Модели: `specs/AcpCompactionRotation.tla` (свёртка, предел шагов, `/compact`, ротация ACP,
падение и холодная загрузка) и `specs/TurnLimitCompaction.tla` (лимит сессии eve и режим
iva-core без лимита), `specs/CompactionTranscript.tla` (что видит пересказчик: стенограмма старой
части и прошлый пересказ; вернули в T2383), `specs/CompactionFailure.tla` (сбой или «Стоп»
пересказчика оставляет историю и ждёт роста; вернули в T2386). Повтор на коде:
`specs/limit-compaction-replay.ts` и `docs/state-machines/findings/repro/compaction-fallback.ts`
гоняют настоящие `runToolLoop` и `compactMessages`, подменяя только пакет `ai` заглушкой
`specs/limit-compaction-ai-stub.ts`.

| Правило | Простыми словами | Вред, если нарушено |
|---|---|---|
| `SingleCompactionPerSession` | по сессии идёт одна свёртка | двойной вызов пересказчика, гонка записей ACP |
| `NoZombieBgInFlight` | флаг фоновой свёртки не переживает её саму | фоновая свёртка выключена навсегда |
| `StoreNeverCorrupt` | `data/acp-sessions.json` цел после падения | ACP-сессия потеряна |
| `PendingSummaryDurableUntilDelivered` | пересказ ACP живёт на диске, пока не доставлен | новая ACP-сессия без пересказа |
| `NoContextLoss` | модель получает полную историю или свежий пересказ | модель отвечает без контекста |
| `RotationAfterCompactionOrThreshold` | после свёртки или порога ACP открывает новую сессию | ACP тащит раздутый контекст |
| `FreshSystemPromptContext` | каждый вызов несёт текущий системный промпт | устаревшие инструкции |
| `CoreKeepsNewestCheckpoint` | фоновый пересказ ложится только на свой снимок | пересказ старой истории стирает свежую свёртку |
| `LimitTurnEndsWithText` | ход на пределе шагов кончается итогом | владелец не получает ответа |
| `UnifiedCheckpointMarker` (модель + повтор, T2434, I-72) | фоновый и ручной чекпоинты используют один маркер `COMPACTION_CHECKPOINT_MARKER` | ACP шлёт пересказ дважды (в `systemPrompt` и `historyText`), `/compact` сжимает чекпоинт повторно |
| `TurnAlwaysCompletes`, `PostRestartTurnCompletes` | каждый ход доходит до конца, после рестарта ход идёт | чат завис |
| `NeverParkedOnSessionLimit`, `HiddenUsageIsRecorded`, `HiddenBulkIsCompacted` | лимита сессии нет; usage шага пишется и запускает свёртку | ход встал на лимите; скрытая ACP-история не сворачивается |
| `PriorCheckpointWhole` (модель + повтор, T2383) | прошлый пересказ доходит до пересказчика целым, блоком `<previous-checkpoint>` | факты старше двух свёрток тают |
| `EveryOlderMessageSummarized` (модель + повтор, T2383) | каждое убираемое сообщение попадает в стенограмму пересказчика | середина беседы пропадает при свёртке |
| `OldestFirst`, `FitsWhenDegradable` (модель, T2383) | сверх бюджета сжимаются самые старые сообщения; бюджет держится, если стенограмма влезает сжатой | пересказчик теряет свежие факты или получает раздутую стенограмму |
| `SummarizerFailureKeepsHistory`, `CancelDuringCompactionKeepsHistory`, `NoRetryWithoutGrowth` (модель + повтор, T2386) | сбой или «Стоп» пересказчика не подменяет историю выжимкой и не применяет свёртку; повтор ждёт роста истории | старая часть беседы молча заменена выжимкой по 260 знаков на сообщение |

Пределы: одна сессия, `MaxTurns = 2` (3 в конфиге находки 2), `MaxSteps = 2`, `MaxRestarts = 1`,
`MaxEpochs = 2`. Зелёное значит «держится в этих пределах», не больше.

## Как читать вывод

Каждая строка — `OK`, `FAIL` или `FIXED`. Итог `all expectations met` и код выхода 0 — всё как
ожидалось. Ожидания:

- `AcpCompactionRotation.cfg` (код как есть; `EveLastStepNoTools` код держит с T2385) и
  `AcpCompactionRotation-eve.cfg` (обещания eve включены ключами `EvePrefixCheck`,
  `CompactNowWaitsBg`, `EveLastStepNoTools`) — без ошибок.
- `AcpCompactionRotation-finding-*.cfg` — **красные на текущем коде**: это находки, не сбой
  проверки. Список и вред — `docs/state-machines/findings/limit-compaction.md`. Исключение —
  `-finding-stale-checkpoint.cfg`: находку 2 вернули в T2384, конфиг зелёный.
- Мутанты (`-no-atomic-store`, `-no-bg-guard`, `-early-erase-summary`,
  `-intervening-wipes-summary`, `-persist-bg-flag`, `-no-epoch-sync`, `-no-threshold-rotation`,
  `-stale-lock`, `-prestep-keeps-pending`, `-limit-tools-last-step`, `-split-checkpoint-marker`,
  `TurnLimitCompaction-*-hide-usage`, `-lose-grant`, `-iva-core-session-cap`) —
  каждый ломает одну защиту кода и обязан дать названное правило красным.
- `CompactionTranscript.cfg` (правка T2383) — без ошибок; мутанты `-cut-at-budget` (откат D2) и
  `-prior-in-transcript` (откат D4) — красные по `EveryOlderMessageSummarized` и
  `PriorCheckpointWhole`.
- `CompactionFailure.cfg` (правка T2386) — без ошибок и тупиков; мутанты `-allow-fallback`,
  `-apply-on-cancel`, `-retry-without-growth` — красные по `SummarizerFailureKeepsHistory`,
  `CancelDuringCompactionKeepsHistory`, `NoRetryWithoutGrowth`.
- Повтор: восемь `HOLDS` (`CoreKeepsNewestCheckpoint` — вернули в T2384; `LimitTurnEndsWithText` —
  вернули в T2385; `PriorCheckpointWhole`, `EveryOlderMessageSummarized` — вернули в T2383;
  контроль `ShortConversationControl`; `UnifiedCheckpointMarker` — вернули в T2434;
  `SummarizerFailureKeepsHistory`, `CancelDuringCompactionKeepsHistory` в `compaction-fallback.ts` —
  вернули в T2386); `FINDING` вместо `HOLDS` — находка вернулась, `FAIL`.

Любое нарушение и любой зелёный конфиг читайте скиллом `/statechart` на модели и её `.cfg`:
он рассказывает кратчайший путь к нарушению словами, а при зелёном рисует, как система ходит
между состояниями. Вид с подписями по-русски для него — `view.ts` рядом с этим файлом.
Его команды и пути берите из самого `/statechart`, сюда они не копируются.

## Настоящая ошибка или ошибка модели

1. `FAIL` на рабочем конфиге или конфиге eve: прочитайте путь `/statechart`. Пройдите его по
   коду, шаг за шагом, по ссылкам у действий в шапке `AcpCompactionRotation.tla` (файл:строка
   на коммите сверки).
2. Если путь проходит по коду — это ошибка кода. Добавьте сценарий в
   `specs/limit-compaction-replay.ts` и покажите её на настоящем `runToolLoop`/`compactMessages`.
   Правило не ослабляйте и модель под зелёное не подгоняйте.
3. Если по коду путь не проходит (шаг, которого в коде нет, или неделимое в коде действие
   разбито в модели) — ошибка модели: поправьте действие и ссылку.
4. `FAIL` у мутанта (он стал зелёным) — защита, которую он ломает, больше не нужна модели или
   перестала моделироваться: проверьте действие, которое мутант меняет.
5. `FIXED` — находка больше не воспроизводится. Если код её починил: перенесите правило в
   `AcpCompactionRotation.cfg`, удалите конфиг `-finding-*`, переведите строку повтора в `HOLDS`
   в `limit-compaction-check.sh`, обновите `docs/state-machines/findings/limit-compaction.md`.

## Охват и коммит сверки

**Коммит сверки: `75548b70`** (origin/beta). На нём модель и повтор сверены с кодом; ссылки
файл:строка в моделях — на этот коммит.

| Файл | Что покрыто |
|---|---|
| `packages/iva-core/src/tool-loop.ts` | `applyPendingBackgroundCheckpoint` (29-64), `waitForInFlightBackgroundCompaction` (66-84, вне модели), `SessionCompactionState` (86-96), `runToolLoop`: 222-316 (применение, свёртка перед шагом), 435-452 (usage шага), 480-536 (конец хода, фоновая свёртка), 230 (предел шагов) |
| `packages/iva-core/src/compaction.ts` | `shouldCompact` (164-171), `getInputTokenCount` (106-123), `splitOlderAndTail` (199-245), `formatTranscriptForSummary` (247-263), `compactMessages` (300-523); после T2383 `formatTranscriptForSummary` и `splitPreviousCheckpoint` — в `CompactionTranscript.tla` (ссылки по именам функций) |
| `packages/iva-core/src/sessions.ts` | `get` (76-99, холодная загрузка), `save` (148-159), `beginTurn`/`endTurn` (196-220), `requestCompaction` (235-241, не вызывается) |
| `packages/iva-core/src/server.ts` | `resolveModelForSession` (414-452, порог), `runSessionTurn` (454-662: 470, 552-556, 583-584, 656-658), `enqueueSessionOp` (664-679), `compactSessionNow` (703-860) |
| `packages/iva-core/src/types.ts` | `limits.maxInputTokensPerSession` (589, не читается) |
| `agent/lib/antigravity-acp.ts` | `runAcpTurn`: 2032-2041, 2227-2314, 2354-2405, 2428-2448, 2480-2545; `AcpSessionStore` (840-900) |
| `agent/provider.ts` | `compactionEpoch` в ACP (1078) |
| `agent/agent.ts` | `limits` (129-132) |

Задевает ли правка проверку:

```sh
git diff --stat 75548b70 HEAD -- packages/iva-core/src/tool-loop.ts packages/iva-core/src/compaction.ts \
  packages/iva-core/src/sessions.ts packages/iva-core/src/server.ts packages/iva-core/src/types.ts \
  agent/lib/antigravity-acp.ts agent/provider.ts agent/agent.ts
```

Если список не пуст и правка задевает функции из таблицы — прогоните проверку и сверьте
ссылки действий. Переносите коммит сверки вперёд только после того, как прошли каждое
изменённое место и убедились, что модель описывает код на новом коммите; обновите тогда и
номера строк в шапке модели.

## Когда правка намеренная

Поменяли поведение свёртки сознательно — поправьте действие модели и его ссылку, затем
прогоните проверку. Новый шаг кода, который может перемежаться с другими (новый `await` в
свёртке, новая запись `SessionCompactionState`), — новое действие модели. Новая защита —
новый мутант `-<что-ломает>.cfg` с ожиданием в `limit-compaction-check.sh`. Правило, которое
код теперь держит, — в рабочий конфиг.

## Чего проверка не покрывает

- Сброс сессии и отмену хода (`sessions.ts:222-259`, `server.ts:800-804`) — задача T2337.
- Договор событий хода (`turn.completed.reason`, `session.*`) — T2337.
- Текст пересказа: модель различает пересказы по номеру поколения. Отказ `/compact` после
  ответа ACP оставляет `pendingCheckpointSummary` на диске — не различается.
- Устаревшую ветку `manualRequested` (`tool-loop.ts:259-268`): флаг никто не ставит.
- Настоящую модель, сеть и ACP: повтор подменяет пакет `ai`.

Для приведения проверки в порядок после правок, которые её не перепроверили, — скилл
`/maintain-formal-verification-skill`.
