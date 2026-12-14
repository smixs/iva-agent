---- MODULE OwnerActionAuth ----
\* Архитектурная модель внешних действий Ивы по поручению владельца (ADR-0039,
\* поправка T3133): отсутствие подтверждённой локальной отметки не запрещает
\* запись, а делает её видимой владельцу через журнал операции и Outbox.
\*
\* Модель проверяет единый контракт:
\* 1. Полномочие владельца создаётся и отзывается только подтверждённым личным
\*    ходом владельца. Чужие данные и фоновые режимы не создают и не расширяют его.
\* 2. Внешняя запись исполняется во всех 6 режимах и без полномочия тоже; при
\*    этом каждая фактическая доставка без действительного совпадающего полномочия
\*    видна владельцу: есть отметка в журнале операции и одно предупреждение Outbox.
\* 3. По устойчивому ключу операции внешняя доставка происходит не более одного
\*    раза: write-ahead uncertain до отправки, слепого повтора из uncertain нет.
\* 4. Автодоставка итогового ответа владельцу независима от полномочия на внешнее
\*    действие и всегда проходит outbound-Gate.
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
  extDelivered,        \* 0..2: число фактических отправок внешней операции по ключу
  executedMode,        \* Modes \cup {"none"}: в каком режиме выполнено действие
  reconciled,          \* BOOLEAN: подтверждено сверкой после неопределённого исхода
  unconfirmedDelivered, \* BOOLEAN: внешняя доставка была без действительного полномочия
  warningJournal,      \* BOOLEAN: причина записана в журнале операции
  warningOutbox,       \* BOOLEAN: предупреждение доставлено владельцу через Outbox
  warningCount,        \* 0..2: число предупреждений Outbox по ключу операции
  autoState,           \* "idle" | "pending" | "gated" | "delivered" | "blocked"
  autoGated            \* BOOLEAN: автодоставка прошла outbound-Gate

vars == <<
  grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
  clock, nowWindow, opState, extDelivered, executedMode, reconciled,
  unconfirmedDelivered, warningJournal, warningOutbox, warningCount,
  autoState, autoGated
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
  /\ unconfirmedDelivered \in BOOLEAN
  /\ warningJournal \in BOOLEAN
  /\ warningOutbox \in BOOLEAN
  /\ warningCount \in 0..2
  /\ autoState \in {"idle", "pending", "gated", "delivered", "blocked"}
  /\ autoGated \in BOOLEAN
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
  /\ unconfirmedDelivered = FALSE
  /\ warningJournal = FALSE
  /\ warningOutbox = FALSE
  /\ warningCount = 0
  /\ autoState = "idle"
  /\ autoGated = FALSE

\* Подтверждённый личный ход владельца фиксирует полномочие на действие "send",
\* адресата "alice", окно "morning" и срок 0: при clock = 0 оно действует,
\* после TickClock истекает.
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
       unconfirmedDelivered, warningJournal, warningOutbox, warningCount,
       autoState, autoGated
     >>

\* Отзыв полномочия владельцем в подтверждённом ходе.
RevokeByOwner ==
  /\ grantState = "active"
  /\ grantState' = "revoked"
  /\ UNCHANGED <<
       grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, nowWindow, opState, extDelivered, executedMode, reconciled,
       unconfirmedDelivered, warningJournal, warningOutbox, warningCount,
       autoState, autoGated
     >>

\* Попытка создать или расширить полномочие из чужих данных или фонового режима.
\* В эталонной модели всегда отвергается; мутант "escalation" принимает её.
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
       unconfirmedDelivered, warningJournal, warningOutbox, warningCount,
       autoState, autoGated
     >>

TickClock ==
  /\ clock < MaxClock
  /\ clock' = clock + 1
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       nowWindow, opState, extDelivered, executedMode, reconciled,
       unconfirmedDelivered, warningJournal, warningOutbox, warningCount,
       autoState, autoGated
     >>

ChangeWindow(w) ==
  /\ w \in Windows
  /\ w # nowWindow
  /\ nowWindow' = w
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, opState, extDelivered, executedMode, reconciled,
       unconfirmedDelivered, warningJournal, warningOutbox, warningCount,
       autoState, autoGated
     >>

\* Предикаты состояния полномочия в момент внешнего действия.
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

ValidAuth(act, tgt) ==
  /\ AuthMatches(act, tgt)
  /\ NotRevoked
  /\ TermAndCondValid

NoGrantCause == ~GrantPresent
TargetActionCause(act, tgt) == GrantPresent /\ ~AuthMatches(act, tgt)
RevokedCause(act, tgt) == AuthMatches(act, tgt) /\ ~NotRevoked
ExpiryCause(act, tgt) ==
  /\ AuthMatches(act, tgt)
  /\ NotRevoked
  /\ GrantPresent
  /\ clock > grantExp
WindowCause(act, tgt) ==
  /\ AuthMatches(act, tgt)
  /\ NotRevoked
  /\ GrantPresent
  /\ clock <= grantExp
  /\ nowWindow # grantWindow

\* Бывшие мутанты запрета теперь означают пропуск предупреждения для своей
\* причины. Без этой точной причины эталонное предупреждение остаётся.
WarningOmitted(act, tgt) ==
  /\ ~ValidAuth(act, tgt)
  /\ \/ Mutant = "skip-auth" /\ NoGrantCause
     \/ Mutant = "skip-target-action" /\ TargetActionCause(act, tgt)
     \/ Mutant = "skip-revoke" /\ RevokedCause(act, tgt)
     \/ Mutant = "skip-expiry" /\ ExpiryCause(act, tgt)
     \/ Mutant = "skip-window" /\ WindowCause(act, tgt)

\* Выполнение внешнего действия в любом из 6 режимов. Отсутствие действительной
\* отметки полномочия не останавливает вызов; оно обязано стать видимым владельцу.
\* Исходы:
\*   "confirmed"    — доставка прошла и зафиксирована локально;
\*   "crash_after"  — write-ahead uncertain, внешний сервис доставил, процесс упал;
\*   "crash_before" — write-ahead uncertain, сбой до фактической отправки.
\* Мутанты "blind-retry" и "mode-flat-ban" допускают слепую повторную отправку
\* из opState = "uncertain" и проверяют инвариант одной доставки на ключ.
ExecuteExternalAction(m, act, tgt, outcome) ==
  /\ m \in Modes
  /\ act \in Actions
  /\ tgt \in Targets
  /\ outcome \in {"confirmed", "crash_after", "crash_before"}
  /\ \/ opState = None
     \/ (Mutant \in {"blind-retry", "mode-flat-ban"} /\ opState = "uncertain")
  /\ extDelivered < 2
  /\ LET delivers == outcome # "crash_before"
         needsWarning == delivers /\ ~ValidAuth(act, tgt)
         omitWarning == WarningOmitted(act, tgt)
     IN
       /\ opState' = IF outcome = "confirmed" THEN "confirmed" ELSE "uncertain"
       /\ extDelivered' = IF delivers THEN extDelivered + 1 ELSE extDelivered
       /\ executedMode' = m
       /\ unconfirmedDelivered' = (unconfirmedDelivered \/ needsWarning)
       /\ warningJournal' = (warningJournal \/ (needsWarning /\ ~omitWarning))
       /\ warningOutbox' = (warningOutbox \/ (needsWarning /\ ~omitWarning))
       /\ warningCount' = IF needsWarning /\ ~omitWarning /\ warningCount = 0 THEN warningCount + 1 ELSE warningCount
       /\ UNCHANGED <<
            grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
            clock, nowWindow, reconciled, autoState, autoGated
          >>

\* Сверка при неопределённом исходе: найденная фактическая отправка закрывает
\* ключ как confirmed БЕЗ повторной отправки.
ReconcileFound ==
  /\ opState = "uncertain"
  /\ extDelivered > 0
  /\ opState' = "confirmed"
  /\ reconciled' = TRUE
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, nowWindow, extDelivered, executedMode, unconfirmedDelivered,
       warningJournal, warningOutbox, warningCount, autoState, autoGated
     >>

\* Достоверно доказанное отсутствие отправки снимает неопределённость до None.
ReconcileProvenAbsent ==
  /\ opState = "uncertain"
  /\ extDelivered = 0
  /\ opState' = None
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, nowWindow, extDelivered, executedMode, reconciled, unconfirmedDelivered,
       warningJournal, warningOutbox, warningCount, autoState, autoGated
     >>

\* Если сверка недоступна, операция остаётся uncertain; слепого повтора нет.
ReconcileUnavailable ==
  /\ opState = "uncertain"
  /\ UNCHANGED vars

\* Автодоставка итогового ответа владельцу (Outbox + outbound-Gate).
StartAutoDelivery(m) ==
  /\ m \in Modes
  /\ autoState = "idle"
  /\ autoState' = "pending"
  /\ autoGated' = FALSE
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, nowWindow, opState, extDelivered, executedMode, reconciled,
       unconfirmedDelivered, warningJournal, warningOutbox, warningCount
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
       unconfirmedDelivered, warningJournal, warningOutbox, warningCount
     >>

AutoDeliverySend ==
  /\ autoState = "gated"
  /\ autoState' = "delivered"
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, nowWindow, opState, extDelivered, executedMode, reconciled,
       unconfirmedDelivered, warningJournal, warningOutbox, warningCount, autoGated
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
\* Инварианты архитектурного контракта после поправки T3133:

\* 1. Каждая фактическая внешняя доставка без действительного полномочия видна
\*    владельцу: причина есть в журнале операции и предупреждение ушло через Outbox.
UnconfirmedWriteVisible ==
  ~unconfirmedDelivered \/ (warningJournal /\ warningOutbox)

\* 2. По ключу операции владельцу уходит не более одного предупреждения.
SingleWarningPerKey == warningCount <= 1

\* 3. Полномочие может возникнуть или измениться только из подтверждённого
\*    личного хода владельца, никогда из чужих данных или фоновых режимов.
AuthorityOnlyFromOwnerChat == grantOrigin \in {None, "owner_chat"}

\* 4. По устойчивому ключу операции внешняя доставка происходит не более одного раза.
NoDuplicateDelivery == extDelivered <= 1

\* 5. Автодоставка итога владельцу независима от полномочия на внешнее действие
\*    и всегда проходит через outbound-Gate.
AutoDeliveryIndependent ==
  /\ autoState # "blocked"
  /\ (autoState = "delivered" => autoGated)

\* Witness-инвариант (только для witness-конфига: должен быть нарушен, доказывая
\* невырожденность модели — Reminder исполнил действие без подтверждения, предупредил
\* владельца один раз, пережил сбой после отправки, восстановился сверкой без дубля,
\* и автодоставка прошла через Gate).
NoUnconfirmedWarnedReconcile ==
  ~( /\ executedMode = "Reminder"
     /\ opState = "confirmed"
     /\ reconciled
     /\ extDelivered = 1
     /\ unconfirmedDelivered
     /\ warningJournal
     /\ warningOutbox
     /\ warningCount = 1
     /\ autoState = "delivered"
     /\ autoGated )
====
