# Находки: жизнь сессии и хода, договор потока событий (R280-B SESSION-TURN, T2337)

Модель — `specs/SessionTurn.tla`, проверка — `sh specs/session-turn-check.sh`, скилл —
`specs/skills/iva-verify-session-turn/SKILL.md`. Код iva-core — `c3835f97` (на `75548b70`
`packages/iva-core/src` тот же), eve — `951deb0c`. Строки eve даны от
`eve/packages/eve/src/`: `git show 951deb0c:eve/packages/eve/src/<путь> | sed -n '<строка>p'`.

Каждая находка — обещание eve, которое модель на коде iva-core нарушает, а на поведении eve
(`SessionTurn-eve.cfg`) держит. Контрпример — кратчайший путь TLC (один поток), прочитанный
скиллом `/statechart` и пересказанный словами кода. Каждую находку воспроизводит тест на
настоящем iva-core: `node --test docs/state-machines/findings/session-turn.repro.test.ts`
(тест проходит, пока находка в коде; нужен `node_modules`, где `eve` — `packages/iva-core`).

Оценка — 1–10: насколько вероятно и насколько больно Иве сейчас.

## Сводка

| #   | Обещание eve                                          | Инвариант                                                                 | Оценка | Конфиг                                                              |
| --- | ----------------------------------------------------- | ------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------- |
| F1  | провал хода начинается с `step.failed`                | `StepFailedFirst`                                                         | 5      | `SessionTurn-find-F1-step-failed.cfg`                               |
| F2  | восстановимый провал кончается `session.waiting`      | `RecoverableFailureWaits`                                                 | 6      | исправлена в T2387: H8, `SessionTurn-mut-recoverable-fails.cfg`     |
| F3  | после `session.failed` в сессии ходов нет             | `FailedSessionIsFinal`                                                    | 5      | `SessionTurn-find-F3-failed-final.cfg`                              |
| F4  | ход на пределе кончается итогом без инструментов      | `NoDanglingToolCalls`                                                     | 7      | вернули в T2385: `SessionTurn.cfg`, мутант `-mut-no-limit-summary`  |
| F5  | предел назван: `turn.completed.reason = "step-limit"` | `LimitNamed`                                                              | 5      | вернули в T2385: `SessionTurn.cfg`, мутант `-mut-no-limit-reason`   |
| F6  | `session.started` первым и один раз                   | `SessionStartedFirst`                                                     | 1      | `SessionTurn-find-F6-session-started.cfg`                           |
| F7  | за `turn.started` идёт `message.received`             | `MessageReceivedAfterStart`                                               | 1      | `SessionTurn-find-F7-message-received.cfg`                          |
| F8  | `turnId = turn_<sequence>`                            | `TurnIdIsSequence`                                                        | 2      | `SessionTurn-find-F8-turn-id.cfg`                                   |
| F9  | поток `send()` несёт только свой ход                  | `StreamOnlyItsTurn`                                                       | 3      | `SessionTurn-find-F9-stream-replay.cfg`                             |
| F10 | ответ на отмену — `accepted` или `no_active_turn`     | `CancelAnswerUnderstood`                                                  | 5      | `SessionTurn-find-F10-cancel-answer.cfg`                            |
| F11 | каждый начатый ход кончается границей `session.*`     | `BoundaryEndsEveryTurn`, `NoHangAfterBoundary`, `StreamEndsAtOwnBoundary` | 4      | исправлена: `SessionTurn.cfg` (`StartThrows = TRUE`), мутанты `-mut-start-throws*.cfg` |
| F12 | после сброса запись сессии не возвращается            | `NoFileAfterReset`                                                        | 2      | вернули в T2439; мутант `SessionTurn-mut-save-after-reset.cfg`      |

F1–F10 и F12 уже названы в `docs/state-machines/ENGINE.md` (вход 1, 2, 5, P2); модель их
подтвердила и дала путь. F11 — новая: опись её не знала.

## F1. Нет `step.failed`: Ива теряет код провала

**Обещание eve.** Провал шага — `step.failed` → `turn.failed` → граница
(`harness/emission.ts:140-160`); `step.failed` несёт `code` и `details`.

**Код iva-core.** Бросок цикла шагов ловит `catch` хода и шлёт сразу `turn.failed` с
`message`/`error` (`packages/iva-core/src/server.ts:633-655`); `step.failed` не шлёт никто.

**Контрпример.** `send()` → `beginTurn` пишет `turn.started` (`sessions.ts:196-208`,
`server.ts:505-510`) → резолверы готовы → шаг пишет `step.started` (`tool-loop.ts:318-322`) →
вызов модели бросает после трёх попыток (`tool-loop.ts:416-433`) → `catch` пишет
`turn.failed`, `session.failed`. Перед `turn.failed` нет `step.failed`.

**Что в Иве.** `reminder-turn.ts:274-275` и `agent/lib/helper-snapshot.ts:44` берут `failureInfo` из
`step.failed`; без него нет `code`. `stepLimitNotice` и `isEmptyModelResponse` смотрят на
`failureInfo.code` (`agent/lib/helper-tick.ts:48-49`, `scripts/proactive/tick.ts:917-922`,
`:947`, `scripts/reminders/fire.ts:446`): «упёрся в предел» и «модель вернула пустоту» больше
не распознаются, владелец видит общий текст ошибки.

**Оценка 5.** Каждый провал модели; вред — неточное объяснение, не потеря.

**Воспроизвести.** `ONLY=SessionTurn-find-F1-step-failed sh specs/session-turn-check.sh`;
тест «F1 F3».

## F2. Восстановимый провал объявлен смертью сессии — исправлена в T2387

**Исправлено (T2387, R286 D7).** `catch` хода (`server.ts:656-683`) после `turn.failed`
спрашивает классификатор `classifyModelCallError` (`tool-loop.ts:142-181`): `terminal` —
`session.failed`, иначе `session.waiting`. В модели это поведение кода, инвариант
`RecoverableFailureWaits` держит `SessionTurn.cfg` (H8); мутант
`SessionTurn-mut-recoverable-fails.cfg` возвращает прежний код и его нарушает. На живом
iva-core держат тесты `scripts/iva-core-stream-boundary.test.ts` P2 и P5; причину сбоя
читатель напоминаний берёт из `turn.failed` (`scripts/lib/reminder-turn.ts:276-283`, `:635-642`).
Ниже — находка, как она была на `c3835f97`.

**Обещание eve.** Восстановимый провал — `turn.failed` → `session.waiting`
(`harness/emission.ts:180-198`); терминальный — `session.failed` (`:162-178`).

**Код iva-core.** Любой бросок — `turn.failed` + `session.failed` (`server.ts:633-655`);
различения нет.

**Контрпример.** Тот же путь, что F1: вызов модели упал временной ошибкой (429, перегрузка)
три раза подряд — граница `session.failed`, хотя eve дал бы `session.waiting`.

**Что в Иве.** Канал Telegram на `session.failed` выбрасывает исходы помощников всей
сессии (`discardHelperOutcomes`), закрывает статус как провал и снимает статус очереди чата
(`agent/channels/telegram.ts:932-967`). Временный сбой провайдера стирает исходы помощников,
которые владелец ещё не прочитал.

**Оценка 6.** Временные сбои провайдеров бывают каждый день; потеря исходов помощников —
потеря работы.

**Воспроизвести (до T2387).** `ONLY=SessionTurn-mut-recoverable-fails sh specs/session-turn-check.sh`
(прежний код как мутант).

## F3. Сессия живёт после `session.failed`

**Обещание eve.** `session.failed` — сессия мертва, продолжения на том же токене нет
(`harness/emission.ts:162-170`, комментарий к `emitFailedStep`).

**Код iva-core.** После `session.failed` запись остаётся `idle` (`sessions.ts:210-220`),
токен продолжения на месте (`sessions.ts:131-141`); следующий `send()` той же сессии ставит
ход (`server.ts:864-869`, `:890-898`).

**Контрпример.** `send()` хода 1 → ход 1 в цепочке; `send()` хода 2 встаёт в цепочку
`sessionQueues` (`server.ts:664-679`) → шаг хода 1 падает → `turn.failed`, `session.failed`
→ цепочка запускает ход 2 → `turn.started` той же сессии после `session.failed`.

**Что в Иве.** Потребители считают сессию законченной (F2: исходы помощников выброшены,
статус очереди снят), а ход 2 идёт в ней же с той же историей. Обратное тоже: сессия, которую
eve бы закрыл (неверный ключ), продолжает принимать ходы и падать.

**Оценка 5.** Связана с F2; отдельно её закроет только явное решение, мертва ли сессия.

**Воспроизвести.** `ONLY=SessionTurn-find-F3-failed-final sh specs/session-turn-check.sh`;
тест «F1 F3» (терминальный провал; второй `send()` после `session.failed` даёт `turn.started`).

## F4. Ход на пределе шагов кончается без итога

**Исправлено в T2385** (`50227d34`): последний шаг идёт без инструментов с указанием назвать предел
(`tool-loop.ts:327-332`). `NoDanglingToolCalls` держит `SessionTurn.cfg`, старый код — мутант
`SessionTurn-mut-no-limit-summary.cfg`; тест — `scripts/iva-core-step-limit.test.ts`. Ниже —
находка на коде до правки.

**Обещание eve.** Последний шаг идёт без инструментов, модель получает указание написать
итог и назвать предел (патч Ивы `harness/tool-loop.ts:1361-1363`, `:1371`, `:1387`,
`:1429`); определение Ceiling в `CONTEXT.md`.

**Код iva-core.** Цикл просто кончается на `maxSteps` (`tool-loop.ts:230`), инструменты
даются на каждом шаге (`tool-loop.ts:324-325`), ход кончается `turn.completed`
(`server.ts:597-612`).

**Контрпример** (`MaxSteps = 2`). `send()` → `turn.started` → шаг 0: `step.started`,
`step.completed tool-calls` → шаг 1: `step.started`, `step.completed tool-calls` → цикл вышел
по `stepIndex < maxSteps` → `turn.completed`, `session.waiting`. Последний шаг — вызов
инструмента, `message.completed` с итогом нет.

**Что в Иве.** Чатовый ход без атрибута `iva_max_steps` кончается на 60-м шаге
(`server.ts:552-556`); канал принимает последний текст с `finishReason: "tool-calls"` за
промежуточный (`agent/channels/telegram.ts:832-860`) — владелец не получает ни ответа, ни
слов о пределе.

**Оценка 7.** Длинные задачи владельца упираются в предел регулярно; ответ пропадает молча.

**Воспроизвести** (до T2385). `ONLY=SessionTurn-mut-no-limit-summary sh specs/session-turn-check.sh`.

## F5. Предел не назван

**Исправлено в T2385** (`50227d34`): ход, израсходовавший все шаги, шлёт `turn.completed` с
`reason: "step-limit"` (`tool-loop.ts:547`, `server.ts:655`). `LimitNamed` держит
`SessionTurn.cfg`, старый код — мутант `SessionTurn-mut-no-limit-reason.cfg`. Ниже — находка
на коде до правки.

**Обещание eve.** Ход, упёршийся в предел, — `turn.completed` с `reason: "step-limit"`
(`harness/emission.ts:214-226`).

**Код iva-core.** `turn.completed` несёт `finishReason` и `steps`, `reason` нет
(`server.ts:597-607`).

**Контрпример** (`MaxSteps = 2`). Шаг 0 — `tool-calls`, шаг 1 — `stop` с текстом:
`step.completed stop`, `message.completed`, `turn.completed` без `reason`, `session.waiting`.
eve на последнем шаге дал бы `reason: "step-limit"`.

**Что в Иве.** `helper-snapshot.ts:83-86` ставит исход `ceiling` только по
`reason === "step-limit"`: упёршийся помощник выглядит законченным или пустым, владелец не
узнаёт, что работа оборвана пределом.

**Оценка 5.** Помощники с пределом шагов — штатный путь.

**Воспроизвести** (до T2385). `ONLY=SessionTurn-mut-no-limit-reason sh specs/session-turn-check.sh`.

## F6. Нет `session.started`

**Обещание eve.** `session.started` один раз за сессию, до первого `turn.started`
(`harness/emission.ts:85-87`).

**Код iva-core.** Первое событие сессии — `turn.started` (`server.ts:505-510`).

**Контрпример.** `send()` → `turn.started` первым событием журнала.

**Что в Иве.** Читает только Trace (`agent/hooks/trace.ts`, хук `*`); выбор модели на
`session.started` Ива и так запрещает (`agent/agent.ts:87-90`).

**Оценка 1.** **Воспроизвести.** `ONLY=SessionTurn-find-F6-session-started sh specs/session-turn-check.sh`;
тест «F6 F7 F8».

## F7. Нет `message.received`

**Обещание eve.** За `turn.started` идёт `message.received` (`harness/emission.ts:89-99`).

**Код iva-core.** Не шлётся; за `turn.started` следует `step.started` (`tool-loop.ts:318-322`).

**Контрпример.** `send()` → `turn.started` → резолверы → `step.started`.

**Что в Иве.** Замер реплея durable-сессии в Trace (`agent/hooks/trace.ts:183-207`) мёртв;
без durable-реплея он и не нужен.

**Оценка 1.** **Воспроизвести.** `ONLY=SessionTurn-find-F7-message-received sh specs/session-turn-check.sh`;
тест «F6 F7 F8».

## F8. `turn_0` идёт с `sequence: 1`

**Обещание eve.** `turnId = turn_<sequence>` (`harness/emission.ts:83`, `:89`).

**Код iva-core.** `turnId = turn_${rec.turnSeq++}` (`sessions.ts:203`), а `sequence` берётся
после `++` (`server.ts:473`).

**Контрпример.** Первый `send()` → `turn.started { turnId: "turn_0", sequence: 1 }`.

**Что в Иве.** Сейчас никто не сравнивает; `agent/hooks/trace.ts:197` ждёт `sequence === 0`
у первого хода, но эта ветка и так мертва (F7).

**Оценка 2.** **Воспроизвести.** `ONLY=SessionTurn-find-F8-turn-id sh specs/session-turn-check.sh`;
тест «F6 F7 F8».

## F9. Поток второго хода повторяет первый

**Обещание eve.** Клиент читает поток с запомненного индекса до первой границы
(`client/session.ts:188-221`): поток `send()` несёт только свой ход.

**Код iva-core.** `GET /stream` всегда отдаёт весь журнал сессии с начала
(`server.ts:1065-1067`); у клиента индекса нет, он читает до конца потока
(`packages/iva-core/src/client.ts:225-257`).

**Контрпример.** `send()` хода 1 → отмена → `turn.cancelled`, `session.waiting` → тихая
сессия, `send()` хода 2 → клиент открыл `GET stream` хода 2 → первыми идут `turn.started`,
`turn.cancelled`, `session.waiting` хода 1.

**Что в Иве.** `Client.result()` берёт последний `message.completed` и последний `turn.*`
потока (`client.ts:242-257`), `reduceTurnEvents` держит отмену и провал липкими
(`scripts/lib/reminder-turn.ts:264-310`): второй ход через `Client` унаследует текст, отмену
или провал первого. Сейчас не задето: ход напоминания открывает новую сессию и сбрасывает
её (`reminder-turn.ts:690-697`), а `feedback` после сброса получает 404. Тест
`scripts/iva-core-stream-boundary.test.ts:486-525` закрепляет повтор как ожидаемое
поведение.

**Оценка 3.** **Воспроизвести.** `ONLY=SessionTurn-find-F9-stream-replay sh specs/session-turn-check.sh`;
тест «F9».

## F10. Отмена отвечает `cancelling`

**Обещание eve.** Отмена — `accepted` или `no_active_turn` (`protocol/cancel-turn.ts:7-9`).

**Код iva-core.** `cancelling`, `already_settled`, `no_active_session`, `no_active_turn`
(`sessions.ts:222-233`).

**Контрпример.** `send()` → ход в резолверах → `cancelTurn` → `cancelling`.

**Что в Иве.** `agent/lib/helper-tick.ts:131-133` считает отмену доставленной только при
`accepted`/`no_active_turn`: помощник ждёт следующего тика или срока.
`agent/lib/telegram-cancel-client.ts:48-54` бросает «invalid response» на каждый «Стоп»;
устаревший `turnId` или удалённая сессия дают владельцу «Останавливаю…» вместо «Сейчас ничего
не выполняется». Ход при этом останавливается (H7 держит).

**Оценка 5.** Каждый «Стоп» и каждая отмена помощника.

**Воспроизвести.** `ONLY=SessionTurn-find-F10-cancel-answer sh specs/session-turn-check.sh`;
тест «F10».

## F11. Бросок до `try` оставляет ход без конца — исправлена

**Исправлено.** Весь путь подготовки внутри `executeSessionTurn` (`packages/iva-core/src/server.ts`) —
запись сообщения и `sessions.save`, `turn.started`, динамические скиллы, `resolveTurnInstructions`,
выдача гранта и `turnStepPolicy` — обёрнут в общий `try/catch` хода, а `runSessionTurn` в `finally`
всегда отзывает грант и зовёт `sessions.endTurn`; `sessions.beginTurn` откатывает `activeTurns`/`status`
при сбое записи. Любой бросок в подготовке кончается `turn.failed`/`turn.cancelled` и границей `session.*`.
`SessionTurn.cfg` проверяет `StartThrows = TRUE`; откат ловят мутанты
`SessionTurn-mut-start-throws.cfg`, `-hang.cfg` и `-stream.cfg`; на живом сервере держит позитивный тест
«F11 (fixed)» в `docs/state-machines/findings/session-turn.repro.test.ts`. Ниже — находка до правки.

**Обещание eve.** Каждый исход хода кончается границей `session.*`
(`harness/emission.ts:166-240`, `harness/cancelled-turn-emission.ts:25`); класс T2334.

**Код iva-core.** Между `beginTurn` (`server.ts:470`) и `try` (`server.ts:561`) нет защиты:
`sessions.save` (`:489`, `:530`, запись на диск), синхронный бросок динамического скилла
(`:517`) или инструкции (`:155` — `Promise.resolve(fn(...))` ловит только отказ промиса,
не бросок самого `fn`). Бросок отвергает `runSessionTurn` до `finally`
(`server.ts:656-659`): `endTurn` не зовётся, грант не отзывается, `catch` цепочки только
пишет в журнал (`server.ts:690-692`).

**Контрпример 1** (`BoundaryEndsEveryTurn`). `send()` → `beginTurn`: `status = running`,
ход в `activeTurns`, `turn.started` → резолвер `turn.started` бросает синхронно → цепочка
пуста, а у хода нет ни `turn.*`, ни `session.*`; `status` остаётся `running`.

**Контрпример 2** (`NoHangAfterBoundary`). Ход 1 отменён и кончился `session.waiting` →
`send()` хода 2 → клиент открыл поток хода 1 (`status = running` — ход 2 в резолверах) →
резолвер хода 2 бросает → цепочка пуста, `status` навсегда `running`; поток хода 1 ждёт новой
границы: ранний конец требует `status !== "running"` (`server.ts:1070-1077`, `:1094-1106`).

**Контрпример 3** (`StreamEndsAtOwnBoundary`, найден `/statechart`). Ход 1 застрял (бросок до
`try`) → `send()` хода 2: цепочка пуста, ход 2 стартует сразу и переписывает `activeTurns` →
клиент хода 1 открыл поток (`status = running`, подписка) → ход 2 отменён: `turn.cancelled`,
`session.waiting` хода 2 → поток хода 1 закрылся на границе чужого хода. Клиент хода 1
(`Client.result()`, `reduceTurnEvents`) берёт исход хода 2 за свой.

**Что в Иве.** Канал получил `turn.started` (сообщение о ходе показано), но не получит ни
`turn.*`, ни `session.waiting`: статус чата и сообщение о ходе не закрываются до следующего
хода; поток `reminder-turn` висит до сторожа тишины; снимок помощника отвечает `running`
без конца хода. Следующий `send()` той же сессии лечит запись (`beginTurn` переписывает
`activeTurns`). Тест подтвердил на живом сервере: синхронный бросок инструкции оставил журнал
`[turn.started]`, `status: running`, поток открыт через секунду.

**Оценка 4.** Резолверы Ивы осторожны (`agent/instructions/20-core.ts:17-34` ловит ошибки
чтения), поэтому вероятность мала: полный диск, ошибка в новой инструкции или плагине. Вред
велик: ход висит молча.

**Воспроизвести (до правки).** `ONLY=SessionTurn-mut-start-throws sh specs/session-turn-check.sh`,
`ONLY=SessionTurn-mut-start-throws-hang sh specs/session-turn-check.sh`,
`ONLY=SessionTurn-mut-start-throws-stream sh specs/session-turn-check.sh`.

## F12. Файл-призрак после сброса посреди хода

**Обещание eve.** Сброс посреди хода ждёт конца хода (`execution/turn-control-receiver.ts:129-136`);
после сброса сессии нет.

**Код iva-core.** `reset` удаляет файл сразу (`sessions.ts:243-259`), ход ещё идёт; конец
хода пишет запись снова: обработчик канала сохраняет её после каждого события
(`server.ts:408`), нормальный выход — `server.ts:584`, шаг — `tool-loop.ts:452`, фоновая
свёртка — `tool-loop.ts:513`.

**Контрпример.** `send()` хода канала → `turn.started` → `reset()`: `status = reset`, файла
нет → цикл видит отмену (`tool-loop.ts:231`) → `turn.cancelled`, `session.waiting` →
обработчик `session.waiting` канала сохраняет запись → файл `<id>.json` со `status: "reset"`.

**Что в Иве.** `get()` читает такой файл как «сессии нет» (`sessions.ts:83`), следующий
`send()` откроет новую сессию — поведение держит; на диске копятся файлы сброшенных
сессий (каждый `/new` посреди хода в Telegram). У HTTP-сессии путь `catch` записи не пишет —
призрак там бывает только от шага или фоновой свёртки.

**Оценка 2.** **Воспроизвести.** `ONLY=SessionTurn-mut-save-after-reset sh specs/session-turn-check.sh`
(откат правки T2439); тест `scripts/core-reset-queue.test.ts`.

**Вернули в T2439** (вместе с I-78): `sessions.save` сброшенную запись не пишет, `NoFileAfterReset`
держит код (`SessionTurn.cfg`).

## Чтение `/statechart`

Скилл `/statechart` прочитал `specs/SessionTurn.tla` с конфигом
`specs/SessionTurn-statechart.cfg` (код iva-core, бросок до `try`, два шага, без рестарта) и
видом `specs/session-turn-view.ts`. Состояний больше бюджета картинки (500), поэтому отчёт
рисует только пути к нарушенным правилам: 14 правил, по одному на каждый инвариант находок.
Пути F1–F8, F10, F12 и контрпримеры 1–2 у F11 совпали с конфигами находок. Для F9 с броском
до `try` нашёлся путь короче: поток хода 2 повторяет `turn.started` застрявшего хода 1 — тот
же повтор журнала (`server.ts:1065-1067`). Первый прогон нашёл контрпример 3 у F11 и тупик в
конце сценария; тупик закрыло действие `Done` (TLC с проверкой тупиков на `SessionTurn.cfg` и
`SessionTurn-eve.cfg` — без ошибок). Держащие правила и `NoDeadlock` statechart после первого
нарушения проверяет лишь до 100 000 состояний; полностью их проверяет
`sh specs/session-turn-check.sh`.

## Что держит (H1–H7)

Модель на коде iva-core зелёная по семи инвариантам; каждый ловит свою поломку кода
(мутант):

| Инвариант                  | Обещание                                                    | Мутант, на котором падает                                          |
| -------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------ |
| `OneTurnAtATime`           | один ход на сессию                                          | ход мимо цепочки `sessionQueues` (`server.ts:670`)                 |
| `BoundaryEndsEveryTurn`    | у каждого конца хода одна граница `session.*` (класс T2334) | отмена без `session.waiting` — код `03895940`                      |
| `StreamEndsAtOwnBoundary`  | поток закрывается на `session.*` своего хода                | поток закрывается на `turn.*` — код `03895940`                     |
| `NoHangAfterBoundary`      | поток не висит, когда граница хода уже есть                 | `GET /stream` без раннего конца (`server.ts:1070-1077`)            |
| `RunningHasActiveTurn`     | `running` только с живым ходом                              | холодная загрузка без `running → idle` (`sessions.ts:86-88`)       |
| `StaleCancelSparesCurrent` | отмена прошлого `turnId` не трогает текущий ход             | `cancelTurn` без сравнения `turnId` (`sessions.ts:227-229`)        |
| `AbortedEndsCancelled`     | снятый ход кончается `turn.cancelled`                       | цикл не смотрит `abortSignal` (`tool-loop.ts:231`, `:339`, `:360`) |

## Охват обещаний eve этой подсистемы

Строки описи `docs/state-machines/ENGINE.md` — вход 1, вход 2, класс T2334, строки входа 5
о жизни хода, P2 «Сессия», «Активный ход», «Журнал и поток».

| Обещание (ENGINE.md)                                                                       | Как покрыто                                                                                                               |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| Машина событий: преамбула → шаги → эпилог → `session.*`                                    | H2, F6, F7                                                                                                                |
| Граница хода — только `session.*` (`isCurrentTurnBoundaryEvent`)                           | H3; мутант `closeOnTurnEvent`                                                                                             |
| Отмена → `session.waiting`                                                                 | H2 (мутант `cancelNoBoundary`), H7                                                                                        |
| `step.failed` и восстановимый провал                                                       | F1, F3; восстановимый провал — H8 (F2 исправлена в T2387)                                                                 |
| Последний шаг без инструментов и итог                                                      | F4                                                                                                                        |
| `turn.completed.reason = "step-limit"`                                                     | F5                                                                                                                        |
| `session.started`                                                                          | F6                                                                                                                        |
| `message.received`                                                                         | F7                                                                                                                        |
| `turnId` ↔ `sequence`                                                                      | F8; наличие `sequence` у `turn.*` — в каждом событии модели                                                               |
| Поток хода с границей `session.*` (вход 2, класс T2334)                                    | H3, H4                                                                                                                    |
| Индекс потока между ходами                                                                 | F9                                                                                                                        |
| Отмена `accepted`/`no_active_turn`; «Стоп» из Telegram                                     | F10; устаревший `turnId` — H6 и `TurnLifecycle.tla` (`OldTurnStopped`, сторона Ивы)                                       |
| `session.waiting`/`session.failed` после `turn.*` (класс T2334)                            | H2; вид границы — H8, F3                                                                                                  |
| Сброс посреди хода                                                                         | F12; ход после сброса кончается отменой — H7                                                                              |
| `SessionManager.status`, холодная загрузка, `waiting` не ставится                          | H5 (мутант `noColdIdle`); `waiting` в модели не ставится, как в коде                                                      |
| Один активный ход; `status = running ⇒ activeTurns`                                        | H1, H5                                                                                                                    |
| Ход после сброса не пишет историю                                                          | F12; ход из цепочки после сброса выбрасывается без событий (`StartOp`)                                                    |
| `compaction.completed` фоновой свёртки                                                     | в модели (`BgDone`); приходит и после границы — так же в eve (`harness/tool-loop.ts:3548-3560`), F9 его разрешает. Держит |
| Резолвер модели на `step.started`                                                          | вне модели: значение, не порядок; держит (`server.ts:414-452`)                                                            |
| `step.started.modelId`                                                                     | вне модели: поле данных; ENGINE.md, вход 1                                                                                |
| `reasoning` агента                                                                         | вне модели: параметр вызова; ENGINE.md, вход 1 (ВЫКИНУТО)                                                                 |
| `sessionTimeoutMs`                                                                         | вне модели: времени в модели нет; ENGINE.md, вход 1 (изменено)                                                            |
| `iva_max_steps` = 60 по умолчанию                                                          | вне модели как число: `MaxSteps` — константа; следствия — F4, F5                                                          |
| `maxInputTokensPerSession`, `iva_max_input_tokens`, `input.requested kind "session-limit"` | T2340 (LIMIT-COMPACTION), `TurnLimitCompaction.tla`                                                                       |
| `compaction.thresholdPercent`, свёртка перед шагом и `/compact`                            | T2340, `AcpCompactionRotation.tla`; `/compact` идёт по той же цепочке — T2338                                             |
| `input.requested`/`input.resolved`                                                         | T2339 (INPUT-QUESTION)                                                                                                    |
| Очередь сессии, `steer`/`queue`, склейка                                                   | T2338 (INBOX), `QueueDrain.tla`; в модели отмена `steer` — `Cancel` без `turnId`                                          |
| Порядок и ожидание обработчиков канала и хуков                                             | T2342 (DELIVERY-AUTH-HOOKS)                                                                                               |
| Снимок помощника: 400 событий, без дельт                                                   | вне модели: размер журнала, не порядок; `HelperRun.tla`, `HelperOutcome.tla`                                              |
| `initiator`/`current` у auth                                                               | T2342 (auth)                                                                                                              |
