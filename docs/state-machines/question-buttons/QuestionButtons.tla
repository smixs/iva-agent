---- MODULE QuestionButtons ----
\* Сценарий 3: Ива спрашивает с кнопками -> Сергей жмёт или отвечает текстом -> работа продолжается.
\* engine "eve" - eve на 951deb0c; "iva" - iva-core на origin/beta (7e83a0e4, после R299-A / T2572 08e55e4c, решение W1180).
\* Два способа спросить:
\*   вопрос посреди хода (HITL): ask_question виден модели (packages/iva-core/src/tool-broker.ts:426-448,
\*     tool-loop.ts:428-438, :661-662), вызов паркует ход (tool-loop.ts:860-864, server.ts:611-641,
\*     :976-1011, :1028-1047, :1077-1081), Ива снимает черновик и рисует вопрос с кнопками
\*     (agent/channels/telegram.ts:616-634, agent/lib/telegram-question.ts:312-341,
\*     packages/iva-core/src/telegram.ts:592-634); нажатие кнопки eve:<n> (scripts/poller/control.ts:795-796,
\*     :805-807, deliver.ts:73-75, packages/iva-core/src/telegram.ts:1000-1009, :660-687), reply
\*     (agent/lib/telegram-acceptance.ts:683-756, packages/iva-core/src/telegram.ts:955-973) или
\*     набранный в чат текст (packages/iva-core/src/server.ts:836-846, :1242-1250) закрывают
\*     durable-батч session.pendingInputs через acceptInputResponses (server.ts:742-816), Ива снимает
\*     кнопки по input.resolved (agent/channels/telegram.ts:635-655, telegram-question.ts:378-392),
\*     а продолжение получает ответ как tool-result того же вызова (server.ts:584-609, :695-727, :848-888).
\*     Подробная модель - specs/InputQuestion.tla (T2339, обновлена в T2572),
\*     находки - docs/state-machines/findings/input-question.md;
\*   кнопки в ответе (rich-replies): ход кончается вопросом с кнопками, Bridge отвечает на
\*     нажатие «✅» и отдаёт его сообщением, новый ход идёт с выбором Сергея
\*     (scripts/poller/control.ts:967-1008, scripts/poller/deliver.ts:73-75). Модель - specs/ButtonTap.tla,
\*     её правила NoSwallow и OnePerProcess держатся; этот путь от ядра не зависит.
\* Закрытые находки в дорожке iva-core (починено в R299-A / T2572, коммит 08e55e4c, merge 7e83a0e4):
\*   NoGuessWhenAsking  input-question F1 / I-15 (5/10): закрыто в T2572 (08e55e4c).
\*                      ask_question снова в списке инструментов хода (tool-broker.ts:426-448),
\*                      грант несёт onAskQuestion (server.ts:976-1011), ход паркуется на вопросе.
\*   AnswerNotLost      input-question F2-F4 / I-16..I-18 (4/10, 3/10, 2/10): закрыто в T2572 (08e55e4c).
\*                      respond() сопоставляет кнопки eve:<n> и reply по состоянию сессии
\*                      (telegram.ts:660-687, server.ts:729-816), без активной сессии возвращает
\*                      no_active_session без создания пустой сессии (server.ts:1522-1536).
\*                      Обычный текст при открытом вопросе закрывает его через freeformAnswerForMessage
\*                      (server.ts:836-846, :1242-1250).
\* Вне модели: повторные нажатия и снятие кнопок (specs/InputQuestion.tla), обрыв и перезапуск
\* процесса с durable pendingInputs (server.ts:1292-1311, scripts/iva-core-input-question.test.ts),
\* HTTP POST /eve/v1/session/:id без разбора inputResponses (I-19, server.ts:1658-1676),
\* рестарт моста (specs/ButtonTap.tla).
EXTENDS Naturals

VARIABLES engine, phase
vars == <<engine, phase>>

\* phase:
\*   "thinking"   ход идёт, Ива думает;
\*   "needChoice" Иве нужен выбор Сергея;
\*   "parked"     вопрос с кнопками в чате, тот же ход ждёт ответа;
\*   "waitingTap" ход кончился вопросом с кнопками, Ива ждёт нажатия;
\*   "tapped"     кнопка «✅», нажатие едет сообщением;
\*   "resumed"    тот же ход продолжается с ответом Сергея;
\*   "newTurn"    новый ход идёт с выбором Сергея;
\*   "done"       итог в чате;
\*   "guessed"    итог без вопроса Сергею (недостижимо после T2572; инвариант NoGuessWhenAsking);
\*   "lost"       ответ принят и пропал, ход ответа не получил (недостижимо после T2572; инвариант AnswerNotLost).
Phases == {"thinking", "needChoice", "parked", "waitingTap", "tapped", "resumed", "newTurn",
           "done", "guessed", "lost"}

TypeOK == engine \in {"eve", "iva"} /\ phase \in Phases

Init == engine \in {"eve", "iva"} /\ phase = "thinking"

\* Каждый шаг пишется целиком: TLC называет шаг по самому внутреннему определению.
SolveAlone == phase = "thinking" /\ phase' = "done" /\ UNCHANGED engine
NeedChoice == phase = "thinking" /\ phase' = "needChoice" /\ UNCHANGED engine
\* eve и iva-core после T2572: ask_question паркует ход и публикует вопрос с кнопками.
AskMidTurn == phase = "needChoice" /\ phase' = "parked" /\ UNCHANGED engine
AskWithButtons == phase = "needChoice" /\ phase' = "waitingTap" /\ UNCHANGED engine
\* Нажатие кнопки eve:<n> под вопросом посреди хода доходит до хода через respond().
TapMidTurn == phase = "parked" /\ phase' = "resumed" /\ UNCHANGED engine
\* Набранный ответ (reply в eve; reply или обычный текст в чат в iva-core) доходит до хода.
TypeMidTurn == phase = "parked" /\ phase' = "resumed" /\ UNCHANGED engine
TapButton == phase = "waitingTap" /\ phase' = "tapped" /\ UNCHANGED engine
TapBecomesMessage == phase = "tapped" /\ phase' = "newTurn" /\ UNCHANGED engine
FinishResumed == phase = "resumed" /\ phase' = "done" /\ UNCHANGED engine
FinishNewTurn == phase = "newTurn" /\ phase' = "done" /\ UNCHANGED engine

Done == phase \in {"done", "guessed", "lost"} /\ UNCHANGED vars

Next == SolveAlone \/ NeedChoice \/ AskMidTurn \/ AskWithButtons
        \/ TapMidTurn \/ TypeMidTurn \/ TapButton \/ TapBecomesMessage
        \/ FinishResumed \/ FinishNewTurn \/ Done
Spec == Init /\ [][Next]_vars

\* Слова владельца: когда Иве нужен мой выбор, она спрашивает, а не решает за меня.
NoGuessWhenAsking == phase # "guessed"

\* Ответ, который Ива приняла, не пропадает молча.
AnswerNotLost == phase # "lost"
====
