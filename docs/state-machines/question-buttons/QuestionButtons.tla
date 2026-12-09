---- MODULE QuestionButtons ----
\* Сценарий 3: Ива спрашивает с кнопками -> Сергей жмёт -> работа продолжается.
\* engine "eve" - eve на 951deb0c; "iva" - iva-core на origin/beta (0a433f65, после R286 и R290).
\* Два способа спросить:
\*   вопрос посреди хода (HITL): ask_question паркует ход, Ива рисует вопрос с кнопками,
\*     нажатие идёт в respond(), тот же ход продолжается с ответом. Модель R280-B -
\*     specs/InputQuestion.tla (T2339), находки - docs/state-machines/findings/input-question.md;
\*   кнопки в ответе (rich-replies): ход кончается вопросом с кнопками, Bridge отвечает на
\*     нажатие «✅» и отдаёт его сообщением, новый ход идёт с выбором Сергея
\*     (scripts/poller/control.ts:980-1008). Модель - specs/ButtonTap.tla, её правила
\*     NoSwallow и OnePerProcess держатся; этот путь от ядра не зависит.
\* Находки в дорожке iva-core (открыты в ISSUES.md на origin/beta, HITL ждёт решения владельца):
\*   NoGuessWhenAsking  input-question F1 / I-15 (5/10): specs/InputQuestion.cfg; node specs/input-question-replay.ts F1.
\*                      ask_question нет в списке инструментов хода
\*                      (packages/iva-core/src/tool-broker.ts:325-395), грант без onAskQuestion
\*                      (packages/iva-core/src/server.ts:620-628): ход не может ждать ответа.
\*   AnswerNotLost      input-question F2 / I-16 (4/10): specs/InputQuestion-respond.cfg; replay F2.
\*                      Нажатие кнопки eve:<n> под вопросом, оставшимся в чате со времён eve,
\*                      Bridge отдаёт в iva-core, спиннер гаснет (packages/iva-core/src/telegram.ts:1000-1009),
\*                      respond() отвечает accepted и ответ выбрасывает (packages/iva-core/src/server.ts:1037, :1068-1077).
\* Вне модели: reply текстом на вопрос, повторные нажатия, сопоставление кнопки с вопросом
\* (input-question F3), нажатие в чате без сессии (F4), рестарт моста (ButtonTap.tla).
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
\*   "guessed"    итог без вопроса Сергею;
\*   "oldQuestion" в чате вопрос с кнопками со времён eve;
\*   "lost"       нажатие принято и пропало, ход ответа не получил.
Phases == {"thinking", "needChoice", "parked", "waitingTap", "tapped", "resumed", "newTurn",
           "done", "guessed", "oldQuestion", "lost"}

TypeOK == engine \in {"eve", "iva"} /\ phase \in Phases

Init == \/ engine \in {"eve", "iva"} /\ phase = "thinking"
        \/ engine = "iva" /\ phase = "oldQuestion"

\* Каждый шаг пишется целиком: TLC называет шаг по самому внутреннему определению.
SolveAlone == phase = "thinking" /\ phase' = "done" /\ UNCHANGED engine
NeedChoice == phase = "thinking" /\ phase' = "needChoice" /\ UNCHANGED engine
\* eve: ask_question паркует ход. iva-core: инструмента нет (F1).
AskMidTurn == engine = "eve" /\ phase = "needChoice" /\ phase' = "parked" /\ UNCHANGED engine
\* iva-core: модель не видит инструмента вопроса и решает сама (F1).
GuessWithoutAsking == engine = "iva" /\ phase = "needChoice" /\ phase' = "guessed" /\ UNCHANGED engine
AskWithButtons == phase = "needChoice" /\ phase' = "waitingTap" /\ UNCHANGED engine
TapMidTurn == phase = "parked" /\ phase' = "resumed" /\ UNCHANGED engine
TapButton == phase = "waitingTap" /\ phase' = "tapped" /\ UNCHANGED engine
TapBecomesMessage == phase = "tapped" /\ phase' = "newTurn" /\ UNCHANGED engine
FinishResumed == phase = "resumed" /\ phase' = "done" /\ UNCHANGED engine
FinishNewTurn == phase = "newTurn" /\ phase' = "done" /\ UNCHANGED engine
\* iva-core: respond() подтверждает нажатие и выбрасывает его (F2).
TapOldQuestion == phase = "oldQuestion" /\ phase' = "lost" /\ UNCHANGED engine

Done == phase \in {"done", "guessed", "lost"} /\ UNCHANGED vars

Next == SolveAlone \/ NeedChoice \/ AskMidTurn \/ GuessWithoutAsking \/ AskWithButtons
        \/ TapMidTurn \/ TapButton \/ TapBecomesMessage \/ FinishResumed \/ FinishNewTurn
        \/ TapOldQuestion \/ Done
Spec == Init /\ [][Next]_vars

\* Слова владельца: когда Иве нужен мой выбор, она спрашивает, а не решает за меня.
NoGuessWhenAsking == phase # "guessed"

\* Нажатие, которое Ива приняла, не пропадает молча.
AnswerNotLost == phase # "lost"
====
