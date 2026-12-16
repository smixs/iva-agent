---
name: iva-verify-session-turn
description: "Проверка TLA+ жизни сессии и хода iva-core и договора потока событий с Ивой (turn.*, session.*, step.*, compaction.completed, отмена, сброс, GET /stream). Используй при любой правке packages/iva-core/src/sessions.ts, server.ts (runSessionTurn, очередь, /stream, cancel, reset), tool-loop.ts (runToolLoop) или client.ts, и при правке потребителей событий хода в Иве (reminder-turn, helper-snapshot, helper-tick, канал Telegram)."
---

# iva-verify-session-turn

Модель `specs/SessionTurn.tla` проверяет, что ядро iva-core держит обещания движка eve о
жизни сессии и хода и о потоке событий, на которые опирается Ива. Она ловит не опечатки, а
порядок: ход без границы, поток, который висит или закрывается не на своём ходе, отмена, задевшая
чужой ход, сессию, застрявшую в `running`.

## Что проверено

Держит на текущем коде (зелёный `SessionTurn.cfg`), у каждого — мутант, на котором проверка
падает:

| Инвариант                  | Свойство одной фразой                                                          | Чем грозит поломка                                                                           |
| -------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `OneTurnAtATime`           | в сессии идёт не больше одного хода                                            | два хода пишут одну историю                                                                  |
| `BoundaryEndsEveryTurn`    | каждый кончившийся ход дал один `turn.*` и после него одну границу `session.*` | ход напоминания падает «stream ended without a session boundary», статус чата не закрывается |
| `StreamEndsAtOwnBoundary`  | поток хода закрывается только после `session.*` своего хода                    | клиент берёт чужой или неполный исход                                                        |
| `NoHangAfterBoundary`      | когда сессия затихла, поток хода с выданной границей закрыт                    | читатель висит до сторожа тишины                                                             |
| `RunningHasActiveTurn`     | `status = running` только при живом ходе в `activeTurns`                       | после рестарта сессия навсегда «running»                                                     |
| `StaleCancelSparesCurrent` | отмена с `turnId` прошлого хода не снимает текущий                             | «Стоп» старого хода убивает новый                                                            |
| `AbortedEndsCancelled`     | снятый до конца ход кончается `turn.cancelled`                                 | остановленный владельцем ход отдаёт текст                                                    |
| `RecoverableFailureWaits`  | восстановимый провал кончается `session.waiting` (была F2, вернули в T2387)    | временный сбой модели стирает итоги помощников сессии и статус очереди чата                  |

Нарушено на текущем коде — находки F1, F3, F6–F10 с контрпримерами, оценками и шагом
воспроизведения: `docs/state-machines/findings/session-turn.md` (F2, F4, F5, F11 и F12 исправлены). Там же таблица охвата: каждое
обещание eve этой подсистемы из `docs/state-machines/ENGINE.md` проверено моделью, сослано на
другую модель или задачу или оставлено вне охвата с причиной.

## Запуск

```sh
sh specs/session-turn-check.sh
```

Ждём 23 строки `OK` и код выхода 0: `SessionTurn` и `SessionTurn-eve` — без ошибок, десять
`SessionTurn-mut-*` — нарушен свой инвариант, одиннадцать `SessionTurn-find-*` — нарушен
инвариант находки. На zenbook прогон идёт около 70 с; на машинах фабрики `tlc` из `PATH` —
обёртка очереди тяжёлых проверок, к времени добавится ожидание слота. Тяжёлые прогоны — на
mini или zenbook, не на ovh1.

- `ONLY=SessionTurn-find-F9-stream-replay sh specs/session-turn-check.sh` — один конфиг.
- `LOG_DIR=.scratch/session-turn sh specs/session-turn-check.sh` — сохранить логи TLC с
  трассами. Находки идут в один поток: так TLC даёт кратчайший контрпример.
- `TLC=/путь/к/tlc`, `WORKERS=`, `JAVA_TOOL_OPTIONS` — как у остальных `specs/*-check.sh`.

Находки на настоящем коде (поднимает `startIvaServer` с тестовой моделью; нужен
`node_modules`, где `eve` указывает на `packages/iva-core`):

```sh
node --test docs/state-machines/findings/session-turn.repro.test.ts
```

Каждый тест проходит, пока находка в коде. Инварианты H2, H3 и H8 на живом сервере держат тесты
`scripts/iva-core-stream-boundary.test.ts` (P1–P5), `NoDanglingToolCalls` и `RunawayNamed` —
`scripts/iva-core-step-limit.test.ts` (T2913).

Результат TLC читай скиллом `/statechart`: модель — `specs/SessionTurn.tla`, вид с
подписями словами кода — `specs/session-turn-view.ts`, конфиг со всеми инвариантами —
`specs/SessionTurn-statechart.cfg`. Он даёт кратчайший путь к каждому нарушенному правилу.
Каждый путь находки перепроверь на коде тестом выше, по шагу на действие.

## Охват и сверка

Коммит сверки: `75548b70` (там `packages/iva-core/src` совпадает с `c3835f97`; eve —
`951deb0c`). На нём модель описывает:

| Файл                                 | Функции и строки                                                                                                                                                                                     | Действие модели                                            |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `packages/iva-core/src/sessions.ts`  | `get` 76-99 (холодная загрузка 84-93), `save` 148-159, `emitEvent` 161-181, `beginTurn` 196-208, `endTurn` 210-220, `cancelTurn` 222-233, `reset` 243-259                                            | `Restart`, `Out`, `Begin`, `End`, `Cancel`, `Reset`        |
| `packages/iva-core/src/server.ts`    | `runSessionTurn` 454-662, `enqueueSessionOp` 664-679, `enqueueSessionTurn` 681-694, API сессии 862-879, роуты канала 881-933, `/eve/v1/session*` 997-1154 (`/stream` 1044-1113)                      | `Send`, `StartOp`, `PrepDone`, `PrepThrow`, `End*`, `Open` |
| `packages/iva-core/src/tool-loop.ts` | `runToolLoop` 207-541                                                                                                                                                                                | `StepStart`, `StepEnd`, `BgDone`                           |
| `packages/iva-core/src/client.ts`    | ленивый поток и `result` 215-265, `cancel` 280-293                                                                                                                                                   | `Open`, `Seen`                                             |
| Потребители Ивы                      | `scripts/lib/reminder-turn.ts` 220-470, `agent/lib/helper-snapshot.ts` 18-100, `agent/lib/helper-tick.ts` 112-135, `agent/lib/telegram-cancel-client.ts` 44-56, `agent/channels/telegram.ts` 615-968 | смысл инвариантов и находок                                |

Затронута ли проверка правкой:

```sh
git diff --stat 75548b70 HEAD -- packages/iva-core/src/sessions.ts packages/iva-core/src/server.ts \
  packages/iva-core/src/tool-loop.ts packages/iva-core/src/client.ts
```

Пустой вывод — модель описывает код, достаточно прогона. Правка T2913 (`tool-loop.ts` protectionStep/stepCeilingNote,
`server.ts` turn.completed.reason: финальный шаг страховки без инструментов, `reason: "runaway-protection"`) сверена с
`LastStep`, `Outcomes`, `LimitReason` модели. Иначе прочитай изменённые места,
найди в шапке `SessionTurn.tla` действие, к которому они относятся, и проверь, что действие
делает то же. Двигай коммит сверки в этой таблице только после такой проверки.

## Настоящая ошибка или ошибка модели

1. Прочитай путь `/statechart` и повтори его на коде: тест в
   `docs/state-machines/findings/session-turn.repro.test.ts` уже поднимает сервер с моделью,
   которая отвечает текстом, вызывает инструмент, падает или ждёт; добавь шаги пути.
2. Путь не повторяется на коде — сначала подозревай модель. Сверь с допущениями ниже и с
   атомарностью: одно действие модели — код между двумя `await`. Исправь модель со ссылкой
   файл:строка, не ослабляя инвариант.
3. Путь повторяется — это находка: добавь её в `session-turn.md` с оценкой и тестом. Продуктовый
   код не правь без просьбы владельца.

## Когда код меняется намеренно

- Поведение хода изменилось (новое событие, другой порядок, другой ответ отмены) — поправь
  действие модели и ссылку на строку. Каждый держащий инвариант должен по-прежнему падать на
  своём мутанте.
- iva-core исправил находку (например, начал слать `step.failed`) — код теперь ведёт себя как
  ветка `Fix` модели: сделай её поведением кода (убери условие на `Fix` в этом месте),
  перенеси инвариант находки в `INVARIANTS` `SessionTurn.cfg`, удали конфиг находки и строку
  `check` в `session-turn-check.sh`, добавь мутант, возвращающий старое поведение, отметь
  находку исправленной в `session-turn.md` и удали её тест в `session-turn.repro.test.ts`.
- Новое обещание eve или новый потребитель — новый инвариант, конфиг (зелёный или находка) и
  мутант.

Расхождение модели с кодом после правок без перепроверки возвращай скиллом
`/maintain-formal-verification-skill`.

## Границы и допущения

- Границы: два хода (`N = 2`), один шаг на ход (два — в `SessionTurn-eve.cfg` и в находках
  мутантах страховки `-mut-runaway-dangling`, `-mut-runaway-no-reason`), одна отмена, один сброс, один рестарт, одна фоновая свёртка в полёте. Зелёный
  прогон покрывает модель в этих границах, не всю систему.
- Вызов модели — одно действие: отмена во время вызова видна ему через `abortSignal` и даёт
  бросок (`tool-loop.ts:360`, `:418-419`). Если AI SDK на отмене закончит поток штатно, ход
  может кончиться `turn.completed` — модель этого не видит.
- Файл-призрак (F12) моделирован для сессии канала с обработчиком `session.waiting`, как у
  Telegram: тогда конец хода пишет запись на любом исходе (`server.ts:408`).
- Поток читает клиент, отправивший ход в тихую сессию (`quiet`): так ходит `Client` Ивы
  (одна сессия — один ход напоминания).
- Ход, убитый рестартом, вне `StreamEndsAtOwnBoundary` и `StreamOnlyItsTurn`: durable-ход eve
  рестарт переживал, модель durable-исполнения не содержит.
- Вне модели: время (сроки, паузы повторов 5 и 10 с, `sessionTimeoutMs`), 400 событий журнала
  и дельты, текст ответов, очередь Bridge и склейка (T2338, `QueueDrain.tla`), `input.*`
  (T2339), предел сессии и свёртка перед шагом и `/compact` (T2340,
  `AcpCompactionRotation.tla`, `TurnLimitCompaction.tla`), порядок обработчиков канала и
  хуков, гранты брокера (T2342). Сторона Ивы: исход хода напоминания и «Стоп» —
  `TurnLifecycle.tla`; ACP-сессии `agy` — `AcpSessionLifecycle.tla`.
