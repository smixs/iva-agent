---- MODULE ReminderLifecycle ----
EXTENDS Naturals

\* AcceptedVisibleOutcome: принятое напоминание с адресатом при восстанавливающемся
\* транспорте получает текст в чате либо явный отказ; только явный /stop владельца
\* закрывает отменённый ход без текста. Сброс разговора сохраняет исход: с ADR-0040 ход без
\* итога (сбой, сброс) отдаёт задание агенту строкой пробуждения (NoErrorToUser.tla), а не
\* текстом системы владельцу; здесь этот исход считается тем же `texts` — ответ пишет модель.
\* TextNeverRunsTurn: текст с сохранённым видом не запускает ход.
\* Content lives in data/reminder-content.json beside the unchanged schema-2 row.
\* A missing entry means task, including after a crash or loss of the content file.
\* LoseContent preserves AcceptedVisibleOutcome and OneAttemptPerCapture.
\* ResetRetainsDelivery: /new не закрывает ход как явный /stop.
\* Mature denotes the exact second of atMs inside a minute, not the next minute.
\* TickDue is admission on the free second dispatcher; the <=5s implementation bound
\* is checked with the real cron engine and frozen clocks in the conformance test.
\* Refusal includes no recipient and exhausted transport; reasons are durable outcomes.
\* NoSystemAlert: брошенное срабатывание никогда не шлёт владельцу системный Alert.
\* Вместо Alert строка один раз молча повторяется обычным ходом (цена — возможный дубль
\* личного напоминания, если прежний ребёнок успел отправить текст и умер до записи факта);
\* повторяющаяся строка пропускает повтор, если следующий срок ближе половины интервала.


\* One row of data/reminders.json through its firings: a Reminder (Kind = "at") or a
\* Routine (Kind = "cron"). The processes that share the row: the second tick inside the
\* agent, the fire child, the silent retry children, and the tick's in-memory continuations.
\*
\* Tick -> agent/lib/reminder-tick.ts:runReminderTick, table transactions in order:
\*   TickDue   -> reminder-store.ts:fireDue (holds a row that awaits its silent retry)
\*   TickSweep -> reminder-store.ts:sweepFired (the same hold)
\*   TickClose -> reminder-store.ts:closeAbandoned (skips a firing whose child this agent runs)
\*   TickRetry -> reminder-tick.ts:pendingAbandonedRetries (abandoned rows awaiting retry)
\* Spawn, HandlerFill -> reminder-tick.ts:fireRow (the continuation dies with the agent)
\* ChildSend, ChildAnswer, ChildAnswerLost, ChildRefused, ChildRecord -> scripts/reminders/fire.ts:fireRow
\*   ChildSend: Telegram accepted the message; ChildAnswer: the sender got the answer;
\*   ChildAnswerLost: the answer was lost and the transport (scripts/lib/telegram-send.ts)
\*   sends the same text again. The turn itself never runs again inside one child.
\* RetryCheck, RetrySkip, RetrySend, RetryAnswer, RetryRecord -> fire.ts:retryAbandoned:
\*   the row is re-read, a routine close to its next run skips quietly, otherwise the normal
\*   turn runs and delivers without any system Alert; recording delivery clears REMINDER_ABANDONED.
\*   RetryWait, RetryResume -> telegram-send.ts:postWithTransientRetry: a transient refusal or a
\*   lost answer, the backoff, and the check (beforeAttempt) that reads the row again before the
\*   next attempt. RetryExhaust: after 3 failed retries, records durable failure (40-open-failures),
\*   never sends a chat Alert.
\* Open, Expire -> reminder-store.ts:reminderPhase ("running" until the liveness window passes)
\* firing stands for firedAt: the identity every recordDelivery compares before it writes.
\*
\* Excludes: move and run_now (ScheduleTool), the turn itself (TurnLifecycle, ReminderSilence),
\* the per-tick claim limit, a damaged table, a Telegram answer that lies about delivery, and
\* the milliseconds between a check of the retry child and the attempt it lets through.
CONSTANTS Kind, Content, Fault, MaxCrashes, MaxFaults
ASSUME Content \in {"text", "task"}
ASSUME Kind \in {"at", "cron"}
ASSUME Fault \in {"none", "nopickup", "sysalert", "stale", "recapture", "sweepopen",
                  "closelive", "blindcheck", "forget", "nofact", "sweepfirst",
                  "takefirst", "retryblind", "resetdrop", "text", "textturn", "minutetick"}

Firings == 1..2
Dues == 1..2
Slots == 1..2

VARIABLES content, agent, tick, matured, dueAt, status, firing, delivered, error, expired,
          child, handler, retry, tracked, crashes, faults,
          texts, lostText, retries, retryMisses, alerts, reasons, captures,
          overdue, falseRetry, dropped, lateCapture
row == <<status, dueAt, firing, delivered, error, expired>>
ghost == <<texts, lostText, retries, retryMisses, alerts, reasons, captures,
           overdue, falseRetry, dropped, lateCapture>>
vars == <<content, agent, tick, matured, row, child, handler, retry, tracked, crashes,
          faults, ghost>>

Init == /\ content = Content /\ agent = "up" /\ tick = "idle" /\ matured = 0 /\ crashes = 0 /\ faults = 0
        /\ status = "pending" /\ dueAt = 1 /\ firing = 0
        /\ delivered = "null" /\ error = "none" /\ expired = FALSE
        /\ child = [f \in Firings |-> "none"] /\ handler = [f \in Firings |-> FALSE]
        /\ retry = [f \in Firings |-> [k \in Slots |-> "none"]]
        /\ tracked = [f \in Firings |-> 0]
        /\ texts = [f \in Firings |-> 0] /\ lostText = [f \in Firings |-> 0]
        /\ retries = [f \in Firings |-> 0] /\ retryMisses = [f \in Firings |-> 0]
        /\ alerts = [f \in Firings |-> 0]
        /\ reasons = [f \in Firings |-> FALSE] /\ captures = [d \in Dues |-> 0]
        /\ overdue = FALSE /\ falseRetry = FALSE /\ dropped = FALSE /\ lateCapture = FALSE

\* A firing with neither a fact nor a reason: nobody has said how it ended.
Open == status # "swept" /\ firing > 0 /\ delivered = "null" /\ error = "none"
\* The row still shows firing f closed as abandoned by the tick, with no retry/late outcome yet.
NeedsRetry(f) == /\ firing = f /\ status # "swept" /\ delivered = "null" /\ error = "abandoned"
Alive(s) == s \in {"check", "send", "accepted", "sent", "wait"}
Fault1 == faults < MaxFaults /\ faults' = faults + 1

\* ---- clock ----
\* For at: matured=0 is 23:18:07, 1 is the free second dispatcher at 23:18:08,
\* 2 is 23:19:00. The real cron's cadence assumption is checked by the conformance test.
Mature == /\ matured < 2
          /\ (matured = 0 \/ Kind = "cron" \/ captures[1] > 0 \/ Fault = "minutetick")
          /\ matured' = matured + 1
          /\ UNCHANGED <<agent, tick, row, child, handler, retry, tracked,
                         crashes, faults, ghost>>
\* The liveness window passes. The clock does not know whether the child is alive.
Expire == /\ Open /\ ~expired /\ expired' = TRUE
          /\ UNCHANGED <<agent, tick, matured, status, dueAt, firing, delivered, error,
                         child, handler, retry, tracked, crashes, faults, ghost>>

\* ---- the second tick ----
TickStart == /\ agent = "up" /\ tick = "idle" /\ tick' = "due"
             /\ UNCHANGED <<agent, matured, row, child, handler, retry, tracked,
                            crashes, faults, ghost>>
\* The row is held while the firing it shows awaits its silent retry: taking it again would
\* replace that firing, sweeping it would remove it, and the retry would go with it.
\* dropped: the row left a firing that still needed its retry.
Held == firing > 0 /\ NeedsRetry(firing)
Drop == dropped' = (dropped \/ Held)
\* One atomic transition takes the row; an open firing is never taken over, a held one neither.
\* Fault "takefirst": the take does not look at the pending retry.
TickDue ==
  /\ agent = "up" /\ tick = "due" /\ tick' = "sweep"
  /\ IF /\ status = "pending" /\ dueAt <= matured /\ (Fault # "minutetick" \/ matured = 2) /\ ~Open /\ firing < 2
        /\ (~Held \/ Fault = "takefirst")
     THEN /\ Drop /\ firing' = firing + 1
          /\ lateCapture' = (lateCapture \/ (Kind = "at" /\ matured = 2))
          /\ delivered' = "null" /\ error' = "none" /\ expired' = FALSE
          /\ handler' = [handler EXCEPT ![firing + 1] = TRUE]
          /\ captures' = [captures EXCEPT ![dueAt] = @ + 1]
          /\ status' = IF Kind = "at" /\ Fault # "recapture" THEN "fired" ELSE "pending"
          /\ dueAt' = IF Kind = "cron" /\ Fault # "recapture" THEN dueAt + 1 ELSE dueAt
     ELSE UNCHANGED <<row, handler, captures, dropped, lateCapture>>
  /\ UNCHANGED <<agent, matured, child, retry, tracked, crashes, faults,
                 texts, lostText, retries, retryMisses, alerts, reasons, overdue, falseRetry>>
\* A day later the fired row leaves the table, but only once its firing has an outcome and
\* needs no retry. Fault "sweepfirst": the sweep does not look at the pending retry.
TickSweep ==
  /\ agent = "up" /\ tick = "sweep" /\ tick' = "close"
  /\ \/ /\ status = "fired" /\ (~Open \/ Fault = "sweepopen")
        /\ (~Held \/ Fault = "sweepfirst") /\ status' = "swept" /\ Drop
     \/ status' = status /\ UNCHANGED dropped
  /\ UNCHANGED <<agent, matured, dueAt, firing, delivered, error, expired,
                 child, handler, retry, tracked, crashes, faults, texts, lostText,
                 retries, retryMisses, alerts, reasons, captures, overdue, falseRetry, lateCapture>>
\* The open firing whose window has passed and whose child this agent does not run gets its
\* abandoned mark in one transition. A child this agent still runs keeps its firing open.
Closable == Open /\ expired /\ (~handler[firing] \/ Fault = "closelive")
TickClose ==
  /\ agent = "up" /\ tick = "close"
  /\ IF Closable
     THEN IF Fault = "nopickup"
          THEN /\ overdue' = TRUE /\ tick' = "retry" /\ UNCHANGED <<error, reasons, lateCapture>>
          ELSE /\ error' = "abandoned" /\ tick' = "retrynew"
               /\ reasons' = [reasons EXCEPT ![firing] = TRUE]
               /\ UNCHANGED overdue
     ELSE /\ tick' = "retry" /\ UNCHANGED <<error, reasons, overdue, lateCapture>>
  /\ UNCHANGED <<agent, matured, status, dueAt, firing, delivered, expired, child, handler,
                 retry, tracked, crashes, faults, texts, lostText, retries, retryMisses,
                 alerts, captures, falseRetry, dropped, lateCapture>>
\* Every pass hands an abandoned firing to a silent retry child, unless a retry child this
\* agent runs already has it. The state lives in the row, so a crash does not erase it.
\* Fault "forget": the retry goes out only in the pass that closed the row.
FreeSlot(f) == {k \in Slots : ~Alive(retry[f][k])}
TickRetry ==
  /\ agent = "up" /\ tick \in {"retry", "retrynew"} /\ tick' = "idle"
  /\ IF /\ firing > 0 /\ NeedsRetry(firing) /\ tracked[firing] = 0 /\ FreeSlot(firing) # {}
        /\ (Fault # "forget" \/ tick = "retrynew")
     THEN LET k == CHOOSE s \in FreeSlot(firing) : TRUE
          IN /\ retry' = [retry EXCEPT ![firing][k] = "check"]
             /\ tracked' = [tracked EXCEPT ![firing] = k]
     ELSE UNCHANGED <<retry, tracked, lateCapture>>
  /\ UNCHANGED <<agent, matured, row, child, handler, crashes, faults, ghost>>
Tick == TickStart \/ TickDue \/ TickSweep \/ TickClose \/ TickRetry

\* ---- the fire child ----
Spawn(f) == /\ agent = "up" /\ handler[f] /\ child[f] = "none"
            /\ child' = [child EXCEPT ![f] = IF content = "text" THEN
                       (IF Fault = "textturn" THEN "text-turn" ELSE
                         IF Fault = "text" THEN "text-dropped" ELSE "text") ELSE "turn"]
            /\ UNCHANGED <<agent, tick, matured, row, handler, retry, tracked,
                           crashes, faults, ghost>>
\* Telegram accepts the reply of the turn or the row text as is. For a turn without a result
\* (failure, reset) the same step is the durable agent wake row (ADR-0040): the owner then gets
\* the model's answer, never system error text; NoErrorToUser.tla checks that path.
ChildSend(f) == /\ child[f] \in {"turn", "text", "text-turn", "reset", "resend"} /\ child' = [child EXCEPT ![f] = "accepted"]
                /\ texts' = [texts EXCEPT ![f] = @ + 1]
                /\ UNCHANGED <<agent, tick, matured, row, handler, retry, tracked,
                               crashes, faults, lostText, retries, retryMisses, alerts,
                               reasons, captures, overdue, falseRetry, dropped, lateCapture>>
ChildAnswer(f) == /\ child[f] = "accepted" /\ child' = [child EXCEPT ![f] = "sent"]
                  /\ UNCHANGED <<agent, tick, matured, row, handler, retry, tracked,
                                 crashes, faults, ghost>>
\* The answer is lost after Telegram accepted: the transport sends the same text again.
ChildAnswerLost(f) ==
  /\ child[f] = "accepted" /\ Fault1 /\ child' = [child EXCEPT ![f] = "resend"]
  /\ lostText' = [lostText EXCEPT ![f] = @ + 1]
  /\ UNCHANGED <<agent, tick, matured, row, handler, retry, tracked, crashes,
                 texts, retries, retryMisses, alerts, reasons, captures, overdue,
                 falseRetry, dropped, lateCapture>>
\* Cancellation reasons are separate transitions. A reset uses the existing outcome path (agent wake);
\* a stop alone deliberately suppresses it. No route and transport refusal are explicit.
ChildReset(f) == /\ child[f] = "turn"
                 /\ child' = [child EXCEPT ![f] = IF Fault = "resetdrop" THEN "reset-dropped" ELSE "reset"]
                 /\ UNCHANGED <<agent, tick, matured, row, handler, retry, tracked,
                                  crashes, faults, ghost>>
ChildStop(f) == /\ child[f] \in {"turn", "reset"} /\ child' = [child EXCEPT ![f] = "stopped"]
                /\ UNCHANGED <<agent, tick, matured, row, handler, retry, tracked,
                                 crashes, faults, ghost>>
ChildNoRoute(f) == /\ child[f] \in {"turn", "text"}
                   /\ child' = [child EXCEPT ![f] = "unroutable"]
                   /\ UNCHANGED <<agent, tick, matured, row, handler, retry, tracked,
                                    crashes, faults, ghost>>
\* A Telegram refusal after retries: the durable reason states the refusal.
ChildRefused(f) == /\ child[f] \in {"turn", "text", "text-turn", "reset", "resend"} /\ child' = [child EXCEPT ![f] = "refused"]
                   /\ UNCHANGED <<agent, tick, matured, row, handler, retry, tracked,
                                  crashes, faults, ghost>>
\* The fact goes to the row only for the firing it belongs to.
Mine(f) == status # "swept" /\ (firing = f \/ Fault = "stale")
ChildRecord(f) ==
  /\ child[f] \in {"sent", "refused", "stopped", "unroutable", "reset-dropped", "text-dropped"} /\ child' = [child EXCEPT ![f] = "done"]
  /\ IF Mine(f)
     THEN /\ delivered' = IF child[f] = "sent" THEN "true" ELSE "false"
          /\ error' = IF child[f] # "sent" THEN "other"
                      ELSE IF error = "abandoned" THEN "none" ELSE error
          /\ reasons' = IF child[f] # "sent"
                        THEN [reasons EXCEPT ![firing] = TRUE] ELSE reasons
     ELSE UNCHANGED <<delivered, error, reasons, lateCapture>>
  /\ UNCHANGED <<agent, tick, matured, status, dueAt, firing, expired, handler, retry,
                 tracked, crashes, faults, texts, lostText, retries, retryMisses, alerts,
                 captures, overdue, falseRetry, dropped, lateCapture>>
\* The fact write failed (the table lock was busy): the child leaves without it.
ChildSilent(f) == /\ child[f] \in {"sent", "refused", "stopped", "unroutable", "reset-dropped", "text-dropped"} /\ child' = [child EXCEPT ![f] = "done"]
                  /\ UNCHANGED <<agent, tick, matured, row, handler, retry, tracked,
                                 crashes, faults, ghost>>
\* SIGKILL, or the service manager stops the child together with the agent.
ChildDie(f) == /\ child[f] \in {"turn", "text", "text-turn", "reset", "accepted", "resend", "sent", "refused", "stopped", "unroutable"}
               /\ child' = [child EXCEPT ![f] = "dead"]
               /\ UNCHANGED <<agent, tick, matured, row, handler, retry, tracked,
                              crashes, faults, ghost>>
\* The tick's continuation: a child that ended without a fact gets its reason.
HandlerFill(f) ==
  /\ agent = "up" /\ handler[f] /\ child[f] \in {"done", "dead"}
  /\ handler' = [handler EXCEPT ![f] = FALSE]
  /\ IF Mine(f) /\ delivered = "null"
     THEN /\ error' = "other" /\ reasons' = [reasons EXCEPT ![firing] = TRUE]
          /\ delivered' = IF child[f] = "dead" THEN "false" ELSE "null"
     ELSE UNCHANGED <<delivered, error, reasons, lateCapture>>
  /\ UNCHANGED <<agent, tick, matured, status, dueAt, firing, expired, child, retry,
                 tracked, crashes, faults, texts, lostText, retries, retryMisses, alerts,
                 captures, overdue, falseRetry, dropped, lateCapture>>

\* ---- the silent retry children ----
\* A retry child that ends is forgotten by the continuation that watched it, if any.
End(f, k, s) == /\ retry' = [retry EXCEPT ![f][k] = s]
                /\ tracked' = IF tracked[f] = k THEN [tracked EXCEPT ![f] = 0] ELSE tracked
\* The retry child re-reads the row. Fault "blindcheck" skips checking NeedsRetry.
\* falseRetry: the check let through a retry for a firing whose fact the row already holds
\* or whose fire child this agent still runs.
Passes(f) == IF Fault = "blindcheck" THEN TRUE ELSE NeedsRetry(f)
LetThrough(f) == falseRetry' = (falseRetry \/ handler[f] \/ (firing = f /\ delivered = "true"))
RetryCheck(f, k) ==
  /\ retry[f][k] = "check"
  /\ IF Passes(f)
     THEN /\ retry' = [retry EXCEPT ![f][k] = "send"] /\ UNCHANGED tracked /\ LetThrough(f)
     ELSE End(f, k, "done") /\ UNCHANGED falseRetry
  /\ UNCHANGED <<agent, tick, matured, row, child, handler, crashes, faults,
                 texts, lostText, retries, retryMisses, alerts, reasons, captures,
                 overdue, dropped, lateCapture>>
\* A recurring Routine whose next scheduled run is closer than half its interval skips the
\* retry quietly: records quiet outcome (clears REMINDER_ABANDONED) and sends nothing.
RetrySkip(f, k) ==
  /\ Kind = "cron" /\ retry[f][k] = "check" /\ Passes(f)
  /\ End(f, k, "done") /\ LetThrough(f)
  /\ IF Mine(f)
     THEN /\ delivered' = "false" /\ error' = "none"
          /\ reasons' = [reasons EXCEPT ![firing] = TRUE]
     ELSE UNCHANGED <<delivered, error, reasons>>
  /\ UNCHANGED <<agent, tick, matured, status, dueAt, firing, expired, child, handler,
                 crashes, faults, texts, lostText, retries, retryMisses, alerts, captures,
                 overdue, dropped, lateCapture>>
\* The retry runs the normal reminder turn and sends its result (or stays quiet via iva:none).
\* System Alerts are NEVER sent (NoSystemAlert). Fault "sysalert": sends a system Alert instead.
RetrySend(f, k) ==
  /\ retry[f][k] = "send" /\ retry' = [retry EXCEPT ![f][k] = "accepted"]
  /\ IF Fault = "sysalert"
     THEN alerts' = [alerts EXCEPT ![f] = @ + 1] /\ UNCHANGED retries
     ELSE retries' = [retries EXCEPT ![f] = @ + 1] /\ UNCHANGED alerts
  /\ UNCHANGED <<agent, tick, matured, row, child, handler, tracked, crashes,
                 faults, texts, lostText, retryMisses, reasons, captures, overdue,
                 falseRetry, dropped, lateCapture>>
RetryAnswer(f, k) == /\ retry[f][k] = "accepted" /\ retry' = [retry EXCEPT ![f][k] = "sent"]
                     /\ UNCHANGED <<agent, tick, matured, row, child, handler, tracked,
                                    crashes, faults, ghost>>
\* The answer is lost after Telegram accepted: the transport waits and tries again.
RetryAnswerLost(f, k) ==
  /\ retry[f][k] = "accepted" /\ Fault1 /\ retry' = [retry EXCEPT ![f][k] = "wait"]
  /\ retryMisses' = [retryMisses EXCEPT ![f] = @ + 1]
  /\ UNCHANGED <<agent, tick, matured, row, child, handler, tracked, crashes,
                 texts, lostText, retries, alerts, reasons, captures, overdue,
                 falseRetry, dropped, lateCapture>>
\* A transient refusal (5xx, 429, the network): the transport waits and tries again.
RetryWait(f, k) == /\ retry[f][k] = "send" /\ Fault1 /\ retry' = [retry EXCEPT ![f][k] = "wait"]
                   /\ UNCHANGED <<agent, tick, matured, row, child, handler, tracked,
                                  crashes, ghost>>
\* After backoff the next attempt re-reads the row (beforeAttempt): a late fact that landed
\* while the transport waited stops the retry. Fault "retryblind": sends without checking.
RetryResume(f, k) ==
  /\ retry[f][k] = "wait"
  /\ IF Fault = "retryblind"
     THEN retry' = [retry EXCEPT ![f][k] = "send"] /\ LetThrough(f)
     ELSE retry' = [retry EXCEPT ![f][k] = "check"] /\ UNCHANGED falseRetry
  /\ UNCHANGED <<agent, tick, matured, row, child, handler, tracked, crashes,
                 faults, texts, lostText, retries, retryMisses, alerts, reasons, captures,
                 overdue, dropped, lateCapture>>
\* Transient retry failure (attempts < 3): logs and leaves row abandoned for next tick, no chat message.
RetryRefused(f, k) == /\ retry[f][k] = "send" /\ Fault1 /\ End(f, k, "done")
                      /\ UNCHANGED <<agent, tick, matured, row, child, handler,
                                     crashes, ghost>>
\* Retry exhausted (3 failures): records durable failure (40-open-failures), clears abandoned, no chat Alert.
RetryExhaust(f, k) ==
  /\ retry[f][k] = "send" /\ Fault1 /\ End(f, k, "done")
  /\ IF Mine(f)
     THEN /\ delivered' = "false" /\ error' = "other"
          /\ reasons' = [reasons EXCEPT ![firing] = TRUE]
     ELSE UNCHANGED <<delivered, error, reasons>>
  /\ UNCHANGED <<agent, tick, matured, status, dueAt, firing, expired, child, handler,
                 crashes, texts, lostText, retries, retryMisses, alerts, captures,
                 overdue, falseRetry, dropped, lateCapture>>
\* The delivery fact is recorded in the row, clearing REMINDER_ABANDONED so no second retry runs.
\* Fault "nofact": delivery fact is never recorded, leaving the row abandoned for another retry.
RetryRecord(f, k) ==
  /\ retry[f][k] = "sent" /\ End(f, k, "done")
  /\ IF Mine(f) /\ Fault # "nofact"
     THEN /\ delivered' = "true" /\ error' = "none"
     ELSE UNCHANGED <<delivered, error>>
  /\ UNCHANGED <<agent, tick, matured, status, dueAt, firing, expired, child, handler,
                 crashes, faults, ghost>>
\* A retry child that dies after Telegram accepted leaves a delivery without its fact.
RetryDie(f, k) ==
  /\ Alive(retry[f][k]) /\ Fault1 /\ End(f, k, "dead")
  /\ retryMisses' = IF retry[f][k] \in {"accepted", "sent"}
                    THEN [retryMisses EXCEPT ![f] = @ + 1] ELSE retryMisses
  /\ UNCHANGED <<agent, tick, matured, row, child, handler, crashes,
                 texts, lostText, retries, alerts, reasons, captures, overdue,
                 falseRetry, dropped, lateCapture>>

\* ---- the agent ----
\* Everything the tick kept in memory goes: continuations and the retry children it watched.
\* The children are processes of their own and may outlive the agent. A retry child the agent
\* forgets before it recorded its fact may meet a second retry child after the restart.
Crash == /\ agent = "up" /\ crashes < MaxCrashes
         /\ agent' = "down" /\ tick' = "idle" /\ crashes' = crashes + 1
         /\ handler' = [f \in Firings |-> FALSE] /\ tracked' = [f \in Firings |-> 0]
         /\ retryMisses' = [f \in Firings |->
                              IF \E k \in Slots : Alive(retry[f][k]) THEN retryMisses[f] + 1
                              ELSE retryMisses[f]]
         /\ UNCHANGED <<matured, row, child, retry, faults, texts, lostText,
                        retries, alerts, reasons, captures, overdue, falseRetry, dropped, lateCapture>>
Restart == /\ agent = "down" /\ agent' = "up"
           /\ UNCHANGED <<tick, matured, row, child, handler, retry, tracked,
                          crashes, faults, ghost>>

ChildStep(f) == Spawn(f) \/ ChildSend(f) \/ ChildAnswer(f) \/ ChildRecord(f) \/ HandlerFill(f)
RetryStep(f, k) == RetryCheck(f, k) \/ RetrySend(f, k) \/ RetryAnswer(f, k) \/ RetryRecord(f, k)
                   \/ RetryResume(f, k)
LifecycleNext == \/ Mature \/ Expire \/ Tick \/ Crash \/ Restart
        \/ \E f \in Firings :
             \/ ChildStep(f) \/ ChildAnswerLost(f) \/ ChildRefused(f) \/ ChildSilent(f)
             \/ ChildDie(f) \/ ChildReset(f) \/ ChildStop(f) \/ ChildNoRoute(f)
             \/ \E k \in Slots : RetryStep(f, k) \/ RetrySkip(f, k) \/ RetryAnswerLost(f, k)
                                 \/ RetryWait(f, k) \/ RetryRefused(f, k) \/ RetryExhaust(f, k)
                                 \/ RetryDie(f, k)
\* Losing the auxiliary entry never changes the row, the firing or its send count.
LoseContent == /\ content = "text" /\ content' = "task"
               /\ UNCHANGED <<agent, tick, matured, row, child, handler, retry, tracked,
                              crashes, faults, ghost>>
Next == LoseContent \/ (LifecycleNext /\ UNCHANGED content)
Spec == Init /\ [][Next]_vars
\* After the last crash the agent comes back, the tick keeps ticking, the clock moves, and
\* the children finish: the turn has its silence watchdog, Telegram answers in the end.
FairSpec == /\ Spec /\ WF_vars(Restart /\ UNCHANGED content) /\ WF_vars(Tick /\ UNCHANGED content) /\ WF_vars(Expire /\ UNCHANGED content) /\ WF_vars(Mature /\ UNCHANGED content)
            /\ \A f \in Firings : /\ WF_vars(ChildStep(f) /\ UNCHANGED content)
                                  /\ \A k \in Slots : WF_vars(RetryStep(f, k) /\ UNCHANGED content)

\* 5. One capture, one initial delivery attempt: the fire child reaches the chat once, and again
\*    only when Telegram accepted it and the answer was lost.
OneAttemptPerCapture == \A f \in Firings : texts[f] <= 1 + lostText[f]
\* 3. The fact in the row is the fact of the firing the row shows.
FactOfThisFiring == status # "swept" /\ firing > 0 /\ delivered = "true" =>
                    texts[firing] >= 1 \/ retries[firing] >= 1
\* 4. One due, one firing.
OncePerDue == \A d \in Dues : captures[d] <= 1
\* 2. No tick walks past an open firing whose window has passed and whose child is gone.
BoundedOutcome == ~overdue
\* No system Alert is ever sent to the owner for an abandoned firing.
NoSystemAlert == \A f \in Firings : alerts[f] = 0
\* One abandoned firing, at most one retry delivery; a repeat only when a retry child lost track
\* of a send it had made: lost answer, death after Telegram accepted, or agent crash forgetting it.
RetryOnce == \A f \in Firings : retries[f] <= 1 + retryMisses[f]
\* No retry attempt for a firing whose fact the row already holds or whose fire child this agent
\* still runs, at the first attempt and at every repeat of the transport.
NoFalseRetry == ~falseRetry
\* An abandoned firing does not leave the row before its retry settles: neither the next firing
\* of a Routine nor the sweep a day later takes away a firing that still needs its retry.
RetryBeforeDrop == ~dropped
\* 1. A firing that is over went out or carries its reason.
Settled(f) == f <= firing /\ ~(f = firing /\ Open)
DeliveredOrReason == \A f \in Firings : Settled(f) => texts[f] >= 1 \/ retries[f] >= 1 \/ reasons[f]
\* 2. Every taken row gets its outcome, across crashes and restarts too.
EveryFiringConcludes == Open ~> ~Open
\* Every abandoned firing settles after any crash (retried, skipped, exhausted, or late fact).
AbandonedRetried == \A f \in Firings : NeedsRetry(f) ~> (firing = f /\ status # "swept" /\ ~NeedsRetry(f))
NoMinuteDelay == ~lateCapture
ResetRetainsDelivery == \A f \in Firings : child[f] # "reset-dropped"
TextRetainsDelivery == \A f \in Firings : child[f] # "text-dropped"
TextNeverRunsTurn == \A f \in Firings : child[f] # "text-turn"
\* Every accepted due gets its text, silent retry, or explicit refusal, including a reset while
\* the model is running. This starts at the due event, not only after a successful capture.
AcceptedVisibleOutcome == \A d \in (IF Kind = "at" THEN {1} ELSE Dues) :
  (d <= matured) ~> (texts[d] >= 1 \/ retries[d] >= 1 \/ reasons[d])
====
