---
name: iva-verify-inbox
description: "Проверка TLA+ входящего ящика сессии iva-core — что происходит с сообщением владельца, пришедшим во время хода (очередь sessionQueues, steer/queue, /stop, /new, /compact, перезапуск процесса): порядок, потеря, повтор, склейка. Используй, когда правка задевает packages/iva-core/src/server.ts (runSessionTurn, enqueueSessionOp, enqueueSessionTurn, compactSessionNow, makeSessionApi, makeRouteArgs), packages/iva-core/src/sessions.ts (beginTurn, endTurn, cancelTurn, reset, get), точки отмены в tool-loop.ts, turnPolicy в agent/lib/telegram-acceptance*.ts или прямую доставку Bridge в scripts/poller/routing.ts."
---

# Проверка ящика сессии iva-core (SessionInbox)

**Что обещано.** Сообщение владельца, принятое `send()`, пока в сессии идёт ход, не теряется,
не идёт параллельно с другим ходом, попадает в историю в порядке прихода и получает не больше
одного хода; «Перебивать» (`steer`) отменяет идущий ход. Это обещания движка eve, на которые
опирается Ива (`docs/state-machines/ENGINE.md`, вход 5 и P2 «Очередь сессии»).

**Чем грозит поломка.** Владелец пишет Иве и не получает ни ответа, ни слова о том, что
сообщение пропало; или получает ответы не по порядку, дважды на одно сообщение, или ответ,
который не видел его последнее «стоп, не так».

Находки на коде сверки и их контрпримеры — `docs/state-machines/findings/inbox.md` (F1–F4).

## Запуск

Модель (TLC, около 20 с):

```sh
bash specs/session-inbox-check.sh
```

Нужен `tlc` в `PATH` (или `TLC=/путь/к/tlc`); на машинах фабрики `tlc` — общая очередь
проверок, тяжёлые прогоны — на mini или zenbook. Скрипт гоняет 12 конфигураций и сам
сверяет ожидания; итог — строка `session-inbox-check: 12 ok, 0 failed` и код 0.
`LOG_DIR=<папка>` сохраняет логи TLC с контрпримерами.

Повтор на настоящем коде (около 10 с, нужен `npm ci` в корне):

```sh
node specs/repro/session-inbox-repro.mjs        # или F1 … F4, H1 … H3 по одному
```

Ожидание: `REPRODUCED F1`–`F4` (находки на месте) и `HOLDS H1`–`H3` (держащиеся обещания на
месте), код 0.

## Что значит каждая конфигурация

| Конфигурация | Группа | Ожидание | Что это |
|---|---|---|---|
| `SessionInbox` | код | без ошибок | iva-core на коммите сверки: «Очередь» и «Перебивать», `/stop`, `/new`, `/compact`, отложенный перезапуск |
| `SessionInbox-eve` | eve | без ошибок | опорная семантика eve: склейка, умолчание `steer`, durable-ящик, сбой в любой момент; все 8 инвариантов |
| `SessionInbox-crash` | находка F1 | `NoLoss` | перезапуск процесса теряет сообщение, ждущее за ходом |
| `SessionInbox-coalesce` | находка F2 | `Coalesced` | два сообщения за ход — два хода |
| `SessionInbox-steer` | находка F3 | `SteerPreempts` | `steer` не перебивает ход, ждущий в цепочке |
| `SessionInbox-nopolicy` | находка F4 | `SteerCancelsActive` | без `turnPolicy` ход не перебивается |
| `SessionInbox-nochain` | свидетель | `OneAtATime` | без цепочки `sessionQueues` |
| `SessionInbox-steerjump` | свидетель | `FifoOrder` | `steer` в голову цепочки |
| `SessionInbox-pushlate` | свидетель | `NoLoss` | сообщение в истории только после хода |
| `SessionInbox-restart-busy` | свидетель | `NoLoss` | отложенный перезапуск не ждёт свободный чат |
| `SessionInbox-requeue` | свидетель | `NoDoubleTurn` | отменённый ход возвращает сообщение в цепочку |
| `SessionInbox-nosteer` | свидетель | `SteerCancelsActive` | `steer` не отменяет идущий ход |

Инварианты (`specs/SessionInbox.tla`, конец файла): `OneAtATime`, `FifoOrder`, `NoLoss`,
`NoDoubleTurn`, `SteerCancelsActive` — код держит; `Coalesced`, `SteerPreempts` — код не держит
(F2, F3); `TypeOK` — проверка типов модели, не обещание.

## Охват: какой код описывает модель

Коммит сверки: **`75548b70`** (origin/beta 09.12.2026; `packages/iva-core/src` тот же, что на
`c3835f97`). Шапка `specs/SessionInbox.tla` даёт каждому действию модели файл:строку на этом
коммите.

| Файл | Функции и строки на `75548b70` | Действие модели |
|---|---|---|
| `packages/iva-core/src/server.ts` | `runSessionTurn` 454-662 (пролог 459-489, исходы 564-659) | `Accept` при пустой цепочке, `Advance`, `FinishTurn` |
| | `sessionQueues`, `enqueueSessionOp` 664-679 | `Accept`, `Advance`, `Quiet` |
| | `enqueueSessionTurn` 681-694 (отмена при `steer` 686-688) | `Accept`, `ImplCancels` |
| | `compactSessionNow` 703-712 | `Compact`, `Advance`, `FinishCompact` |
| | `makeSessionApi` 862-879, `makeRouteArgs` 881-933, HTTP 1009, 1029, 1149 | `Accept`, `Cancel`, `Reset`, `Compact` |
| `packages/iva-core/src/sessions.ts` | `get` 76-99 (холодная загрузка 84-88), `beginTurn` 196-208, `endTurn` 210-220, `cancelTurn` 222-233, `reset` 243-259 | `Restart`, `Advance`, `Cancel`, `Reset` |
| `packages/iva-core/src/tool-loop.ts` | `runToolLoop`: копия истории 222, проверки отмены 231-232, 264-265, 339-340, 418-419 | исходы `FinishTurn` |
| `packages/iva-core/src/telegram.ts` | прямой webhook 975-981 (без `turnPolicy`) | `Accept("none")` |
| `agent/lib/telegram-acceptance.ts` | обёртка `send` 662-682, ledger и 204 — 792-828 | граница модели: «принято» |
| `agent/lib/telegram-acceptance-wire.ts` | `telegramTurnPolicy` 24-28 | `Policies` |
| `scripts/poller/routing.ts` | `routeMessageUpdate`: решение маршрута 373-396 (ответ боту мимо очереди 381-385, `mustQueue` 390-395) | когда сообщение приходит во время хода |

Задевает ли правка охват:

```sh
git diff --stat 75548b70 HEAD -- packages/iva-core/src/server.ts packages/iva-core/src/sessions.ts \
  packages/iva-core/src/tool-loop.ts packages/iva-core/src/telegram.ts \
  agent/lib/telegram-acceptance.ts agent/lib/telegram-acceptance-wire.ts scripts/poller/routing.ts
```

Пусто — модель описывает код, проверка ничего нового не скажет. Есть изменения — открой
`git diff 75548b70 HEAD -- <файл>` и посмотри, задеты ли функции из таблицы.

Уже просмотрено после коммита сверки: `cd23e7e0` (T2368) добавил в `server.ts`
`normalizeSkillDefinition` и нормализацию динамических скиллов в прологе хода — поведение
ящика не задето, но строки `server.ts` после 139 сдвинулись на +22, после 516 — ещё на +1.

Соседние модели (не дублировать, ссылаться): до `send()` — `MultiBotPoll.tla` (inbox и курсоры
Bridge), `QueueDrain.tla` (очередь Bridge, склейка пачкой, ledger `update_id`, повтор доставки);
перезапуск — `DeferredRestart.tla` (только при свободном чате), `RestartRecovery.tla`
(уведомление об оборванном ходе); замок ACP — `AcpSessionLifecycle.tla`.

## Как читать результат

Каждый результат TLC читай скиллом `/statechart`: он показывает нарушение инварианта
кратчайшим путём простыми словами, а когда проверка проходит — схему переходов. Дай ему
`specs/SessionInbox.tla` и нужную конфигурацию из `specs/`.

- **`12 ok, 0 failed`** — модель согласна с ожиданиями. Если охват не менялся — готово.
- **`FAIL [code] SessionInbox`** — на коде сверки нарушено обещание, которое держалось: это либо
  настоящая ошибка правки, либо модель отстала от кода. Перескажи путь `/statechart` шагами
  кода по таблице охвата. Если каждый шаг есть в коде — это ошибка: запиши находку с путём в
  `docs/state-machines/findings/inbox.md`, модель не ослабляй. Если какого-то шага в коде нет —
  ошибка моделирования: правь модель.
- **`FAIL [finding] …`, ожидание `<Inv>`, получено `none`** — находка больше не воспроизводится.
  Проверь повтором `node specs/repro/session-inbox-repro.mjs F<n>`. Если `NOT REPRODUCED` — код
  исправил расхождение: поменяй переключатель кода в модели под новое поведение, перенеси
  инвариант в `SessionInbox.cfg`, а находку в `findings/inbox.md` пометь исправленной с коммитом.
- **`FAIL [witness] …`** — свидетель перестал ломать свой инвариант: модель потеряла способность
  ловить эту поломку (обычно после правки действия). Чини модель, а не свидетеля.
- **`FAIL [eve] SessionInbox-eve`** — правка модели сделала обещания несовместными: ошибка модели.
- **`BROKEN H<n>`** в повторе — настоящий код больше не держит обещание (H1 — по одному и по
  порядку, H2 — `steer` отменяет ход, H3 — сообщение отменённого хода в истории). Это ошибка
  правки, пока не доказано обратное.

## Когда правка намеренная

1. Найди в шапке `specs/SessionInbox.tla` действие, которое описывает изменённые строки, и
   поправь его или переключатель кода (`Chain`, `PushAtBegin`, `SteerCancel`, `NoPolicySteer`,
   `Coalesce`, `Durable`). Новое поведение — новый переключатель со значением кода в
   `SessionInbox.cfg` и свидетель, который его снимает.
2. Обнови строки в шапке модели и в таблице охвата.
3. `bash specs/session-inbox-check.sh` и `node specs/repro/session-inbox-repro.mjs` должны дать
   ожидаемое; ожидания поменяй только вместе с причиной в `findings/inbox.md`.
4. Только после того, как прочитал изменённый код и убедился, что модель его описывает,
   передвинь коммит сверки в этом файле и в шапке модели на новый коммит.

Модель не ослабляют до зелёного: нарушение на коде — находка с контрпримером, а не повод
убрать инвариант.

## Границы

Один чат; до трёх сообщений, по одному `/compact`, `/stop`, `/new`, отложенному перезапуску и
сбою. Нет времени, содержимого сообщений, событий канала и их порядка, свёртки контекста,
помощников и напоминаний. Ход — одна фаза между началом и концом. Отложенный перезапуск видит
настоящую занятость сессии (на деле — `run-status`, который пишет канал). Свойств живости нет.
Проход проверки значит «в этих границах», а не «во всей системе».
