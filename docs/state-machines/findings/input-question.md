# Вопрос владельцу посреди хода: что из обещания eve держит iva-core

R280-B, задача T2339, сценарий P1. Подсистема: модели нужен выбор владельца → `ask_question` →
ход паркуется (`input.requested`) → Ива рисует вопрос с кнопками → нажатие или reply →
`respond()` → `input.resolved` → ход продолжается с ответом.

> **Статус после R299-A / T2572 (`08e55e4c`, merge `7e83a0e4`, решение W1180): находки F1–F4 закрыты.**
> `ask_question` возвращён, ответ кнопкой `eve:<n>`, reply или обычным текстом в чат разрешает
> durable `session.pendingInputs`, а продолжение видит его как `tool-result` того же вызова; уже
> принятый ответ переживает обрыв продолжения без дублирования `tool-result`, а чат без сессии
> пустую сессию не заводит. Текущая зелёная проверка: `InputQuestion` и `InputQuestion-eve` без
> нарушений, мутанты ломают назначенные инварианты, проигрыш печатает `GONE F1`…`GONE F4`,
> сценарии кнопки/reply/текста/перезапуска — `node --test scripts/iva-core-input-question.test.ts`,
> перерисованная схема — `docs/state-machines/question-buttons.md`
> (`sh docs/state-machines/build-chart.sh question-buttons`). Открытой по подсистеме остаётся
> только `I-19` (HTTP `POST /eve/v1/session/:id` не читает `inputResponses`,
> `packages/iva-core/src/server.ts:1658-1676`, HTTP-клиенты Ивы его не шлют). Разбор ниже сохраняет
> исторические контрпримеры before-состояния на `75548b70` для сверки; текущие статусы и строки
> кода beta указаны в каждой записи.

- Модель: `specs/InputQuestion.tla`, конфигурации `specs/InputQuestion*.cfg`, проверка одной
  командой `sh specs/input-question-check.sh`.
- Проигрыш на коде: `node specs/input-question-replay.ts` (нужны `node_modules` в корне checkout).
- Скилл для следующего агента: `specs/skills/iva-verify-input-question/SKILL.md`.
- Картинки собраны скиллом `/statechart` из обёртки `docs/state-machines/input-question/InputQuestionChart.tla`
  с видом `docs/state-machines/input-question/view.ts` и конфигурациями `chart-*.cfg` рядом.
- Коммиты: eve — `951deb0c` (`eve/packages/eve/src/…`); before-база T2339 — `75548b70`
  (`packages/iva-core/src` там тот же, что на `c3835f97` из описи `ENGINE.md`); возврат HITL в
  R299-A / T2572 — `08e55e4c` (merge `7e83a0e4` на `origin/beta`).

## Как было в eve и как стало

Правила (инварианты модели), по одному предложению:

| Правило | Что значит | Чем грозит нарушение |
|---|---|---|
| `NoGuessWhenAsking` | Ход, которому нужен выбор владельца, не кончается итогом без вопроса. | Ива решает за владельца там, где должна спросить. |
| `AnswerNotLost` | Нажатие или reply на открытый вопрос, принятые каналом, не пропадают молча. | Владелец ответил, спиннер погас, а ход стоит без ответа. |
| `AnswerOnce` | Вопрос отвечен не больше одного раза. | Второе нажатие продолжает ход второй раз: два итога, два действия. |
| `NoLiveButtonsAfterAnswer` | Живые кнопки висят только у открытого вопроса. | Владелец жмёт кнопку уже отвеченного вопроса. |
| `ReplyIsAnswer` | Reply на открытый вопрос — ответ на него, а не новое сообщение, закрывающее вопрос пропуском. | Ответ текстом теряет связь с вопросом. |

eve (`InputQuestion-eve.cfg`) и текущий iva-core после T2572 (`InputQuestion.cfg`, `08e55e4c`; 248 состояний, все правила держатся):

```mermaid
---
title: "Вопрос владельцу посреди хода"
---
stateDiagram-v2
  state "Legend" as legend {
    lg0: вопрос
    lg1: ход
  }
  class lg0 blue
  class lg1 teal
  s0: Ход идёт, Ива думает
  s1: Ива справляется сама
  s2: Иве нужен выбор владельца
  s3: Итог в чате
  s4: Ход ждёт ответа, вопрос ещё не в чате
  s5: Вопрос с кнопками в чате, ход ждёт ответа
  s6: Ход продолжается с ответом, кнопки ещё видны
  s7: Ход продолжается с ответом
  s8: Итог в чате, кнопки ещё видны
  [*] --> s0
  s0 --> s1: Ива решает сама
  s0 --> s2: Иве нужен выбор владельца
  s1 --> s3: Ива пишет итог
  s2 --> s4: Ива задаёт вопрос, ход паркуется
  s4 --> s5: вопрос с кнопками приходит в чат
  s5 --> s6: reply доходит до хода or нажатие доходит до хода
  s6 --> s7: кнопки снимаются
  s6 --> s8: Ива пишет итог с ответом
  s7 --> s3: Ива пишет итог с ответом
  s8 --> s3: кнопки снимаются
  class s0 teal
  class s1 teal
  class s2 teal
  class s3 teal
  class s4 blue
  class s5 blue
  class s6 blue
  class s7 blue
  class s8 teal
```

Исторический iva-core до T2572 (`75548b70`, `docs/state-machines/input-question/chart-ivacore.cfg`, F1 — закрыто в `08e55e4c`): ход до вопроса не доходит.

```mermaid
---
title: "Вопрос владельцу посреди хода"
---
stateDiagram-v2
  state "Legend" as legend {
    lg0: сломано
    lg1: ход
    lg2: Breaks NoGuessWhenAsking
    lg3: Path to the NoGuessWhenAsking bug
  }
  class lg0 orange
  class lg1 teal
  class lg2 breaks
  class lg3 bugPath
  s0: Ход идёт, Ива думает
  s1: Ива справляется сама
  s2: Иве нужен выбор владельца
  s3: Итог в чате
  s4: Итог без вопроса владельцу
  [*] --> s0
  s0 --> s1: Ива решает сама
  s0 --> s2: Иве нужен выбор владельца
  s1 --> s3: Ива пишет итог
  s2 --> s4: Ива пишет итог
  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834
  class s0 teal
  class s0 bugPath
  class s1 teal
  class s2 teal
  class s2 bugPath
  class s3 teal
  class s4 orange
  class s4 breaks
  class s4 bugPath
```

Мутант без `respond()` (`InputQuestion-respond.cfg`, историческая F2 — закрыто в `08e55e4c`):

```mermaid
---
title: "Вопрос владельцу посреди хода"
---
stateDiagram-v2
  state "Legend" as legend {
    lg0: сломано
    lg1: вопрос
    lg2: ход
    lg3: Breaks AnswerNotLost
    lg4: Path to the AnswerNotLost bug
  }
  class lg0 orange
  class lg1 blue
  class lg2 teal
  class lg3 breaks
  class lg4 bugPath
  s0: Ход идёт, Ива думает
  s1: Ива справляется сама
  s2: Иве нужен выбор владельца
  s3: Итог в чате
  s4: Ход ждёт ответа, вопрос ещё не в чате
  s5: Вопрос с кнопками в чате, ход ждёт ответа
  s6: Ответ владельца принят и пропал, ход стоит
  [*] --> s0
  s0 --> s1: Ива решает сама
  s0 --> s2: Иве нужен выбор владельца
  s1 --> s3: Ива пишет итог
  s2 --> s4: Ива задаёт вопрос, ход паркуется
  s4 --> s5: вопрос с кнопками приходит в чат
  s5 --> s6: reply принят и выброшен or нажатие принято и выброшено
  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834
  class s0 teal
  class s0 bugPath
  class s1 teal
  class s2 teal
  class s2 bugPath
  class s3 teal
  class s4 blue
  class s4 bugPath
  class s5 blue
  class s5 bugPath
  class s6 orange
  class s6 breaks
  class s6 bugPath
```

## Находки

Каждая находка — конфигурация модели, на которой TLC даёт контрпример (строка `FINDING` в
`sh specs/input-question-check.sh`), и строка `REPRODUCED` в `node specs/input-question-replay.ts`
на настоящем коде. Путь контрпримера прочитан скиллом `/statechart`; ниже он пересказан словами
кода, шаг модели → строка кода.

### F1 (закрыто в T2572, `08e55e4c`). Ива не может спросить владельца: `ask_question` выкинут — оценка 5/10

**Статус на `origin/beta` (`7e83a0e4`, решение W1180).** Закрыто в `08e55e4c`: `ask_question` снова в `listTools` (`packages/iva-core/src/tool-broker.ts:426-448`), грант хода несёт `onAskQuestion` (`packages/iva-core/src/server.ts:976-1011`), вызов паркует ход и пишет durable-запрос в `record.pendingInputs` с `input.requested` (`packages/iva-core/src/tool-loop.ts:428-438`, `:860-864`, `packages/iva-core/src/server.ts:611-641`, `:1028-1047`, `:1077-1081`). `sh specs/input-question-check.sh` → `OK InputQuestion: no error`, `node specs/input-question-replay.ts` → `GONE F1`. Ниже — исторический контрпример на `75548b70`.

**Правило.** `NoGuessWhenAsking`: ход, которому нужен выбор владельца, не кончается итогом без вопроса.
**Обещание eve.** `ask_question` виден модели в сессии, которая умеет спрашивать человека
(`eve/packages/eve/src/harness/tools.ts:61-70`; сессия канала в режиме разговора получает
`requestInput: true`, `channel/channel-address.ts:140`), вызов паркует ход: батч ожидания,
`input.requested`, `turn.completed` + `session.waiting` (`harness/tool-loop.ts:2840-2892`).

**Контрпример** (`InputQuestion.cfg`, 2 шага, TLC и `/statechart`):

0. Сообщение владельца начало ход: `beginTurn`, `turn.started` (`packages/iva-core/src/server.ts:454-510`).
1. `Decide`: модели нужен выбор владельца.
2. `Finish`: инструмента нет в списке хода (`tool-broker.ts:301-338`, список уходит модели в
   `tool-loop.ts:324`); грант хода без `onAskQuestion` (`server.ts:541-549`), поэтому вызов по памяти
   падает в «Unknown tool: ask_question» (`tool-broker.ts:498`, `:526`). Модель пишет итог:
   `turn.completed` + `session.waiting` (`server.ts:597-612`). Вопроса не было — правило нарушено.

**На коде** (`REPRODUCED F1`): `listTools` отдаёт `["load_skill","todo","connection_search"]`,
`executeTool(…, "ask_question", …)` → `{"error":"Unknown tool: ask_question"}`.

**Чем грозит.** Модель спрашивает обычным текстом, ответ приходит новым ходом — работает, но без
кнопок и без связи ответа с вопросом. Весь код Ивы под вопрос мёртв: `agent/channels/telegram.ts:616-655`,
`agent/lib/telegram-question.ts:312-505`, наблюдатель открытых запросов `agent/hooks/trace.ts:221-237`,
ветка ответа на открытый запрос в `agent/lib/telegram-acceptance.ts:727-756` (reply без открытого
запроса уходит новым сообщением — это живо, `:705-725`). Оценка 5: потеря удобства и мёртвый
код, вреда данным нет; инструкции Ивы `ask_question` не упоминают (`git grep ask_question -- agent`
пуст), так что модель о нём не просит.

**Воспроизвести.** `sh specs/input-question-check.sh` → `FINDING F1 InputQuestion: NoGuessWhenAsking violated`;
`node specs/input-question-replay.ts` → `REPRODUCED F1`.

### F2 (закрыто в T2572, `08e55e4c`). `respond()` подтверждает и выбрасывает ответ — оценка 4/10 сейчас, 8/10 при возврате HITL

**Статус на `origin/beta` (`7e83a0e4`, решение W1180).** Закрыто в `08e55e4c`: `Session.respond` и `from(token).respond` передают ответ в `acceptInputResponses` (`packages/iva-core/src/server.ts:742-816`, `:1483-1491`, `:1522-1536`), закрывают `pendingInputs`, шлют `input.resolved` и запускают продолжение через `completeInputBatch` (`server.ts:584-595`, `:695-727`), а обычный текст при открытом вопросе ловит `freeformAnswerForMessage` (`server.ts:836-846`, `:1242-1250`). `sh specs/input-question-check.sh` → `OK InputQuestion: no error` (мутант `InputQuestion-respond` по-прежнему ломает `AnswerNotLost`), `node specs/input-question-replay.ts` → `GONE F2`. Ниже — исторический контрпример на `75548b70`.

**Правило.** `AnswerNotLost`.
**Обещание eve.** `respond()` передаёт ответы сессии (`eve/packages/eve/src/channel/channel-address.ts:169-174`),
открытый вопрос закрывается и ход просыпается (`harness/hitl/question-input-requests.ts:71-87`,
`harness/tool-loop.ts:915-935`, `:962`).

**Контрпример** (`InputQuestion-respond.cfg`: HITL вернули, `respond()` как в iva-core; 4 шага):

0. Ход идёт.
1. `Decide`: модели нужен выбор.
2. `Ask`: ход паркуется, в сессии открыт запрос, `input.requested` (как в eve).
3. `PostQuestion`: обработчик Ивы шлёт вопрос с кнопками (`agent/channels/telegram.ts:616-633` →
   `agent/lib/telegram-question.ts:312-337`), `eve:<n>` → запрос в состоянии канала
   (`packages/iva-core/src/telegram.ts:592-614`), хук trace пишет открытый запрос в run-status
   (`agent/hooks/trace.ts:221-237` → `agent/lib/run-status.ts:591-630`).
4. `Reply`: владелец отвечает текстом на вопрос; Bridge видит открытый запрос
   (`agent/lib/telegram-acceptance.ts:694`) и зовёт `active.respond` (`:731`); `server.ts:870`
   отвечает `accepted` и ничего не делает. Ответ пропал, ход стоит — правило нарушено.

Тот же обрыв на кнопке на шаг длиннее (стрелка «нажатие принято и выброшено» на картинке):
`Tap` — Bridge пропускает колбэк `eve:` (`scripts/poller/control.ts:796`, `:805-807`) на
`/eve/v1/telegram` (`scripts/poller/deliver.ts:73-75`), iva-core гасит спиннер
(`telegram.ts:1006`); `DeliverTap` — `respond()` (`telegram.ts:1007`) находит сессию и выбрасывает
ответ (`server.ts:901-910`).

**На коде сейчас** (`REPRODUCED F2`): в сессии чата с открытым вопросом нажатие `eve:0` и reply на
вопрос дают один `answerCallbackQuery`, а в сессии 0 сообщений, 0 событий, `input.resolved` нет.

**Чем грозит.** Сейчас вопросов нет (F1), поэтому обрыв достижим только кнопками `eve:` под
вопросами, оставшимися в чате со времён eve, и reply на сообщение Ивы при прямом webhook без
Bridge (Ива сама webhook не ставит: `setWebhook` в коде нет). Оценка 4. Если вернуть HITL без
`respond()` — каждый ответ владельца теряется молча: 8.

**Воспроизвести.** `sh specs/input-question-check.sh` → `FINDING F2 InputQuestion-respond: AnswerNotLost violated`;
`node specs/input-question-replay.ts` → `REPRODUCED F2`.

### F3 (закрыто в T2572, `08e55e4c`). Кнопка `eve:<n>` не сопоставляется с вопросом — оценка 3/10 сейчас, 8/10 при возврате HITL

**Статус на `origin/beta` (`7e83a0e4`, решение W1180).** Закрыто в `08e55e4c`: `resolveRecordInputResponses` вызывает `resolveTelegramInputResponses` по `record.channelState` сессии (`packages/iva-core/src/server.ts:729-740`, `packages/iva-core/src/telegram.ts:660-687`) и очищает сопоставления вопроса при закрытии (`server.ts:763-779`). `sh specs/input-question-check.sh` → `OK InputQuestion: no error` (мутант `InputQuestion-state` по-прежнему ломает `AnswerNotLost`), `node specs/input-question-replay.ts` → `GONE F3`. Ниже — исторический контрпример на `75548b70`.

**Правило.** `AnswerNotLost`.
**Обещание eve.** Синтетический ответ кнопки (`eve-callback:eve:<n>`) и reply превращаются в
`requestId` + `optionId` по состоянию канала сессии, запись съедается
(`eve/packages/eve/src/public/channels/telegram/telegramChannel.ts:746-762`,
`public/channels/telegram/hitl.ts:132-158`).

**Контрпример** (`InputQuestion-state.cfg`: HITL и `respond()` вернули, колбэк и `deliver` как в
iva-core; путь тот же, что у F2): на шаге `Reply`/`DeliverTap` сопоставления нет — колбэк берёт
свежий `initialTelegramState` (`packages/iva-core/src/telegram.ts:989-997`), `adapter.deliver` —
тождество (`telegram.ts:1024`), а `resolveTelegramInputResponses` (`telegram.ts:660-687`) в коде
никто не зовёт (`git grep resolveTelegramInputResponses` — только определение). Ответ с
`requestId` `eve-callback:eve:0` не закрывает открытый `q1` — пропал.

**На коде** (`REPRODUCED F3`): после нажатия запись `eve:0 → q1/a` в состоянии сессии цела —
никто её не прочёл и не съел.

**Чем грозит.** Сейчас — ничем (вопросов нет). При возврате HITL одного `respond()` мало: без
сопоставления по сессии каждое нажатие уходит с чужим `requestId`. Оценка 3 сейчас, 8 при возврате.

**Воспроизвести.** `sh specs/input-question-check.sh` → `FINDING F3 InputQuestion-state: AnswerNotLost violated`;
`node specs/input-question-replay.ts` → `REPRODUCED F3`.

### F4 (закрыто в T2572, `08e55e4c`). Нажатие в чате без сессии заводит пустую сессию — оценка 2/10

**Статус на `origin/beta` (`7e83a0e4`, решение W1180).** Закрыто в `08e55e4c`: `from(token).respond()` без активной сессии возвращает `status: "no_active_session"` и новую сессию не создаёт (`packages/iva-core/src/server.ts:1522-1529`). `node specs/input-question-replay.ts` → `GONE F4`. Ниже — исторический разбор на `75548b70`.

Вне модели (одна сессия), найдено проигрышем. `from(token).respond()` для токена без сессии
создаёт новую пустую сессию (`packages/iva-core/src/server.ts:903-909`); в eve `respond()` без
сессии бросал «Cannot deliver inputResponses — the target session was not found»
(`eve/packages/eve/src/channel/channel-address.ts:124-127`) и сессию не заводил. Следствие: старая кнопка `eve:` в чате, где сессия сброшена, оставляет
файл пустой сессии; следующее сообщение владельца пойдёт в неё. Вреда данным нет, оценка 2.
**Воспроизвести.** `node specs/input-question-replay.ts` → `REPRODUCED F4`.

## Обещания eve из описи `ENGINE.md` по этой подсистеме

| Обещание (строка `ENGINE.md`) | Где | Покрытие |
|---|---|---|
| `ask_question` виден модели и паркует ход (вход 3; сводка ВЫКИНУТО №1) | `AskParks`, `Ask`, `Finish` | модель, F1 закрыто в T2572 (`08e55e4c`) |
| `input.requested`/`input.resolved` в канал (вход 8; класс T2334) | `Ask`, `PostQuestion`, `Resolve`, `Settle` | модель, F1 закрыто в T2572 (`08e55e4c`); обработчики Ивы — `SettleOnResolved`, мутант `no-settle` |
| `respond()` закрывает запрос и будит ход (вход 5) | `RespondDelivers`, `DeliverTap`, `Reply` | модель, F2 закрыто в T2572 (`08e55e4c`), мутант `InputQuestion-respond` |
| Кнопки HITL: `eve:` → ack → `respond()` с сопоставлением по сессии (вход 8) | `Tap`, `DeliverTap`, `MapFromSession` | модель, F3 закрыто в T2572 (`08e55e4c`), мутант `InputQuestion-state`; текст ack («Answer received.» в eve, пусто в iva-core, `telegram.ts:1006`) — вне модели: на исход не влияет |
| Reply на бота → `respond()`; без открытого запроса — сообщение (вход 8) | `Reply` (ветка run-status, `telegram-acceptance.ts:689-756`) | модель на пути Bridge, мутант `no-mirror`; после T2572 (`08e55e4c`) и прямой webhook возвращает `ignored`/`no_active_session` в обычный `send()` (`telegram.ts:966-981`), а обычный текст при открытом вопросе идёт через `freeformAnswerForMessage` (`server.ts:836-846`, `:1247-1250`), покрыто `scripts/iva-core-input-question.test.ts` |
| Открытые запросы в run-status и Trace (`run-status.ts:580`, `trace.ts:221-234`) | `MirrorStatus`, `statusPending` | модель, мутант `no-mirror` |
| Ответ снимает батч, второй ответ — обычное сообщение (eve `question-input-requests.ts:86`, `stale-input-responses.ts:71-115`) | `RemovePending`, `StaleToMessage` | модель, мутант `no-remove` |
| Новое сообщение при открытом вопросе закрывает его пропуском (eve `question-input-requests.ts:40-68`) | ветка `Reply` без run-status | модель (`ReplyIsAnswer`): в iva-core после T2572 обычный текст отвечает на открытый вопрос (`server.ts:836-846`, `:1247-1250`) |
| Кнопки модели (не `eve:`) → сообщение → новый ход | `scripts/poller/control.ts:967-1008` | ссылка: `specs/ButtonTap.tla` (`sh specs/button-tap-check.sh`); путь целиком на стороне Bridge, iva-core его только принимает как обычное `send()` (`server.ts:1504-1521`) — держит |
| Черновик хода снимается на `input.requested` (`agent/channels/telegram.ts:621-626`) | — | ссылка: `specs/TelegramProgress.tla` (`Close`/`Restore` моделируют `input.requested`); после T2572 вход жив |
| `inputResponses` в `POST /eve/v1/session/:id` (вход 6) | — | **открыто (I-19)**, вне охвата модели: `packages/iva-core/src/server.ts:1658-1676` читает только `message`/`turnPolicy`; HTTP-клиенты Ивы `inputResponses` не шлют (`git grep inputResponses -- agent scripts` — только путь Telegram) |
| `input.requested` `kind: "session-limit"` (класс T2334) | — | вне охвата: выкинуто намеренно (`d86a661a`), предела сессии нет; это подсистема предела хода (`TurnLimitCompaction.tla`) |
| `helper-snapshot`: `input.requested` → «помощник ждал ответа» (`agent/lib/helper-snapshot.ts:18-26`) | — | вне охвата: подсистема помощника (`HelperOutcome.tla`, `HelperRun.tla`); F1 закрыта в T2572 |
| Авторизация связей `authorization.*` (вход 8) | — | вне охвата: не вопрос владельцу, а вход в связь MCP — подсистема связей (вход 9) |

## Что модель не покрывает

- Одна сессия личного чата, один вопрос с двумя кнопками и ответом текстом (`allowFreeform`),
  до двух нажатий и один reply. Вопрос только с кнопками и reply на него, группы и треды — вне модели.
- Рестарты процесса вне TLA-модели; durable `pendingInputs` и повторная публикация вопроса после
  рестарта (`resumePendingInputs`, `packages/iva-core/src/server.ts:1292-1311`) покрыты
  `scripts/iva-core-input-question.test.ts`.
- Порядок обработчика канала и хука trace: после T2382 `deliverEvent` (`packages/iva-core/src/server.ts:475-495`)
  ведёт их последовательно в FIFO-очереди сессии; `PostQuestion` здесь — один шаг.
- Liveness (ход когда-нибудь продолжится) не проверяется — только безопасность.
