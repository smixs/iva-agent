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
\* снова и снова) — запись в Trace (iva diagnose). Ни в одном из этих
\* путей система не пишет пользователю сама.
\*
\* Mode="fixed" — код после правки. Мутанты — код до правки и поломки защиты:
\*   "fireFallback"   — scripts/reminders/fire.ts шлёт «Напоминание …: итог не получен»;
\*   "turnFailedText" — канал шлёт объяснение turn.failed пользователю;
\*   "noBudget"       — пробуждения без лимита на ключ (петля упавших ходов);
\*   "dropOnDown"     — недоступный агент: строка пробуждения выброшена без Trace;
\*   "briefFixButton" — Brief/Watch получают открытые сбои и пишут их пользователю с кнопкой
\*                      «Починить» (0.5.21, бриф 19.12.2026 08:00, W1899);
\*   "downErrorText"  — Ива сама не может работать (вход в модель, лимит, мост не доставляет в
\*                      eve), и пользователь получает текст ошибки вместо просьбы о действии
\*                      (0.5.22: «Вход Ивы в Claude истёк…», «Мост Iva не может доставить в eve:
\*                      HTTP …», W1900);
\*   "screenErrorText" — упавшее действие экрана по нажатию владельца показывает текст сбоя
\*                      («Не удалось сохранить .env: …», 0.5.22, W1897);
\*   "blockInEveryTurn" — блок «Незакрытые провалы» стоит в каждом ходе, и ответ чата или
\*                      планового хода называет сбой (0.5.23, W1897);
\*   "noHandedMark"   — отметки «сбой передан агенту» нет: Brief будит агента второй раз по
\*                      сбою, который пробуждение по событию уже отдало (0.5.23, W1897).
\*
\* Дополнение W1899 (19.12.2026): сбой, оставшийся открытым (строка напоминания с ошибкой,
\* провал расписания, упавший таймер), видят плановые ходы Brief и Watch. Их текст пишет модель,
\* но сбой в нём — та же ошибка пользователю. После правки Brief и Watch отдают открытые сбои
\* агенту пробуждением (handUnfixed / handToAgent в scripts/proactive/tick.ts) и доставляют
\* пользователю только обзор без сбоев; агент чинит сбой своим ходом.
\*
\* Дополнение W1900 (19.12.2026): когда Ива сама не может работать, пользователь получает
\* только просьбу о действии или обещание без текста ошибки («нужно снова войти в Claude»,
\* «вернусь, когда восстановится лимит») — "ask"; ошибка ждёт агента строкой пробуждения.
\* Экран по нажатию владельца (меню, мастер, /stop, /compact, /new, /update) при сбое отдаёт
\* причину агенту и показывает итог без текста сбоя — "screen" (W1897).
\*
\* Дополнение 0.5.24 (W1897): открытые сбои видит только ход пробуждения (live = "wake");
\* ответы чата и плановых ходов уходят пользователю и сбоев не видят. Пробуждение по событию
\* ставит сбою отметку «передан агенту» (fresh); Brief отдаёт агенту только сбои без свежей
\* отметки, отметка устаревает через срок повтора (MarkExpires, 20 ч в коде).
EXTENDS Naturals, FiniteSets

CONSTANTS Mode, MaxErrors, Budget, MaxAttempts
ASSUME Mode \in {"fixed", "fireFallback", "turnFailedText", "noBudget", "dropOnDown",
                 "briefFixButton", "downErrorText", "screenErrorText", "blockInEveryTurn",
                 "noHandedMark"}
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
  userGot,   \* что видел пользователь: "model" (ответ модели), "system" (текст системы),
             \* "failure" (ответ планового хода, который называет сбой и просит «Починить»),
             \* "ask" (просьба о действии или обещание без текста ошибки, W1900),
             \* "screen" (экран по нажатию без текста сбоя)
  agentUp,   \* агент (eve и модель) принимает ход
  open,      \* открытые сбои, которые видят Brief и Watch (не починены)
  handed,    \* сколько раз Brief/Watch отдали открытые сбои агенту пробуждением
  fresh,     \* открытые сбои со свежей отметкой «передан агенту»
  double     \* сколько раз Brief разбудил агента по сбою со свежей отметкой

vars == <<raised, live, toModel, rows, woken, attempts, traced, toUser, userGot, agentUp,
          open, handed, fresh, double>>

SumOver(f) ==
  LET S[k \in SUBSET Keys] ==
        IF k = {} THEN 0
        ELSE LET x == CHOOSE y \in k : TRUE IN f[x] + S[k \ {x}]
  IN S[Keys]

TypeOK ==
  /\ raised \in 0..MaxErrors
  /\ live \in {"none", "chat", "wake"}
  /\ toModel \in 0..MaxErrors
  /\ rows \in [Keys -> 0..(2 * MaxErrors)]
  /\ woken \in [Keys -> 0..MaxErrors]
  /\ attempts \in [Keys -> 0..MaxAttempts]
  /\ traced \in 0..(2 * MaxErrors)
  /\ toUser \in 0..MaxErrors
  /\ userGot \subseteq {"model", "system", "failure", "ask", "screen"}
  /\ agentUp \in BOOLEAN
  /\ open \in 0..MaxErrors
  /\ handed \in 0..MaxErrors
  /\ fresh \in 0..open
  /\ double \in 0..MaxErrors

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
  /\ open = 0
  /\ handed = 0
  /\ fresh = 0
  /\ double = 0

CanRaise == raised < MaxErrors

\* Ошибка системы без хода: одна точка кладёт строку пробуждения.
Wake(k) == rows' = [rows EXCEPT ![k] = @ + 1]

\* Владелец пишет — начинается ход чата.
StartChat ==
  /\ live = "none"
  /\ agentUp
  /\ live' = "chat"
  /\ UNCHANGED <<raised, toModel, rows, woken, attempts, traced, toUser, userGot, agentUp, open, handed, fresh, double>>

\* Ошибка инструмента в живом ходе — результат вызова; ход не падает.
ToolError ==
  /\ live # "none"
  /\ CanRaise
  /\ raised' = raised + 1
  /\ toModel' = toModel + 1
  /\ UNCHANGED <<live, rows, woken, attempts, traced, toUser, userGot, agentUp, open, handed, fresh, double>>

\* Ход кончился ответом модели — единственное, что видит пользователь. Открытые сбои видит
\* только ход пробуждения; мутант "blockInEveryTurn" — блок сбоев и в ходе чата, и ответ их называет.
Answer ==
  /\ live # "none"
  /\ live' = "none"
  /\ userGot' = userGot \cup {IF Mode = "blockInEveryTurn" /\ live = "chat" /\ open > 0
                                THEN "failure" ELSE "model"}
  /\ UNCHANGED <<raised, toModel, rows, woken, attempts, traced, toUser, agentUp, open, handed, fresh, double>>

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
  /\ UNCHANGED <<toModel, woken, attempts, traced, agentUp, open, handed, fresh, double>>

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
  \* Строка напоминания хранит ошибку: сбой открыт, его видит следующий Brief. Пробуждение по
  \* событию ставит ему отметку «передан агенту» (markHanded в scripts/reminders/fire.ts).
  /\ open' = open + 1
  /\ fresh' = IF Mode = "fireFallback" THEN fresh ELSE fresh + 1
  /\ UNCHANGED <<live, toModel, woken, attempts, traced, agentUp, handed, double>>

\* Ошибка системы: расписание, ночь, Brain, обновление, плагин.
SystemError ==
  /\ CanRaise
  /\ raised' = raised + 1
  /\ Wake("system")
  \* Провал расписания или таймер с ненулевым выходом остаётся открытым до починки; ход
  \* расписания и Watch ставят ему отметку «передан агенту» (scripts/lib/job-wake.ts, handToAgent).
  /\ open' = open + 1
  /\ fresh' = fresh + 1
  /\ UNCHANGED <<live, toModel, woken, attempts, traced, toUser, userGot, agentUp, handed, double>>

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
  /\ UNCHANGED <<raised, toModel, traced, toUser, userGot, agentUp, open, handed, fresh, double>>

\* Агент недоступен: попытка не удалась, повтор с отступом, событие в Trace.
AdmitFails(k) ==
  /\ rows[k] > 0
  /\ ~agentUp
  /\ attempts[k] < MaxAttempts
  /\ attempts' = [attempts EXCEPT ![k] = @ + 1]
  /\ UNCHANGED <<raised, live, toModel, rows, woken, traced, toUser, userGot, agentUp, open, handed, fresh, double>>

\* Повторы исчерпаны: строка уходит в Trace (iva diagnose, сторож), пользователю — ничего.
Exhaust(k) ==
  /\ rows[k] > 0
  /\ attempts[k] = MaxAttempts
  /\ rows' = [rows EXCEPT ![k] = @ - 1]
  /\ attempts' = [attempts EXCEPT ![k] = 0]
  /\ traced' = IF Mode = "dropOnDown" THEN traced ELSE traced + 1
  /\ UNCHANGED <<raised, live, toModel, woken, toUser, userGot, agentUp, open, handed, fresh, double>>

\* Ключ исчерпал лимит пробуждений: петля упавших ходов останавливается в Trace.
Suppress(k) ==
  /\ rows[k] > 0
  /\ ~WithinBudget(k)
  /\ rows' = [rows EXCEPT ![k] = @ - 1]
  /\ traced' = traced + 1
  /\ UNCHANGED <<raised, live, toModel, woken, attempts, toUser, userGot, agentUp, open, handed, fresh, double>>

AgentFlip ==
  /\ agentUp' = ~agentUp
  /\ UNCHANGED <<raised, live, toModel, rows, woken, attempts, traced, toUser, userGot, open, handed, fresh, double>>

\* Плановый ход Brief или Watch (scripts/proactive/tick.ts). Открытые сбои без свежей отметки
\* после правки уходят агенту одной строкой пробуждения, а пользователю — обзор модели без
\* сбоев. Мутанты: "briefFixButton" — 0.5.21, сбои стоят в промпте и модель пишет их
\* пользователю с «Починить»; "blockInEveryTurn" — 0.5.23, блок сбоев стоит и в плановом ходе;
\* "noHandedMark" — 0.5.23, Brief будит агента и по сбою, который уже отдало пробуждение.
ProactiveTurn ==
  /\ agentUp
  /\ handed < MaxErrors
  /\ IF open > 0 /\ Mode \in {"briefFixButton", "blockInEveryTurn"}
       THEN /\ userGot' = userGot \cup {"failure"}
            /\ UNCHANGED <<rows, handed, fresh, double>>
       ELSE /\ userGot' = userGot \cup {"model"}
            /\ IF open > (IF Mode = "noHandedMark" THEN 0 ELSE fresh)
                 THEN /\ Wake("system")
                      /\ handed' = handed + 1
                      \* После правки Brief отдаёт только сбои без свежей отметки.
                      /\ double' = IF Mode = "noHandedMark" /\ fresh > 0 THEN double + 1 ELSE double
                      /\ fresh' = open
                 ELSE UNCHANGED <<rows, handed, fresh, double>>
  /\ UNCHANGED <<raised, live, toModel, woken, attempts, traced, toUser, agentUp, open>>

\* Срок повтора прошёл (UNFIXED_REPEAT_MS, 20 ч): непочиненный сбой Brief снова может отдать агенту.
MarkExpires ==
  /\ fresh > 0
  /\ fresh' = fresh - 1
  /\ UNCHANGED <<raised, live, toModel, rows, woken, attempts, traced, toUser, userGot, agentUp,
                 open, handed, double>>

\* Агент своим ходом пробуждения чинит открытый сбой (повтор напоминания, перезапуск задания).
Repair ==
  /\ live = "wake"
  /\ open > 0
  /\ open' = open - 1
  \* Починен сбой со свежей отметкой или без неё.
  /\ fresh' \in {x \in 0..fresh : x + 1 >= fresh /\ x <= open - 1}
  /\ UNCHANGED <<raised, live, toModel, rows, woken, attempts, traced, toUser, userGot, agentUp, handed, double>>

\* Ива сама не может работать (W1900): вход в модель протух, лимит модели кончился, мост не
\* доставляет в eve. Ошибка ждёт агента строкой пробуждения (Bridge отдаст её, когда агент снова
\* примет ход), пользователь получает только просьбу о действии или обещание. Мутант
\* "downErrorText" — пользователю текст ошибки.
AgentDownAsk ==
  /\ ~agentUp
  /\ CanRaise
  /\ raised' = raised + 1
  /\ Wake("turn")
  /\ userGot' = userGot \cup {IF Mode = "downErrorText" THEN "system" ELSE "ask"}
  /\ UNCHANGED <<live, toModel, woken, attempts, traced, toUser, agentUp, open, handed, fresh, double>>

\* Владелец нажал экран, и действие экрана упало. Хода модели нет: причина уходит агенту строкой
\* пробуждения (wakeOnScreenFailure), экран показывает итог без текста сбоя. Мутант
\* "screenErrorText" — экран пишет пользователю текст сбоя.
ScreenFails ==
  /\ CanRaise
  /\ raised' = raised + 1
  /\ IF Mode = "screenErrorText"
       THEN /\ toUser' = toUser + 1
            /\ userGot' = userGot \cup {"system"}
            /\ UNCHANGED rows
       ELSE /\ Wake("system")
            /\ userGot' = userGot \cup {"screen"}
            /\ UNCHANGED toUser
  /\ UNCHANGED <<live, toModel, woken, attempts, traced, agentUp, open, handed, fresh, double>>

Next ==
  \/ StartChat \/ ToolError \/ Answer \/ TurnFails \/ BackgroundFails \/ SystemError
  \/ AgentDownAsk \/ ScreenFails
  \/ \E k \in Keys : AdmitWake(k) \/ AdmitFails(k) \/ Exhaust(k) \/ Suppress(k)
  \/ ProactiveTurn \/ MarkExpires \/ Repair
  \/ AgentFlip

Spec == Init /\ [][Next]_vars

\* Главный инвариант: пользователь видит только ответ модели, просьбу о действии без текста
\* ошибки, когда Ива сама не может работать (W1900), и экран без текста сбоя; ни один ответ
\* планового хода не называет сбой и не просит «Починить» (W1897, W1899).
NoErrorToUser == userGot \subseteq {"model", "ask", "screen"}

\* Ни одна ошибка не теряется молча: она у модели, ждёт пробуждения, разбудила агента
\* или лежит в Trace (а у мутантов — ушла пользователю). Передача открытого сбоя из
\* Brief/Watch — ещё одна строка пробуждения той же ошибки (handed).
NoSilentLoss ==
  raised + handed = toModel + SumOver(rows) + SumOver(woken) + traced + toUser

\* Петля «упал ход пробуждения — разбуди снова» ограничена лимитом на ключ.
WakesBounded == \A k \in Keys : woken[k] <= Budget

\* Одна отметка «сбой передан агенту» на сбой (W1897): Brief не будит агента второй раз по
\* сбою, который уже отдало пробуждение по событию, пока не прошёл срок повтора.
NoDoubleWake == double = 0
====
