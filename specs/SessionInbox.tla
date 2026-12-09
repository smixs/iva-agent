---- MODULE SessionInbox ----
\* Входящий ящик сессии iva-core и догоняющие сообщения (R280-B INBOX, T2338): что происходит
\* с сообщением владельца, принятым send(), пока в той же сессии идёт ход или /compact.
\* Обещания eve — docs/state-machines/ENGINE.md, вход 5 («Входящий ящик сессии»,
\* «Политика по умолчанию», «Сброс»), вход 6 (turnPolicy), P2 «Очередь сессии».
\*
\* Модель описывает код, не замысел. Коммит сверки iva-core — 75548b70 (origin/beta; файлы
\* packages/iva-core/src те же, что на c3835f97). Строки ниже — на этом коммите.
\*
\* Граница. Модель начинается в send() iva-core: сообщение уже принято каналом (Bridge
\* получает 204 «turn» и снимает его со своего хранения: agent/lib/telegram-acceptance.ts:792-828).
\* Что было до send() — inbox и курсоры Bridge (MultiBotPoll.tla), очередь Bridge, склейка
\* пачкой в режиме «Очередь» и ledger update_id (QueueDrain.tla) — в модель не входит. Сессия
\* одна (один чат); сброс даёт новую сессию того же чата: эпоха e. Время, содержимое сообщений,
\* события канала и их порядок (T2342), свёртка контекста (AcpCompactionRotation.tla, T2340)
\* не описаны. Свойств живости нет.
\*
\* Действие модели -> файл:строка (packages/iva-core/src, если не сказано иное)
\*   Accept(p)     send() канала server.ts:883-899 (resolveByToken ?? create, enqueueSessionTurn
\*                 :898); send() API сессии :864-869; HTTP :1009, :1029, :1149. Bridge задаёт p
\*                 из настроек: agent/lib/telegram-acceptance.ts:668-679,
\*                 agent/lib/telegram-acceptance-wire.ts:24-28 («queue» или «steer»); прямой
\*                 webhook telegram.ts:975-981 и POST /eve/v1/session/:id без turnPolicy — p = "none".
\*                 enqueueSessionTurn server.ts:681-694: steer/cancel сначала отменяют идущий ход
\*                 (:686-688 -> sessions.ts:222-233), потом enqueueSessionOp :665-679. Есть хвост в
\*                 sessionQueues — операция встаёт за ним (:670, prev.then(fn)); хвоста нет — fn()
\*                 вызывается синхронно внутри send(), и синхронный пролог runSessionTurn
\*                 (:459-489: beginTurn sessions.ts:196-208, push :488, save :489) идёт тем же шагом.
\*   Advance(e)    микрозадача после конца прошлой операции: prev.catch(() => undefined).then(fn)
\*                 (:670). Ход: пролог runSessionTurn :459-489. Сессия сброшена — beginTurn бросает
\*                 «Session not found» (sessions.ts:201-202), ошибку глотает .catch (:690-692):
\*                 сообщение снято без события. /compact сброшенной сессии — no_active_session
\*                 (:709-711).
\*   FinishTurn    исход runSessionTurn :564-659: возврат с cancelled (проверки отмены
\*                 tool-loop.ts:231-232, :264-265, :339-340), record.messages = result.messages
\*                 :583 (result.messages — копия истории с сообщением, tool-loop.ts:222);
\*                 исключение — сбой модели или отмена исключением :614-655, record.messages
\*                 остаётся с сообщением из :488; finally — endTurn :656-659.
\*   FinishCompact конец fn в compactSessionNow (:707-860); хвост очереди снимается :673-677.
\*   Cancel        /stop: session.cancel :871 или from(token).cancel :920-923 -> cancelTurn
\*                 sessions.ts:222-233 (abort только идущего хода).
\*   Reset         /new: session.reset :873 или from(token).reset :916-919 -> sessions.ts:243-259
\*                 (abort идущего хода, файл и токены удалены; следующее send() создаёт новую
\*                 сессию :890-897).
\*   Compact       /compact: :874 или :912-915 -> compactSessionNow :703-707 (та же цепочка).
\*   Restart(k)    перезапуск процесса: sessionQueues (:664) и activeTurns (sessions.ts:46) живут в
\*                 памяти и пропадают; record на диске; холодная загрузка running -> idle
\*                 (sessions.ts:84-88). k = "planned" — отложенный перезапуск Ивы
\*                 (DeferredRestart.tla, OnlyIdle: только когда чат свободен); k = "crash" — сбой,
\*                 kill, OOM, ручной restart в любой момент.
\*
\* Атомарность. HTTP-запросы (Accept, Cancel, Reset, Compact) — макрозадачи; конец операции и
\* начало следующей в цепочке — микрозадачи одной цепочки промисов, между ними запрос не
\* вклинивается. Поэтому окружение ходит только в состоянии Quiet. Ход между Advance и
\* FinishTurn — одна фаза: точки ожидания внутри хода (инструкции, модель, инструменты) модель
\* не различает, отмена ставит флаг ab, а исход выбирает FinishTurn.
\*
\* Переключатели кода. В SessionInbox.cfg — iva-core на 75548b70; каждый свидетель снимает один.
\*   Chain            цепочка sessionQueues (server.ts:665-679); FALSE — ход стартует сразу
\*   PushAtBegin      сообщение пишется в историю в прологе (:488-489); FALSE — только из
\*                    result.messages после возврата (:583)
\*   SteerCancel      steer отменяет идущий ход (:686-688)
\*   NoPolicySteer    send() без turnPolicy отменяет ход, как steer в eve; в iva-core FALSE (:686)
\*   SteerJumps       мутант: steer встаёт в голову цепочки, а не в хвост
\*   RequeueCancelled мутант: отменённый ход возвращает своё сообщение в голову цепочки
\*   PlannedOnlyIdle  отложенный перезапуск ждёт свободный чат (DeferredRestart.tla OnlyIdle)
\*   Coalesce         eve: всё накопленное за ход — один следующий ход
\*                    (eve/packages/eve/src/execution/parked-delivery-wait.ts:270-298 на 951deb0c)
\*   Durable          eve: ящик сессии — durable workflow и переживает перезапуск процесса
\*                    (agent/lib/telegram-acceptance.ts:559-562 опирается на это: «durable FIFO replay»)
\*   DurableInbox     iva-core после T2468 (I-11): принятое за ходом или /compact сообщение
\*                    пишется в record.pendingTurns до accepted (sessions.ts enqueuePendingTurn,
\*                    server.ts enqueueSessionTurn), снимается атомарно с push в record.messages
\*                    в прологе runSessionTurn, а при старте startIvaServer (resumePendingTurns)
\*                    доигрывается в порядке FIFO; идущий ход обрывается (running -> idle),
\*                    /compact в памяти и сброшенные сессии (reset удаляет файл) не восстанавливаются.
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  N,              \* сколько сообщений владельца
  Policies,       \* с какими turnPolicy приходит send(): подмножество {"queue", "steer", "none"}
  MaxCompacts,    \* /compact
  MaxCancels,     \* /stop
  MaxResets,      \* /new
  MaxPlanned,     \* отложенные перезапуски
  MaxCrashes,     \* перезапуски в любой момент
  Chain, PushAtBegin, SteerCancel, NoPolicySteer, SteerJumps, RequeueCancelled,
  PlannedOnlyIdle, Coalesce, Durable, DurableInbox

ASSUME N \in Nat \ {0}
ASSUME Policies \subseteq {"queue", "steer", "none"} /\ Policies # {}
ASSUME {MaxCompacts, MaxCancels, MaxResets, MaxPlanned, MaxCrashes} \subseteq Nat
ASSUME {Chain, PushAtBegin, SteerCancel, NoPolicySteer, SteerJumps, RequeueCancelled,
        PlannedOnlyIdle, Coalesce, Durable, DurableInbox} \subseteq BOOLEAN

Msgs == 1..N
Epochs == 0..MaxResets
Range(s) == {s[i] : i \in DOMAIN s}

\* Обещание eve: steer и отсутствие политики (умолчание eve — steer,
\* eve/packages/eve/src/channel/types.ts:197-200) перебивают ход.
EveSteer(p) == p \in {"steer", "none"}
\* Что делает код: server.ts:686 отменяет ход при "cancel" или "steer".
ImplCancels(p) == SteerCancel /\ (p = "steer" \/ (p = "none" /\ NoPolicySteer))

\* Операция цепочки: ход с сообщениями ms или /compact; ab — abort её AbortController.
TurnOp(ms) == [k |-> "turn", ms |-> ms, ab |-> FALSE]
CompactOp == [k |-> "compact", ms |-> <<>>, ab |-> FALSE]
Abort(S) == {IF o.k = "turn" THEN [o EXCEPT !.ab = TRUE] ELSE o : o \in S}

RECURSIVE Flat(_)
Flat(s) == IF s = <<>> THEN <<>> ELSE Head(s).ms \o Flat(Tail(s))

\* Первая /compact в цепочке; 0 — нет.
FirstCompact(s) == IF \E i \in DOMAIN s : s[i].k = "compact"
                     THEN CHOOSE i \in DOMAIN s : s[i].k = "compact" /\ \A j \in 1..(i - 1) : s[j].k # "compact"
                     ELSE 0

\* Ожидающие ходы в ящике сессии (record.pendingTurns): переживают перезапуск без /compact.
KeepTurns(s) == SelectSeq(s, LAMBDA o : o.k = "turn")

VARIABLES
  arrived,     \* сколько сообщений принято send(); id сообщения = номер принятия
  pol,         \* turnPolicy каждого сообщения; "-" — ещё не пришло
  epoch,       \* сессия чата сейчас: сброс даёт новую
  chain,       \* [Epochs -> Seq(op)]: операции, ждущие в sessionQueues
  run,         \* [Epochs -> SUBSET op]: идущие операции (код держит не больше одной)
  hist,        \* [Epochs -> Seq(Msgs)]: сообщения владельца в record.messages на диске
  begun,       \* сколько ходов начато с этим сообщением
  dropped,     \* сообщения, снятые сбросом сессии (eve снимает их так же)
  compacts, cancels, resets, planned, crashes,
  \* призраки обещаний eve, проверяемые в момент шага
  coalesceBad,     \* ход начался, а за ним в цепочке ждёт ещё сообщение
  steerBad,        \* ход начался, а за ним ждёт сообщение, которое по обещанию eve перебивает
  steerCancelBad   \* сообщение, которое по обещанию eve перебивает, не отменило идущий ход

vars == <<arrived, pol, epoch, chain, run, hist, begun, dropped,
          compacts, cancels, resets, planned, crashes,
          coalesceBad, steerBad, steerCancelBad>>

Init ==
  /\ arrived = 0
  /\ pol = [m \in Msgs |-> "-"]
  /\ epoch = 0
  /\ chain = [e \in Epochs |-> <<>>]
  /\ run = [e \in Epochs |-> {}]
  /\ hist = [e \in Epochs |-> <<>>]
  /\ begun = [m \in Msgs |-> 0]
  /\ dropped = {}
  /\ compacts = 0 /\ cancels = 0 /\ resets = 0 /\ planned = 0 /\ crashes = 0
  /\ coalesceBad = FALSE /\ steerBad = FALSE /\ steerCancelBad = FALSE

\* Между концом операции и началом следующей запрос не вклинивается (микрозадачи).
Quiet == \A e \in Epochs : ~(run[e] = {} /\ chain[e] # <<>>)
Busy(e) == run[e] # {} \/ chain[e] # <<>>

\* Ход начинается: пролог runSessionTurn пишет сообщения в историю и сохраняет запись.
BeginTurn(e, ms) ==
  /\ run' = [run EXCEPT ![e] = {TurnOp(ms)}]
  /\ hist' = IF PushAtBegin THEN [hist EXCEPT ![e] = @ \o ms] ELSE hist
  /\ begun' = [m \in Msgs |-> IF m \in Range(ms) THEN begun[m] + 1 ELSE begun[m]]

\* Призраки в момент начала хода: что осталось ждать за ним.
MarkBegin(rest) ==
  /\ coalesceBad' = (coalesceBad \/ \E i \in 1..Len(rest) : rest[i].k = "turn")
  /\ steerBad' = (steerBad \/ \E i \in 1..Len(rest) :
                    rest[i].k = "turn" /\ \E m \in Range(rest[i].ms) : EveSteer(pol[m]))

Accept(p) ==
  /\ Quiet
  /\ arrived < N
  /\ LET m == arrived + 1
         e == epoch
         run1 == IF ImplCancels(p) THEN Abort(run[e]) ELSE run[e]
         op == TurnOp(<<m>>)
     IN /\ arrived' = m
        /\ pol' = [pol EXCEPT ![m] = p]
        /\ steerCancelBad' = (steerCancelBad \/
                               (EveSteer(p) /\ \E o \in run1 : o.k = "turn" /\ ~o.ab))
        /\ IF Chain /\ Busy(e)
             THEN /\ chain' = [chain EXCEPT ![e] =
                                 IF SteerJumps /\ p = "steer" THEN <<op>> \o @ ELSE Append(@, op)]
                  /\ run' = [run EXCEPT ![e] = run1]
                  /\ UNCHANGED <<hist, begun>>
             ELSE /\ run' = [run EXCEPT ![e] = run1 \cup {op}]
                  /\ hist' = IF PushAtBegin THEN [hist EXCEPT ![e] = Append(@, m)] ELSE hist
                  /\ begun' = [begun EXCEPT ![m] = @ + 1]
                  /\ UNCHANGED chain
  /\ UNCHANGED <<epoch, dropped, compacts, cancels, resets, planned, crashes,
                 coalesceBad, steerBad>>

Advance(e) ==
  /\ run[e] = {} /\ chain[e] # <<>>
  /\ LET s == chain[e]
         \* iva-core: голова цепочки. eve (Coalesce): сначала команда сессии
         \* (parked-delivery-wait.ts:152-155), иначе все накопленные доставки одним ходом
         \* (:163-171, :270-298); 0 — взять всю цепочку.
         pick == IF ~Coalesce THEN 1 ELSE FirstCompact(s)
         taken == IF pick = 0 THEN s ELSE <<s[pick]>>
         rest == IF pick = 0 THEN <<>> ELSE SubSeq(s, 1, pick - 1) \o SubSeq(s, pick + 1, Len(s))
         ms == Flat(taken)
     IN /\ chain' = [chain EXCEPT ![e] = rest]
        /\ IF e < epoch
             THEN /\ dropped' = dropped \cup Range(ms)
                  /\ UNCHANGED <<run, hist, begun, coalesceBad, steerBad>>
             ELSE /\ IF taken[1].k = "turn"
                       THEN BeginTurn(e, ms) /\ MarkBegin(rest)
                       ELSE /\ run' = [run EXCEPT ![e] = {CompactOp}]
                            /\ UNCHANGED <<hist, begun, coalesceBad, steerBad>>
                  /\ UNCHANGED dropped
  /\ UNCHANGED <<arrived, pol, epoch, compacts, cancels, resets, planned, crashes,
                 steerCancelBad>>

\* out: "done" — возврат без отмены (отмена после последней проверки тоже даёт его);
\* "cancelled" — возврат с cancelled после abort; "thrown" — исключение.
FinishTurn(e, out) == \E o \in run[e] :
  /\ o.k = "turn"
  /\ out = "cancelled" => o.ab
  /\ run' = [run EXCEPT ![e] = @ \ {o}]
  /\ hist' = IF ~PushAtBegin /\ out # "thrown" THEN [hist EXCEPT ![e] = @ \o o.ms] ELSE hist
  /\ chain' = IF RequeueCancelled /\ out = "cancelled"
                THEN [chain EXCEPT ![e] = <<TurnOp(o.ms)>> \o @]
                ELSE chain
  /\ UNCHANGED <<arrived, pol, epoch, begun, dropped, compacts, cancels, resets, planned,
                 crashes, coalesceBad, steerBad, steerCancelBad>>

FinishCompact(e) ==
  /\ CompactOp \in run[e]
  /\ run' = [run EXCEPT ![e] = @ \ {CompactOp}]
  /\ UNCHANGED <<arrived, pol, epoch, chain, hist, begun, dropped, compacts, cancels, resets,
                 planned, crashes, coalesceBad, steerBad, steerCancelBad>>

Cancel ==
  /\ Quiet /\ cancels < MaxCancels
  /\ cancels' = cancels + 1
  /\ run' = [run EXCEPT ![epoch] = Abort(@)]
  /\ UNCHANGED <<arrived, pol, epoch, chain, hist, begun, dropped, compacts, resets, planned,
                 crashes, coalesceBad, steerBad, steerCancelBad>>

Reset ==
  /\ Quiet /\ resets < MaxResets
  /\ resets' = resets + 1
  /\ run' = [run EXCEPT ![epoch] = Abort(@)]
  /\ epoch' = epoch + 1
  /\ UNCHANGED <<arrived, pol, chain, hist, begun, dropped, compacts, cancels, planned,
                 crashes, coalesceBad, steerBad, steerCancelBad>>

Compact ==
  /\ Quiet /\ compacts < MaxCompacts
  /\ compacts' = compacts + 1
  /\ IF Chain /\ Busy(epoch)
       THEN /\ chain' = [chain EXCEPT ![epoch] = Append(@, CompactOp)]
            /\ UNCHANGED run
       ELSE /\ run' = [run EXCEPT ![epoch] = @ \cup {CompactOp}]
            /\ UNCHANGED chain
  /\ UNCHANGED <<arrived, pol, epoch, hist, begun, dropped, cancels, resets, planned, crashes,
                 coalesceBad, steerBad, steerCancelBad>>

Restart(kind) ==
  /\ Quiet
  /\ IF kind = "planned"
       THEN /\ planned < MaxPlanned
            /\ PlannedOnlyIdle => \A e \in Epochs : run[e] = {}
            /\ planned' = planned + 1 /\ UNCHANGED crashes
       ELSE /\ crashes < MaxCrashes
            /\ crashes' = crashes + 1 /\ UNCHANGED planned
  /\ IF Durable
       THEN UNCHANGED <<chain, run, dropped>>
       ELSE /\ chain' = [e \in Epochs |->
                           IF DurableInbox /\ e = epoch THEN KeepTurns(chain[e]) ELSE <<>>]
            /\ run' = [e \in Epochs |-> {}]
            \* Учёт модели: ждавшее в сброшенной сессии снял бы её Advance; перезапуск
            \* убирает его раньше, но это та же потеря от /new, а не новая.
            /\ dropped' = dropped \cup UNION {Range(Flat(chain[e])) : e \in 0..(epoch - 1)}
  /\ UNCHANGED <<arrived, pol, epoch, hist, begun, compacts, cancels, resets,
                 coalesceBad, steerBad, steerCancelBad>>

\* Конец перебора: всё пришло, сессии стоят. Шаг ничего не меняет; нужен только для
\* /statechart, чтобы конечное состояние не читалось как тупик.
Done ==
  /\ arrived = N /\ Quiet /\ \A e \in Epochs : run[e] = {}
  /\ UNCHANGED vars

Next ==
  \/ \E p \in Policies : Accept(p)
  \/ \E e \in Epochs : Advance(e)
  \/ \E e \in Epochs, out \in {"done", "cancelled", "thrown"} : FinishTurn(e, out)
  \/ \E e \in Epochs : FinishCompact(e)
  \/ Cancel \/ Reset \/ Compact
  \/ \E kind \in {"planned", "crash"} : Restart(kind)
  \/ Done

Spec == Init /\ [][Next]_vars

----
\* Проверка типов модели (не обещание).
Op == [k : {"turn", "compact"}, ms : Seq(Msgs), ab : BOOLEAN]
TypeOK ==
  /\ arrived \in 0..N
  /\ epoch \in Epochs
  /\ \A e \in Epochs : run[e] \subseteq Op /\ \A i \in DOMAIN chain[e] : chain[e][i] \in Op
  /\ \A e \in Epochs : Range(hist[e]) \subseteq 1..arrived
  /\ dropped \subseteq 1..arrived

InHist(m) == \E e \in Epochs : m \in Range(hist[e])
Pending(m) == \E e \in Epochs : \E i \in DOMAIN chain[e] : m \in Range(chain[e][i].ms)
Running(m) == \E e \in Epochs : \E o \in run[e] : m \in Range(o.ms)

\* Обещания eve (ENGINE.md, вход 5 и P2).
\* Ход один: в сессии одновременно идёт не больше одной операции (ход или /compact).
OneAtATime == \A e \in Epochs : Cardinality(run[e]) <= 1
\* Порядок: сообщения сессии попадают в историю в порядке принятия.
FifoOrder == \A e \in Epochs : \A i, j \in DOMAIN hist[e] : i < j => hist[e][i] < hist[e][j]
\* Без потери: принятое сообщение в истории, ждёт или идёт; снять его может только /new.
NoLoss == \A m \in 1..arrived : InHist(m) \/ Pending(m) \/ Running(m) \/ m \in dropped
\* Без повтора: с одним сообщением начинается не больше одного хода.
NoDoubleTurn == \A m \in Msgs : begun[m] <= 1
\* steer (и умолчание eve) отменяет идущий ход.
SteerCancelsActive == ~steerCancelBad
\* Склейка: всё, что накопилось за ход, — один следующий ход.
Coalesced == ~coalesceBad
\* steer перебивает: ход не начинается, пока за ним ждёт перебивающее сообщение.
SteerPreempts == ~steerBad
====
