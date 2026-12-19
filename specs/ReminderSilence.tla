---- MODULE ReminderSilence ----
EXTENDS Naturals
CONSTANTS SilenceCut, DropAnswer, SendRawOnAbort
VARIABLES now, workUntil, stopped, cause, answer, kept, delivered
vars == <<now, workUntil, stopped, cause, answer, kept, delivered>>
\* readTurnStream + fire.ts (REMINDER-SILENCE-L5, T2455, D4849, путь A):
\* Сторож тишины удалён (SilenceCut = FALSE): ход кончается только ответом, ошибкой/закрытием
\* потока, сроком proactive (Deadline) или стопом владельца (OwnerStop).
\* Шаг времени = 60 с; прежний порог тишины = 180 с; живая работа 09:13 (r-e53a1d) = 240 с.
SilenceThreshold == 180
WorkDuration == 240
MaxNow == 300

Init == /\ now = 0 /\ workUntil = WorkDuration
        /\ stopped = FALSE /\ cause = ""
        /\ answer = FALSE /\ kept = FALSE /\ delivered = "none"

Tick == /\ ~stopped /\ now < MaxNow /\ now' = now + 60
        /\ UNCHANGED <<workUntil, stopped, cause, answer, kept, delivered>>

WriteAnswer == /\ ~stopped /\ ~answer /\ answer' = TRUE
               /\ delivered' = "answer"
               /\ UNCHANGED <<now, workUntil, stopped, cause, kept>>

DeliveryOnStop ==
  IF answer /\ ~DropAnswer THEN "answer"
  ELSE IF SendRawOnAbort THEN "raw_text"
  ELSE "outcome_not_received"

\* Только для модели «до» и мутанта «обрыв по тишине» (SilenceCut = TRUE).
SilenceExpire == /\ SilenceCut /\ ~stopped /\ now >= SilenceThreshold
                 /\ stopped' = TRUE /\ cause' = "silence"
                 /\ kept' = (answer /\ ~DropAnswer)
                 /\ delivered' = DeliveryOnStop
                 /\ UNCHANGED <<now, workUntil, answer>>

\* P2 (D4849): зависание/сбой завершается закрытием потока или ошибкой agy.
StreamCloseOrError == /\ ~stopped /\ stopped' = TRUE /\ cause' = "error_or_close"
                      /\ kept' = (answer /\ ~DropAnswer)
                      /\ delivered' = DeliveryOnStop
                      /\ UNCHANGED <<now, workUntil, answer>>

\* Стоп владельца (/stop) всегда может завершить ход, включая немой живой процесс.
OwnerStop == /\ ~stopped /\ stopped' = TRUE /\ cause' = "owner_stop"
             /\ kept' = (answer /\ ~DropAnswer)
             /\ delivered' = (IF answer /\ ~DropAnswer THEN "answer" ELSE "cancelled")
             /\ UNCHANGED <<now, workUntil, answer>>

Deadline == /\ ~stopped /\ now >= 180 /\ stopped' = TRUE /\ cause' = "deadline"
            /\ kept' = (answer /\ ~DropAnswer)
            /\ delivered' = DeliveryOnStop
            /\ UNCHANGED <<now, workUntil, answer>>

Next == Tick \/ WriteAnswer \/ SilenceExpire \/ StreamCloseOrError \/ OwnerStop \/ Deadline
Spec == Init /\ [][Next]_vars

\* P1 (D4849): обрыва по тишине нет; работа 240 с не режется на 180 с.
NoSilenceAbort == ~(stopped /\ cause = "silence")
LiveWorkProtected == stopped /\ cause = "silence" => now >= workUntil
\* P2 (D4849): закрытие потока / ошибка agy и /stop владельца всегда доступны для завершения хода.
ErrorEndsTurn == ~stopped => ENABLED StreamCloseOrError
OwnerCanStop == ~stopped => ENABLED OwnerStop
DeadlineWins == now >= 180 /\ ~stopped => ENABLED Deadline
\* Написанный ответ не выбрасывается при остановке.
AnswerKept == stopped /\ answer => kept
\* P3: при обрыве или сбое без готового ответа владелец не получает сырой текст; с ADR-0040 и строку
\*     «итог не получен» система не шлёт — причину получает агент (NoErrorToUser.tla).
NoRawTextOnAbort ==
  stopped /\ ~kept /\ cause # "owner_stop" => delivered = "outcome_not_received"
====
