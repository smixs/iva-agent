---- MODULE ReminderStream ----
EXTENDS Naturals

\* REMINDER-STREAM (T2489, R292, D4849, W1078):
\* Ход напоминания с открытым потоком /eve/v1/session/:id/stream без событий turn.*/session.*:
\* - P1: если сервер по запросу состояния (/snapshot) говорит, что ход не идёт (idle) или
\*   сессии нет (missing), бегун закрывает поток и ход кончается отказом с причиной (её получает агент, ADR-0040).
\* - P2: если прежний ход того же напоминания ещё жив (server = "running") и наступает
\*   следующий тик этого напоминания, владелец получает одну строку «прошлый ход идёт N минут,
\*   /stop снимет», ход не обрывается и не дублируется.
\* - P3: законный долгий ход с живой работой (server = "running") не обрывается ничем из P1/P2
\*   (сторожа тишины и потолка по часам нет).
\* - P4 (r-19bedf, 19.12.2026, ADR-0040): обрыв транспорта (fetch undici рвёт немой поток через
\*   300 с: «terminated») не отменяет живой ход: бегун не сбрасывает сессию, а ждёт исход у
\*   сервера опросом состояния. Сервер держит пульс потока (пустая строка раз в 30 с).
\*
\* Отображение на код:
\* - ServerClosesIdleStream -> packages/iva-core/src/server.ts (GET /stream, POST /reset)
\* - StreamCloseObserved    -> scripts/lib/reminder-turn.ts:readTurnStream + settleTurn
\* - ReconcileOnTick        -> agent/lib/reminder-tick.ts:reconcileOpenRows -> SIGHUP ->
\*                             scripts/lib/reminder-turn.ts (session.status() + response.close())
\* - NotifyBusyOnTick       -> agent/lib/reminder-tick.ts:reconcileOpenRows ->
\*                             scripts/reminders/fire.ts <id> running <minutes>
\* - TransportBreaks        -> packages/iva-core/src/client.ts:readEventStream (TypeError: terminated)
\* - PollAfterBreak         -> scripts/lib/reminder-turn.ts:awaitServerOutcome
\* - MutantBreakCuts        -> бегун 0.5.20: обрыв -> throw -> finally resetSession -> cancelTurn

CONSTANTS ReconcileOnTick, NotifyBusyOnTick, ServerClosesIdleStream, Mutant

ASSUME ReconcileOnTick \in BOOLEAN
ASSUME NotifyBusyOnTick \in BOOLEAN
ASSUME ServerClosesIdleStream \in BOOLEAN
ASSUME Mutant \in {"none", "cut_live", "dup_turn", "dup_notice", "break_cuts"}

MaxTicks == 2

VARIABLES server, stream, runner, outcome, dueTicks, notifiedTicks, activeTurns, cutLive, cutByBreak
vars == <<server, stream, runner, outcome, dueTicks, notifiedTicks, activeTurns, cutLive, cutByBreak>>

TypeOK ==
  /\ server \in {"running", "idle", "missing"}
  /\ stream \in {"open", "closed", "broken"}
  /\ runner \in {"reading", "done"}
  /\ outcome \in {"none", "answer", "failed", "cancelled"}
  /\ dueTicks \in 0..MaxTicks
  /\ notifiedTicks \in 0..(MaxTicks + 1)
  /\ activeTurns \in 0..2
  /\ cutLive \in BOOLEAN
  /\ cutByBreak \in BOOLEAN

Init ==
  /\ server = "running"
  /\ stream = "open"
  /\ runner = "reading"
  /\ outcome = "none"
  /\ dueTicks = 0
  /\ notifiedTicks = 0
  /\ activeTurns = 1
  /\ cutLive = FALSE
  /\ cutByBreak = FALSE

\* Штатный итог хода (ответ или явное iva:none) с закрытием потока.
TurnFinishWithAnswer ==
  /\ server = "running" /\ runner = "reading"
  /\ server' = "idle"
  /\ stream' = "closed"
  /\ runner' = "done"
  /\ outcome' = "answer"
  /\ activeTurns' = 0
  /\ UNCHANGED <<dueTicks, notifiedTicks, cutLive>>
  /\ UNCHANGED cutByBreak

\* Штатный отказ хода (turn.failed) с закрытием потока.
TurnFailWithEvent ==
  /\ server = "running" /\ runner = "reading"
  /\ server' = "idle"
  /\ stream' = "closed"
  /\ runner' = "done"
  /\ outcome' = "failed"
  /\ activeTurns' = 0
  /\ UNCHANGED <<dueTicks, notifiedTicks, cutLive>>
  /\ UNCHANGED cutByBreak

\* Ход на сервере кончился без turn.*/session.* или сессия пропала (404 / reset / cold idle).
\* При ServerClosesIdleStream сервер сам закрывает /stream; при залипшем HTTP-потоке
\* (ServerClosesIdleStream = FALSE) поток остаётся открытым до сверки на тике.
ServerTurnSilentlyEnds ==
  /\ server = "running" /\ runner = "reading"
  /\ server' \in {"idle", "missing"}
  /\ stream' = IF ServerClosesIdleStream THEN "closed" ELSE stream
  /\ UNCHANGED <<runner, outcome, dueTicks, notifiedTicks, activeTurns, cutLive>>
  /\ UNCHANGED cutByBreak

\* Закрытие потока без терминального события: бегун завершает ход отказом с причиной (её получает агент, ADR-0040).
StreamCloseObserved ==
  /\ runner = "reading" /\ stream = "closed"
  /\ runner' = "done"
  /\ outcome' = "failed"
  /\ activeTurns' = 0
  /\ UNCHANGED <<server, stream, dueTicks, notifiedTicks, cutLive>>
  /\ UNCHANGED cutByBreak

\* Явный /stop владельца: отменяет ход, закрывает поток.
OwnerStop ==
  /\ runner = "reading"
  /\ server' = "idle"
  /\ stream' = "closed"
  /\ runner' = "done"
  /\ outcome' = "cancelled"
  /\ activeTurns' = 0
  /\ UNCHANGED <<dueTicks, notifiedTicks, cutLive>>
  /\ UNCHANGED cutByBreak

\* Следующий плановый тик этого напоминания (cron nextRunAtMs <= nowMs).
NextReminderTick ==
  /\ runner = "reading" /\ dueTicks < MaxTicks
  /\ dueTicks' = dueTicks + 1
  /\ activeTurns' = IF Mutant = "dup_turn" /\ activeTurns < 2 THEN activeTurns + 1 ELSE activeTurns
  /\ UNCHANGED <<server, stream, runner, outcome, notifiedTicks, cutLive>>
  /\ UNCHANGED cutByBreak

\* Сверка состояния у сервера по тику напоминания (не по счётчику тишины):
\* - P1: сервер говорит idle/missing -> бегун закрывает поток, отказ с причиной (её получает агент, ADR-0040).
\* - P2: сервер говорит running и пришёл новый тик -> одна строка владельцу, ход не тронут.
TickReconcileDead ==
  /\ runner = "reading"
  /\ server \in {"idle", "missing"}
  /\ ReconcileOnTick
  /\ stream' = "closed"
  /\ runner' = "done"
  /\ outcome' = "failed"
  /\ activeTurns' = 0
  /\ UNCHANGED <<server, dueTicks, notifiedTicks, cutLive>>
  /\ UNCHANGED cutByBreak

TickNotifyBusy ==
  /\ runner = "reading"
  /\ server = "running"
  /\ NotifyBusyOnTick
  /\ \/ /\ notifiedTicks < dueTicks
        /\ notifiedTicks' = dueTicks
     \/ /\ Mutant = "dup_notice"
        /\ dueTicks > 0 /\ notifiedTicks = dueTicks /\ notifiedTicks <= MaxTicks
        /\ notifiedTicks' = notifiedTicks + 1
  /\ UNCHANGED <<server, stream, runner, outcome, dueTicks, activeTurns, cutLive>>
  /\ UNCHANGED cutByBreak

\* Мутант: ошибочный обрыв живого хода (например, сторожем тишины или неверной сверкой).
MutantCutLive ==
  /\ Mutant = "cut_live"
  /\ runner = "reading" /\ server = "running"
  /\ cutLive' = TRUE
  /\ stream' = "closed"
  /\ runner' = "done"
  /\ outcome' = "failed"
  /\ activeTurns' = 0
  /\ UNCHANGED <<server, dueTicks, notifiedTicks>>
  /\ UNCHANGED cutByBreak

\* P4: клиент потерял поток (undici bodyTimeout на немом потоке), ход на сервере жив.
TransportBreaks ==
  /\ runner = "reading" /\ server = "running" /\ stream = "open"
  /\ stream' = "broken"
  /\ UNCHANGED <<server, runner, outcome, dueTicks, notifiedTicks, activeTurns, cutLive, cutByBreak>>

\* P4: бегун после обрыва опрашивает сервер; ход кончился — итог (здесь: отказ с причиной).
\* Пока ход идёт, опрос ничего не меняет (пульс чата); ответ хода — TurnFinishWithAnswer.
PollAfterBreak ==
  /\ runner = "reading" /\ stream = "broken"
  /\ server \in {"idle", "missing"}
  /\ stream' = "closed"
  /\ runner' = "done"
  /\ outcome' = "failed"
  /\ activeTurns' = 0
  /\ UNCHANGED <<server, dueTicks, notifiedTicks, cutLive, cutByBreak>>

\* Мутант 0.5.20: обрыв потока = провал, finally сбрасывает сессию, сброс гасит живой ход.
MutantBreakCuts ==
  /\ Mutant = "break_cuts"
  /\ runner = "reading" /\ stream = "broken" /\ server = "running"
  /\ cutByBreak' = TRUE
  /\ server' = "idle"
  /\ stream' = "closed"
  /\ runner' = "done"
  /\ outcome' = "failed"
  /\ activeTurns' = 0
  /\ UNCHANGED <<dueTicks, notifiedTicks, cutLive>>

Next ==
  \/ TurnFinishWithAnswer
  \/ TurnFailWithEvent
  \/ ServerTurnSilentlyEnds
  \/ StreamCloseObserved
  \/ OwnerStop
  \/ NextReminderTick
  \/ TickReconcileDead
  \/ TickNotifyBusy
  \/ MutantCutLive
  \/ TransportBreaks
  \/ PollAfterBreak
  \/ MutantBreakCuts

Spec == Init /\ [][Next]_vars

\* Слабая справедливость только на наблюдатель закрытия потока и на тик напоминания:
\* живой ход НЕ обязан сам закончиться, и владелец НЕ обязан нажимать /stop.
FairSpec ==
  /\ Spec
  /\ WF_vars(StreamCloseObserved)
  /\ WF_vars(NextReminderTick)
  /\ WF_vars(TickReconcileDead)
  /\ WF_vars(TickNotifyBusy)
  /\ WF_vars(PollAfterBreak)

\* Безопасность:
\* P3: живой ход никогда не обрывается сверкой или тишиной.
LiveWorkNotCut == ~cutLive
\* P4: обрыв транспорта не отменяет живой ход (r-19bedf).
TransportBreakKeepsLiveTurn == ~cutByBreak
\* P2: следующий тик не дублирует идущий ход.
NoDuplicateTurn == activeTurns <= 1
\* P2: не более одной строки уведомления за каждый наступивший тик.
OneNoticePerTick == notifiedTicks <= dueTicks
\* Бегун не завершается молча и не оставляет открытый поток.
DoneHasOutcome == runner = "done" => (outcome # "none" /\ stream = "closed")

\* Живость (T2489 п.1):
\* Каждый ход напоминания рано или поздно кончается итогом/отказом или виден владельцу как идущий.
TurnVisibleOrEnded == <>(runner = "done" \/ notifiedTicks > 0)
\* P1: если сервер сказал, что ход не идёт или сессии нет, бегун обязан закрыть поток и завершить ход.
DeadServerEndsTurn == (server # "running") ~> (runner = "done")
====
