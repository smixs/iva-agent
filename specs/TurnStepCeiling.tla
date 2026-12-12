---- MODULE TurnStepCeiling ----
\* Мягкий предел шагов хода, coyote time и страховка от зацикливания (T2913).
\* Код: packages/iva-core/src/tool-loop.ts (stepCeilingNote, runawayProtectionNote,
\* protectionStep) и server.ts (reason в turn.completed). Ceiling — мягкий порог:
\* его пересечение только предупреждает модель. Инструменты снимает один шаг Hard =
\* Ceiling + Coyote + RunawayMargin; итог на нём кончает ход с reason
\* "runaway-protection". OwnerStop — /stop владельца, он не пользуется пределом шагов.
EXTENDS Integers, FiniteSets

CONSTANTS Ceiling, Coyote, RunawayMargin, Mutant

Mutants == {"none", "ceilingCut", "runawayNoReason", "runawayDangling"}
ASSUME /\ Ceiling \in 1..4 /\ Coyote \in 1..3 /\ RunawayMargin \in 1..3
       /\ Mutant \in Mutants

Hard == Ceiling + Coyote + RunawayMargin

VARIABLES
  step,        \* законченные шаги хода
  status,      \* running|completed|cancelled
  reason,      \* reason turn.completed или cancelled; "" — обычный итог
  lastFinish,  \* finishReason последнего шага: none|tool|stop
  warnings     \* виды предупреждений, которые увидела модель: ceiling|coyote|runaway

vars == <<step, status, reason, lastFinish, warnings>>

Init ==
  /\ step = 0
  /\ status = "running"
  /\ reason = ""
  /\ lastFinish = "none"
  /\ warnings = {}

WarningsAt(next) ==
  (IF next <= Ceiling /\ Ceiling - next + 1 <= Coyote THEN {"ceiling"} ELSE {}) \cup
  (IF next > Ceiling THEN {"coyote"} ELSE {}) \cup
  (IF next = Hard THEN {"runaway"} ELSE {})

\* Один вызов модели. На мягком пороге инструменты остаются. Мутант ceilingCut —
\* старый обрыв T2385: шаг Ceiling уже без инструментов и кончается reason step-limit.
\* Верный код снимает инструменты только на Hard; мутант runawayDangling оставляет их.
Step ==
  /\ status = "running" /\ step < Hard
  /\ LET next == step + 1
         softCut == Mutant = "ceilingCut" /\ next = Ceiling
         protection == next = Hard
         toolsOn == ~protection \/ Mutant = "runawayDangling"
         outcomes == IF softCut \/ ~toolsOn THEN {"stop"} ELSE {"tool", "stop"}
     IN \E outcome \in outcomes :
        /\ step' = next
        /\ lastFinish' = outcome
        /\ warnings' = warnings \cup WarningsAt(next)
        /\ IF outcome = "stop"
             THEN /\ status' = "completed"
                  /\ reason' = IF softCut THEN "step-limit"
                               ELSE IF protection
                                 THEN IF Mutant = "runawayNoReason" THEN ""
                                      ELSE "runaway-protection"
                               ELSE ""
             ELSE UNCHANGED <<status, reason>>

\* Нужен только мутанту runawayDangling: ход дошёл за Hard с недоделанным вызовом.
EndAtHard ==
  /\ status = "running" /\ step >= Hard
  /\ status' = "completed"
  /\ reason' = IF Mutant = "runawayNoReason" THEN "" ELSE "runaway-protection"
  /\ UNCHANGED <<step, lastFinish, warnings>>

OwnerStop ==
  /\ status = "running"
  /\ status' = "cancelled"
  /\ reason' = "cancelled"
  /\ UNCHANGED <<step, lastFinish, warnings>>

Done == status # "running" /\ UNCHANGED vars

Next == Step \/ EndAtHard \/ OwnerStop \/ Done
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ step \in 0..Hard
  /\ status \in {"running", "completed", "cancelled"}
  /\ reason \in {"", "step-limit", "runaway-protection", "cancelled"}
  /\ lastFinish \in {"none", "tool", "stop"}
  /\ warnings \subseteq {"ceiling", "coyote", "runaway"}

\* Превышение мягкого порога само ход не кончает: step-limit как причина недопустим.
CeilingDoesNotCut ==
  status = "completed" /\ step >= Ceiling => reason # "step-limit"

\* Сработавшая страховка называет свою причину.
RunawayNamed ==
  status = "completed" /\ step = Hard => reason = "runaway-protection"

\* Ход не кончается шагом с недоделанными вызовами инструментов.
NoDanglingToolCalls ==
  status = "completed" => lastFinish # "tool"

\* Стоп владельца остаётся отменой, а не срабатыванием предела или страховки.
OwnerStopCancels == status = "cancelled" => reason = "cancelled"

\* Модель, перешагнувшая порог, видела предупреждение coyote time.
CoyoteWarned == step > Ceiling => "coyote" \in warnings
====
