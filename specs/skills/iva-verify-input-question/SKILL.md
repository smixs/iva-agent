---
name: iva-verify-input-question
description: Проверка вопроса владельцу посреди хода в Иве (HITL) — ask_question, input.requested/input.resolved, кнопки eve:<n>, reply на вопрос, respond() и продолжение хода. Используй, когда правка задевает packages/iva-core/src/tool-broker.ts, server.ts (respond, issueGrant, emit), telegram.ts (колбэки, reply, renderTelegramInputRequest, deliver), agent/channels/telegram.ts (input.requested/input.resolved), agent/lib/telegram-question.ts, agent/lib/telegram-acceptance.ts (respond), agent/hooks/trace.ts (открытые запросы), agent/lib/run-status.ts (pendingInput), scripts/poller/control.ts (колбэки eve:), или когда HITL возвращают в движок либо снимают его мёртвый код.
---

# Проверка: вопрос владельцу посреди хода

Обещание (из eve `951deb0c`): модель, которой нужен выбор владельца, зовёт `ask_question`; ход
паркуется, шлёт `input.requested`; Ива рисует вопрос с кнопками; нажатие или reply через
`respond()` закрывает вопрос (`input.resolved`), и ход продолжается с ответом. Ни один ответ не
теряется молча, вопрос отвечен один раз, кнопки гаснут после ответа.

Сейчас iva-core этого не держит: `ask_question` выкинут, `respond()` пуст, кнопки не
сопоставляются. Это находки F1–F4 в `docs/state-machines/findings/input-question.md`; проверка
считает их ожидаемыми и печатает строкой `FINDING`.

## Коммит сверки

`75548b70` — на нём модель и проигрыш сверены с кодом (`packages/iva-core/src` там тот же, что на
`c3835f97`). Сдвигай этот коммит вперёд только после того, как прошёл шаги «Изменился код» ниже и
убедился, что модель описывает код на новом коммите.

## Команды

```sh
sh specs/input-question-check.sh                    # модель, все конфигурации, ~10 с работы TLC
LOG_DIR=/tmp/iq-logs sh specs/input-question-check.sh   # то же + журналы TLC с контрпримерами
node specs/input-question-replay.mjs                 # те же находки на настоящем коде iva-core
```

`input-question-check.sh` берёт `tlc` из `PATH` (иначе `~/.local/bin/tlc`; `TLC=` — другой путь;
нужна Java 11+: если `tlc` падает с «Unable to locate a Java Runtime», задай `JAVA_HOME`, на mini —
`/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home`). Прогоны TLC — на mini или zenbook, не на ovh1. Выход 0 значит: каждая
конфигурация дала ровно ожидаемое. Ожидаемый вывод на коммите сверки:

```
OK InputQuestion-eve: no error (248 distinct states)
FINDING F1 InputQuestion: NoGuessWhenAsking violated on current iva-core (expected)
FINDING F2 InputQuestion-respond: AnswerNotLost violated on current iva-core (expected)
FINDING F3 InputQuestion-state: AnswerNotLost violated on current iva-core (expected)
OK InputQuestion-no-remove: AnswerOnce violated (expected)
OK InputQuestion-no-settle: NoLiveButtonsAfterAnswer violated (expected)
OK InputQuestion-no-mirror: ReplyIsAnswer violated (expected)
input-question-check: 7 ok, 0 failed
```

`input-question-replay.mjs` нужны зависимости проекта: `node_modules` в корне checkout (в worktree
без них — символическая ссылка `node_modules` на `node_modules` основного checkout, git её не
видит). Ожидаемо: `REPRODUCED F1` … `REPRODUCED F4`, `4 reproduced, 0 gone`, выход 0.

Каждый результат TLC читай скиллом `/statechart`: он показывает нарушение как кратчайший путь
словами, а зелёную модель — картинкой переходов. Для картинки есть обёртка
`docs/state-machines/input-question/InputQuestionChart.tla` (конец пути — шаг `Done`), вид
`docs/state-machines/input-question/view.mjs` и конфигурации `chart-eve.cfg`, `chart-ivacore.cfg`,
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
Константы: TRUE — как в eve, FALSE — как в iva-core сейчас. `InputQuestion.cfg` — код iva-core
как есть; `InputQuestion-eve.cfg` — обещание eve; `-respond`/`-state` — iva-core с частично
возвращённым HITL; `-no-*` — мутанты кода Ивы и eve.

| Код (коммит сверки) | В модели | Если изменилось |
|---|---|---|
| `packages/iva-core/src/tool-broker.ts` `listTools` (`:283-353`, встроенные `:301-338`), `dispatchTool` ветка `ask_question` (`:498-510`), `Unknown tool` (`:526`) | `AskParks`, шаги `Ask`, `Finish` | `ask_question` появился в списке и паркует ход → `AskParks = TRUE` в `InputQuestion.cfg` |
| `packages/iva-core/src/server.ts` `runSessionTurn` (`:454-662`): `issueGrant` без `onAskQuestion` (`:541-549`), `emit` (`:497-503`), исходы хода (`:585-655`) | `AskParks`; `Finish` (`:597-612`) | появились `input.requested`/`input.resolved` → `AskParks = TRUE` |
| `packages/iva-core/src/server.ts` `makeSessionApi.respond` (`:870`), `makeRouteArgs.from().respond` (`:901-910`) | `RespondDelivers`; `DeliverTap`, `Reply`; F2, F4 | ответы доходят до сессии → `RespondDelivers = TRUE` в `InputQuestion.cfg` и `-state.cfg` |
| `packages/iva-core/src/telegram.ts` колбэк `eve:` (`:987-1013`, свежий state `:989-997`), reply (`:955-973`), `adapter.deliver` (`:1022-1025`), `renderTelegramInputRequest` (`:592-624`), `registerTelegramFreeformPrompt` (`:626-634`), `resolveTelegramInputResponses` (`:660-687`) | `MapFromSession`; `Tap`, `DeliverTap`, `PostQuestion`; F3 | сопоставление идёт по состоянию сессии и съедается → `MapFromSession = TRUE` в `InputQuestion.cfg` и `-respond.cfg` |
| `agent/channels/telegram.ts` обработчики `input.requested` (`:616-634`) и `input.resolved` (`:635-655`) | `PostQuestion`, `Settle`; `SettleOnResolved` | `input.resolved` больше не снимает кнопки → `SettleOnResolved = FALSE` во всех конфигурациях, кроме мутантов |
| `agent/lib/telegram-question.ts` `postTelegramQuestion` (`:312-337`), `dropCallbacks`/`settleTelegramQuestions` (`:349-388`) | `PostQuestion`, `Settle` | то же |
| `agent/hooks/trace.ts` `createTelegramPendingInputObserver` (`:221-237`, вызов `:533`); `agent/lib/run-status.ts` `hasTelegramPendingInputRequests` (`:580-589`), `updateTelegramPendingInputRequests` (`:591-630`) | `MirrorStatus`, `statusPending` | run-status перестал помнить открытый запрос → `MirrorStatus = FALSE` |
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
2. Запусти `sh specs/input-question-check.sh` и `node specs/input-question-replay.mjs`.
3. Читай итог так:
   - Всё как в ожидаемом выводе выше, а правка не про эту подсистему — сдвинь коммит сверки.
   - `FAIL InputQuestion-eve` или `FAIL InputQuestion-no-*` с другим инвариантом — правка
     сломала обещание или модель неверна. Прочитай путь скиллом `/statechart`, пройди его по коду
     шаг за шагом (строки — в комментариях к шагам `specs/InputQuestion.tla`). Путь проходится в
     коде — это настоящая ошибка: правь код, не модель. Не проходится — ошибка модели: правь шаг
     так, чтобы он делал то же, что код, со ссылкой на строку.
   - `GONE Fx` в проигрыше — код больше не ведёт себя как в находке. Переставь константу из
     таблицы охвата в `InputQuestion.cfg` (и в `-respond`/`-state`, где она FALSE), поправь
     ожидание в `specs/input-question-check.sh` и находку в
     `docs/state-machines/findings/input-question.md` (отметь, каким коммитом закрыта), затем
     убери её проверку из `specs/input-question-replay.mjs`.
4. Не ослабляй правило и не убирай шаг, чтобы стало зелёно. Находка остаётся находкой, пока её
   не закрыл код.

Когда HITL вернут целиком, все три константы в `InputQuestion.cfg` станут TRUE и конфигурация
совпадёт с `InputQuestion-eve.cfg`: её ожидание в проверке — `none`, а `-respond`/`-state`
останутся мутантами (обрыв `respond()` и сопоставления). Если HITL решат снять, мёртвый код Ивы
из таблицы уходит, а с ним и эта проверка; обещание `NoGuessWhenAsking` тогда записать в
`docs/state-machines/ENGINE.md` как снятое решением.

## Чего проверка не покрывает

- Одна сессия личного чата, один вопрос с двумя кнопками и ответом текстом, до двух нажатий и
  один reply. Вопрос только с кнопками, группы, треды, рестарты процесса — вне модели.
- Гонку обработчика канала с хуком trace (в iva-core их зовут параллельно, `server.ts:497-503`):
  `PostQuestion` здесь один шаг.
- Liveness: что ход когда-нибудь продолжится, не проверяется — только безопасность.
- Кнопки, написанные моделью (не `eve:`), — `specs/ButtonTap.tla`, `sh specs/button-tap-check.sh`.
- Закрытие черновика хода на `input.requested` — `specs/TelegramProgress.tla`.
