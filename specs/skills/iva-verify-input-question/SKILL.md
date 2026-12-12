---
name: iva-verify-input-question
description: Проверка вопроса владельцу посреди хода в Иве (HITL) — ask_question, input.requested/input.resolved, кнопки eve:<n>, reply на вопрос, respond() и продолжение хода. Используй, когда правка задевает packages/iva-core/src/tool-broker.ts, server.ts (respond, issueGrant, emit), telegram.ts (колбэки, reply, renderTelegramInputRequest, deliver), agent/channels/telegram.ts (input.requested/input.resolved), agent/lib/telegram-question.ts, agent/lib/telegram-acceptance.ts (respond), agent/hooks/trace.ts (открытые запросы), agent/lib/run-status.ts (pendingInput), scripts/poller/control.ts (колбэки eve:), или когда HITL возвращают в движок либо снимают его мёртвый код.
---

# Проверка: вопрос владельцу посреди хода

Обещание (из eve `951deb0c`): модель, которой нужен выбор владельца, зовёт `ask_question`; ход
паркуется, шлёт `input.requested`; Ива рисует вопрос с кнопками; нажатие или reply через
`respond()` закрывает вопрос (`input.resolved`), и ход продолжается с ответом. Ни один ответ не
теряется молча, вопрос отвечен один раз, кнопки гаснут после ответа.

iva-core держит этот цикл: `ask_question` виден модели как клиентский инструмент, открытый
вопрос хранится в `session.pendingInputs`, `respond()` разрешает его по состоянию сессии, а
ответ становится `tool-result` того же вызова в продолжении хода. Исторические находки F1–F4 —
в `docs/state-machines/findings/input-question.md`; проверка держит мутанты, чтобы они не
вернулись.

## Коммит сверки

`75548b70` — на нём модель и проигрыш сверены с кодом (`packages/iva-core/src` там тот же, что на
`c3835f97`). Сдвигай этот коммит вперёд только после того, как прошёл шаги «Изменился код» ниже и
убедился, что модель описывает код на новом коммите.

## Команды

```sh
sh specs/input-question-check.sh                    # модель, все конфигурации, ~10 с работы TLC
LOG_DIR=/tmp/iq-logs sh specs/input-question-check.sh   # то же + журналы TLC с контрпримерами
node specs/input-question-replay.ts                 # те же находки на настоящем коде iva-core
node --test scripts/iva-core-input-question.test.ts # кнопка, reply, обычный текст, перезапуск
```

`input-question-check.sh` берёт `tlc` из `PATH` (иначе `~/.local/bin/tlc`; `TLC=` — другой путь;
нужна Java 11+: если `tlc` падает с «Unable to locate a Java Runtime», задай `JAVA_HOME`, на mini —
`/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home`). Прогоны TLC — на mini или zenbook, не на ovh1. Выход 0 значит: каждая
конфигурация дала ровно ожидаемое. Ожидаемый вывод на коммите сверки:

```
OK InputQuestion-eve: no error (248 distinct states)
OK InputQuestion: no error (248 distinct states)
OK InputQuestion-respond: AnswerNotLost violated (expected)
OK InputQuestion-state: AnswerNotLost violated (expected)
OK InputQuestion-no-remove: AnswerOnce violated (expected)
OK InputQuestion-no-settle: NoLiveButtonsAfterAnswer violated (expected)
OK InputQuestion-no-mirror: no error (248 distinct states)
input-question-check: 7 ok, 0 failed
```

`input-question-replay.ts` нужны зависимости проекта: `node_modules` в корне checkout (в worktree
без них — символическая ссылка `node_modules` на `node_modules` основного checkout, git её не
видит). Ожидаемо: `GONE F1` … `GONE F4`, `0 reproduced, 4 gone`, выход 0.

Каждый результат TLC читай скиллом `/statechart`: он показывает нарушение как кратчайший путь
словами, а зелёную модель — картинкой переходов. Для картинки есть обёртка
`docs/state-machines/input-question/InputQuestionChart.tla` (конец пути — шаг `Done`), вид
`docs/state-machines/input-question/view.ts` и конфигурации `chart-eve.cfg`, `chart-ivacore.cfg`,
`chart-respond.cfg` там же; модель `specs/InputQuestion.tla` положи рядом с обёрткой в рабочую
папку вне репозитория.

## Правила

| Правило | Одно предложение |
|---|---|
| `NoGuessWhenAsking` | Ход, которому нужен выбор владельца, не кончается итогом без вопроса. |
| `AnswerNotLost` | Нажатие или reply на открытый вопрос, принятые каналом, не пропадают молча. |
| `AnswerOnce` | Вопрос отвечен не больше одного раза. |
| `NoLiveButtonsAfterAnswer` | Живые кнопки висят только у открытого вопроса. |
| `ReplyIsAnswer` | Reply на открытый вопрос — ответ на него, а не новое сообщение, закрывающее вопрос пропуском. |

## Охват: код → модель

Каждая строка — место кода, шаг или константа модели, и что делать, если место изменилось.
Константы: TRUE — звено HITL на месте, FALSE — мутант. `InputQuestion.cfg` — текущий
iva-core и совпадает по константам с `InputQuestion-eve.cfg`; `-respond`/`-state` — мутанты
обрыва `respond()` и сопоставления; `-no-remove`/`-no-settle` — мутанты снятия ответа и кнопок,
`-no-mirror` — проверка устойчивости: без зеркала run-status обычный текст всё равно становится
freeform-ответом в iva-core.

| Код (коммит сверки) | В модели | Если изменилось |
|---|---|---|
| `packages/iva-core/src/tool-broker.ts` `listTools` (встроенный `ask_question`), `dispatchTool` ветка для ACP; `packages/iva-core/src/tool-loop.ts` `extractAskQuestionCalls` | `AskParks`, шаги `Ask`, `Finish` | инструмент исчез или ход не паркуется → `AskParks = FALSE` в мутанте/новой находке |
| `packages/iva-core/src/server.ts` `registerPendingInputCalls`, эпилог `input-required`, `resumePendingInputs` | `AskParks`; `Finish` | открытый вопрос не durable или не переживает перезапуск → править модель/добавить шаг рестарта |
| `packages/iva-core/src/server.ts` `acceptInputResponses`, `makeSessionApi.respond`, `makeRouteArgs.from().respond` | `RespondDelivers`; `DeliverTap`, `Reply`; исторические F2, F4 | ответы не доходят до сессии → `RespondDelivers = FALSE` в мутанте/новой находке |
| `packages/iva-core/src/telegram.ts` колбэк `eve:`, reply, `renderTelegramInputRequest`, `registerTelegramFreeformPrompt`, `resolveTelegramInputResponses`; очистка mappings в `server.ts` | `MapFromSession`; `Tap`, `DeliverTap`, `PostQuestion`; историческая F3 | сопоставление не идёт по состоянию сессии/не съедается → `MapFromSession = FALSE` в мутанте/новой находке |
| `agent/channels/telegram.ts` обработчики `input.requested` (`:616-634`) и `input.resolved` (`:635-655`) | `PostQuestion`, `Settle`; `SettleOnResolved` | `input.resolved` больше не снимает кнопки → `SettleOnResolved = FALSE` во всех конфигурациях, кроме мутантов |
| `agent/lib/telegram-question.ts` `postTelegramQuestion` (`:312-337`), `dropCallbacks`/`settleTelegramQuestions` (`:349-388`) | `PostQuestion`, `Settle` | то же |
| `agent/hooks/trace.ts` `createTelegramPendingInputObserver` (`:221-237`, вызов `:533`); `agent/lib/run-status.ts` `hasTelegramPendingInputRequests` (`:580-589`), `updateTelegramPendingInputRequests` (`:591-630`) | `MirrorStatus`, `statusPending` | run-status перестал помнить открытый запрос → `MirrorStatus = FALSE`; это не должно терять ответ, потому что `server.ts` принимает обычный текст как freeform |
| `agent/lib/telegram-acceptance.ts` обёртка `respond` (`:683-769`) | `Reply` | порядок «нет открытого запроса → новое сообщение, есть → `active.respond`» изменился → переписать `Reply` |
| `scripts/poller/control.ts` колбэки eve мимо моста (`:284-290`, `:764`, `:796`, `:805-807`); `scripts/poller/deliver.ts` маршрут (`:73-75`) | `Tap` | колбэк `eve:` больше не доходит до `/eve/v1/telegram` → переписать `Tap` |
| eve `951deb0c`: `harness/tools.ts:61-70`, `harness/tool-loop.ts:2840-2892`, `:643-660`, `:915-935`, `harness/hitl/question-input-requests.ts:40-87`, `public/channels/telegram/telegramChannel.ts:703-723`, `:746-762`, `public/channels/telegram/hitl.ts:132-158`, `channel/channel-address.ts:124-127`, `:169-174` | обещание: `InputQuestion-eve.cfg`, `RemovePending`, `StaleToMessage` | eve вендорный и не меняется; при новом выпуске eve — сверить заново |

Тронута ли правкой эта подсистема:

```sh
git diff --stat 75548b70 HEAD -- packages/iva-core/src/tool-broker.ts packages/iva-core/src/server.ts \
  packages/iva-core/src/telegram.ts agent/channels/telegram.ts agent/lib/telegram-question.ts \
  agent/lib/telegram-acceptance.ts agent/hooks/trace.ts agent/lib/run-status.ts \
  scripts/poller/control.ts scripts/poller/deliver.ts
```

Пусто — модель по-прежнему описывает код, достаточно запустить проверку. Есть изменения — открой
diff и сверь с таблицей.

## Изменился код

1. Найди изменённое место в таблице охвата. Нет его там, а правка про вопрос, кнопки `eve:`, reply
   или `respond()` — допиши строку охвата и, если надо, шаг модели.
2. Запусти `sh specs/input-question-check.sh`, `node specs/input-question-replay.ts` и
   `node --test scripts/iva-core-input-question.test.ts`.
3. Читай итог так:
   - `FAIL InputQuestion` или `FAIL InputQuestion-eve` — правка сломала текущее обещание или
     модель неверна. Прочитай путь скиллом `/statechart`, пройди его по коду шаг за шагом.
     Путь проходится в коде — правь код, не модель. Не проходится — правь шаг модели по коду.
   - `FAIL InputQuestion-respond`, `FAIL InputQuestion-state` или `FAIL InputQuestion-no-*` —
     мутант перестал ловить назначенный обрыв: либо модель/мутант устарел, либо инвариант
     неверен; ослаблять инвариант нельзя.
   - `REPRODUCED Fx` в проигрыше — историческая находка вернулась в код: правь код. `GONE` —
     ожидаемое зелёное состояние.
4. Не ослабляй правило и не убирай шаг, чтобы стало зелёно.



## Чего проверка не покрывает

- Одна сессия личного чата, один вопрос с двумя кнопками и ответом текстом, до двух нажатий и
  один reply. Вопрос только с кнопками, группы и треды — вне модели; перезапуск процесса покрыт
  `scripts/iva-core-input-question.test.ts`.
- Обрыв продолжения после уже принятого ответа: покрыт не TLA, а сценарием
  `P3: an answered question restarts an interrupted continuation` в
  `scripts/iva-core-input-question.test.ts` (answered batch остаётся durable до конца
  продолжения, повторный запуск идемпотентен).
- Порядок внутри одной доставки события: в iva-core обработчик канала и hooks идут одной
  очередью (`server.ts:472-495`); `PostQuestion` здесь один шаг, а гонки между событиями — вне модели.
- Liveness: что ход когда-нибудь продолжится, не проверяется — только безопасность.
- Кнопки, написанные моделью (не `eve:`), — `specs/ButtonTap.tla`, `sh specs/button-tap-check.sh`.
- Закрытие черновика хода на `input.requested` — `specs/TelegramProgress.tla`.
