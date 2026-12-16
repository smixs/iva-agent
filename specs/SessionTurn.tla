---- MODULE SessionTurn ----
\* Жизнь сессии и хода в iva-core и договор потока событий с потребителями Ивы (R280-B, T2337).
\* Код: packages/iva-core/src/{sessions,server,tool-loop,client}.ts на c3835f97 (на 75548b70
\* iva-core тот же). Обещания eve — docs/state-machines/ENGINE.md, вход 1, вход 2, класс T2334.
\*
\* Действие модели -> код iva-core:
\*   Send        server.ts:1142-1151 (POST send), :883-899 (send канала) -> enqueueSessionTurn
\*               :681-694 -> enqueueSessionOp :664-679; пустая цепочка зовёт fn() сразу (:670)
\*   StartOp     server.ts:670 (prev.catch().then(fn)): следующий ход после конца прошлого;
\*               с T2439 ход за сброшенной сессией не идёт и кончается session.completed
\*               (enqueueSessionTurn); до T2439 beginTurn бросал (sessions.ts:201-202), бросок
\*               глотал .catch — мутант resetRace (I-78)
\*   Begin       sessions.ts:196-208 (turnId = turn_${turnSeq++}, running, activeTurns),
\*               server.ts:473 (sequence = turnSeq после ++), :505-510 (turn.started)
\*   PrepDone    server.ts:512-560: резолверы turn.started, грант, stepPolicy; затем try (:561)
\*   PrepThrow   бросок между beginTurn (:470) и try (:561): sessions.save :489/:530,
\*               синхронный бросок резолвера (:517, :155 ловят только отказ промиса)
\*   StepStart   tool-loop.ts:231-233 (отмена? -> cancelled), :318-322 (step.started)
\*   StepEnd     tool-loop.ts:338-433 (вызов модели, abortSignal :360, повторы, бросок),
\*               :435-464 (onSaveState :452, step.completed), :466-478 (message.completed),
\*               :481-536 (не tool-calls -> выход и фоновая свёртка), :230 (выход на шаге страховки);
\*               финальный шаг страховки без инструментов и reason "runaway-protection";
\*               MaxSteps здесь — шаг страховки (soft ceiling и coyote — TurnStepCeiling.tla)
\*   End*        server.ts:583-612 (save, turn.completed|turn.cancelled + session.waiting),
\*               :614-655 (catch: turn.cancelled + session.waiting | turn.failed + session.failed);
\*               с T2387 провал по classifyModelCallError (tool-loop.ts:142-181): terminal ->
\*               session.failed, иначе session.waiting (server.ts:656-683 после правки)
\*               :656-659 (finally: revokeGrant, endTurn sessions.ts:210-220)
\*   Cancel      sessions.ts:222-233 через server.ts:871, :920-923, :1125-1129
\*   Reset       sessions.ts:243-259 (cancelTurn, status reset, unlink, токены) через :873, :1130-1133;
\*               с T2439 sessions.save сброшенной записи не пишет (файл не воскресает, I-78/I-08)
\*   BgDone      tool-loop.ts:507-525: фоновая свёртка шлёт compaction.completed и пишет запись (:513)
\*   Restart     смерть процесса; холодная загрузка sessions.ts:84-93 (running -> idle)
\*   Open        GET /stream server.ts:1044-1113: 404 (:1045-1049), повтор журнала (:1065-1067),
\*               сразу конец (:1070-1077), подписка до границы (:1087-1093), проверка после
\*               хвоста очереди (:1094-1106); клиент читает до конца потока (client.ts:225-257)
\*   Out         sessions.ts:161-181: событие в журнал, если запись жива (:162-170), и подписчикам
\*   Done        не код: конец сценария без новых ходов, чтобы /statechart не читал его тупиком
\*
\* Константы-переключатели. Fix — поведение eve, которого в iva-core нет (конфиг eve: все).
\* Mutant — одна поломка кода, которую обязан поймать держащий инвариант. StartThrows,
\* AllowRestart, AllowReset — среда. Время, повторы с паузами 5/10 с, 400 событий журнала,
\* текст и дельты, очередь Bridge и склейка (T2338), input.* (T2339), предел сессии и
\* свёртка перед шагом (T2340), доставка каналу и хукам (T2342) — вне модели.
EXTENDS Integers, Sequences, FiniteSets

CONSTANTS N, MaxSteps, MaxCancels, StartThrows, AllowRestart, AllowReset, Fix, Mutant

AllFixes == {"stepFailed", "terminalFailed",
             "sessionStarted", "messageReceived", "seqFromZero", "streamIndex",
             "cancelAnswer", "deferReset"}
Mutants == {"none", "noQueue", "cancelNoBoundary", "closeOnTurnEvent", "noReplayClose",
            "noColdIdle", "noTurnIdCheck", "noAbortCheck", "recoverableFails",
            "runawayDangling", "runawayNoReason", "resetRace", "startThrowsUncaught"}
ASSUME /\ N \in 1..3 /\ MaxSteps \in 1..3 /\ MaxCancels \in 0..3
       /\ {StartThrows, AllowRestart, AllowReset} \subseteq BOOLEAN
       /\ Fix \subseteq AllFixes /\ Mutant \in Mutants

Turns == 1..N
Boundaries == {"session.waiting", "session.failed", "session.completed"}
TurnEnds == {"turn.completed", "turn.cancelled", "turn.failed"}
Live == {"prep", "loop", "call"}
NoTurn == 0

VARIABLES
  sent,        \* сколько ходов отправлено
  queue,       \* ходы в цепочке sessionQueues за текущей операцией (server.ts:664)
  running,     \* операции, исполняемые сейчас (в верном коде не больше одной)
  phase,       \* [Turns -> none|queued|prep|loop|call|done|dropped|stuck|dead]
  stepNo,      \* законченные шаги хода
  aborted,     \* abortController.signal.aborted хода
  abortedBy,   \* цель отмены, снявшей ход: -1 нет, 0 без turnId, t
  status,      \* StoredSessionRecord.status: idle|running|reset (sessions.ts:19)
  active,      \* ход в activeTurns (sessions.ts:46), 0 — нет
  turnSeq,     \* record.turnSeq (sessions.ts:20)
  tid,         \* номер turnId хода (turn_<k>), -1 — не начат
  file,        \* файл сессии: live|absent|ghost (запись после reset)
  log,         \* все события сессии в порядке выдачи; .st — легло ли в rec.events
  answers,     \* ответы на отмену, которые видели клиенты
  rd,          \* поток клиента хода r: none|open|closed|notfound|dropped
  rdLo,        \* длина журнала при открытии (iva-core) или индекс клиента (eve)
  rdHi,        \* индекс последнего события, отданного закрытому потоку
  rdPend,      \* операция, после хвоста которой поток проверит закрытие; 0 — нет
  sendIdx,     \* длина журнала в момент отправки хода (индекс клиента eve)
  quiet,       \* ход отправлен в тихую сессию: так шлёт Client Ивы (одна сессия — один ход)
  bg,          \* ход, чья фоновая свёртка ещё в полёте; 0 — нет
  restarts, resets, cancels,
  dead,        \* eve: сессия мертва после session.failed
  resetPending \* eve: сброс ждёт конца хода

vars == <<sent, queue, running, phase, stepNo, aborted, abortedBy, status, active, turnSeq,
          tid, file, log, answers, rd, rdLo, rdHi, rdPend, sendIdx, quiet, bg, restarts,
          resets, cancels, dead, resetPending>>

Ev(ty, t, id, sq, x) == [ty |-> ty, t |-> t, id |-> id, sq |-> sq, x |-> x, st |-> TRUE]

Init ==
  /\ sent = 0 /\ queue = <<>> /\ running = {}
  /\ phase = [t \in Turns |-> "none"] /\ stepNo = [t \in Turns |-> 0]
  /\ aborted = [t \in Turns |-> FALSE] /\ abortedBy = [t \in Turns |-> -1]
  /\ status = "idle" /\ active = NoTurn /\ turnSeq = 0 /\ tid = [t \in Turns |-> -1]
  /\ file = "live" /\ log = <<>> /\ answers = {}
  /\ rd = [t \in Turns |-> "none"] /\ rdLo = [t \in Turns |-> 0]
  /\ rdHi = [t \in Turns |-> 0] /\ rdPend = [t \in Turns |-> 0]
  /\ sendIdx = [t \in Turns |-> 0] /\ quiet = [t \in Turns |-> FALSE]
  /\ bg = 0 /\ restarts = 0 /\ resets = 0 /\ cancels = 0
  /\ dead = FALSE /\ resetPending = FALSE

Quiet == running = {} /\ queue = <<>>
LastOp == IF queue # <<>> THEN queue[Len(queue)] ELSE CHOOSE t \in running : TRUE

\* Поток закрывается на session.* (server.ts:1068-1069, :1090-1092); мутант — код 03895940,
\* где поток закрывался на turn.*.
IsClose(e) == e.ty \in Boundaries \/ (Mutant = "closeOnTurnEvent" /\ e.ty \in TurnEnds)
FirstClose(l, lo) ==
  LET C == {i \in (lo + 1)..Len(l) : IsClose(l[i])}
  IN IF C = {} THEN 0 ELSE CHOOSE i \in C : \A j \in C : i <= j
HasStoredBoundary(l) == \E i \in 1..Len(l) : l[i].st /\ l[i].ty \in Boundaries

\* emitEvent: в rec.events, только пока get() видит запись (sessions.ts:162-170); подписчикам —
\* всегда (:171-180). Живой поток закрывается на первой новой границе. settled — операция,
\* которая сейчас кончилась: поток, открытый при её хвосте, проверяет закрытие один раз
\* (server.ts:1094-1106). Перед Out действие задаёт queue', running', status'.
Out(evs, settled) ==
  LET nl == log \o [i \in 1..Len(evs) |-> [evs[i] EXCEPT !.st = (status # "reset")]]
      fc == FirstClose(nl, Len(log))
      pendClose(r) == /\ ~("streamIndex" \in Fix) /\ settled # 0 /\ rdPend[r] = settled
                      /\ queue' = <<>> /\ running' = {} /\ status' # "running"
                      /\ HasStoredBoundary(nl)
  IN /\ log' = nl
     /\ rd' = [r \in Turns |-> IF rd[r] # "open" THEN rd[r]
                               ELSE IF fc # 0 \/ pendClose(r) THEN "closed" ELSE "open"]
     /\ rdHi' = [r \in Turns |-> IF rd[r] # "open" THEN rdHi[r]
                                 ELSE IF fc # 0 THEN fc
                                 ELSE IF pendClose(r) THEN Len(nl) ELSE rdHi[r]]
     /\ rdPend' = [r \in Turns |-> IF settled # 0 /\ rdPend[r] = settled THEN 0 ELSE rdPend[r]]

\* Запись хода после reset (save server.ts:584, onSaveState tool-loop.ts:452, обработчик канала
\* server.ts:408): с T2439 sessions.save сброшенной записи — no-op; мутант resetRace — код до
\* T2439, запись кладёт файл-призрак.
GhostSave == status = "reset" /\ Mutant = "resetRace"

\* sessions.ts:203 turnId = turn_${turnSeq++}; server.ts:473 sequence = turnSeq уже после ++.
StartedEvents(t) ==
  LET k == turnSeq
      sq == IF "seqFromZero" \in Fix THEN k ELSE k + 1
      pre == IF "sessionStarted" \in Fix /\ ~\E i \in 1..Len(log) : log[i].ty = "session.started"
             THEN <<Ev("session.started", 0, -1, -1, "")>> ELSE <<>>
      post == IF "messageReceived" \in Fix THEN <<Ev("message.received", t, k, sq, "")>> ELSE <<>>
  IN pre \o <<Ev("turn.started", t, k, sq, "")>> \o post

TEv(ty, t, x) == Ev(ty, t, tid[t], IF "seqFromZero" \in Fix THEN tid[t] ELSE tid[t] + 1, x)

\* beginTurn (sessions.ts:196-208) и turn.started (server.ts:505-510); вызывающий задаёт
\* running', queue' и прочее.
Begin(t) ==
  /\ phase' = [phase EXCEPT ![t] = "prep"]
  /\ tid' = [tid EXCEPT ![t] = turnSeq]
  /\ turnSeq' = turnSeq + 1
  /\ status' = "running"
  /\ active' = t

\* Конец хода: события, затем finally с endTurn (sessions.ts:210-220): activeTurns чистится
\* только своим turnId, status running -> idle; get() после reset вернёт null — запись не
\* меняется. Любая запись после reset (save server.ts:584, onSaveState tool-loop.ts:452,
\* обработчик канала server.ts:408) до T2439 клала файл-призрак (GhostSave). Допущение: сессия канала с
\* обработчиком session.waiting (agent/channels/telegram.ts:732-746) — тогда конец хода
\* пишет запись на любом исходе; у HTTP-сессии путь catch (:614-655) записи не пишет.
End(t, evs, dl, bgs) ==
  /\ phase' = [phase EXCEPT ![t] = "done"]
  /\ running' = running \ {t}
  /\ queue' = queue
  /\ active' = IF active = t THEN NoTurn ELSE active
  /\ status' = IF resetPending THEN "reset" ELSE IF status = "running" THEN "idle" ELSE status
  /\ file' = IF resetPending THEN "absent" ELSE IF GhostSave THEN "ghost" ELSE file
  /\ resetPending' = FALSE
  /\ dead' = (dead \/ dl)
  /\ \E b \in bgs : bg' = b
  /\ Out(evs, t)
  /\ UNCHANGED <<sent, stepNo, aborted, abortedBy, turnSeq, tid, answers, rdLo, sendIdx, quiet,
                 restarts, resets, cancels>>

\* server.ts:585-595 (result.cancelled) и :617-632 (бросок после отмены).
EndCancelled(t) ==
  End(t, IF Mutant = "cancelNoBoundary"
           THEN <<TEv("turn.cancelled", t, "")>>
           ELSE <<TEv("turn.cancelled", t, ""), TEv("session.waiting", t, "")>>,
      FALSE, {bg})

\* server.ts:656-683 (T2387): turn.failed, затем session.failed на терминальном провале и
\* session.waiting на восстановимом, как eve: step.failed -> turn.failed -> session.failed |
\* session.waiting, emission.ts:140-198. Мутант recoverableFails — код до T2387 (всегда
\* session.failed, server.ts:668-677 на c3835f97).
EndFailed(t, k) ==
  LET pre == IF "stepFailed" \in Fix THEN <<TEv("step.failed", t, k)>> ELSE <<>>
      waits == k = "recoverable" /\ Mutant # "recoverableFails"
      tail == IF waits THEN TEv("session.waiting", t, "") ELSE TEv("session.failed", t, "")
  IN End(t, pre \o <<TEv("turn.failed", t, k), tail>>,
         "terminalFailed" \in Fix /\ ~waits, {bg})

\* server.ts:597-612: turn.completed без reason, затем session.waiting; фоновая свёртка
\* может стартовать перед выходом (tool-loop.ts:484-535).
EndCompleted(t, stepEvs, reason) ==
  End(t, stepEvs \o <<TEv("turn.completed", t, reason), TEv("session.waiting", t, "")>>,
      FALSE, IF bg = 0 THEN {0, t} ELSE {bg})

Send ==
  /\ sent < N
  /\ status # "reset" /\ ~dead /\ ~resetPending
  /\ LET t == sent + 1 IN
     /\ sent' = t
     /\ quiet' = [quiet EXCEPT ![t] = Quiet]
     /\ sendIdx' = [sendIdx EXCEPT ![t] = Len(log)]
     /\ IF Quiet \/ Mutant = "noQueue"
          THEN /\ Begin(t)
               /\ running' = running \cup {t}
               /\ queue' = queue
               /\ Out(StartedEvents(t), 0)
          ELSE /\ queue' = Append(queue, t)
               /\ phase' = [phase EXCEPT ![t] = "queued"]
               /\ UNCHANGED <<running, tid, turnSeq, status, active, log, rd, rdHi, rdPend>>
  /\ UNCHANGED <<stepNo, aborted, abortedBy, file, answers, rdLo, bg, restarts, resets, cancels,
                 dead, resetPending>>

StartOp ==
  /\ queue # <<>>
  /\ running = {} \/ Mutant = "noQueue"
  /\ LET t == Head(queue) IN
     /\ queue' = Tail(queue)
     /\ IF status = "reset" \/ dead
          THEN /\ phase' = [phase EXCEPT ![t] = "dropped"]
               /\ running' = running
               /\ UNCHANGED <<tid, turnSeq, status, active>>
               /\ Out(IF Mutant = "resetRace" THEN <<>>
                      ELSE <<Ev("session.completed", t, -1, -1, "")>>, t)
          ELSE /\ Begin(t)
               /\ running' = running \cup {t}
               /\ Out(StartedEvents(t), 0)
  /\ UNCHANGED <<sent, stepNo, aborted, abortedBy, file, answers, rdLo, sendIdx, quiet, bg,
                 restarts, resets, cancels, dead, resetPending>>

PrepDone(t) ==
  /\ phase[t] = "prep"
  /\ phase' = [phase EXCEPT ![t] = "loop"]
  /\ UNCHANGED <<sent, queue, running, stepNo, aborted, abortedBy, status, active, turnSeq, tid,
                 file, log, answers, rd, rdLo, rdHi, rdPend, sendIdx, quiet, bg, restarts,
                 resets, cancels, dead, resetPending>>

PrepThrow(t) ==
  /\ StartThrows /\ phase[t] = "prep"
  /\ IF Mutant # "startThrowsUncaught"
       THEN IF aborted[t] THEN EndCancelled(t)
            ELSE \E k \in {"recoverable", "fatal"} : EndFailed(t, k)
       ELSE /\ phase' = [phase EXCEPT ![t] = "stuck"]
            /\ running' = running \ {t}
            /\ queue' = queue
            /\ UNCHANGED <<status, active>>
            /\ Out(<<>>, t)
            /\ UNCHANGED <<sent, stepNo, aborted, abortedBy, turnSeq, tid, file, answers, rdLo,
                           sendIdx, quiet, bg, restarts, resets, cancels, dead, resetPending>>

StepStart(t) ==
  /\ phase[t] = "loop"
  /\ IF aborted[t] /\ Mutant # "noAbortCheck"
       THEN EndCancelled(t)
       ELSE /\ phase' = [phase EXCEPT ![t] = "call"]
            /\ queue' = queue /\ running' = running /\ status' = status
            /\ Out(<<TEv("step.started", t, "")>>, 0)
            /\ UNCHANGED <<sent, stepNo, aborted, abortedBy, active, turnSeq, tid, file, answers,
                           rdLo, sendIdx, quiet, bg, restarts, resets, cancels, dead, resetPending>>

\* Шаг страховки без инструментов кончается текстом (tool-loop.ts protectionStep), ход на нём
\* называет runaway-protection; T2913 разделил мягкий порог (TurnStepCeiling.tla) и страховку.
\* MaxSteps в этой модели — Hard = ceiling + coyote + runawayMargin из кода, не мягкий порог.
ProtectionStep(t) == stepNo[t] + 1 = MaxSteps
Outcomes(t) == IF Mutant # "runawayDangling" /\ ProtectionStep(t)
               THEN {"stop", "recoverable", "fatal"}
               ELSE {"tool-calls", "stop", "recoverable", "fatal"}
RunawayReason(t) == IF Mutant # "runawayNoReason" /\ ProtectionStep(t) THEN "runaway-protection" ELSE ""

\* Вызов модели — один шаг: отмена во время вызова видна ему через abortSignal и даёт бросок
\* (tool-loop.ts:360, :418-419) — допущение модели, см. скилл.
StepEnd(t) ==
  /\ phase[t] = "call"
  /\ IF aborted[t] /\ Mutant # "noAbortCheck"
       THEN EndCancelled(t)
       ELSE \E o \in Outcomes(t) :
         CASE o = "tool-calls" /\ ~ProtectionStep(t) ->
                /\ phase' = [phase EXCEPT ![t] = "loop"]
                /\ stepNo' = [stepNo EXCEPT ![t] = @ + 1]
                /\ queue' = queue /\ running' = running /\ status' = status
                /\ file' = IF GhostSave THEN "ghost" ELSE file
                /\ Out(<<TEv("step.completed", t, "tool-calls")>>, 0)
                /\ UNCHANGED <<sent, aborted, abortedBy, active, turnSeq, tid, answers, rdLo,
                               sendIdx, quiet, bg, restarts, resets, cancels, dead, resetPending>>
           [] o = "tool-calls" /\ ProtectionStep(t) ->
                EndCompleted(t, <<TEv("step.completed", t, "tool-calls")>>, "")
           [] o = "stop" ->
                EndCompleted(t, <<TEv("step.completed", t, "stop"),
                                  TEv("message.completed", t, "stop")>>, RunawayReason(t))
           [] OTHER -> EndFailed(t, o)

\* sessions.ts:222-233; клиент знает turnId хода из turn.started, 0 — отмена без turnId
\* (/stop, steer server.ts:686-688). eve отвечает accepted | no_active_turn
\* (protocol/cancel-turn.ts:7-9), а потребители Ивы ждут только их.
Cancel ==
  /\ cancels < MaxCancels
  /\ \E target \in {0} \cup {t \in Turns : tid[t] >= 0} :
     LET ans == IF status = "reset" THEN "no_active_session"
                ELSE IF active = NoTurn THEN "no_active_turn"
                ELSE IF target # 0 /\ target # active /\ Mutant # "noTurnIdCheck"
                  THEN "already_settled"
                ELSE "cancelling"
         said == IF "cancelAnswer" \in Fix
                 THEN IF ans = "cancelling" THEN "accepted" ELSE "no_active_turn"
                 ELSE ans
     IN /\ cancels' = cancels + 1
        /\ answers' = answers \cup {said}
        /\ IF ans = "cancelling"
             THEN /\ aborted' = [aborted EXCEPT ![active] = TRUE]
                  /\ abortedBy' = [abortedBy EXCEPT ![active] = IF @ = -1 THEN target ELSE @]
             ELSE UNCHANGED <<aborted, abortedBy>>
  /\ UNCHANGED <<sent, queue, running, phase, stepNo, status, active, turnSeq, tid, file, log,
                 rd, rdLo, rdHi, rdPend, sendIdx, quiet, bg, restarts, resets, dead,
                 resetPending>>

\* sessions.ts:243-259: отмена без turnId, status reset, файл удалён сразу. eve откладывал
\* сброс до конца хода (turn-control-receiver.ts:129-136).
Reset ==
  /\ AllowReset /\ resets = 0 /\ status # "reset" /\ ~resetPending
  /\ resets' = 1
  /\ aborted' = IF active # NoTurn THEN [aborted EXCEPT ![active] = TRUE] ELSE aborted
  /\ abortedBy' = IF active # NoTurn
                  THEN [abortedBy EXCEPT ![active] = IF @ = -1 THEN 0 ELSE @] ELSE abortedBy
  /\ IF "deferReset" \in Fix /\ active # NoTurn
       THEN /\ resetPending' = TRUE /\ UNCHANGED <<status, file>>
       ELSE /\ status' = "reset" /\ file' = "absent" /\ resetPending' = FALSE
  /\ UNCHANGED <<sent, queue, running, phase, stepNo, active, turnSeq, tid, log, answers, rd,
                 rdLo, rdHi, rdPend, sendIdx, quiet, bg, restarts, cancels, dead>>

BgDone ==
  /\ bg # 0
  /\ bg' = 0
  /\ queue' = queue /\ running' = running /\ status' = status
  /\ file' = IF GhostSave /\ ~("deferReset" \in Fix) THEN "ghost" ELSE file
  /\ Out(<<TEv("compaction.completed", bg, "background")>>, 0)
  /\ UNCHANGED <<sent, phase, stepNo, aborted, abortedBy, active, turnSeq, tid, answers, rdLo,
                 sendIdx, quiet, restarts, resets, cancels, dead, resetPending>>

Restart ==
  /\ AllowRestart /\ restarts = 0
  /\ restarts' = 1
  /\ running' = {} /\ queue' = <<>> /\ active' = NoTurn /\ bg' = 0 /\ resetPending' = FALSE
  /\ phase' = [t \in Turns |-> IF phase[t] \in Live \cup {"queued"} THEN "dead" ELSE phase[t]]
  /\ rd' = [r \in Turns |-> IF rd[r] = "open" THEN "dropped" ELSE rd[r]]
  /\ status' = IF status = "running" /\ Mutant # "noColdIdle" THEN "idle" ELSE status
  /\ UNCHANGED <<sent, stepNo, aborted, abortedBy, turnSeq, tid, file, log, answers, rdLo, rdHi,
                 rdPend, sendIdx, quiet, resets, cancels, dead>>

Open(r) ==
  /\ rd[r] = "none" /\ phase[r] # "none" /\ quiet[r]
  /\ IF status = "reset"
       THEN /\ rd' = [rd EXCEPT ![r] = "notfound"]
            /\ UNCHANGED <<rdLo, rdHi, rdPend>>
     ELSE IF "streamIndex" \in Fix
       THEN LET c == FirstClose(log, sendIdx[r]) IN
            /\ rdLo' = [rdLo EXCEPT ![r] = sendIdx[r]]
            /\ rd' = [rd EXCEPT ![r] = IF c # 0 THEN "closed" ELSE "open"]
            /\ rdHi' = [rdHi EXCEPT ![r] = c]
            /\ UNCHANGED rdPend
     ELSE LET imm == /\ status # "running" /\ Quiet /\ HasStoredBoundary(log)
                     /\ Mutant # "noReplayClose"
          IN /\ rdLo' = [rdLo EXCEPT ![r] = Len(log)]
             /\ rd' = [rd EXCEPT ![r] = IF imm THEN "closed" ELSE "open"]
             /\ rdHi' = [rdHi EXCEPT ![r] = Len(log)]
             /\ rdPend' = [rdPend EXCEPT ![r] = IF Quiet THEN 0 ELSE LastOp]
  /\ UNCHANGED <<sent, queue, running, phase, stepNo, aborted, abortedBy, status, active,
                 turnSeq, tid, file, log, answers, sendIdx, quiet, bg, restarts, resets,
                 cancels, dead, resetPending>>

\* Конец сценария: ходов больше не будет (все отправлены, сессия сброшена или мертва), цепочка
\* пуста, свёртки в полёте нет. Нужен /statechart: без него такой конец читается как тупик.
Done ==
  /\ running = {} /\ queue = <<>> /\ bg = 0
  /\ (sent = N \/ status = "reset" \/ dead)
  /\ UNCHANGED vars

Next ==
  \/ Send \/ StartOp \/ Cancel \/ Reset \/ BgDone \/ Restart \/ Done
  \/ \E t \in Turns : PrepDone(t) \/ PrepThrow(t) \/ StepStart(t) \/ StepEnd(t) \/ Open(t)

Spec == Init /\ [][Next]_vars

\* ---------------------------------------------------------------- помощники инвариантов
Idx(t, tys) == {i \in 1..Len(log) : log[i].t = t /\ log[i].ty \in tys}
Seen(r) ==
  LET hi == IF rd[r] = "closed" THEN rdHi[r] ELSE Len(log)
  IN IF "streamIndex" \in Fix THEN (rdLo[r] + 1)..hi
     ELSE {i \in 1..rdLo[r] : log[i].st} \cup ((rdLo[r] + 1)..hi)
StepsDone(t) == Idx(t, {"step.completed"})
LastStepIdx(t) == CHOOSE i \in StepsDone(t) : \A j \in StepsDone(t) : j <= i

TypeOK ==
  /\ sent \in 0..N /\ running \subseteq Turns /\ active \in 0..N
  /\ status \in {"idle", "running", "reset"} /\ file \in {"live", "absent", "ghost"}
  /\ \A t \in Turns : phase[t] \in {"none", "queued", "prep", "loop", "call", "done",
                                     "dropped", "stuck", "dead"}

\* ---------------------------------------------------------------- держит iva-core
\* H1. На сессию идёт не больше одного хода (цепочка sessionQueues, server.ts:664-679).
OneTurnAtATime == Cardinality({t \in Turns : phase[t] \in Live}) <= 1

\* H2. Класс T2334: каждый кончившийся ход дал ровно один turn.{completed,cancelled,failed}
\* и после него ровно одну границу session.* (emission.ts:166-240, cancelled-turn-emission.ts:25).
BoundaryEndsEveryTurn ==
  \A t \in Turns : phase[t] \in {"done", "stuck"} =>
     /\ Cardinality(Idx(t, TurnEnds)) = 1
     /\ Cardinality(Idx(t, Boundaries)) = 1
     /\ \A i \in Idx(t, TurnEnds), j \in Idx(t, Boundaries) : i < j

\* H3. Закрытый поток хода отдал границу session.* этого хода (protocol/message.ts:797-804,
\* isCurrentTurnBoundaryEvent); reminder-turn.ts:461-469 без неё бросает ошибку. Ход, убитый
\* рестартом, границы не имеет: его поток после рестарта ловит F9.
StreamEndsAtOwnBoundary ==
  \A r \in Turns : rd[r] = "closed" /\ phase[r] # "dead" =>
     \E i \in Seen(r) : log[i].t = r /\ log[i].ty \in Boundaries

\* H4. Когда сессия затихла, не висит ни один поток хода, чья граница уже выдана.
NoHangAfterBoundary ==
  Quiet => \A r \in Turns : rd[r] = "open" => Idx(r, Boundaries) = {}

\* H5. status = running только при живом ходе в activeTurns (ENGINE.md P2, sessions.ts:84-88).
RunningHasActiveTurn == status = "running" => active # NoTurn

\* H6. Отмена с turnId прошлого хода не снимает текущий (sessions.ts:227-229).
StaleCancelSparesCurrent == \A t \in Turns : abortedBy[t] \in {-1, 0, t}

\* H7. Снятый до конца ход кончается turn.cancelled (TurnLifecycle OwnerFirst со стороны ядра).
AbortedEndsCancelled ==
  \A t \in Turns : phase[t] = "done" /\ aborted[t] => Idx(t, {"turn.cancelled"}) # {}

\* H8 (была находка F2, вернули в T2387). Восстановимый провал кончается session.waiting
\* (emission.ts:180-198).
RecoverableFailureWaits ==
  \A i \in 1..Len(log) : log[i].ty = "turn.failed" /\ log[i].x = "recoverable" =>
     \A j \in Idx(log[i].t, Boundaries) : log[j].ty = "session.waiting"

\* ---------------------------------------------------------------- обещания eve, которых нет
\* F1. Провал хода начинается с step.failed (emission.ts:140-160).
StepFailedFirst ==
  \A i \in 1..Len(log) : log[i].ty = "turn.failed" =>
     \E j \in 1..(i - 1) : log[j].ty = "step.failed" /\ log[j].t = log[i].t

\* F3. session.failed терминален: в той же сессии ходов больше нет (emission.ts:162-170).
FailedSessionIsFinal ==
  \A i, j \in 1..Len(log) : log[i].ty = "session.failed" /\ i < j => log[j].ty # "turn.started"

\* F4. Ход не кончается шагом с недоделанными вызовами инструментов: шаг страховки без
\* инструментов пишет итог (CONTEXT.md Ceiling). Держит код (SessionTurn.cfg), ловит мутант runawayDangling.
NoDanglingToolCalls ==
  \A t \in Turns : Idx(t, {"turn.completed"}) # {} /\ StepsDone(t) # {} =>
     log[LastStepIdx(t)].x # "tool-calls"

\* F5. Ход, закрытый страховкой, называет причину: turn.completed.reason = "runaway-protection".
\* Держит код (SessionTurn.cfg), ловит мутант runawayNoReason.
RunawayNamed ==
  \A i \in 1..Len(log) : log[i].ty = "turn.completed" /\ Cardinality(StepsDone(log[i].t)) = MaxSteps
     => log[i].x = "runaway-protection"

\* F6. session.started — один раз и первым событием сессии (emission.ts:85-87).
SessionStartedFirst ==
  Len(log) > 0 =>
     /\ log[1].ty = "session.started"
     /\ Cardinality({i \in 1..Len(log) : log[i].ty = "session.started"}) = 1

\* F7. За turn.started сразу идёт message.received (emission.ts:89-99).
MessageReceivedAfterStart ==
  \A i \in 1..(Len(log) - 1) : log[i].ty = "turn.started" => log[i + 1].ty = "message.received"

\* F8. turnId = turn_<sequence> (emission.ts:83, :89).
TurnIdIsSequence ==
  \A i \in 1..Len(log) : log[i].ty \in {"turn.started"} \cup TurnEnds => log[i].id = log[i].sq

\* F9. Поток хода, отправленного клиентом, несёт события только этого хода: клиент eve читает
\* с запомненного индекса до первой границы (client/session.ts:188-221). compaction.completed
\* фоновой свёртки eve тоже шлёт вне хода (harness/tool-loop.ts:3548-3560) — он разрешён.
\* Ход, убитый рестартом, вне обещания: durable-ход eve рестарт переживает, модель — нет.
StreamOnlyItsTurn ==
  \A r \in Turns : rd[r] \in {"open", "closed"} /\ phase[r] # "dead" =>
     \A i \in Seen(r) : log[i].ty \notin {"compaction.completed", "session.started"} => log[i].t = r

\* F10. Ответ на отмену — из тех, что понимают потребители Ивы: accepted | no_active_turn
\* (helper-tick.ts:131-133, telegram-cancel-client.ts:48-54; eve protocol/cancel-turn.ts:7-9).
CancelAnswerUnderstood == answers \subseteq {"accepted", "no_active_turn"}

\* F12/F13 (вернули в T2439, I-78 и I-08). После сброса запись сессии не возвращается на диск
\* (ENGINE.md P2, вход 5): держит код (SessionTurn.cfg), ловит мутант resetRace.
NoFileAfterReset == file # "ghost"

\* I-78 (вернули в T2439). Ход, ждавший в очереди сессии за /new, не пропадает молча в журнал:
\* кончается session.completed, как сессия eve после reset по порядку SessionCommandInbox
\* (execution/parked-delivery-wait.ts:113-115, workflow-entry-finalization.ts:26-29). Держит
\* код (SessionTurn.cfg), ловит мутант resetRace.
QueuedTurnEndsVisibly ==
  \A t \in Turns : phase[t] = "dropped" => Idx(t, {"session.completed"}) # {}
====
