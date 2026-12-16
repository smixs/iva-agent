# Находки: расписания (вход 16, `eve/schedules`)

R280-B, задача T2341. Вопрос: держит ли iva-core обещания eve, на которые опираются четыре
расписания Ивы (`agent/schedules/*.ts`) — срабатывание, повтор, пропуск, итог в чат.

- Модель: `specs/ScheduleHost.tla`, проверка одной командой: `specs/schedule-host-check.sh`
  (16 конфигов, ~15 с). Скилл сверки: `specs/skills/iva-verify-schedules/SKILL.md`.
- Коммиты: eve — `951deb0c` (`eve/packages/eve/src/…`), Nitro 3.0.260610-beta — вне git
  (`node_modules/nitro/dist/runtime/internal/task.mjs`, тарбол npm `nitro@3.0.260610-beta`),
  iva-core и Ива при разборе — `75548b70` (код тот же, что на `c3835f97` из описи ENGINE.md); сверка после починки — `b314e83a`.
- Пути словами владельца прочитаны скиллом `/statechart`; вид и конфиги — `schedules/chart/`.

## Что обещал eve и что стало

eve запускал расписание задачей Nitro. Задача жила, пока не уладятся `run()` и все
`waitUntil` (`eve/packages/eve/src/internal/nitro/routes/schedule-task.ts:58-62`,
`eve/packages/eve/src/channel/schedule.ts:99-105`), а срабатывание cron при живой задаче
того же имени сливалось в неё: `runTask` отдавал её промис (`task.mjs:16-18`, `:37-43`).

iva-core до T3519 звал `run()` на каждом срабатывании и бросал `waitUntil`. В T3519
(`97485d3e`) хозяин вернул обещание eve: `packages/iva-core/src/server.ts:1852-1888` держит
одну живую задачу расписания до конца `run()` и всех `waitUntil`. Ниже — две закрытые
находки, где Ива опиралась на старое поведение; исторический контрпример сохранён в
`Host = "oldCore"` как отрицательный свидетель.

| # | Находка | Инвариант | Конфиг | Оценка |
|---|---|---|---|---|
| S2 (закрыто в T3519) | Пустой успех тика proactive в :30 закрывал провал по сроку | `FailureClosedByWork` | текущий `specs/ScheduleHost-core-falseclose.cfg`, свидетель `specs/ScheduleHost-oldcore-falseclose.cfg` | 4/10 |
| S1 (закрыто в T3519) | Тик напоминаний, пришедший после паузы процесса, закрывал чужое взятое срабатывание: два хода, возможен дубль текста | `OneChildPerFiring`, `OneTextPerFiring` | текущие `specs/ScheduleHost-core-twochildren.cfg`, `specs/ScheduleHost-core-twotexts.cfg`; свидетели `specs/ScheduleHost-oldcore-twochildren.cfg`, `specs/ScheduleHost-oldcore-twotexts.cfg` | 2/10 |

## S2. Провал proactive по сроку закрывается прогоном, который не работал

**Правило.** Провал прогона закрывает только прогон, который сделал работу.
**Вред.** Провал «killed by SIGTERM» пропадает из незакрытых: его не видят Brief, doctor и
дневной сторож (`agent/lib/open-failures.ts:35-51`, `scripts/lib/job-watchdog.ts:203-208`),
владелец не узнаёт, что proactive завис.

**Контрпример словами кода** (исторический TLC, 11 шагов, `ScheduleHost-oldcore-falseclose.cfg`):

1. 00:00, cron `0,30 * * * *` (`agent/lib/schedule-table.ts:33`): croner зовёт `run()`
   (`server.ts:1180-1186`) → `runScheduledJob` (`agent/schedules/proactive.ts:19-35`);
   `admitUnderLock` пишет бронь A, `inProgressSince = T0` (`agent/lib/schedule-runner.ts:439-451`).
2. Ребёнок A берёт `proactive.lock` (`scripts/proactive/tick.ts:1557`) и застревает за
   `IVA_JOB_STOP_AT`, не дойдя до `finally` (`tick.ts:1619`): замок держит.
3. 00:30: croner снова зовёт `run()`. Nitro слил бы срабатывание в живую задачу A
   (`task.mjs:16-18`), iva-core — нет. Срок брони A — ровно период cron
   (`PROACTIVE_TIMEOUT_MS`, `schedule-table.ts:36`); `now - T0 >= timeoutMs` решают
   миллисекунды задержек таймера и допуска (`agent/lib/job-state.ts:103`) — бронь «expired»,
   `admitUnderLock` пишет бронь B.
4. `killTimer` A: SIGTERM группе (`schedule-runner.ts:568-575`). Обработчика SIGTERM у
   `tick.ts` нет — выход сразу; каталог `proactive.lock` остаётся и протухнет только через
   40 мин (`tick.ts:89`; `agent/lib/fs-atomic.ts:635`, `:655`).
5. `finishRun` A: факт провала «killed by SIGTERM» (`schedule-runner.ts:614-645`);
   итог в статус A не пишется — бронь чужая (`schedule-runner.ts:700-705`).
6. Ребёнок B ждёт замок 1 с (`tick.ts:94`, `:1557-1564`): «another run holds the lock,
   skipped», выход 0.
7. `finishRun` B: ребёнок вышел 0; политика `after-failure` (`proactive.ts:33`) видит, что
   последний факт имени — провал, и пишет успех (`agent/lib/job-facts.ts:258-262`).
8. `openJobFailures` берёт последний по `finishedAt` факт (`job-facts.ts:323-341`) — успех B.
   Провал A закрыт, работы не было.

**Словами владельца** (`/statechart`, вид `schedules/chart/job-view.ts`):

0. Открытого провала нет / Прогонов нет, ждёт cron
1. наступает :00 или :30, хозяин зовёт прогон → Один прогон стартует
2. бронь свободна или истекла, прогон допущен
3. ребёнок берёт замок → Один прогон работает под замком
4. прогон зависает → Один прогон завис и держит замок
5. проходит полчаса
6. наступает :00 или :30, хозяин зовёт прогон → Старый прогон завис и держит замок, новый стартует
7. бронь свободна или истекла, прогон допущен
8. срок вышел, SIGTERM → Старый прогон кончился провалом, новый стартует
9. раннер пишет факт → **Провал открыт**
10. замок занят, ребёнок выходит 0 → новый нашёл замок занятым и вышел 0
11. раннер пишет факт → **Провал закрыт пустым успехом**

В eve шаг 6 другой: «наступает :30, Nitro сливает срабатывание в живой прогон», следующий
прогон приходит в :60, замок к тому времени протух (40 мин), прогон работает, и провал
закрывает настоящий успех. Карта eve — ниже, все правила держатся.

**Оценка 4/10.** Нужен ребёнок proactive, застрявший с замком за 28:30 до SIGTERM — редко,
но код этого ждёт (`tick.ts:1628-1635`, предохранитель `Proactive.tla`), и затем гонка
миллисекунд в :30 — примерно каждый второй такой случай. Дублей и потери данных нет;
прогон в :60 работает. При систематическом зависании провал то виден, то нет.

**Воспроизведение** (настоящие `runScheduledJob`, `recordFact`, `acquireFileLock`; срок сжат
до 3 с; ребёнок повторяет строки замка `tick.ts:1557-1564`):

```sh
# нужен node >= 23 и node_modules Ивы (zod) в корне рабочей копии
node docs/state-machines/findings/schedules/repro-falseclose.ts        # iva-core
node docs/state-machines/findings/schedules/repro-falseclose.ts --eve  # как в eve
```

Ожидаемо на `75548b70`: без флага — `факт: ok=false error=killed by SIGTERM`, затем
`факт: ok=true`, строка «РЕЗУЛЬТАТ: провал A закрыт «успехом» B…»; с `--eve` — один факт
провала и «провал A открыт, как в eve». Оба запуска выходят 0, когда исход совпал с ожиданием.

**Что починило** (T3519, `97485d3e`). `server.ts` снова сливает срабатывание в живую задачу
расписания: промис хранится в `scheduleInFlight`, пока не уладятся `run()` и все `waitUntil`.
Дополнительно `schedule-runner.ts:611-670` не считает выход нулём по строке «another run holds
the lock, skipped» фактом успеха: такой прогон не пишет `ok=true`, не будит агента и не двигает
`lastSuccessAt`. Регрессия — `scripts/reminders/schedule-host-conformance.test.ts`, сценарий
`FailureClosedByWork`.

## S1. Тик напоминаний после паузы процесса закрывает чужое взятое срабатывание

**Правило.** У одного срабатывания один ход, и его текст уходит в чат один раз.
**Вред.** Два хода модели на одно напоминание (двойная цена, двойные действия хода-задачи);
если ход повтора доставит первым, владелец получит напоминание дважды.

**Контрпример словами кода** (исторический TLC, 11 шагов, `ScheduleHost-oldcore-twotexts.cfg`):

1. Секунда t0 (`REMINDER_TICK_CRON`, `schedule-table.ts:28`): `run()` кладёт
   `runReminderTick({ dispatchOnly: true })` в `waitUntil` (`agent/schedules/reminders.ts:22`).
   Тик A: `nowMs = t0` (`agent/lib/reminder-tick.ts:124`), `fireDue` берёт строку под замком
   таблицы, `firedAt = t0` (`agent/lib/reminder-store.ts:1019-1047`).
2. Процесс стоит дольше `RUN_STALE_MS` = 30 мин (`agent/lib/run-status.ts:446`) между
   взятием (`reminder-tick.ts:383`) и запуском хода (`:426-428`): сон машины, SIGSTOP,
   заморозка ВМ.
3. После паузы croner зовёт тик B (`server.ts:1180`). В eve тик B не начался бы, пока тик A не
   вернулся (`schedule-task.ts:60-62`, `task.mjs:16-18`).
4. Тик B: `closeAbandoned(nowB)` (`reminder-tick.ts:406-408` → `reminder-store.ts:1203-1222`).
   Строка открыта, в `memory.firing` её нет — A ещё не вызвал `fireRow` (метка ставится в
   `reminder-tick.ts:224`), `reminderPhase` за окном (`reminder-store.ts:1290`) →
   `error = REMINDER_ABANDONED`.
5. Тик A продолжает: `list` (`reminder-tick.ts:409`) видит строку «ждёт тихого повтора»;
   фильтр `pendingAbandonedRetries` (`:359-365`) идёт раньше меток этого тика, поэтому
   `:426-428` запускает и `fireRow` (обычный ход `scripts/reminders/fire.ts`), и
   `retryAbandoned` (ход повтора `fire.ts <id> abandoned`). Тот же итог, если повтор
   запускает тик B, а обычный ход — тик A.
6. Обычный ход шлёт текст без проверки строки (`fire.ts:587`); ход повтора перечитывает
   строку только перед отправкой (`fire.ts:718-737`). Если повтор успел первым, в чат уходят
   два текста.

**Что починило** (T3519, `97485d3e`). Тик помечает взятое срабатывание в `memory.firing` сразу
за `fireDue`, до первого ожидания после взятия (`agent/lib/reminder-tick.ts:523-526`), поэтому
даже проснувшийся после паузы процесс не даёт следующему тику принять строку за брошенную.
Хозяин расписаний дополнительно не запускает секундные тики поверх друг друга. Регрессия —
`scripts/reminders/schedule-host-conformance.test.ts`, сценарий `OneTextPerFiring`.

**Словами владельца** (`/statechart`, исторический путь до T3519, вид `schedules/chart/tick-view.ts`; модель iva-core
больше 500 состояний, карта — только пути к нарушениям):

```mermaid
---
title: "Напоминание от срока до текста в чате"
---
stateDiagram-v2
  state "Legend" as legend {
    lg0: Текста ещё нет
    lg1: Текст в чате
    lg2: Текст ушёл дважды
    lg3: Breaks OneChildPerFiring or OneTextPerFiring or OneTickInFlight
    lg4: Path to the OneChildPerFiring or OneTextPerFiring or OneTickInFlight bug
  }
  class lg0 blue
  class lg1 teal
  class lg2 pink
  class lg3 breaks
  class lg4 bugPath
  state "Напоминание ждёт срока" as s0 {
    s1: тиков в работе 0, ходов нет, текстов в чате 0
    s2: тиков в работе 1, ходов нет, текстов в чате 0
    s3: тиков в работе 2, ходов нет, текстов в чате 0
  }
  state "Сработало, ход в окне жизни" as s4 {
    s5: тиков в работе 1, ходов нет, текстов в чате 0
  }
  state "Сработало, окно жизни 30 мин прошло" as s6 {
    s7: тиков в работе 1, ходов нет, текстов в чате 0
    s8: тиков в работе 2, ходов нет, текстов в чате 0
  }
  state "Закрыто как брошенное, ждёт тихого повтора" as s9 {
    s10: тиков в работе 2, ходов нет, текстов в чате 0
    s11: тиков в работе 1, обычный ход и ход повтора, текстов в чате 0
    s12: тиков в работе 1, обычный ход и ход повтора, текстов в чате 1
    s13: тиков в работе 1, обычный ход и ход повтора, текстов в чате 2
  }
  [*] --> s1
  s1 --> s2: наступает секунда, хозяин зовёт тик
  s2 --> s3: наступает секунда, хозяин зовёт тик
  s2 --> s5: тик берёт строку
  s5 --> s7: процесс стоит дольше 30 мин
  s7 --> s8: наступает секунда, хозяин зовёт тик
  s8 --> s8: тик ищет брошенные or тик смотрит сроки
  s8 --> s10: тик закрывает срабатывание как брошенное
  s10 --> s10: тик читает таблицу
  s10 --> s11: тик запускает ходы
  s11 --> s12: ход шлёт текст в чат
  s12 --> s13: ход шлёт текст в чат
  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834
  class s1 blue
  class s1 bugPath
  class s2 blue
  class s2 bugPath
  class s3 blue
  class s3 breaks
  class s3 bugPath
  class s5 blue
  class s5 bugPath
  class s7 blue
  class s7 bugPath
  class s8 blue
  class s8 bugPath
  class s10 blue
  class s10 bugPath
  class s11 blue
  class s11 breaks
  class s11 bugPath
  class s12 teal
  class s12 bugPath
  class s13 pink
  class s13 breaks
  class s13 bugPath
```

**Оценка 2/10.** Нужна остановка процесса не меньше 30 мин ровно в окне в несколько
миллисекунд между взятием строки и запуском хода, и после неё новый тик должен успеть к замку
таблицы раньше старого. Для команд (`schedule-commands.json`) хозяин ничего не меняет: тик
команд и в eve шёл мимо `waitUntil` (`reminders.ts:27`).

**Воспроизведение** (настоящие `runReminderTick` и `reminder-store.ts`; ход `fire.ts` не
исполняется — его запуск записывается; пауза тика A сразу после взятия строки — обёртка
`pause-store.ts` над `sweepFired`):

```sh
node docs/state-machines/findings/schedules/repro-closelive.ts        # iva-core
node docs/state-machines/findings/schedules/repro-closelive.ts --eve  # как в eve
```

Ожидаемо на `75548b70`: без флага — `запуски fire.ts: ["reminder-mama-retry","reminder-mama"]`
и «РЕЗУЛЬТАТ: на одно срабатывание запущены обычный ход и ход повтора»; с `--eve` —
`["reminder-mama"]` и «один ход, как в eve».

**Что починит.** То же слияние по имени в `server.ts`, что и для S2. Ивой: метить
`memory.firing` в том же переходе, что и взятие (до первого `await` после `fireDue`).

## Карта eve: тик proactive (все правила держатся)

`/statechart`, `ScheduleHost` с `Host = "eve"`, `Lane = "job"` (вид `schedules/chart/job-view.ts`,
конфиг `schedules/chart/job-eve.cfg`):

```mermaid
---
title: "Тик proactive в :00 и :30, прогоны и провал"
---
stateDiagram-v2
  state "Legend" as legend {
    lg0: Открытого провала нет
    lg1: Провал открыт
  }
  class lg0 teal
  class lg1 orange
  state "Открытого провала нет" as s0 {
    s1: Прогонов нет, ждёт cron
    s2: Один прогон стартует
    s3: Один прогон работает под замком
    s4: Один прогон кончился провалом
    s5: Один прогон кончился успехом
    s6: Один прогон завис и держит замок
    s7: Один прогон завис, срабатывание :30 слито в него
  }
  state "Провал открыт" as s8 {
    s9: Один прогон кончился провалом
    s10: Прогонов нет, ждёт cron
    s11: Один прогон стартует
    s12: Один прогон работает под замком
    s13: Один прогон кончился успехом
    s14: Один прогон завис и держит замок
    s15: Один прогон завис, срабатывание :30 слито в него
  }
  [*] --> s1
  s1 --> s2: наступает :00 или :30, хозяин зовёт прогон
  s2 --> s3: ребёнок берёт замок
  s3 --> s4: прогон кончается до срока
  s3 --> s5: прогон кончается до срока
  s3 --> s6: прогон зависает
  s4 --> s9: раннер пишет факт
  s9 --> s10: раннер снимает бронь
  s5 --> s1: раннер снимает бронь
  s6 --> s7: наступает :30, Nitro сливает срабатывание в живой прогон
  s7 --> s4: срок вышел, SIGTERM
  s10 --> s11: наступает :00 или :30, хозяин зовёт прогон
  s11 --> s12: ребёнок берёт замок
  s12 --> s9: прогон кончается до срока
  s12 --> s13: прогон кончается до срока
  s12 --> s14: прогон зависает
  s13 --> s5: раннер пишет факт
  s14 --> s15: наступает :30, Nitro сливает срабатывание в живой прогон
  s15 --> s9: срок вышел, SIGTERM
  class s1 teal
  class s2 teal
  class s3 teal
  class s4 teal
  class s5 teal
  class s6 teal
  class s7 teal
  class s9 orange
  class s10 orange
  class s11 orange
  class s12 orange
  class s13 orange
  class s14 orange
  class s15 orange
```

Карта не рисует шаги внутри одной подписи («бронь свободна, прогон допущен», «проходит
полчаса» у живого прогона) и прячет только шаг конца ограниченной модели (`Done`).

## Охват обещаний описи (ENGINE.md, вход 16)

| Обещание eve | Где | Итог |
|---|---|---|
| Задача ждёт все `waitUntil` | `schedule-task.ts:58-62`, `channel/schedule.ts:99-105` | Модель: `Host = "eve"`; сломанный вариант `nowait` валит `FailureClosedByWork`, `OneTickInFlight`, `OneTextPerFiring`. В iva-core нет (`server.ts:1182-1185`) — `CHANGE` |
| Срабатывание при живой задаче того же имени сливается в неё | `task.mjs:16-18`, `:37-43` | Модель: `OneRunInFlight`, `OneTickInFlight`; сломанный вариант `nocoalesce`. В iva-core нет — `CHANGE`, следствия S1, S2 |
| Каждое расписание держит свой замок без Nitro (P3 описи) | | proactive — бронь и `proactive.lock`: `OneWorker` держится, S2; напоминания — замок таблицы и `memory.firing`: `ClaimOnce` держится, S1; `memory-night` и `jobs-watchdog` — вне модели, причина ниже |
| `memory-night`, `jobs-watchdog`: бронь, гвард 2 ч, `flock .memory.lock` | `agent/lib/schedule-paths.ts:35-48`, `jobs-watchdog.ts:10-25` | Вне модели: период сутки, срок брони 1 ч — к следующему срабатыванию прогон давно убит, хозяин ничего не меняет. Догон `schedule-migration` идёт мимо хозяина в обоих. Бронь — `JobRun.tla` |
| Обслуживание раз в минуту в тике напоминаний: `dispatchModelAuth`, тик команд, `runHelperTick` | `reminders.ts:23-34` | Вне модели: и в eve шло мимо `waitUntil` (`void`), хозяин не меняет. `ModelAuthAlert.tla`, `ScheduleTool.tla` (команды), `HelperRun.tla` |
| Ошибка `run()` в журнал, процесс жив | `task.mjs:56-58` | Вне модели, недостижимо: все четыре `run()` синхронны, синхронный бросок ловит `server.ts:1187-1189`, отказ `waitUntil` — `:1184`. Асинхронный `run()` дал бы `unhandledRejection` (`void sched.run`, `:1182`) — перепроверить, если такой появится |
| cron, часовой пояс процесса, поле секунд | `task.mjs:52`, `server.ts:1180` | Держит: оба — `new Cron(expr, fn)` из croner без опций; состояния нет |
| Пропущенное срабатывание не догоняется | croner | Держит в обоих; догон Ивы (`schedule-migration`) от хозяина не зависит |
| Проба обновления `IVA_HEALTH_PROBE` | `server.ts:1178`; в eve гасился только догон (`agent/instrumentation.ts:64` на `951deb0c`) | Вне модели: переключатель при старте. Изменение безопасное — проба больше не тикает расписаниями по выбрасываемым данным |
| Остановка | `server.ts:1196` | Вне модели: `close()` гасит croner и не ждёт прогонов; смерть процесса и бронь — `JobRun.tla` |

Модели, на которые опирается проверка и которые она не дублирует: `JobRun.tla` (бронь; её
свидетель `Grace` — механизм S2), `Proactive.tla` (замок proactive; прогоны там стартуют когда
угодно, поэтому `OneWorker` здесь держится), `ReminderLifecycle.tla` (жизнь строки; держит
один тик за раз — допущение, которое было обещанием Nitro и которое S1 показывает
нарушенным в iva-core), `ScheduleTool.tla` (`move`, `run_now`, строки команд),
`ReminderSilence.tla` (молчание хода внутри напоминания — от хозяина не зависит).

**Поправка к описи.** `ENGINE.md` (вход 16) называет «сериализацию тика напоминаний
(`agent/schedules/reminders.ts:25`)». Строка 25 — про обслуживание раз в минуту; у тика
доставки (`reminders.ts:22`) сериализации нет, он держится только на замке таблицы и
`memory.firing` (S1).
