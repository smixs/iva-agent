---
name: iva-verify-schedules
description: Проверка TLA+ хозяина расписаний Ивы (specs/ScheduleHost.tla) — кто и когда зовёт run() у agent/schedules/*.ts, пропуск срабатывания при живом прогоне, бронь и замок proactive, тик напоминаний и итог в чат. Use when a change touches packages/iva-core/src/server.ts (запуск расписаний, croner, waitUntil), agent/schedules/*, agent/lib/schedule-runner.ts, job-state.ts, job-facts.ts, reminder-tick.ts, reminder-store.ts (fireDue, closeAbandoned), scripts/proactive/tick.ts (замок) или scripts/reminders/fire.ts, и when someone asks whether iva-core keeps eve's schedule promises.
---

# Проверка: хозяин расписаний Ивы

## Что проверено

Ива держит четыре расписания (`agent/schedules/*.ts`). В eve их звал Nitro: срабатывание
при живой задаче того же имени сливалось в неё, а задача жила до конца всех `waitUntil`.
iva-core зовёт `run()` на каждом срабатывании и бросает `waitUntil`. Модель
`specs/ScheduleHost.tla` проверяет оба хозяина (`Host = "eve"` и `"core"`) на двух дорожках:
`Lane = "job"` — тик proactive (бронь `runScheduledJob`, замок `proactive.lock`, факт и
after-failure), `Lane = "tick"` — секундный тик напоминаний (взятие строки, закрытие
брошенного, тихий повтор, текст в чат).

| Инвариант | Правило одной фразой | Вред, если сломано |
|---|---|---|
| `OneWorker` | Работу proactive под замком делает один ребёнок | Два прогона пишут `data/proactive.json` и шлют Brief/Watch дважды |
| `ClaimOnce` | Разовую строку напоминания берут один раз | Напоминание срабатывает дважды |
| `OneRunInFlight` | У расписания один прогон в полёте (обещание eve) | Пропуск срабатывания держится только на замках Ивы |
| `OneTickInFlight` | Один тик напоминаний в полёте (обещание eve) | То же для тика напоминаний |
| `FailureClosedByWork` | Провал закрывает только прогон, сделавший работу | Провал proactive пропадает из Brief, doctor и сторожа |
| `OneChildPerFiring` | У срабатывания один ход | Два хода модели на одно напоминание |
| `OneTextPerFiring` | Текст срабатывания уходит в чат один раз | Владелец получает напоминание дважды |

На коммите сверки iva-core держит `OneWorker` и `ClaimOnce`; `OneRunInFlight` и
`OneTickInFlight` нарушены намеренно (изменение движка, вход 16 описи
`docs/state-machines/ENGINE.md`); `FailureClosedByWork` (S2), `OneChildPerFiring` и
`OneTextPerFiring` (S1) — находки, `docs/state-machines/findings/schedules.md`.
Модель eve держит все семь.

## Команда

```sh
specs/schedule-host-check.sh
```

16 конфигов, около 15 с на одном ядре. `tlc` берётся из `PATH` (на машинах фабрики это шим
очереди проверок — запуск ждёт очереди); `TLC=$HOME/.local/bin/tlc specs/schedule-host-check.sh`
гоняет TLC сразу. Тяжёлых конфигов нет; ovh1 для прогонов не использовать. Java ищется в
`PATH`, затем в `/opt/homebrew/opt/openjdk*/bin`.

Итог зелёный, когда последняя строка `schedule-host-check: 16 ok, 0 failed`. Строки:
`OK … no error` — инвариант держится; `CHANGE …` — ожидаемое нарушение обещания eve;
`FINDING …` — ожидаемая находка на текущем коде; `OK … violated on the broken variant` —
сломанный вариант падает, значит инвариант умеет падать; `FAIL …` — ожидание не совпало
(скрипт печатает лог TLC и выходит не нулём); `DRIFT since <коммит>` — файлы охвата
изменились после коммита сверки.

## Охват и коммит сверки

**Коммит сверки: `75548b70`** (код охвата тот же, что на `c3835f97`). eve — `951deb0c`,
Nitro 3.0.260610-beta вне git (`node_modules/nitro/dist/runtime/internal/task.mjs`).

| Действие модели | Файл и функция |
|---|---|
| `Fire`, `TickStart` | `packages/iva-core/src/server.ts:1176-1193` (запуск croner, `void sched.run`, `waitUntil`); `packages/iva-core/src/schedules.ts`, `definitions.ts:94-99` (`defineSchedule`); eve — `schedule-task.ts:58-62`, `channel/schedule.ts:99-105`, `task.mjs:16-18` |
| `Admit`, `Skip` | `agent/lib/schedule-runner.ts` `admitUnderLock` (:379-452); `agent/lib/job-state.ts` `jobState` (:103) |
| `Lock`, `Finish`, `Hang` | `scripts/proactive/tick.ts` замок `:1557-1564`, `LOCK_STALE_MS` `:89`, `LOCK_WAIT_MS` `:94`, `finally` `:1619`; `agent/lib/fs-atomic.ts` `inspectOccupiedLock` (:635, :655) |
| `Kill` | `schedule-runner.ts` `watchChild` killTimer (:568-583) |
| `Fact`, `Complete` | `schedule-runner.ts` `recordJobFact` (:614-645), `completeUnderLock` (:674-720); `agent/lib/job-facts.ts` `recordFact` (:250-264), `latestFact` (:323-341) |
| `Advance` | `agent/lib/schedule-table.ts` `PROACTIVE_TICK_CRON` (:33), `PROACTIVE_TIMEOUT_MS` (:36), `REMINDER_TICK_CRON` (:28); `agent/schedules/proactive.ts:17-36`, `reminders.ts:16-35` |
| `Due`, `Claim` | `agent/lib/reminder-tick.ts` `runReminderTick` (:383); `agent/lib/reminder-store.ts` `fireDue` (:1003-1050) |
| `Close`, `Expire` | `reminder-tick.ts:406-408`; `reminder-store.ts` `closeAbandoned` (:1203-1222), `reminderPhase` (:1274-1292); `agent/lib/run-status.ts` `RUN_STALE_MS` (:446) |
| `List`, `Dispatch` | `reminder-tick.ts:409`, `pendingAbandonedRetries` (:359-365), `fireRow` (:217-231), `retryAbandoned` (:296-354), `:426-428` |
| `KidSend`, `KidRecord` | `scripts/reminders/fire.ts` `fireRow` (:587-588), `retryAbandoned` (:718-747); `reminder-store.ts` `recordDelivery` (:1105-1128) |

`jobs-watchdog` и `memory-night` в модель не входят: период сутки, срок брони 1 ч, хозяин на
них не влияет (их бронь — `JobRun.tla`). Вне модели также: смерть процесса и отказ записи
(`JobRun.tla`), кража протухшего замка (`Proactive.tla`, `FileLock.tla`), строка cron, уборка,
потеря ответа Telegram (`ReminderLifecycle.tla`), `move`/`run_now` и строки команд
(`ScheduleTool.tla`), молчание хода (`ReminderSilence.tla`), асинхронный `run()` (сейчас все
четыре синхронны).

Границы: дорожка job — 3 границы получаса, до 3 прогонов; дорожка tick — одна разовая строка,
до 3 тиков, до 4 ходов. Допущения: таймер cron границы срабатывает раньше `killTimer` прогона
с прошлой границы (у второго срок позже на допуск и спавн); окно жизни напоминания проходит
в любой момент (`Expire`) — в жизни внутри одного тика только при остановке процесса;
«последний факт» — по порядку записи (в коде — по `finishedAt`).

## Затронул ли тебя этот код

```sh
git diff --name-only 75548b70 HEAD -- packages/iva-core/src/server.ts packages/iva-core/src/schedules.ts \
  packages/iva-core/src/definitions.ts agent/schedules agent/lib/schedule-runner.ts agent/lib/job-state.ts \
  agent/lib/job-facts.ts agent/lib/schedule-table.ts agent/lib/fs-atomic.ts agent/lib/reminder-tick.ts \
  agent/lib/reminder-store.ts agent/lib/run-status.ts scripts/proactive/tick.ts scripts/reminders/fire.ts
```

Если файл в списке — открой его строки из таблицы охвата и сверь с действием модели: тот же
шаг, тот же порог, тот же неделимый переход. Скрипт проверки печатает тот же список как DRIFT.

## Читать результат

Каждый результат читай скиллом `/statechart`: нарушение — как кратчайший путь словами
владельца, зелёный прогон — как карту переходов. Вид для него лежит в
`docs/state-machines/findings/schedules/chart/` (`job-view.mjs`, `tick-view.mjs`, обёртка
`ScheduleHostChart.tla` с шагом конца модели и конфиги); модель берётся из `specs/`.

## Настоящая ошибка или ошибка модели

1. Новый `FAIL` на зелёном конфиге (`ScheduleHost`, `ScheduleHost-tick`, `ScheduleHost-eve*`).
   Пройди путь по шагам в коде: у каждого шага — строка из таблицы охвата. Если каждый шаг
   есть в коде в том же порядке — это ошибка кода; отчитайся контрпримером словами кода, модель
   не ослабляй. Если какой-то шаг код сделать не может (порог другой, переход в коде неделим) —
   это ошибка модели: поправь действие и запиши ссылку.
2. `FINDING` стал `FAIL` с «got none»: находку починили. Прогони воспроизведения
   (`node docs/state-machines/findings/schedules/repro-falseclose.mjs`,
   `repro-closelive.mjs`; без флага они ждут находку и выходят 1, когда её нет), переведи
   конфиг находки в зелёные (ожидание `none`, вид `green` в скрипте) и отметь починку в
   `docs/state-machines/findings/schedules.md`.
3. `CHANGE` стал `FAIL` с «got none»: iva-core вернул слияние срабатываний. Сверь `Fire` и
   `TickStart` с кодом: новый хозяин — это третий вариант `Host`, а не правка `eve`.
4. Сломанный вариант стал зелёным: действие, которое он ломает, больше не связано с
   инвариантом — модель разошлась с кодом.

## Обновить модель после намеренного изменения

Меняй действие так, чтобы оно делало то же, что новый код, с новой ссылкой `файл:строка` в
шапке `ScheduleHost.tla` и в таблице охвата выше. Новое поведение, которое можно сломать, —
новый сломанный вариант (`Fault`) и строка `check` в `specs/schedule-host-check.sh`. Прогони
скрипт. Коммит сверки (здесь и `SYNC` в скрипте) передвигай только после того, как прочитал
каждую строку охвата на новом коммите и убедился, что модель описывает её.
