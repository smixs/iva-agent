---- MODULE InputQuestion ----
\* Вопрос владельцу посреди хода (HITL, R280-B T2339): модель хочет выбора владельца →
\* ask_question → ход паркуется, input.requested → Ива рисует вопрос с кнопками → нажатие или
\* reply → respond() → ответ сессии → input.resolved → ход продолжается с ответом.
\* Обещание eve (951deb0c) против кода iva-core (75548b70; packages/iva-core/src там тот же,
\* что на c3835f97). Пути от корня репозитория: eve — eve/packages/eve/src/…, iva-core —
\* packages/iva-core/src/…, Ива — agent/… и scripts/…
\*
\* Охват: одна сессия личного чата на пути Bridge, один вопрос с двумя кнопками и ответом
\* текстом (allowFreeform), до MaxTaps нажатий и один reply владельца. Кнопки, написанные
\* моделью (не `eve:`), идут другим путём — тап становится сообщением и новым ходом
\* (scripts/poller/control.ts:967-1008); это specs/ButtonTap.tla, здесь не повторяется.
\*
\* Где iva-core и eve расходятся — константа. TRUE — как в eve, FALSE — как в iva-core:
\*   AskParks        ask_question виден модели и паркует ход: батч ожидания, input.requested,
\*                   turn.completed + session.waiting
\*                   (eve harness/tools.ts:61-70, harness/tool-loop.ts:2840-2892).
\*                   iva-core: в списке инструментов его нет (tool-broker.ts:301-338, список
\*                   уходит модели в tool-loop.ts:324), грант без onAskQuestion
\*                   (server.ts:541-549), вызов падает в «Unknown tool» (tool-broker.ts:498,
\*                   :526); событий input.* сервер не шлёт (server.ts:497-662).
\*   RespondDelivers respond() передаёт ответы сессии (eve channel/channel-address.ts:169-174).
\*                   iva-core: server.ts:870 и :901-910 отвечают accepted, ответы не читают.
\*   MapFromSession  синтетический ответ (`eve:<n>` кнопки, reply на вопрос) превращается в
\*                   requestId+optionId по состоянию канала СЕССИИ, запись съедается
\*                   (eve public/channels/telegram/telegramChannel.ts:746-762,
\*                   public/channels/telegram/hitl.ts:132-158).
\*                   iva-core: колбэк берёт свежий initialTelegramState (telegram.ts:989-997),
\*                   deliver — тождество (telegram.ts:1024), resolveTelegramInputResponses
\*                   (telegram.ts:660-687) никто не зовёт.
\* Код Ивы, который ждёт событий input.*, есть и в iva-core (TRUE везде; FALSE — мутант):
\*   SettleOnResolved  обработчик input.resolved снимает кнопки и сопоставления
\*                     (agent/channels/telegram.ts:635-655, agent/lib/telegram-question.ts:349-388).
\*   MirrorStatus      хук trace пишет открытые запросы в run-status, по ним Bridge решает,
\*                     reply — ответ или новое сообщение (agent/hooks/trace.ts:221-237, :533;
\*                     agent/lib/run-status.ts:591-630; agent/lib/telegram-acceptance.ts:689-725).
\*   RemovePending     ответ снимает батч ожидания (eve harness/hitl/question-input-requests.ts:86).
\*
\* Обработчики событий канала — отдельные шаги (PostQuestion, Settle): в iva-core их зовут
\* без ожидания (server.ts:497-503). Гонка двух обработчиков за одно состояние канала — модель
\* «Доставка событий каналу», не эта.
EXTENDS Naturals, FiniteSets

CONSTANTS
  MaxTaps,          \* сколько нажатий кнопок вопроса
  AskParks,         \* TRUE — eve; FALSE — iva-core
  RespondDelivers,  \* TRUE — eve; FALSE — iva-core
  MapFromSession,   \* TRUE — eve; FALSE — iva-core
  SettleOnResolved, \* TRUE — код Ивы; FALSE — мутант
  MirrorStatus,     \* TRUE — код Ивы; FALSE — мутант
  RemovePending     \* TRUE — eve; FALSE — мутант

Buttons == {"A", "B"}
TapIds == 1..MaxTaps
ReplyId == 0          \* номер reply владельца в lost
NoButton == "none"

VARIABLES
  phase,         \* ход: "running" | "parked" | "continuing" | "done"
  intent,        \* решение модели в первом ходе: "none" | "ask" | "answer"
  asked,         \* вопрос задан: сессия держит батч ожидания
  pending,       \* батч ожидания открыт (requestId ждёт ответа)
  reqEvt,        \* input.requested: "none" | "emitted" | "handled"
  resEvt,        \* input.resolved: "none" | "emitted" | "handled"
  shown,         \* вопрос с живыми кнопками на экране владельца
  mapping,       \* hitlCallbacks в состоянии канала сессии: кнопки, которые ещё сопоставимы
  freeform,      \* pendingFreeformReplies: reply на вопрос сопоставим
  statusPending, \* run-status помнит открытый запрос этой сессии
  taps,          \* сколько нажатий уже было
  tapBtn,        \* какая кнопка у нажатия
  inflight,      \* нажатия между ack и respond(): waitUntil(dispatchCb)
  replied,       \* владелец ответил reply на вопрос
  resolvedBy,    \* чем закрыт вопрос: "none" | "tap" | "reply" | "dismiss"
  answers,       \* сколько раз ответ владельца продолжил ход
  newTurns,      \* сколько сообщений владельца стали отдельным ходом
  lost           \* ответы владельца, принятые каналом и пропавшие при открытом вопросе

vars == <<phase, intent, asked, pending, reqEvt, resEvt, shown, mapping, freeform,
          statusPending, taps, tapBtn, inflight, replied, resolvedBy, answers, newTurns, lost>>

TypeOK ==
  /\ phase \in {"running", "parked", "continuing", "done"}
  /\ intent \in {"none", "ask", "answer"}
  /\ asked \in BOOLEAN
  /\ pending \in BOOLEAN
  /\ reqEvt \in {"none", "emitted", "handled"}
  /\ resEvt \in {"none", "emitted", "handled"}
  /\ shown \in BOOLEAN
  /\ mapping \subseteq Buttons
  /\ freeform \in BOOLEAN
  /\ statusPending \in BOOLEAN
  /\ taps \in 0..MaxTaps
  /\ tapBtn \in [TapIds -> Buttons \cup {NoButton}]
  /\ inflight \subseteq TapIds
  /\ replied \in BOOLEAN
  /\ resolvedBy \in {"none", "tap", "reply", "dismiss"}
  /\ answers \in 0..(MaxTaps + 1)
  /\ newTurns \in 0..(MaxTaps + 1)
  /\ lost \subseteq (TapIds \cup {ReplyId})

\* Сообщение владельца в Telegram начало ход (server.ts:454-510: beginTurn, turn.started).
Init ==
  /\ phase = "running"
  /\ intent = "none"
  /\ asked = FALSE
  /\ pending = FALSE
  /\ reqEvt = "none"
  /\ resEvt = "none"
  /\ shown = FALSE
  /\ mapping = {}
  /\ freeform = FALSE
  /\ statusPending = FALSE
  /\ taps = 0
  /\ tapBtn = [t \in TapIds |-> NoButton]
  /\ inflight = {}
  /\ replied = FALSE
  /\ resolvedBy = "none"
  /\ answers = 0
  /\ newTurns = 0
  /\ lost = {}

\* Модель решает, нужен ли ей выбор владельца (абстракция шага модели, tool-loop.ts:230-361).
Decide ==
  /\ phase = "running"
  /\ intent = "none"
  /\ intent' \in {"ask", "answer"}
  /\ UNCHANGED <<phase, asked, pending, reqEvt, resEvt, shown, mapping, freeform,
                 statusPending, taps, tapBtn, inflight, replied, resolvedBy, answers,
                 newTurns, lost>>

\* Модель зовёт ask_question. eve: инструмент без execute, шаг кладёт батч ожидания в сессию,
\* шлёт input.requested и эпилог хода (harness/tool-loop.ts:2840-2892). iva-core: шага нет —
\* инструмента нет в списке (tool-broker.ts:301-338), onAskQuestion не задан (server.ts:541-549).
\* Допущение: модель, которой нужен выбор и которая видит ask_question, его зовёт.
Ask ==
  /\ phase = "running"
  /\ intent = "ask"
  /\ AskParks
  /\ asked' = TRUE
  /\ pending' = TRUE
  /\ reqEvt' = "emitted"
  /\ phase' = "parked"
  /\ UNCHANGED <<intent, resEvt, shown, mapping, freeform, statusPending, taps, tapBtn,
                 inflight, replied, resolvedBy, answers, newTurns, lost>>

\* Ход кончается итогом модели: turn.completed и session.waiting (server.ts:597-612).
\* В первом ходе с intent = "ask" и без AskParks модель пишет итог без выбора владельца:
\* ask_question ей не виден, а вызов по памяти даёт «Unknown tool» (tool-broker.ts:526).
\* Продолжение после ответа ("continuing") кончается так же.
Finish ==
  /\ \/ /\ phase = "running"
        /\ intent # "none"
        /\ ~(intent = "ask" /\ AskParks)
     \/ phase = "continuing"
  /\ phase' = "done"
  /\ UNCHANGED <<intent, asked, pending, reqEvt, resEvt, shown, mapping, freeform,
                 statusPending, taps, tapBtn, inflight, replied, resolvedBy, answers,
                 newTurns, lost>>

\* Обработчик input.requested: Ива снимает черновик хода и шлёт вопрос
\* (agent/channels/telegram.ts:616-633 → agent/lib/telegram-question.ts:312-337);
\* renderTelegramInputRequest кладёт `eve:<n>` → (requestId, optionId) в состояние канала
\* (telegram.ts:592-614), registerTelegramFreeformPrompt — reply (telegram.ts:626-634);
\* сессия сохраняется после обработчика (server.ts:408). Хук trace пишет открытый запрос в
\* run-status (agent/hooks/trace.ts:221-237 → agent/lib/run-status.ts:591-630).
PostQuestion ==
  /\ reqEvt = "emitted"
  /\ reqEvt' = "handled"
  /\ shown' = TRUE
  /\ mapping' = Buttons
  /\ freeform' = TRUE
  /\ statusPending' = (MirrorStatus \/ statusPending)
  /\ UNCHANGED <<phase, intent, asked, pending, resEvt, taps, tapBtn, inflight, replied,
                 resolvedBy, answers, newTurns, lost>>

\* Ответ закрыл открытый вопрос: батч снят (eve harness/hitl/question-input-requests.ts:71-87),
\* input.resolved (harness/tool-loop.ts:915-935), ход продолжается с ответом в истории
\* (harness/tool-loop.ts:962). В iva-core этого шага нет: respond() пуст (server.ts:901-910).
Resolve(by) ==
  /\ pending' = IF RemovePending THEN FALSE ELSE pending
  /\ answers' = answers + 1
  /\ resolvedBy' = by
  /\ resEvt' = "emitted"
  /\ phase' = "continuing"
  /\ UNCHANGED newTurns

\* Ответ не к открытому вопросу (кнопка уже отвеченного вопроса): eve делает из него обычное
\* сообщение (harness/tool-loop.ts:643-660, harness/stale-input-responses.ts:71-115), это ход.
\* iva-core: шага нет — до разбора ответа дело не доходит (server.ts:870, :901-910).
StaleToMessage ==
  /\ newTurns' = newTurns + 1
  /\ UNCHANGED <<pending, answers, resolvedBy, resEvt, phase>>

\* Нажатие кнопки `eve:<n>`: Bridge пропускает колбэк eve мимо своих кнопок
\* (scripts/poller/control.ts:764, :796, :805-807) на /eve/v1/telegram
\* (scripts/poller/deliver.ts:73-75); iva-core гасит спиннер и ставит respond в waitUntil
\* (telegram.ts:999-1013).
Tap(b) ==
  /\ shown
  /\ taps < MaxTaps
  /\ taps' = taps + 1
  /\ tapBtn' = [tapBtn EXCEPT ![taps + 1] = b]
  /\ inflight' = inflight \cup {taps + 1}
  /\ UNCHANGED <<phase, intent, asked, pending, reqEvt, resEvt, shown, mapping, freeform,
                 statusPending, replied, resolvedBy, answers, newTurns, lost>>

\* respond([eve-callback:<n>]) доходит до движка (telegram.ts:1007).
\* iva-core: server.ts:901-910 возвращает сессию, ответ выброшен; при открытом вопросе — потеря.
\* eve: deliver сопоставляет по состоянию сессии и съедает запись (telegramChannel.ts:746-762,
\* hitl.ts:141-144); без записи — undefined, ответ выброшен (telegramChannel.ts:756-759).
DeliverTap(t) ==
  /\ t \in inflight
  /\ inflight' = inflight \ {t}
  /\ LET b == tapBtn[t]
         mapped == RespondDelivers /\ MapFromSession /\ b \in mapping
     IN IF mapped
        THEN /\ mapping' = mapping \ {b}
             /\ IF pending THEN Resolve("tap") ELSE StaleToMessage
             /\ UNCHANGED lost
        ELSE /\ lost' = IF pending THEN lost \cup {t} ELSE lost
             /\ UNCHANGED <<mapping, pending, answers, resolvedBy, resEvt, phase, newTurns>>
  /\ UNCHANGED <<intent, asked, reqEvt, shown, freeform, statusPending, taps, tapBtn,
                 replied>>

\* Reply владельца на вопрос. Bridge шлёт сообщение на маршрут приёма
\* (scripts/poller/deliver.ts:73-75); iva-core делает из reply ответ (telegram.ts:955-973), Ива
\* оборачивает respond (agent/lib/telegram-acceptance.ts:683-769): нет открытого запроса в
\* run-status — reply уходит новым сообщением (:689-725, iva-core ставит ход, server.ts:681-694;
\* eve при одном открытом вопросе закрывает его как пропущенный и продолжает ход этим сообщением,
\* harness/hitl/question-input-requests.ts:40-68); есть — active.respond (:731).
Reply ==
  /\ shown
  /\ ~replied
  /\ replied' = TRUE
  /\ IF ~statusPending
     THEN /\ IF pending
             THEN /\ pending' = FALSE
                  /\ resolvedBy' = "dismiss"
                  /\ resEvt' = "emitted"
                  /\ phase' = "continuing"
                  /\ UNCHANGED newTurns
             ELSE /\ newTurns' = newTurns + 1
                  /\ UNCHANGED <<pending, resolvedBy, resEvt, phase>>
          /\ UNCHANGED <<answers, freeform, lost>>
     ELSE LET mapped == RespondDelivers /\ MapFromSession /\ freeform
          IN IF mapped
             THEN /\ freeform' = FALSE
                  /\ IF pending THEN Resolve("reply") ELSE StaleToMessage
                  /\ UNCHANGED lost
             ELSE /\ lost' = IF pending THEN lost \cup {ReplyId} ELSE lost
                  /\ UNCHANGED <<freeform, pending, answers, resolvedBy, resEvt, phase,
                                 newTurns>>
  /\ UNCHANGED <<intent, asked, reqEvt, shown, mapping, statusPending, taps, tapBtn,
                 inflight>>

\* Обработчик input.resolved (iva-core зовёт его из dispatchChannelEvent, server.ts:373-412, и
\* сохраняет сессию после него, :408): Ива снимает сопоставления вопроса и кнопки, пишет «Выбрано: …»
\* (agent/channels/telegram.ts:635-655 → agent/lib/telegram-question.ts:349-388); хук trace
\* снимает открытый запрос в run-status (agent/hooks/trace.ts:221-237).
Settle ==
  /\ resEvt = "emitted"
  /\ resEvt' = "handled"
  /\ shown' = IF SettleOnResolved THEN FALSE ELSE shown
  /\ mapping' = IF SettleOnResolved THEN {} ELSE mapping
  /\ freeform' = IF SettleOnResolved THEN FALSE ELSE freeform
  /\ statusPending' = IF MirrorStatus THEN FALSE ELSE statusPending
  /\ UNCHANGED <<phase, intent, asked, pending, reqEvt, taps, tapBtn, inflight, replied,
                 resolvedBy, answers, newTurns, lost>>

Next ==
  \/ Decide
  \/ Ask
  \/ Finish
  \/ PostQuestion
  \/ \E b \in Buttons : Tap(b)
  \/ \E t \in TapIds : DeliverTap(t)
  \/ Reply
  \/ Settle

Spec == Init /\ [][Next]_vars

\* Ход, которому нужен выбор владельца, не кончается итогом без вопроса.
NoGuessWhenAsking == ~(phase = "done" /\ intent = "ask" /\ ~asked)

\* Ответ владельца на открытый вопрос (кнопка или reply), принятый каналом, не пропадает молча.
AnswerNotLost == lost = {}

\* Вопрос отвечен не больше одного раза: второе нажатие не продолжает ход второй раз.
AnswerOnce == answers <= 1

\* Живые кнопки на экране только у открытого вопроса (или пока его input.resolved в пути).
NoLiveButtonsAfterAnswer == shown => (pending \/ resEvt = "emitted")

\* Reply на открытый вопрос — ответ на него, а не новое сообщение, закрывающее вопрос пропуском.
ReplyIsAnswer == resolvedBy # "dismiss"
====
