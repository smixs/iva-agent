---- MODULE OwnerActionAuth ----
\* Архитектурная модель внешних действий Ивы по поручению владельца (ADR-0039,
\* поправки T3133 и W1882/W1883): отсутствие подтверждённой локальной отметки не
\* запрещает запись, а делает её видимой через журнал операции и результат того же
\* вызова модели. Владельцу код отдельной строки не пишет: это решает модель.
\*
\* Модель проверяет единый контракт:
\* 1. Полномочие владельца создаётся и отзывается только подтверждённым личным
\*    ходом владельца. Чужие данные и фоновые режимы не создают и не расширяют его.
\* 2. Внешняя запись исполняется во всех 6 режимах и без полномочия тоже; при
\*    этом каждая фактическая доставка без действительного совпадающего полномочия
\*    видна: есть отметка в журнале операции и предупреждение в результате вызова
\*    модели; отдельной строки владельцу через Outbox нет.
\* 3. По устойчивому ключу операции внешняя доставка происходит не более одного
\*    раза: write-ahead uncertain до отправки, слепого повтора из uncertain нет.
\* 4. Автодоставка итогового ответа владельцу независима от полномочия на внешнее
\*    действие и всегда проходит outbound-Gate.
EXTENDS Naturals, FiniteSets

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
  "mode-flat-ban",
  "chat-swallows-helper",
  "same-helper-duplicate",
  "date-sticky",
  "overnight-sticky",
  "grant-window",
  "different-night",
  "warn-owner",
  "journal-only"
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
  warningToModel,      \* BOOLEAN: предупреждение вернулось модели результатом вызова
  ownerWarned,         \* BOOLEAN: код написал владельцу отдельную строку о записи
  warningCount,        \* 0..2: число записей предупреждения в журнале по ключу операции
  autoState,           \* "idle" | "pending" | "gated" | "delivered" | "blocked"
  autoGated            \* BOOLEAN: автодоставка прошла outbound-Gate

vars == <<
  grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
  clock, nowWindow, opState, extDelivered, executedMode, reconciled,
  unconfirmedDelivered, warningJournal, warningToModel, ownerWarned, warningCount,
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
  /\ warningToModel \in BOOLEAN
  /\ ownerWarned \in BOOLEAN
  /\ warningCount \in 0..2
  /\ autoState \in {"idle", "pending", "gated", "delivered", "blocked"}
  /\ autoGated \in BOOLEAN
  /\ AuthorityPhase \in {None, "active", "revoked", "expired"}

AuthInit ==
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
  /\ warningToModel = FALSE
  /\ ownerWarned = FALSE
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
       unconfirmedDelivered, warningJournal, warningToModel, ownerWarned, warningCount,
       autoState, autoGated
     >>

\* Отзыв полномочия владельцем в подтверждённом ходе.
RevokeByOwner ==
  /\ grantState = "active"
  /\ grantState' = "revoked"
  /\ UNCHANGED <<
       grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, nowWindow, opState, extDelivered, executedMode, reconciled,
       unconfirmedDelivered, warningJournal, warningToModel, ownerWarned, warningCount,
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
       unconfirmedDelivered, warningJournal, warningToModel, ownerWarned, warningCount,
       autoState, autoGated
     >>

TickClock ==
  /\ clock < MaxClock
  /\ clock' = clock + 1
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       nowWindow, opState, extDelivered, executedMode, reconciled,
       unconfirmedDelivered, warningJournal, warningToModel, ownerWarned, warningCount,
       autoState, autoGated
     >>

ChangeWindow(w) ==
  /\ w \in Windows
  /\ w # nowWindow
  /\ nowWindow' = w
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, opState, extDelivered, executedMode, reconciled,
       unconfirmedDelivered, warningJournal, warningToModel, ownerWarned, warningCount,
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
\* отметки полномочия не останавливает вызов; оно обязано стать видимым модели.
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
       /\ warningToModel' = (warningToModel \/ (needsWarning /\ ~omitWarning /\ Mutant # "journal-only"))
       /\ ownerWarned' = (ownerWarned \/ (needsWarning /\ Mutant = "warn-owner"))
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
       warningJournal, warningToModel, ownerWarned, warningCount, autoState, autoGated
     >>

\* Достоверно доказанное отсутствие отправки снимает неопределённость до None.
ReconcileProvenAbsent ==
  /\ opState = "uncertain"
  /\ extDelivered = 0
  /\ opState' = None
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, nowWindow, extDelivered, executedMode, reconciled, unconfirmedDelivered,
       warningJournal, warningToModel, ownerWarned, warningCount, autoState, autoGated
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
       unconfirmedDelivered, warningJournal, warningToModel, ownerWarned, warningCount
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
       unconfirmedDelivered, warningJournal, warningToModel, ownerWarned, warningCount
     >>

AutoDeliverySend ==
  /\ autoState = "gated"
  /\ autoState' = "delivered"
  /\ UNCHANGED <<
       grantState, grantOrigin, grantAction, grantTarget, grantWindow, grantExp,
       clock, nowWindow, opState, extDelivered, executedMode, reconciled,
       unconfirmedDelivered, warningJournal, warningToModel, ownerWarned, warningCount, autoGated
     >>

AuthNext ==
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


----------------------------------------------------------------------------
\* Инварианты архитектурного контракта после поправки T3133:

\* 1. Каждая фактическая внешняя доставка без действительного полномочия видна:
\*    причина есть в журнале операции и предупреждение вернулось модели результатом
\*    того же вызова (W1882/W1883).
UnconfirmedWriteVisible ==
  ~unconfirmedDelivered \/ (warningJournal /\ warningToModel)

\* 2. По ключу операции в журнале не более одной записи предупреждения.
SingleWarningPerKey == warningCount <= 1

\* 2a. О записи без полномочия код владельцу отдельно не пишет: предупреждение
\*     получает модель, а сказать ли владельцу, решает она (W1882/W1883).
NoOwnerWarningMessage == ~ownerWarned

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
\* невырожденность модели — Reminder исполнил действие без подтверждения, вернул
\* предупреждение модели, не написав владельцу, пережил сбой после отправки, восстановился сверкой без дубля,
\* и автодоставка прошла через Gate).
NoUnconfirmedWarnedReconcile ==
  ~( /\ executedMode = "Reminder"
     /\ opState = "confirmed"
     /\ reconciled
     /\ extDelivered = 1
     /\ unconfirmedDelivered
     /\ warningJournal
     /\ warningToModel
     /\ ~ownerWarned
     /\ warningCount = 1
     /\ autoState = "delivered"
     /\ autoGated )

\* Переход с журнала 0.5.17. Old.createdHour берётся из createdAt в зоне полномочия.
NoDay == "no-day"
NoWindow == "no-window"
NoId == "no-id"

Old(kind, day, startHour, endHour, window, id) ==
  [kind |-> kind, day |-> day, createdHour |-> startHour, startHour |-> startHour, endHour |-> endHour, window |-> window, id |-> id]

Turn(kind, day, hour, window, id) ==
  [kind |-> kind, day |-> day, hour |-> hour, minute |-> 0, window |-> window, id |-> id]

Night(startHour, endHour, createdHour) ==
  [Old("hours", "d14", startHour, endHour, NoWindow, NoId) EXCEPT !.createdHour = createdHour]

Scenario(old, turn, same) ==
  [old |-> old, turn |-> turn, same |-> same]

Scenarios == {
  \* Интервальный календарный слот узнаётся в свой час.
  Scenario(Old("hours", "d14", 8, 11, NoWindow, NoId), Turn("chat", "d14", 9, "morning", NoId), TRUE),
  Scenario(Old("hours", "d14", 13, 17, NoWindow, NoId), Turn("chat", "d14", 14, "day", NoId), TRUE),
  \* Тот же текст вне интервала — другая операция.
  Scenario(Old("hours", "d14", 8, 11, NoWindow, NoId), Turn("chat", "d14", 14, "day", NoId), FALSE),
  \* Новый местный день начинает новую операцию даже внутри ночного интервала.
  Scenario(Old("hours", "d14", 23, 5, NoWindow, NoId), Turn("chat", "d15", 1, "night", NoId), FALSE),
  Scenario(Old("hours", "d14", 23, 5, NoWindow, NoId), Turn("chat", "d15", 23, "evening", NoId), FALSE),
  \* Голая дата действует только до конца своей локальной даты.
  Scenario(Old("date", "d14", 0, 0, NoWindow, NoId), Turn("chat", "d14", 15, "day", NoId), TRUE),
  Scenario(Old("date", "d14", 0, 0, NoWindow, NoId), Turn("chat", "d15", 9, "morning", NoId), FALSE),
  Scenario(Old("date", "d14", 0, 0, NoWindow, NoId), Turn("chat", "d20", 9, "morning", NoId), FALSE),
  \* Слот окна чата узнаёт только то же окно того же дня.
  Scenario(Old("window", "d14", 0, 0, "morning", NoId), Turn("chat", "d14", 9, "morning", NoId), TRUE),
  Scenario(Old("window", "d14", 0, 0, "morning", NoId), Turn("chat", "d14", 15, "day", NoId), FALSE),
  \* Запись чата не поглощает отдельное поручение helper/reminder даже с тем же текстом.
  Scenario(Old("window", "d14", 0, 0, "morning", NoId), Turn("helper", "d14", 9, "morning", "h1"), FALSE),
  Scenario(Old("window", "d14", 0, 0, "morning", NoId), Turn("reminder", "d14", 9, "morning", "r1"), FALSE),
  \* Отдельные ходы совпадают только по своему виду и id.
  Scenario(Old("helper", NoDay, 0, 0, NoWindow, "h1"), Turn("helper", "d14", 9, "morning", "h1"), TRUE),
  Scenario(Old("helper", NoDay, 0, 0, NoWindow, "h1"), Turn("helper", "d14", 9, "morning", "h2"), FALSE),
  Scenario(Old("helper", NoDay, 0, 0, NoWindow, "h1"), Turn("chat", "d14", 9, "morning", NoId), FALSE),
  Scenario(Old("reminder", NoDay, 0, 0, NoWindow, "r1"), Turn("reminder", "d14", 9, "morning", "r1"), TRUE),
  Scenario(Old("fire", NoDay, 0, 0, NoWindow, "f1"), Turn("fire", "d14", 9, "morning", "f1"), TRUE),
  \* Фактическое окно хода и границы местной даты (D6364).
  Scenario(Old("window", "d14", 0, 0, "morning", NoId), [Turn("chat", "d14", 9, "morning", NoId) EXCEPT !.minute = 30], TRUE),
  Scenario(Old("window", "d14", 0, 0, "morning", NoId), [Turn("chat", "d14", 11, "morning", NoId) EXCEPT !.minute = 59], TRUE),
  Scenario(Old("window", "d14", 0, 0, "morning", NoId), Turn("chat", "d14", 12, "day", NoId), FALSE),
  Scenario(Old("window", "d14", 0, 0, "morning", NoId), Turn("chat", "d14", 19, "evening", NoId), FALSE),
  Scenario(Old("window", "d14", 0, 0, "morning", NoId), Turn("chat", "d14", 20, "evening", NoId), FALSE),
  Scenario(Night(22, 3, 1), [Turn("chat", "d14", 1, "night", NoId) EXCEPT !.minute = 30], TRUE),
  Scenario(Night(22, 3, 1), Turn("chat", "d14", 23, "evening", NoId), FALSE),
  Scenario(Night(22, 3, 1), Turn("chat", "d15", 1, "night", NoId), FALSE),
  Scenario(Night(23, 5, 23), [Turn("chat", "d14", 23, "evening", NoId) EXCEPT !.minute = 59], TRUE),
  Scenario(Night(23, 5, 23), Turn("chat", "d15", 0, "night", NoId), FALSE),
  Scenario(Night(22, 3, 1), Turn("chat", "d14", 3, "night", NoId), FALSE),
  Scenario(Old("window", "d14", 0, 0, "morning", NoId), Turn("chat", "d15", 9, "morning", NoId), FALSE),
  Scenario(Old("hours", "d14", 8, 11, NoWindow, NoId), Turn("chat", "d15", 9, "morning", NoId), FALSE)
}

HourInInterval(hour, startHour, endHour) ==
  IF startHour < endHour
    THEN hour >= startHour /\ hour < endHour
    ELSE hour >= startHour \/ hour < endHour

BaseMatches(old, turn) ==
  IF turn.kind # "chat"
    THEN old.kind = turn.kind /\ old.id = turn.id
    ELSE IF old.kind \in {"helper", "reminder", "fire"}
      THEN FALSE
      ELSE IF old.kind = "date"
        THEN old.day = turn.day
        ELSE IF old.kind = "window"
          THEN old.day = turn.day /\ old.window = turn.window
          ELSE IF old.kind = "hours"
            THEN
              /\ HourInInterval(turn.hour, old.startHour, old.endHour)
              /\ old.day = turn.day
              /\ (old.startHour > old.endHour =>
                    (old.createdHour < old.endHour) = (turn.hour < old.endHour))
            ELSE FALSE

Matches(old, turn) ==
  IF Mutant = "grant-window" /\ old.kind = "window" /\ turn.kind = "chat" /\ old.day = turn.day
    THEN TRUE
  ELSE IF Mutant = "different-night" /\ old.kind = "hours" /\ turn.kind = "chat"
          /\ old.startHour > old.endHour /\ old.day = turn.day
          /\ HourInInterval(turn.hour, old.startHour, old.endHour)
    THEN TRUE
  ELSE IF Mutant = "chat-swallows-helper" /\ turn.kind # "chat" /\ old.kind \in {"date", "window", "hours"}
    THEN TRUE
    ELSE IF Mutant = "same-helper-duplicate" /\ old.kind = "helper" /\ turn.kind = "helper" /\ old.id = turn.id
      THEN FALSE
      ELSE IF Mutant = "date-sticky" /\ old.kind = "date" /\ turn.kind = "chat"
        THEN TRUE
        ELSE IF Mutant = "overnight-sticky" /\ old.kind = "hours" /\ turn.kind = "chat" /\ turn.day # old.day /\ HourInInterval(turn.hour, old.startHour, old.endHour)
          THEN TRUE
          ELSE BaseMatches(old, turn)

VARIABLES scenario, entries, done

journalVars == <<scenario, entries, done>>

JournalTypeOK ==
  /\ scenario \in Scenarios
  /\ entries \in SUBSET {"old", "new"}
  /\ "old" \in entries
  /\ done \in BOOLEAN

JournalInit ==
  \E s \in Scenarios:
    /\ scenario = s
    /\ entries = {"old"}
    /\ done = FALSE

Migrate ==
  /\ done = FALSE
  /\ done' = TRUE
  /\ IF Matches(scenario.old, scenario.turn)
       THEN entries' = entries
       ELSE entries' = entries \cup {"new"}
  /\ UNCHANGED scenario

\* Две начальные ситуации в одной модели. Переход со старого журнала
\* проверяем отдельно от перебора всех состояний текущей операции.
Init ==
  /\ AuthInit
  /\ \/ /\ scenario = [same |-> FALSE]
        /\ entries = {}
        /\ done = FALSE
     \/ JournalInit

Next ==
  IF entries = {}
    THEN AuthNext /\ UNCHANGED journalVars
    ELSE Migrate /\ UNCHANGED vars

Spec == Init /\ [][Next]_<<vars, journalVars>>
JournalSpec == (AuthInit /\ JournalInit) /\ [][Next]_<<vars, journalVars>>
JournalWellFormed == IF entries = {} THEN ~done ELSE JournalTypeOK

\* Одна операция после перехода не порождает вторую запись.
NoDuplicateEntry ==
  scenario.same => Cardinality(entries) <= 1

\* Операция другого дня, окна, вида или id не может быть поглощена старой записью.
DifferentOperationWritten ==
  done => (~scenario.same => Cardinality(entries) = 2)

====
