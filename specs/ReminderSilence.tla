---- MODULE ReminderSilence ----
EXTENDS Naturals
CONSTANTS IgnoreTool, DropAnswer, IgnoreLiveWork, SendRawOnAbort
VARIABLES now, lastEvent, pending, until, liveUntil, stopped, cause, answer, kept, delivered
vars == <<now, lastEvent, pending, until, liveUntil, stopped, cause, answer, kept, delivered>>
\* readTurnStream + fire.ts (REMINDER-SILENCE-L5, T2455, случай 09:13 r-e53a1d):
\* Шаг времени = 60 с; порог тишины = 180 с; таймер агента = 240 с (Timer: 4m);
\* ожидающий инструмент = 240 с + 180 с = 420 с.
\* Tool effects and session reset are in TurnLifecycle; this refines its Expire guard and abort delivery.
SilenceThreshold == 180
TimerDuration == 240
ToolGrace == 420
MaxNow == 540

Init == /\ now = 0 /\ lastEvent = 0 /\ pending = {}
        /\ until = [id \in {1,2} |-> 0] /\ liveUntil = 0
        /\ stopped = FALSE /\ cause = ""
        /\ answer = FALSE /\ kept = FALSE /\ delivered = "none"

Request(id) == /\ ~stopped /\ id \notin pending /\ now = 0
               /\ pending' = pending \cup {id}
               /\ until' = [until EXCEPT ![id] = now + ToolGrace]
               /\ lastEvent' = now
               /\ UNCHANGED <<now, liveUntil, stopped, cause, answer, kept, delivered>>

Result(id) == /\ ~stopped /\ id \in pending
              /\ pending' = pending \ {id} /\ lastEvent' = now
              /\ UNCHANGED <<now, until, liveUntil, stopped, cause, answer, kept, delivered>>

\* Живая работа внутри агента (таймер 240 с, как Timer: 4m в инциденте 09:13).
StartAgentTimer == /\ ~stopped /\ liveUntil = 0 /\ now = 0
                   /\ liveUntil' = now + TimerDuration
                   /\ lastEvent' = now
                   /\ UNCHANGED <<now, pending, until, stopped, cause, answer, kept, delivered>>

Tick == /\ ~stopped /\ now < MaxNow /\ now' = now + 60
        /\ UNCHANGED <<lastEvent, pending, until, liveUntil, stopped, cause, answer, kept, delivered>>

DeliveryOnStop ==
  IF answer /\ ~DropAnswer THEN "answer"
  ELSE IF SendRawOnAbort THEN "raw_text"
  ELSE "outcome_not_received"

Expire == /\ ~stopped /\ now >= lastEvent + SilenceThreshold
          /\ (IgnoreTool \/ \A id \in pending: now >= until[id])
          /\ (IgnoreLiveWork \/ liveUntil = 0 \/ now >= liveUntil + SilenceThreshold)
          /\ stopped' = TRUE /\ cause' = "silence"
          /\ kept' = (answer /\ ~DropAnswer)
          /\ delivered' = DeliveryOnStop
          /\ UNCHANGED <<now, lastEvent, pending, until, liveUntil, answer>>

Deadline == /\ ~stopped /\ now >= 180 /\ stopped' = TRUE /\ cause' = "deadline"
            /\ kept' = (answer /\ ~DropAnswer)
            /\ delivered' = DeliveryOnStop
            /\ UNCHANGED <<now, lastEvent, pending, until, liveUntil, answer>>

WriteAnswer == /\ ~stopped /\ ~answer /\ answer' = TRUE /\ lastEvent' = now
               /\ delivered' = "answer"
               /\ UNCHANGED <<now, pending, until, liveUntil, stopped, cause, kept>>

Next == (\E id \in {1,2}: Request(id) \/ Result(id))
        \/ StartAgentTimer \/ Tick \/ Expire \/ Deadline \/ WriteAnswer
Spec == Init /\ [][Next]_vars

ToolWait == stopped /\ cause = "silence" => \A id \in pending: now >= until[id]
\* P1: ход с живой работой (таймер 240 с) не обрывается тишиной (180 с) раньше конца ожидания.
LiveWorkProtected == stopped /\ cause = "silence" => now >= liveUntil
\* P2: настоящее зависание без инструментов и живой работы обрывается на пороге тишины (180 с).
IdleBound == now >= lastEvent + SilenceThreshold /\ pending = {} /\ liveUntil = 0 /\ ~stopped => ENABLED Expire
\* Зависание после истечения инструмента/таймера тоже обрывается.
ToolBound == now >= ToolGrace /\ now >= lastEvent + SilenceThreshold /\ ~stopped => ENABLED Expire
DeadlineWins == now >= 180 /\ ~stopped => ENABLED Deadline
\* Написанный ответ не выбрасывается ни сторожом тишины, ни сроком.
AnswerKept == stopped /\ answer => kept
\* P3: при обрыве без готового ответа владелец получает строку «итог не получен», не сырой текст напоминания.
NoRawTextOnAbort == stopped /\ ~kept => delivered = "outcome_not_received"
====
