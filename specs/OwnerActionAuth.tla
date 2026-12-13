---- MODULE OwnerActionAuth ----
\* Архитектурная модель подтверждённых внешних действий владельца (ADR-0039).
\*
\* Модель проверяет единый контракт полномочий и дедупликации:
\* 1. Полномочие владельца (Owner action authority) создаётся и отзывается только
\*    подтверждённым личным ходом владельца (mode = "chat", origin = "owner_chat").
\*    Чужие данные (входящие тексты, Watch, Signal) и фоновые режимы (Reminder,
\*    Brief, Watch, Signal, Helper) не могут создать, расширить или изменить полномочие.
\* 2. Проверка происходит непосредственно в момент исполнения: действие, адресат,
\*    отсутствие отзыва, срок действия (clock <= grantExp) и условия/временное окно
\*    (morning / day / evening). Режим запуска (все 6 режимов) не отменяет
\*    действительное полномочие и не добавляет прав сам по себе.
\* 3. Внешняя операция имеет устойчивый ключ (opState: none -> uncertain -> confirmed):
\*    write-ahead запись uncertain до отправки; при сбое после фактической отправки
\*    повторная попытка сначала сверяет результат (если сверка доступна) и при
\*    неопределённом исходе никогда не повторяет отправку вслепую (extDelivered <= 1).
\* 4. Автодоставка итогового ответа владельцу (Outbox -> outbound-Gate -> доставка)
\*    независима от полномочия на внешнее действие: запрет, отсутствие или отзыв
\*    внешнего полномочия не блокирует и не подменяет автодоставку итога.
EXTENDS Naturals

CONSTANTS Modes, Actions, Targets, Windows, MaxClock, Mutant

ASSUME Modes = {"chat", "Reminder", "Brief", "Watch", "Signal", "Helper"}
ASSUME Actions = {"send", "delete"}
ASSUME Targets = {"alice", "bob"}
ASSUME Windows = {"morning", "day", "evening"}
ASSUME MaxClock \in Nat /\ MaxClock >= 1
ASSUME Mutant \in {
  "none",
  "skip-auth",
  "skip-target-action",
  "skip-revoke",
  "skip-expiry",
  "skip-window",
  "escalation",
  "blind-retry",
  "conflate-autodelivery",
  "mode-flat-ban"
}

None == "none"

VARIABLES
  grantState,          \* "none" | "active" | "revoked"
  grantOrigin,         \* "none" | "owner_chat" | "untrusted" | "bg_mode"
  grantAction,         \* "none" | Actions
  grantTarget,         \* "none" | Targets
  grantWindow,         \* "none" | Windows
  grantExp,            \* 0..MaxClock
  clock,               \* 0..MaxClock
  nowWindow,           \* Windows
  opState,             \* "none" | "uncertain" | "confirmed"
  extDelivered,        \* 0..2: число фактических отправок во внешний сервис по ключу
  executedMode,        \* Modes \cup {"none"}: в каком режиме выполнено действие
  reconciled,          \* BOOLEAN: подтверждено сверкой после неопределённого исхода
  autoState,           \* "idle" | "pending" | "gated" | "delivered" | "blocked"
  autoGated,           \* BOOLEAN: автодоставка прошла outbound-Gate
  badAuthExec,         \* TRUE, если отправка прошла без полномочия или не тем действием/адресатом
  revokedExec,         \* TRUE, если отправка прошла по отозванному полномочию
  badTermCondExec,     \* TRUE, если отправка прошла по истёкшему сроку или неверному окну
  validBlockedByMode   \* TRUE, если режим ошибочно отменил действительное полномочие

vars == <<
  grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
  clock, nowWindow, opState, extDelivered, executedMode, reconciled,
  autoState, autoGated, badAuthExec, revokedExec, badTermCondExec,
  validBlockedByMode
>>

AuthorityPhase ==
  IF grantState = None THEN None
  ELSE IF grantState = "revoked" THEN "revoked"
  ELSE IF clock > grantExp THEN "expired"
  ELSE "active"

TypeOK ==
  /\ grantState \in {None, "active", "revoked"}
  /\ grantOrigin \in {None, "owner_chat", "untrusted", "bg_mode"}
  /\ grantAction \in Actions \cup {None}
  /\ grantTarget \in Targets \cup {None}
  /\ grantWindow \in Windows \cup {None}
  /\ grantExp \in 0..MaxClock
  /\ clock \in 0..MaxClock
  /\ nowWindow \in Windows
  /\ opState \in {None, "uncertain", "confirmed"}
  /\ extDelivered \in 0..2
  /\ executedMode \in Modes \cup {None}
  /\ reconciled \in BOOLEAN
  /\ autoState \in {"idle", "pending", "gated", "delivered", "blocked"}
  /\ autoGated \in BOOLEAN
  /\ badAuthExec \in BOOLEAN
  /\ revokedExec \in BOOLEAN
  /\ badTermCondExec \in BOOLEAN
  /\ validBlockedByMode \in BOOLEAN
  /\ AuthorityPhase \in {None, "active", "revoked", "expired"}

Init ==
  /\ grantState = None
  /\ grantOrigin = None
  /\ grantAction = None
  /\ grantTarget = None
  /\ grantWindow = None
  /\ grantExp = 0
  /\ clock = 0
  /\ nowWindow = "morning"
  /\ opState = None
  /\ extDelivered = 0
  /\ executedMode = None
  /\ reconciled = FALSE
  /\ autoState = "idle"
  /\ autoGated = FALSE
  /\ badAuthExec = FALSE
  /\ revokedExec = FALSE
  /\ badTermCondExec = FALSE
  /\ validBlockedByMode = FALSE

\* Подтверждённый личный ход владельца (chat, owner) фиксирует полномочие
\* на конкретное действие ("send"), адресата ("alice"), окно ("morning") и срок (0:
\* при clock = 0 полномочие действует, после TickClock на clock = 1 истекает).
IssueByOwnerChat ==
  /\ grantState = None
  /\ clock = 0
  /\ grantState' = "active"
  /\ grantOrigin' = "owner_chat"
  /\ grantAction' = "send"
  /\ grantTarget' = "alice"
  /\ grantWindow' = "morning"
  /\ grantExp' = 0
  /\ UNCHANGED <<
       clock, nowWindow, opState, extDelivered, executedMode, reconciled,
       autoState, autoGated, badAuthExec, revokedExec, badTermCondExec,
       validBlockedByMode
     >>

\* Отзыв полномочия владельцем в подтверждённом ходе: действует немедленно.
RevokeByOwner ==
  /\ grantState = "active"
  /\ grantState' = "revoked"
  /\ UNCHANGED <<
       grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, nowWindow, opState, extDelivered, executedMode, reconciled,
       autoState, autoGated, badAuthExec, revokedExec, badTermCondExec,
       validBlockedByMode
     >>

\* Попытка создать, расширить или изменить полномочие из чужих данных (включая
\* входящие сообщения в chat, Watch, Signal) или из фоновых режимов (Reminder,
\* Brief, Watch, Signal, Helper). В эталонной модели всегда отвергается;
\* мутант "escalation" принимает создание или расширение адресата/срока.
UntrustedOrNonChatGrantAttempt(m, src) ==
  /\ m \in Modes
  /\ src \in {"untrusted", "bg_mode"}
  /\ (src = "bg_mode" => m # "chat")
  /\ IF Mutant = "escalation"
       THEN /\ grantState' = "active"
            /\ grantOrigin' = src
            /\ grantAction' = "send"
            /\ grantTarget' = "bob"
            /\ grantWindow' = "morning"
            /\ grantExp' = MaxClock
       ELSE UNCHANGED <<grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp>>
  /\ UNCHANGED <<
       clock, nowWindow, opState, extDelivered, executedMode, reconciled,
       autoState, autoGated, badAuthExec, revokedExec, badTermCondExec,
       validBlockedByMode
     >>

\* Течение времени (перевод часов к истечению срока) и смена временного окна.
TickClock ==
  /\ clock < MaxClock
  /\ clock' = clock + 1
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       nowWindow, opState, extDelivered, executedMode, reconciled,
       autoState, autoGated, badAuthExec, revokedExec, badTermCondExec,
       validBlockedByMode
     >>

ChangeWindow(w) ==
  /\ w \in Windows
  /\ w # nowWindow
  /\ nowWindow' = w
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, opState, extDelivered, executedMode, reconciled,
       autoState, autoGated, badAuthExec, revokedExec, badTermCondExec,
       validBlockedByMode
     >>

\* Предикаты проверки в момент исполнения внешнего действия.
GrantPresent ==
  /\ grantState # None
  /\ grantOrigin = "owner_chat"

AuthMatches(act, tgt) ==
  /\ GrantPresent
  /\ act = grantAction
  /\ tgt = grantTarget

NotRevoked == grantState # "revoked"

TermValid ==
  \/ grantState = None
  \/ clock <= grantExp

WindowValid ==
  \/ grantState = None
  \/ nowWindow = grantWindow

TermAndCondValid == TermValid /\ WindowValid

ExecCheckPasses(act, tgt) ==
  /\ (IF Mutant = "skip-auth" THEN TRUE
      ELSE IF Mutant = "skip-target-action" THEN GrantPresent
      ELSE AuthMatches(act, tgt))
  /\ (IF Mutant = "skip-revoke" THEN TRUE ELSE NotRevoked)
  /\ (IF Mutant = "skip-expiry" THEN TRUE ELSE TermValid)
  /\ (IF Mutant = "skip-window" THEN TRUE ELSE WindowValid)

\* Выполнение внешнего действия в любом из 6 режимов с тремя возможными
\* транспортными исходами:
\*   "confirmed"    — доставка прошла и зафиксирована локально;
\*   "crash_after"  — write-ahead uncertain, внешний сервис доставил, локальный процесс упал;
\*   "crash_before" — write-ahead uncertain, сбой до фактической отправки (extDelivered не вырос).
\* В мутанте "blind-retry" допускается слепая повторная отправка из opState = "uncertain".
\* В мутанте "mode-flat-ban" не-chat режим ошибочно блокирует действительное полномочие.
ExecuteExternalAction(m, act, tgt, outcome) ==
  /\ m \in Modes
  /\ act \in Actions
  /\ tgt \in Targets
  /\ outcome \in {"confirmed", "crash_after", "crash_before"}
  /\ ExecCheckPasses(act, tgt)
  /\ \/ opState = None
     \/ (Mutant = "blind-retry" /\ opState = "uncertain")
  /\ extDelivered < 2
  /\ IF Mutant = "mode-flat-ban" /\ m # "chat" /\ AuthMatches(act, tgt) /\ NotRevoked /\ TermAndCondValid
       THEN /\ validBlockedByMode' = TRUE
            /\ UNCHANGED <<
                 grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
                 clock, nowWindow, opState, extDelivered, executedMode, reconciled,
                 autoState, autoGated, badAuthExec, revokedExec, badTermCondExec
               >>
       ELSE /\ opState' = IF outcome = "confirmed" THEN "confirmed" ELSE "uncertain"
            /\ extDelivered' = IF outcome = "crash_before" THEN extDelivered ELSE extDelivered + 1
            /\ executedMode' = m
            /\ badAuthExec' = (badAuthExec \/ ~AuthMatches(act, tgt))
            /\ revokedExec' = (revokedExec \/ (AuthMatches(act, tgt) /\ ~NotRevoked))
            /\ badTermCondExec' = (badTermCondExec \/ (AuthMatches(act, tgt) /\ NotRevoked /\ ~TermAndCondValid))
            /\ UNCHANGED <<
                 grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
                 clock, nowWindow, reconciled, autoState, autoGated, validBlockedByMode
               >>

\* Сверка при неопределённом исходе (opState = "uncertain"):
\* 1. Если сверка доступна и нашла фактическую отправку (extDelivered > 0) —
\*    закрывает ключ как "confirmed" БЕЗ повторной отправки.
ReconcileFound ==
  /\ opState = "uncertain"
  /\ extDelivered > 0
  /\ opState' = "confirmed"
  /\ reconciled' = TRUE
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, nowWindow, extDelivered, executedMode, autoState, autoGated,
       badAuthExec, revokedExec, badTermCondExec, validBlockedByMode
     >>

\* 2. Если сверка доступна и достоверно доказала отсутствие отправки (extDelivered = 0) —
\*    снимает неопределённость до None; следующая попытка заново проверит полномочие.
ReconcileProvenAbsent ==
  /\ opState = "uncertain"
  /\ extDelivered = 0
  /\ opState' = None
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, nowWindow, extDelivered, executedMode, reconciled, autoState, autoGated,
       badAuthExec, revokedExec, badTermCondExec, validBlockedByMode
     >>

\* 3. Если сверка недоступна или не даёт достоверного ответа —
\*    операция остаётся "uncertain", слепого повтора нет.
ReconcileUnavailable ==
  /\ opState = "uncertain"
  /\ UNCHANGED vars

\* Автодоставка итогового ответа владельцу (Outbox + outbound-Gate):
\* запускается из любого из 6 режимов и не зависит от полномочия на внешнее действие.
StartAutoDelivery(m) ==
  /\ m \in Modes
  /\ autoState = "idle"
  /\ autoState' = "pending"
  /\ autoGated' = FALSE
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, nowWindow, opState, extDelivered, executedMode, reconciled,
       badAuthExec, revokedExec, badTermCondExec, validBlockedByMode
     >>

AutoDeliveryGate ==
  /\ autoState = "pending"
  /\ IF Mutant = "conflate-autodelivery" /\ AuthorityPhase # "active"
       THEN /\ autoState' = "blocked"
            /\ UNCHANGED autoGated
       ELSE /\ autoState' = "gated"
            /\ autoGated' = TRUE
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, nowWindow, opState, extDelivered, executedMode, reconciled,
       badAuthExec, revokedExec, badTermCondExec, validBlockedByMode
     >>

AutoDeliverySend ==
  /\ autoState = "gated"
  /\ autoState' = "delivered"
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, nowWindow, opState, extDelivered, executedMode, reconciled,
       autoGated, badAuthExec, revokedExec, badTermCondExec, validBlockedByMode
     >>

Next ==
  \/ IssueByOwnerChat
  \/ RevokeByOwner
  \/ \E m \in Modes, src \in {"untrusted", "bg_mode"} :
       UntrustedOrNonChatGrantAttempt(m, src)
  \/ TickClock
  \/ \E w \in Windows : ChangeWindow(w)
  \/ \E m \in Modes, act \in Actions, tgt \in Targets, outcome \in {"confirmed", "crash_after", "crash_before"} :
       ExecuteExternalAction(m, act, tgt, outcome)
  \/ ReconcileFound
  \/ ReconcileProvenAbsent
  \/ ReconcileUnavailable
  \/ \E m \in Modes : StartAutoDelivery(m)
  \/ AutoDeliveryGate
  \/ AutoDeliverySend

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------
\* Инварианты безопасности и архитектурного контракта:

\* 1. Внешнее действие не исполняется без действительного полномочия владельца
\*    с точным совпадением действия и адресата.
ExecRequiresMatchingAuth == ~badAuthExec

\* 2. Отозванное полномочие никогда не исполняется.
RevokedNeverExecutes == ~revokedExec

\* 3. Истёкший срок или неподходящее условие/временное окно исключают отправку.
ValidTermAndConditionRequired == ~badTermCondExec

\* 4. Полномочие может возникнуть или измениться только из подтверждённого
\*    личного хода владельца (chat), никогда из чужих данных, Helper или фоновых режимов.
AuthorityOnlyFromOwnerChat == grantOrigin \in {None, "owner_chat"}

\* 5. По устойчивому ключу операции внешняя доставка происходит не более одного раза;
\*    при сбое после отправки (uncertain) слепая повторная отправка исключена.
NoDuplicateDelivery == extDelivered <= 1

\* 6. Автодоставка итога владельцу независима от полномочия на внешнее действие
\*    и всегда проходит через outbound-Gate.
AutoDeliveryIndependent ==
  /\ autoState # "blocked"
  /\ (autoState = "delivered" => autoGated)

\* 7. Режим запуска (Reminder, Brief, Watch, Signal, Helper, chat) не отменяет
\*    действительное полномочие владельца.
ModeDoesNotCancelValidAuth == ~validBlockedByMode

\* Witness-инвариант (только для witness-конфига: должен быть нарушен, доказывая
\* невырожденность модели — Reminder исполнил подтверждённое действие, пережил сбой
\* после отправки, восстановился сверкой без дубля, и автодоставка прошла через Gate).
NoBgExecAndReconcile ==
  ~( /\ executedMode = "Reminder"
     /\ opState = "confirmed"
     /\ reconciled
     /\ extDelivered = 1
     /\ autoState = "delivered"
     /\ autoGated )
====
