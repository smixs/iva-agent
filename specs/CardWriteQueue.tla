---- MODULE CardWriteQueue ----
\* Очередь дневных писателей Card внутри одного процесса Ивы. Модель написана до правки:
\* FileLock.tla доказывает сам файловый замок, а здесь — кто вообще пытается его взять.
\*
\* Сценарий: несколько write_card начались одновременно. Правка и коммит одной записи занимают
\* WorkTicks тиков; файловый замок один. TimeoutTicks — срок ожидания захвата этого замка.
\* При UseQueue = TRUE процесс сначала ставит вызовы в свою FIFO: захватывать файловый замок
\* пробует только голова, поэтому время в очереди процесса не расходует срок захвата. При
\* UseQueue = FALSE (прежний порядок) все вызовы сразу конкурируют за файловый замок, их срок
\* идёт с момента входа, и длинная секция первых писателей превращает ожидание хвоста в отказ
\* записи.
\*
\* Модель не повторяет owner-entry, heartbeat и кражу протухшего замка: это уже делает
\* FileLock.tla. Внешний держатель замка здесь не нужен: дефект сценария возникает только от
\* писателей одного процесса.
EXTENDS Naturals, FiniteSets, Sequences

CONSTANTS
  Writers,      \* одновременные вызовы write_card
  WorkTicks,    \* длина секции записи+коммита под файловым замком
  TimeoutTicks, \* срок ожидания захвата файлового замка
  UseQueue      \* TRUE — процессная FIFO перед захватом; FALSE — все захватывают сразу

VARIABLES
  pc,       \* new -> queued/wait -> cs -> done; wait -> failed
  queue,    \* FIFO внутри процесса при UseQueue
  holder,   \* единственный держатель файлового замка или 0
  workLeft, \* сколько тиков секции осталось держателю
  lockWait, \* сколько тиков вызов именно захватывает файловый замок
  done,
  failed

vars == <<pc, queue, holder, workLeft, lockWait, done, failed>>

Init ==
  /\ pc = [w \in Writers |-> "new"]
  /\ queue = << >>
  /\ holder = 0
  /\ workLeft = [w \in Writers |-> 0]
  /\ lockWait = [w \in Writers |-> 0]
  /\ done = {}
  /\ failed = {}

TypeOK ==
  /\ pc \in [Writers -> {"new", "queued", "wait", "cs", "done", "failed"}]
  /\ queue \in Seq(Writers)
  /\ holder \in {0} \cup Writers
  /\ workLeft \in [Writers -> 0..WorkTicks]
  /\ lockWait \in [Writers -> 0..TimeoutTicks]
  /\ done \subseteq Writers
  /\ failed \subseteq Writers

\* Вход вызова. С очередью он встаёт в хвост; без неё сразу начинает захват замка.
Arrive(w) ==
  /\ pc[w] = "new"
  /\ IF UseQueue
       THEN /\ pc' = [pc EXCEPT ![w] = "queued"]
            /\ queue' = Append(queue, w)
       ELSE /\ pc' = [pc EXCEPT ![w] = "wait"]
            /\ UNCHANGED queue
  /\ UNCHANGED <<holder, workLeft, lockWait, done, failed>>

EnterCritical(w) ==
  /\ holder = 0
  /\ IF UseQueue
       THEN queue # << >> /\ Head(queue) = w /\ pc[w] = "queued"
       ELSE pc[w] = "wait"
  /\ pc' = [pc EXCEPT ![w] = "cs"]
  /\ queue' = IF UseQueue THEN Tail(queue) ELSE queue
  /\ holder' = w
  /\ workLeft' = [workLeft EXCEPT ![w] = WorkTicks]
  /\ lockWait' = [lockWait EXCEPT ![w] = 0]
  /\ UNCHANGED <<done, failed>>

\* Тик времени: секция держателя короче на тик, активный захват без очереди стареет.
Tick ==
  /\ holder # 0
  /\ workLeft[holder] > 0
  /\ workLeft' = [workLeft EXCEPT ![holder] = @ - 1]
  /\ lockWait' = [w \in Writers |->
       IF pc[w] = "wait" /\ lockWait[w] < TimeoutTicks
         THEN lockWait[w] + 1
         ELSE lockWait[w]]
  /\ UNCHANGED <<pc, queue, holder, done, failed>>

Finish(w) ==
  /\ holder = w
  /\ pc[w] = "cs"
  /\ workLeft[w] = 0
  /\ pc' = [pc EXCEPT ![w] = "done"]
  /\ holder' = 0
  /\ done' = done \cup {w}
  /\ UNCHANGED <<queue, workLeft, lockWait, failed>>

\* Отказ существует только на активном захвате файлового замка. Ожидание в FIFO процесса
\* сюда не входит: вызов ещё не конкурирует за внешний ресурс.
Timeout(w) ==
  /\ pc[w] = "wait"
  /\ lockWait[w] >= TimeoutTicks
  /\ pc' = [pc EXCEPT ![w] = "failed"]
  /\ failed' = failed \cup {w}
  /\ UNCHANGED <<queue, holder, workLeft, lockWait, done>>

Next ==
  \/ \E w \in Writers: Arrive(w) \/ EnterCritical(w) \/ Finish(w) \/ Timeout(w)
  \/ Tick

Spec == Init /\ [][Next]_vars /\
  \A w \in Writers: WF_vars(Arrive(w)) /\ WF_vars(EnterCritical(w)) /\ WF_vars(Finish(w)) /\
  WF_vars(Tick)

\* (1) Файловый замок по-прежнему сериализует секции записи и коммита.
MutualExclusion ==
  \/ holder = 0
  \/ /\ pc[holder] = "cs"
     /\ \A w \in Writers : pc[w] = "cs" => w = holder

\* (2) Ожидание своей процессной очереди не превращается в отказ записи.
NoWriteLoss == failed = {}

EventuallyDone == <>(done = Writers)
====
