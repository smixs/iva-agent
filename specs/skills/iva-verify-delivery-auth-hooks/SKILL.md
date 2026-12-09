---
name: iva-verify-delivery-auth-hooks
description: >-
  Проверка TLA+ доставки событий хода в канал Telegram Ивы, порядка хуков и грантов Tool Broker
  в iva-core (модели ChannelDelivery, HookOrder, BrokerGrant). Используй, когда правка задевает
  emit/dispatchChannelEvent/dispatchHooks в packages/iva-core/src/server.ts, ToolBroker
  (issueGrant, revokeGrant, verifyGrant, executeTool, todo) в packages/iva-core/src/tool-broker.ts,
  cancelTurn в packages/iva-core/src/sessions.ts, обработчики событий в agent/channels/telegram.ts,
  publishTelegramTurnStarted, finishTelegramStatus, closeTelegramDraftTurn, finishHelperOutcomes,
  noteHelperReply или хуки agent/hooks/*.ts. Не для auth.ts: у него нет состояния.
---

# Проверка доставки, хуков и грантов iva-core

Ива писала обработчики канала и хуки под eve: eve ждал обработчик канала, потом писал событие,
потом ждал хуки, и только потом шёл к следующему событию. iva-core зовёт их без ожидания.
Модели здесь проверяют, что из этого следует для чата владельца, и держат правила, которые
код ещё соблюдает.

## Правила и вред

ChannelDelivery (`specs/ChannelDelivery.tla`), обработчики `agent/channels/telegram.ts`:

| Правило                  | Простыми словами                                                  | Вред, если нарушено                                                            |
| ------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `HelperMarkedAfterReply` | ход прочитал итог помощника и ответил — итог помечен доставленным | Ива пересказывает тот же итог каждый следующий ход, строка помощника не уходит |
| `LiveTurnClaimed`        | пока ход идёт, запись чата занята этим ходом                      | Bridge не копит сообщения, `/stop` и статус видят пустой чат                   |
| `DraftOfLiveTurn`        | у идущего хода открыт черновик                                    | нет «печатает», черновика и статуса долгого хода                               |
| `NothingLeftRunning`     | ходов нет и обработчики вернулись — чат свободен, черновиков нет  | чат «занят» мёртвым ходом до 30 минут (`RUN_STALE_MS`)                         |
| `ReplyBeforeIdle`        | чат не свободен, пока итоговый ответ ещё отправляется             | следующий ход стартует до ответа, замер задержки теряется                      |
| `EndClearsOwnTurnOnly`   | конец хода снимает только свою заявку                             | конец старого хода снимает новый                                               |
| `MarkOnlyAfterReply`     | итог помощника помечен только после отправленного ответа          | итог помечен, а владелец его не получил                                        |

HookOrder (`specs/HookOrder.tla`): `PerHookOrder` — каждый хук получает события хода в порядке
`emit`. Вред: строки Trace одного хода не в том порядке.

BrokerGrant (`specs/BrokerGrant.tla`):

| Правило             | Простыми словами                                        | Вред, если нарушено                                  |
| ------------------- | ------------------------------------------------------- | ---------------------------------------------------- |
| `NoToolAfterEnd`    | инструмент не стартует после отмены или конца хода      | отправка или запись в Vault после «Стоп»             |
| `TokenDiesWithTurn` | токен хода не работает после конца хода                 | чужой вызов исполняется именем закончившегося хода   |
| `LiveCallServed`    | вызов инструмента ACP-агентом живого хода обслуживается | ход ACP дольше 30 минут теряет все инструменты (401) |
| `TodoKept`          | пункт списка дел переживает конец хода                  | план долгой работы пропадает между ходами            |

## Когда запускать

Правка задевает хоть одну функцию из охвата ниже — запусти проверку до коммита. Правка
вне охвата, но меняет порядок `emit`, обработчик события канала или хук — тоже.

## Охват и коммит сверки

Сверено с кодом на коммите **`75548b70`** (`packages/iva-core/src` там тот же, что на `c3835f97`).
eve — на `951deb0c`.

| Модель          | Файлы и функции                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ChannelDelivery | `packages/iva-core/src/server.ts`: `dispatchChannelEvent` :373-412, `runSessionTurn` emit :497-503, turn.started :505-510, концы хода :583-659, `enqueueSessionOp`/`enqueueSessionTurn` :664-694; `packages/iva-core/src/tool-loop.ts`: step.completed/message.completed :454-477, выход :481-540; `agent/channels/telegram.ts`: обработчики `turn.started` :656-692, `turn.completed` :693-715, `turn.cancelled` :716-731, `session.waiting` :732-746, `message.completed` :821-905, `turn.failed` :906-931, `session.failed` :932-967; `agent/lib/telegram-turn-start.ts`: `publishTelegramTurnStarted` :330-402; `agent/lib/telegram-draft.ts`: `retireProgressMessage` :217-231, `close` :619-653, `telegramDraftTurn` :694-756, `closeTelegramDraftTurn` :765-785, `closeTelegramDraftChat` :787-802, `finishTelegramStatus` :804-835; `agent/lib/helper-outcome.ts`: `noteHelperReply` :15-18, `discardHelperOutcomes` :19-24, `finishHelperOutcomes` :25-36, `readHelperOutcome` :37-78 |
| HookOrder       | `packages/iva-core/src/server.ts`: `listCodeFiles` :100-106, загрузка хуков :202-206, `dispatchHooks` :359-371, emit :497-499; `packages/iva-core/src/tool-loop.ts` :454-477; `server.ts` :597-612, :634-654; `agent/hooks/model-auth.ts`, `trace.ts`, `transcript.ts`, `usage.ts` (наборы событий)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| BrokerGrant     | `packages/iva-core/src/tool-broker.ts`: `TurnBrokerGrant` :31-47, `issueGrant` :246-256, `revokeGrant` :258-264, `verifyGrant` :266-281, `executeTool` :355-427, `todo` :453-477; `packages/iva-core/src/server.ts`: грант хода :468-472, :541-550, `finally` :656-659, маршрут брокера :957-986; `packages/iva-core/src/sessions.ts`: `beginTurn` :196-208, `endTurn` :210-220, `cancelTurn` :222-233; `packages/iva-core/src/tool-loop.ts`: `buildAiSdkToolSet` :187-205, токен шага :345-353                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

Узнать, задета ли сверка:

```sh
git diff --stat 75548b70 HEAD -- packages/iva-core/src/server.ts packages/iva-core/src/tool-loop.ts \
  packages/iva-core/src/tool-broker.ts packages/iva-core/src/sessions.ts agent/channels/telegram.ts \
  agent/lib/telegram-turn-start.ts agent/lib/telegram-draft.ts agent/lib/helper-outcome.ts agent/hooks
```

Пусто — модели описывают код. Есть изменения — открой изменённые строки и сверь с действием
модели, которое на них ссылается (у каждого действия в `.tla` есть комментарий `файл:строка`).
Двигай коммит сверки в этом файле вперёд только после того, как убедился, что модели описывают
код на новом коммите, и поправил ссылки `файл:строка`.

## Как запустить

Одна команда из корня репозитория:

```sh
sh specs/delivery-auth-hooks-check.sh
```

Нужны `tlc` (берётся из `PATH`, иначе `~/.local/bin/tlc`; другой путь — `TLC=`) и Java. Если
`java` пишет «Unable to locate a Java Runtime», задай `JAVA_HOME` на установленный JDK
(на mini: `JAVA_HOME=/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home`). Тяжёлые
прогоны TLC — на mini или zenbook. По частям: `sh specs/channel-delivery-check.sh`,
`sh specs/hook-order-check.sh`, `sh specs/broker-grant-check.sh`. Код выхода 0 — каждый
конфиг дал ожидаемый вердикт; строка `FAIL <конфиг>` — нет, ниже лог TLC.

Ожидаемые вердикты на коде `75548b70`:

| Конфиг                                     | Вердикт                          | Что значит                                                              |
| ------------------------------------------ | -------------------------------- | ----------------------------------------------------------------------- |
| `ChannelDelivery.cfg`                      | зелёный                          | правила, которые iva-core держит                                        |
| `ChannelDelivery-eve.cfg`                  | зелёный                          | обещание eve: все правила при доставке по одному                        |
| `ChannelDelivery-helper-mark.cfg`          | красный `HelperMarkedAfterReply` | находка F1                                                              |
| `ChannelDelivery-live-claim.cfg`           | красный `LiveTurnClaimed`        | находка F2                                                              |
| `ChannelDelivery-live-draft.cfg`           | красный `DraftOfLiveTurn`        | находка F2                                                              |
| `ChannelDelivery-left-running.cfg`         | красный `NothingLeftRunning`     | находка F3                                                              |
| `ChannelDelivery-reply-before-idle.cfg`    | красный `ReplyBeforeIdle`        | находка F4                                                              |
| `ChannelDelivery-end-by-session.cfg`       | красный `EndClearsOwnTurnOnly`   | сломанный вариант: CAS конца хода без `turnId`                          |
| `ChannelDelivery-mark-without-reply.cfg`   | красный `MarkOnlyAfterReply`     | сломанный вариант: пометка без ответа                                   |
| `HookOrder-eve.cfg`                        | зелёный                          | обещание eve                                                            |
| `HookOrder.cfg`                            | красный `PerHookOrder`           | находка F7                                                              |
| `BrokerGrant.cfg`, `BrokerGrant-short.cfg` | зелёный                          | правила, которые iva-core держит; ход короче срока гранта обслуживается |
| `BrokerGrant-live-ttl.cfg`                 | красный `LiveCallServed`         | находка F5                                                              |
| `BrokerGrant-todo.cfg`                     | красный `TodoKept`               | находка F6                                                              |
| `BrokerGrant-no-revoke.cfg`                | красный `TokenDiesWithTurn`      | сломанный вариант: без `revokeGrant` в `finally`                        |
| `BrokerGrant-no-abort-check.cfg`           | красный `NoToolAfterEnd`         | сломанный вариант: `executeTool` без проверки отмены                    |

Находки с контрпримерами, оценками и шагами воспроизведения:
`docs/state-machines/findings/delivery-auth-hooks.md`.

## Как читать результат

Каждый результат TLC читай скиллом `/statechart`: нарушение правила он показывает кратчайшим
путём словами, зелёный прогон — картой состояний. Подписи лежат в
`docs/state-machines/delivery-auth-hooks/{channel-delivery,broker-grant,hook-order}.view.mjs`
(передай как вид); отчёты на коммите сверки — `docs/state-machines/delivery-auth-hooks/charts/`.

Настоящая ошибка или ошибка модели: воспроизведи путь на коде. Для находок есть готовые
скрипты, им нужен установленный `node_modules`:

```sh
node docs/state-machines/delivery-auth-hooks/replay-helper-mark.mjs      # F1
node docs/state-machines/delivery-auth-hooks/replay-next-turn-claim.mjs  # F2
node docs/state-machines/delivery-auth-hooks/replay-left-running.mjs     # F3
node docs/state-machines/delivery-auth-hooks/replay-broker-grant.mjs     # F5, F6
node docs/state-machines/delivery-auth-hooks/replay-hook-order.mjs       # F7
```

Выход 1 — находка воспроизводится на коде, 0 — код ведёт себя как eve. `replay-broker-grant.mjs`
сначала проверяет правила, которые код держит (`NoToolAfterEnd`, `TokenDiesWithTurn`): выход 3 —
правка их сломала. Если TLC показывает новый путь, которого скрипт не повторяет, считай модель
неверной, пока не повторишь путь на коде по шагу на действие.

Пример, как ловится поломка (проверено при создании скилла на `75548b70`): из `executeTool`
убрали проверку `grant.abortController.signal.aborted` (`tool-broker.ts:361-363`). Сверка
охвата показывает `packages/iva-core/src/tool-broker.ts | 3 ---`; действие модели с этой ссылкой —
`AcpExecute`, его вариант без проверки — `Mutant = "no-abort-check"`, и
`BrokerGrant-no-abort-check.cfg` красный по `NoToolAfterEnd`; `replay-broker-grant.mjs` на этом
коде печатает `BROKEN: a tool runs or a token works after its turn ended` и выходит с 3.

## Когда правка намеренная

- iva-core стал ждать обработчики канала по одному (как eve): `Mode = "core"` больше не описывает
  код. Перепиши `Gate` в `ChannelDelivery.tla` под новую доставку, переведи конфиги находок
  F1–F4 в ожидание `none` в `specs/channel-delivery-check.sh` и закрой находки в
  `docs/state-machines/findings/delivery-auth-hooks.md`. Только когда они стали зелёными на коде, а
  не потому, что правило убрали.
- Конец хода снимает статус по `sessionId` и `turnId` и в `session.waiting`: поправь
  `BoundaryLoop`/`SessionCas`; F2 должен стать зелёным, `EndClearsOwnTurnOnly` остаётся.
- Грант живёт, пока жив ход: в `BrokerGrant.tla` убери сравнение со сроком в `AcpVerify`, F5 —
  зелёный, `TokenDiesWithTurn` и `NoToolAfterEnd` — зелёные.
- Список дел стал состоянием сессии: `Issue` берёт пункты прошлого хода, F6 — зелёный.

Правила не ослабляй, чтобы стало зелёным. Новое правило — со сломанным вариантом `.cfg`,
который его нарушает, и строкой в check-скрипте.

## Что не проверено

Другие писатели записи чата (Bridge, жнец, ограда сброса — `ChatRecord.tla`, `ResetEpoch.tla`),
само сообщение-статус (`ProgressMessage.tla`, `TelegramProgress.tla`), отправка файлов
(`SendFileFallback.tla`), сбои Outbox, промежуточные `message.completed`, больше двух ходов.
Вопросы посреди хода, `respond()` и кнопки — задача INPUT-QUESTION (T2339); склейка и политика
очереди — INBOX (T2338); жизнь сессии и отмена — SESSION-TURN (T2337). `auth.ts` без состояния:
причина в файле находок.
