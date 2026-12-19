---- MODULE NoErrorToUser ----
\* Закон Ивы (владелец, 19.12.2026, W1896/W1897): ни одна ошибка не доходит до
\* пользователя — её получает и решает агент. Ошибка в идущем ходе возвращается
\* модели результатом вызова; ошибка без живого хода (упавший ход чата, фоновый
\* ход напоминания, Brief/Insight, расписание, Alert системы) кладётся строкой
\* пробуждения (agent/lib/agent-wake.ts), и Bridge будит агента новым ходом.
\* Пользователь получает только ответ модели.
\*
\* Пробуждение может не состояться: агент недоступен — повтор с отступом до
\* MaxAttempts и запись в Trace; ключ исчерпал Budget (ход пробуждения падает
\* снова и снова) — запись в Trace, Insight разберёт повтор. Ни в одном из этих
\* путей система не пишет пользователю сама.
\*
\* Mode="fixed" — код после правки. Мутанты — код до правки и поломки защиты:
\*   "fireFallback"   — scripts/reminders/fire.ts шлёт «Напоминание …: итог не получен»;
\*   "turnFailedText" — канал шлёт объяснение turn.failed пользователю;
\*   "noBudget"       — пробуждения без лимита на ключ (петля упавших ходов);
\*   "dropOnDown"     — недоступный агент: строка пробуждения выброшена без Trace.
EXTENDS Naturals, FiniteSets

CONSTANTS Mode, MaxErrors, Budget, MaxAttempts
ASSUME Mode \in {"fixed", "fireFallback", "turnFailedText", "noBudget", "dropOnDown"}
ASSUME MaxErrors \in Nat /\ Budget \in Nat /\ MaxAttempts \in Nat

\* Ключи строк пробуждения: упавший ход в чате (в том числе ход пробуждения),
\* фоновый ход напоминания, ошибка системы (расписание, Alert, Brief/Insight).
Keys == {"turn", "reminder", "system"}

VARIABLES
  raised,    \* сколько ошибок случилось
  live,      \* живой ход: "none", "chat" (сообщение владельца), "wake" (пробуждение)
  toModel,   \* ошибки, вернувшиеся модели результатом вызова в живом ходе
  rows,      \* строки пробуждения, ждущие Bridge, по ключу
  woken,     \* состоявшиеся пробуждения по ключу
  attempts,  \* неудачные попытки разбудить по головной строке ключа
  traced,    \* ошибки, оставшиеся только в Trace (исчерпан повтор или лимит)
  toUser,    \* ошибки, которые система сама написала пользователю (мутанты)
  userGot,   \* происхождение того, что видел пользователь: "model" / "system"
  agentUp    \* агент (eve и модель) принимает ход

vars == <<raised, live, toModel, rows, woken, attempts, traced, toUser, userGot, agentUp>>

SumOver(f) ==
  LET S[k \in SUBSET Keys] ==
        IF k = {} THEN 0
        ELSE LET x == CHOOSE y \in k : TRUE IN f[x] + S[k \ {x}]
  IN S[Keys]

TypeOK ==
  /\ raised \in 0..MaxErrors
  /\ live \in {"none", "chat", "wake"}
  /\ toModel \in 0..MaxErrors
  /\ rows \in [Keys -> 0..MaxErrors]
  /\ woken \in [Keys -> 0..MaxErrors]
  /\ attempts \in [Keys -> 0..MaxAttempts]
  /\ traced \in 0..MaxErrors
  /\ toUser \in 0..MaxErrors
  /\ userGot \subseteq {"model", "system"}
  /\ agentUp \in BOOLEAN

Init ==
  /\ raised = 0
  /\ live = "none"
  /\ toModel = 0
  /\ rows = [k \in Keys |-> 0]
  /\ woken = [k \in Keys |-> 0]
  /\ attempts = [k \in Keys |-> 0]
  /\ traced = 0
  /\ toUser = 0
  /\ userGot = {}
  /\ agentUp = TRUE

CanRaise == raised < MaxErrors

\* Ошибка системы без хода: одна точка кладёт строку пробуждения.
Wake(k) == rows' = [rows EXCEPT ![k] = @ + 1]

\* Владелец пишет — начинается ход чата.
StartChat ==
  /\ live = "none"
  /\ agentUp
  /\ live' = "chat"
  /\ UNCHANGED <<raised, toModel, rows, woken, attempts, traced, toUser, userGot, agentUp>>

\* Ошибка инструмента в живом ходе — результат вызова; ход не падает.
ToolError ==
  /\ live # "none"
  /\ CanRaise
  /\ raised' = raised + 1
  /\ toModel' = toModel + 1
  /\ UNCHANGED <<live, rows, woken, attempts, traced, toUser, userGot, agentUp>>

\* Ход кончился ответом модели — единственное, что видит пользователь.
Answer ==
  /\ live # "none"
  /\ live' = "none"
  /\ userGot' = userGot \cup {"model"}
  /\ UNCHANGED <<raised, toModel, rows, woken, attempts, traced, toUser, agentUp>>

\* Живой ход оборвался (turn.failed, обрыв, прерванный рестартом ход).
TurnFails ==
  /\ live # "none"
  /\ CanRaise
  /\ live' = "none"
  /\ raised' = raised + 1
  /\ IF Mode = "turnFailedText"
       THEN /\ toUser' = toUser + 1
            /\ userGot' = userGot \cup {"system"}
            /\ UNCHANGED rows
       ELSE /\ Wake("turn")
            /\ UNCHANGED <<toUser, userGot>>
  /\ UNCHANGED <<toModel, woken, attempts, traced, agentUp>>

\* Фоновый ход напоминания (или Brief/Insight) упал; живого хода в чате нет.
BackgroundFails ==
  /\ CanRaise
  /\ raised' = raised + 1
  /\ IF Mode = "fireFallback"
       THEN /\ toUser' = toUser + 1
            /\ userGot' = userGot \cup {"system"}
            /\ UNCHANGED rows
       ELSE /\ Wake("reminder")
            /\ UNCHANGED <<toUser, userGot>>
  /\ UNCHANGED <<live, toModel, woken, attempts, traced, agentUp>>

\* Ошибка системы: расписание, ночь, Brain, обновление, плагин.
SystemError ==
  /\ CanRaise
  /\ raised' = raised + 1
  /\ Wake("system")
  /\ UNCHANGED <<live, toModel, woken, attempts, traced, toUser, userGot, agentUp>>

WithinBudget(k) == Mode = "noBudget" \/ woken[k] < Budget

\* Bridge будит агента: системное сообщение в чат владельца, ход модели.
AdmitWake(k) ==
  /\ rows[k] > 0
  /\ live = "none"
  /\ agentUp
  /\ WithinBudget(k)
  /\ woken[k] < MaxErrors
  /\ rows' = [rows EXCEPT ![k] = @ - 1]
  /\ woken' = [woken EXCEPT ![k] = @ + 1]
  /\ attempts' = [attempts EXCEPT ![k] = 0]
  /\ live' = "wake"
  /\ UNCHANGED <<raised, toModel, traced, toUser, userGot, agentUp>>

\* Агент недоступен: попытка не удалась, повтор с отступом, событие в Trace.
AdmitFails(k) ==
  /\ rows[k] > 0
  /\ ~agentUp
  /\ attempts[k] < MaxAttempts
  /\ attempts' = [attempts EXCEPT ![k] = @ + 1]
  /\ UNCHANGED <<raised, live, toModel, rows, woken, traced, toUser, userGot, agentUp>>

\* Повторы исчерпаны: строка уходит в Trace (Insight, сторож), пользователю — ничего.
Exhaust(k) ==
  /\ rows[k] > 0
  /\ attempts[k] = MaxAttempts
  /\ rows' = [rows EXCEPT ![k] = @ - 1]
  /\ attempts' = [attempts EXCEPT ![k] = 0]
  /\ traced' = IF Mode = "dropOnDown" THEN traced ELSE traced + 1
  /\ UNCHANGED <<raised, live, toModel, woken, toUser, userGot, agentUp>>

\* Ключ исчерпал лимит пробуждений: петля упавших ходов останавливается в Trace.
Suppress(k) ==
  /\ rows[k] > 0
  /\ ~WithinBudget(k)
  /\ rows' = [rows EXCEPT ![k] = @ - 1]
  /\ traced' = traced + 1
  /\ UNCHANGED <<raised, live, toModel, woken, attempts, toUser, userGot, agentUp>>

AgentFlip ==
  /\ agentUp' = ~agentUp
  /\ UNCHANGED <<raised, live, toModel, rows, woken, attempts, traced, toUser, userGot>>

Next ==
  \/ StartChat \/ ToolError \/ Answer \/ TurnFails \/ BackgroundFails \/ SystemError
  \/ \E k \in Keys : AdmitWake(k) \/ AdmitFails(k) \/ Exhaust(k) \/ Suppress(k)
  \/ AgentFlip

Spec == Init /\ [][Next]_vars

\* Главный инвариант: всё, что видит пользователь, написала модель.
NoErrorToUser == userGot \subseteq {"model"}

\* Ни одна ошибка не теряется молча: она у модели, ждёт пробуждения, разбудила агента
\* или лежит в Trace (а у мутантов — ушла пользователю).
NoSilentLoss == raised = toModel + SumOver(rows) + SumOver(woken) + traced + toUser

\* Петля «упал ход пробуждения — разбуди снова» ограничена лимитом на ключ.
WakesBounded == \A k \in Keys : woken[k] <= Budget
====
