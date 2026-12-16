---- MODULE ScheduleHost ----
\* Хозяин расписаний под Ивой (R280-B, вход 16 описи docs/state-machines/ENGINE.md):
\* кто зовёт run() у agent/schedules/*.ts и что Ива из-за этого получает — срабатывание,
\* повтор, пропуск и итог в чат. Две дорожки:
\*   Lane = "job"  — тик proactive через runScheduledJob (agent/schedules/proactive.ts:17-36):
\*                   бронь в статусе, замок прогона proactive.lock, факт в data/jobs.json;
\*   Lane = "tick" — секундный тик напоминаний (agent/schedules/reminders.ts:16-22):
\*                   взятие строки, закрытие брошенного, тихий повтор, текст в чат.
\* Host = "eve"  — eve 951deb0c + nitro 3.0.260610-beta: задача Nitro по имени не начинается,
\*                  пока жива прошлая (node_modules/nitro/dist/runtime/internal/task.mjs:16-18,
\*                  :37-43, вне git), а задача eve живёт, пока не уладятся все waitUntil
\*                  (eve/packages/eve/src/internal/nitro/routes/schedule-task.ts:58-62,
\*                  eve/packages/eve/src/channel/schedule.ts:99-105).
\* Host = "core" — iva-core после T3519: croner держит по расписанию одну живую задачу,
\*                  пока не уладятся run() и все waitUntil, а новое срабатывание сливается
\*                  в неё (packages/iva-core/src/server.ts:1852-1888).
\* Host = "oldCore" — iva-core на 75548b70 (код тот же, что на c3835f97): croner звал
\*                  run() на каждом срабатывании и бросал waitUntil. Оставлен как сломанный
\*                  исторический вариант находок S1/S2.
\*
\* Ссылки iva-core и Ивы ниже — на b314e83a, кроме явно названных исторических строк oldCore.
\*
\* ---- дорожка job: действие -> код ----
\*   Fire      server.ts:1859-1886: срабатывание при живой задаче сливается в неё;
\*             eve — task.mjs:52-58 зовёт runTask,
\*             task.mjs:16-18 отдаёт живой промис вместо нового запуска (пропуск срабатывания).
\*             InFlight — запуски, чей промис runScheduledJob ещё не уладился: в eve это и
\*             есть живая задача (schedule-task.ts:60-62 ждёт waitUntil).
\*   Admit/Skip agent/lib/schedule-runner.ts:379-452 admitUnderLock: бронь «running» —
\*             пропуск (:421-427), иначе новая бронь (:439-451). Срок брони —
\*             agent/lib/job-state.ts:103 (now - since >= timeoutMs). У proactive timeoutMs =
\*             период cron = 30 мин (agent/lib/schedule-table.ts:33, :36): на следующей границе
\*             исход решают миллисекунды задержек, модель берёт оба; через две границы — истёк.
\*   Lock      scripts/proactive/tick.ts:1530-1537: замок proactive.lock с ожиданием 1 с
\*             (:94); занят — «another run holds the lock, skipped», выход 0. Замок протухает
\*             через 40 мин (:89) только по mtime (agent/lib/fs-atomic.ts:635, :655): на
\*             следующей границе (30 мин) замок упавшего ещё «занят», через две — свободен.
\*   Finish    tick.ts:1591-1593 (finally снимает замок), выход 0 или 1 до границы (IVA_JOB_STOP_AT
\*             за 90 с до SIGTERM, tick.ts:1498-1506).
\*   Hang      ребёнок застрял и держит замок за границей срока.
\*   Kill      schedule-runner.ts:574-590: SIGTERM группе через timeoutMs от спавна; у tick.ts
\*             обработчика SIGTERM нет — выход сразу, замок остаётся до протухания. Таймер
\*             cron этой границы срабатывает раньше: его срок — граница, у killTimer — граница
\*             плюс допуск и спавн прошлого запуска (Node зовёт таймеры по сроку).
\*   Fact      schedule-runner.ts:611-670 recordJobFact -> agent/lib/job-facts.ts:250-264:
\*             провал пишется всегда; успех без работы (ребёнок нашёл замок занятым) фактом
\*             не становится (:641-646), успех работы — только если последний факт провал
\*             (factOnSuccess "after-failure", proactive.ts:33). «Последний» — по finishedAt
\*             (job-facts.ts:323-341); модель берёт порядок записи.
\*   Complete  schedule-runner.ts:700-760: бронь снимается, только если своя (:700-705).
\*   Advance   граница получаса.
\* Вне дорожки job (есть в JobRun.tla): смерть и перезапуск процесса Ивы, отказ записи факта
\* и статуса, замок статуса, пробуждение агента, сторож. Вне (есть в Proactive.tla): кража
\* протухшего замка, сердцебиение, файл data/proactive.json.
\*
\* ---- дорожка tick: действие -> код ----
\*   TickStart  server.ts:1859-1886 (тик REMINDER_TICK_CRON, schedule-table.ts:28, сливается
\*              в живую задачу расписания); eve — задача жива, пока runReminderTick с dispatchOnly
\*              не вернулся (reminders.ts:22 кладёт его в waitUntil), следующие секунды
\*              сливаются в неё. late — nowMs тика (agent/lib/reminder-tick.ts:124) уже за
\*              окном жизни срабатывания: RUN_STALE_MS = 30 мин (agent/lib/run-status.ts:446),
\*              agent/lib/reminder-store.ts:1290.
\*   Due        reminder-tick.ts:383 -> reminder-store.ts:1019-1050 fireDue: взятие строки
\*              под замком таблицы одним переходом (firedAt = nowMs, :1036).
\*   Close      reminder-tick.ts:544-547 -> reminder-store.ts:1203-1222 closeAbandoned:
\*              открытое срабатывание за окном, чьего ребёнка нет в memory.firing, получает
\*              REMINDER_ABANDONED. Метка взятых строк ставится сразу за fireDue
\*              (reminder-tick.ts:523-526), до ожиданий уборки и закрытия.
\*   List       reminder-tick.ts:548: await list(file) — чтение таблицы.
\*   Dispatch   reminder-tick.ts:548-549 фильтр pendingAbandonedRetries (:359-365, по
\*              memory.firing) и синхронно :573-575: fireRow (:259-277) для взятых строк,
\*              retryAbandoned (:348-407) для ждущих повтора. Взятая строка уже помечена
\*              сразу за fireDue; метка живёт до конца хода.
\*   KidSend    обычный ребёнок scripts/reminders/fire.ts:587 шлёт без проверки строки;
\*              ребёнок повтора перед отправкой перечитывает строку (fire.ts:718-737,
\*              stillPending) и уходит, если исход уже есть.
\*   KidRecord  fire.ts:588, :747 -> reminder-store.ts:1105-1128 recordDelivery: delivered,
\*              снимает REMINDER_ABANDONED (:1123-1124); метка снимается
\*              (reminder-tick.ts:228, :354).
\*   Expire     прошло окно жизни открытого срабатывания. Длина паузы кодом не ограничена:
\*              модель не связывает её с шагами тика. В жизни окно в 30 мин внутри одного тика
\*              проходит только при остановке процесса (сон машины, SIGSTOP, заморозка ВМ).
\* Вне дорожки tick (есть в ReminderLifecycle.tla): строка cron и её следующий срок, уборка
\* sweepFired, падение агента и ребёнка, потеря ответа Telegram, предел трёх повторов, текст
\* против хода, тик команд (раз в минуту, вне waitUntil и в eve).
EXTENDS Naturals, FiniteSets

CONSTANTS
  Host,      \* "eve" | "core" | "oldCore"
  Lane,      \* "job" | "tick"
  Fault,     \* "none" или сломанный вариант кода (см. NoGuard и действия)
  MaxSlot,   \* последняя граница получаса (job)
  MaxRuns,   \* запусков proactive всего (job)
  MaxTicks   \* тиков напоминаний всего (tick)

ASSUME Host \in {"eve", "core", "oldCore"}
ASSUME Lane \in {"job", "tick"}
\* nowait     — eve без schedule-task.ts:60-62: задача кончается, когда run() вернулся;
\* nocoalesce — Nitro без task.mjs:16-18: живая задача не мешает новой;
\* nolock     — tick.ts без :1561-1564: занятый замок не останавливает прогон;
\* splitclaim — fireDue читает и пишет строку в двух переходах (без замка таблицы).
ASSUME Fault \in {"none", "nowait", "nocoalesce", "nolock", "splitclaim"}
ASSUME MaxRuns >= MaxSlot + 1

\* Сломанный/исторический хозяин зовёт run() на каждом срабатывании cron, жив прошлый запуск
\* этого имени или нет. Текущий core, как eve, сливает срабатывание в живую задачу.
NoGuard == Host = "oldCore" \/ Fault \in {"nowait", "nocoalesce"}

Runs == 1..MaxRuns
Ticks == 1..MaxTicks
Kids == 1..(MaxTicks + 1)

VARIABLES
  \* job
  slot, fired, nruns, st, start, ok, worked, res, resSince, lockBy, lockSince, last,
  falseClose,
  \* tick
  nticks, pc, late, claimed, seen, snap, status, firing, delivered, abandoned, expired,
  marked, nkids, kid, texts, claims

jobVars == <<slot, fired, nruns, st, start, ok, worked, res, resSince, lockBy, lockSince,
             last, falseClose>>
tickVars == <<nticks, pc, late, claimed, seen, snap, status, firing, delivered, abandoned,
              expired, marked, nkids, kid, texts, claims>>
vars == <<jobVars, tickVars>>

\* ======================= дорожка job =======================

\* Шаг дорожки job не трогает переменные дорожки tick, и наоборот.
JobFrame == Lane = "job" /\ UNCHANGED tickVars
TickFrame == Lane = "tick" /\ UNCHANGED jobVars

JobStates == {"none", "admit", "skipped", "spawned", "work", "hung", "exited", "recorded",
              "settled"}
\* Промис runScheduledJob ещё не уладился.
InFlight == {r \in Runs : st[r] \in {"admit", "spawned", "work", "hung", "exited", "recorded"}}
NoFact == [run |-> 0, ok |-> TRUE]

JobInit ==
  /\ slot = 0 /\ fired = FALSE /\ nruns = 0
  /\ st = [r \in Runs |-> "none"] /\ start = [r \in Runs |-> 0]
  /\ ok = [r \in Runs |-> TRUE] /\ worked = [r \in Runs |-> FALSE]
  /\ res = 0 /\ resSince = 0 /\ lockBy = 0 /\ lockSince = 0
  /\ last = NoFact /\ falseClose = FALSE

Fire ==
  /\ JobFrame
  /\ ~fired /\ fired' = TRUE
  /\ IF NoGuard \/ InFlight = {}
       THEN /\ nruns' = nruns + 1
            /\ st' = [st EXCEPT ![nruns + 1] = "admit"]
            /\ start' = [start EXCEPT ![nruns + 1] = slot]
       ELSE UNCHANGED <<nruns, st, start>>
  /\ UNCHANGED <<slot, ok, worked, res, resSince, lockBy, lockSince, last, falseClose>>

\* Бронь могла истечь: прошла хотя бы одна граница с её взятия.
MayBeExpired == res # 0 /\ slot >= resSince + 1
\* Бронь могла быть ещё жива: прошло не больше одной границы.
MayBeRunning == res # 0 /\ slot <= resSince + 1

Admit(r) ==
  /\ JobFrame
  /\ st[r] = "admit"
  /\ res = 0 \/ MayBeExpired
  /\ res' = r /\ resSince' = slot
  /\ st' = [st EXCEPT ![r] = "spawned"]
  /\ UNCHANGED <<slot, fired, nruns, start, ok, worked, lockBy, lockSince, last, falseClose>>

Skip(r) ==
  /\ JobFrame
  /\ st[r] = "admit"
  /\ MayBeRunning
  /\ st' = [st EXCEPT ![r] = "skipped"]
  /\ UNCHANGED <<slot, fired, nruns, start, ok, worked, res, resSince, lockBy, lockSince,
                 last, falseClose>>

LockFree == lockBy = 0 \/ slot >= lockSince + 2

Lock(r) ==
  /\ JobFrame
  /\ st[r] = "spawned"
  /\ IF LockFree \/ Fault = "nolock"
       THEN /\ lockBy' = r /\ lockSince' = slot
            /\ worked' = [worked EXCEPT ![r] = TRUE]
            /\ st' = [st EXCEPT ![r] = "work"]
            /\ UNCHANGED ok
       ELSE /\ ok' = [ok EXCEPT ![r] = TRUE]
            /\ st' = [st EXCEPT ![r] = "exited"]
            /\ UNCHANGED <<lockBy, lockSince, worked>>
  /\ UNCHANGED <<slot, fired, nruns, start, res, resSince, last, falseClose>>

Finish(r) ==
  /\ JobFrame
  /\ st[r] = "work" /\ slot = start[r]
  /\ lockBy' = IF lockBy = r THEN 0 ELSE lockBy
  /\ \E o \in BOOLEAN : ok' = [ok EXCEPT ![r] = o]
  /\ st' = [st EXCEPT ![r] = "exited"]
  /\ UNCHANGED <<slot, fired, nruns, start, worked, res, resSince, lockSince, last, falseClose>>

Hang(r) ==
  /\ JobFrame
  /\ st[r] = "work"
  /\ st' = [st EXCEPT ![r] = "hung"]
  /\ UNCHANGED <<slot, fired, nruns, start, ok, worked, res, resSince, lockBy, lockSince, last,
                 falseClose>>

Kill(r) ==
  /\ JobFrame
  /\ st[r] = "hung" /\ slot = start[r] + 1 /\ fired
  /\ ok' = [ok EXCEPT ![r] = FALSE]
  /\ st' = [st EXCEPT ![r] = "exited"]
  /\ UNCHANGED <<slot, fired, nruns, start, worked, res, resSince, lockBy, lockSince, last,
                 falseClose>>

\* falseClose — успех без работы (замок был занят) закрыл провал прошлого факта.
Fact(r) ==
  /\ JobFrame
  /\ st[r] = "exited"
  /\ IF ~ok[r]
       THEN /\ last' = [run |-> r, ok |-> FALSE]
            /\ UNCHANGED falseClose
       ELSE IF worked[r] /\ ~last.ok
              THEN /\ last' = [run |-> r, ok |-> TRUE]
                   /\ UNCHANGED falseClose
              ELSE IF Host = "oldCore" /\ ~last.ok
                     THEN /\ last' = [run |-> r, ok |-> TRUE]
                          /\ falseClose' = (falseClose \/ ~worked[r])
                     ELSE UNCHANGED <<last, falseClose>>
  /\ st' = [st EXCEPT ![r] = "recorded"]
  /\ UNCHANGED <<slot, fired, nruns, start, ok, worked, res, resSince, lockBy, lockSince>>

Complete(r) ==
  /\ JobFrame
  /\ st[r] = "recorded"
  /\ res' = IF res = r THEN 0 ELSE res
  /\ st' = [st EXCEPT ![r] = "settled"]
  /\ UNCHANGED <<slot, fired, nruns, start, ok, worked, resSince, lockBy, lockSince, last,
                 falseClose>>

\* До границы каждый запуск либо уладился, либо застрял в своём получасе: застрявший с
\* прошлой границы к следующей уже убит (SIGTERM, через 90 с SIGKILL).
Advance ==
  /\ JobFrame
  /\ fired /\ slot < MaxSlot
  /\ \A r \in Runs : \/ st[r] \in {"none", "skipped", "settled"}
                     \/ st[r] = "hung" /\ start[r] = slot
  /\ slot' = slot + 1 /\ fired' = FALSE
  /\ UNCHANGED <<nruns, st, start, ok, worked, res, resSince, lockBy, lockSince, last,
                 falseClose>>

JobNext ==
  \/ Fire \/ Advance
  \/ \E r \in Runs : Admit(r) \/ Skip(r) \/ Lock(r) \/ Finish(r) \/ Hang(r) \/ Kill(r)
                     \/ Fact(r) \/ Complete(r)

\* ======================= дорожка tick =======================

TickStates == {"idle", "due", "claim", "close", "list", "dispatch", "done"}
TickInFlight == {t \in Ticks : pc[t] \in {"due", "claim", "close", "list", "dispatch"}}
NoKid == [kind |-> "none", st |-> "none"]

TickInit ==
  /\ nticks = 0
  /\ pc = [t \in Ticks |-> "idle"]
  /\ late = [t \in Ticks |-> FALSE]
  /\ claimed = [t \in Ticks |-> FALSE]
  /\ seen = [t \in Ticks |-> FALSE]
  /\ snap = [t \in Ticks |-> FALSE]
  /\ status = "pending" /\ firing = 0 /\ delivered = FALSE /\ abandoned = FALSE
  /\ expired = FALSE /\ marked = FALSE
  /\ nkids = 0 /\ kid = [k \in Kids |-> NoKid]
  /\ texts = 0 /\ claims = 0

\* Срабатывание без исхода и без причины.
Open == firing # 0 /\ ~delivered /\ ~abandoned
\* reminder-store.ts needsAbandonedRetry.
NeedsRetry == firing # 0 /\ ~delivered /\ abandoned
\* Разовая строка с наступившим сроком (fireDue: pending, не открыта, не ждёт повтора).
CanClaim == status = "pending" /\ ~Open /\ ~NeedsRetry

TickStart ==
  /\ TickFrame
  /\ nticks < MaxTicks
  /\ NoGuard \/ TickInFlight = {}
  /\ nticks' = nticks + 1
  /\ pc' = [pc EXCEPT ![nticks + 1] = "due"]
  /\ late' = [late EXCEPT ![nticks + 1] = expired]
  /\ UNCHANGED <<claimed, seen, snap, status, firing, delivered, abandoned, expired, marked,
                 nkids, kid, texts, claims>>

Take(t) ==
  /\ status' = "fired" /\ firing' = t /\ delivered' = FALSE /\ abandoned' = FALSE
  /\ expired' = FALSE
  /\ claimed' = [claimed EXCEPT ![t] = TRUE] /\ claims' = claims + 1
  \* В текущем коде memory.firing помечается тем же продолжением тика сразу за fireDue;
  \* в oldCore метка появлялась только при запуске ребёнка в Dispatch.
  /\ marked' = (marked \/ Host # "oldCore")

Due(t) ==
  /\ TickFrame
  /\ pc[t] = "due"
  /\ IF Fault = "splitclaim"
       THEN /\ seen' = [seen EXCEPT ![t] = CanClaim]
            /\ pc' = [pc EXCEPT ![t] = "claim"]
            /\ UNCHANGED <<status, firing, delivered, abandoned, expired, claimed, claims,
                           marked>>
       ELSE /\ IF CanClaim
                 THEN Take(t)
                 ELSE UNCHANGED <<status, firing, delivered, abandoned, expired, claimed,
                                  claims, marked>>
            /\ pc' = [pc EXCEPT ![t] = "close"]
            /\ UNCHANGED seen
  /\ UNCHANGED <<nticks, late, snap, nkids, kid, texts>>

Claim(t) ==
  /\ TickFrame
  /\ pc[t] = "claim"
  /\ IF seen[t]
       THEN Take(t)
       ELSE UNCHANGED <<status, firing, delivered, abandoned, expired, claimed, claims,
                        marked>>
  /\ pc' = [pc EXCEPT ![t] = "close"]
  /\ UNCHANGED <<nticks, late, seen, snap, nkids, kid, texts>>

Close(t) ==
  /\ TickFrame
  /\ pc[t] = "close"
  /\ abandoned' = (abandoned \/ (Open /\ late[t] /\ ~marked))
  /\ pc' = [pc EXCEPT ![t] = "list"]
  /\ UNCHANGED <<nticks, late, claimed, seen, snap, status, firing, delivered, expired, marked,
                 nkids, kid, texts, claims>>

List(t) ==
  /\ TickFrame
  /\ pc[t] = "list"
  /\ snap' = [snap EXCEPT ![t] = NeedsRetry]
  /\ pc' = [pc EXCEPT ![t] = "dispatch"]
  /\ UNCHANGED <<nticks, late, claimed, seen, status, firing, delivered, abandoned, expired,
                 marked, nkids, kid, texts, claims>>

Dispatch(t) ==
  /\ TickFrame
  /\ pc[t] = "dispatch"
  /\ LET n  == claimed[t]
         rt == snap[t] /\ ~marked
         k1 == nkids + 1
         k2 == IF n THEN nkids + 2 ELSE nkids + 1
     IN /\ kid' = [k \in Kids |->
                     IF n /\ k = k1 THEN [kind |-> "normal", st |-> "run"]
                     ELSE IF rt /\ k = k2 THEN [kind |-> "retry", st |-> "run"]
                     ELSE kid[k]]
        /\ nkids' = nkids + (IF n THEN 1 ELSE 0) + (IF rt THEN 1 ELSE 0)
        /\ marked' = (marked \/ n \/ rt)
  /\ pc' = [pc EXCEPT ![t] = "done"]
  /\ UNCHANGED <<nticks, late, claimed, seen, snap, status, firing, delivered, abandoned,
                 expired, texts, claims>>

KidSend(k) ==
  /\ TickFrame
  /\ kid[k].st = "run"
  /\ IF kid[k].kind = "normal" \/ NeedsRetry
       THEN /\ texts' = texts + 1
            /\ kid' = [kid EXCEPT ![k].st = "sent"]
            /\ UNCHANGED marked
       ELSE /\ kid' = [kid EXCEPT ![k].st = "done"]
            /\ marked' = FALSE
            /\ UNCHANGED texts
  /\ UNCHANGED <<nticks, pc, late, claimed, seen, snap, status, firing, delivered, abandoned,
                 expired, nkids, claims>>

KidRecord(k) ==
  /\ TickFrame
  /\ kid[k].st = "sent"
  /\ delivered' = TRUE /\ abandoned' = FALSE
  /\ kid' = [kid EXCEPT ![k].st = "done"]
  /\ marked' = FALSE
  /\ UNCHANGED <<nticks, pc, late, claimed, seen, snap, status, firing, expired, nkids, texts,
                 claims>>

Expire ==
  /\ TickFrame
  /\ Open /\ ~expired /\ expired' = TRUE
  /\ UNCHANGED <<nticks, pc, late, claimed, seen, snap, status, firing, delivered, abandoned,
                 marked, nkids, kid, texts, claims>>

TickNext ==
  \/ TickStart \/ Expire
  \/ \E t \in Ticks : Due(t) \/ Claim(t) \/ Close(t) \/ List(t) \/ Dispatch(t)
  \/ \E k \in Kids : KidSend(k) \/ KidRecord(k)

\* ======================= спецификация =======================

Init == JobInit /\ TickInit

Next == JobNext \/ TickNext

Spec == Init /\ [][Next]_vars

\* ======================= инварианты =======================

TypeOK ==
  /\ slot \in 0..MaxSlot /\ fired \in BOOLEAN /\ nruns \in 0..MaxRuns
  /\ st \in [Runs -> JobStates] /\ start \in [Runs -> 0..MaxSlot]
  /\ ok \in [Runs -> BOOLEAN] /\ worked \in [Runs -> BOOLEAN]
  /\ res \in 0..MaxRuns /\ resSince \in 0..MaxSlot
  /\ lockBy \in 0..MaxRuns /\ lockSince \in 0..MaxSlot
  /\ last \in [run : 0..MaxRuns, ok : BOOLEAN] /\ falseClose \in BOOLEAN
  /\ nticks \in 0..MaxTicks /\ pc \in [Ticks -> TickStates]
  /\ status \in {"pending", "fired"} /\ firing \in 0..MaxTicks
  /\ nkids \in 0..Cardinality(Kids)
  /\ kid \in [Kids -> [kind : {"none", "normal", "retry"}, st : {"none", "run", "sent", "done"}]]

\* Обещание eve (job): у одного расписания не больше одного запуска в полёте — новое
\* срабатывание при живом прошлом пропускается целиком.
OneRunInFlight == Cardinality(InFlight) <= 1

\* Работу proactive (под замком) делает не больше одного ребёнка.
OneWorker == Cardinality({r \in Runs : st[r] \in {"work", "hung"}}) <= 1

\* Провал прогона закрывает только прогон, который сделал работу: успех ребёнка,
\* нашедшего замок занятым, провал не прячет.
FailureClosedByWork == ~falseClose

\* Обещание eve (tick): не больше одного тика напоминаний в полёте.
OneTickInFlight == Cardinality(TickInFlight) <= 1

\* Разовую строку берут на срабатывание один раз (замок таблицы).
ClaimOnce == claims <= 1

\* У одного срабатывания не больше одного живого ребёнка (хода).
OneChildPerFiring == Cardinality({k \in Kids : kid[k].st \in {"run", "sent"}}) <= 1

\* Текст одного срабатывания уходит в чат не больше одного раза.
OneTextPerFiring == texts <= 1

====
