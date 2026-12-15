---- MODULE ButtonTap ----
\* Отклик кнопки модели в Bridge (spec-w2 §3.1.4, ADR-0015). Модель написана ДО кода: одна
\* кнопка одного сообщения, до MaxTaps тапов, до MaxRestarts рестартов моста.
\*
\* Тап приходит апдейтом с новым update_id. Мост решает по памяти «уже нажато» (ключ
\* chat:message:data -> update_id того апдейта, который стал сообщением):
\*   - ключ есть и update_id другой — дубликат: «Уже выбрано», апдейт снят (offset сдвинут);
\*   - иначе апдейт свежий: память, правка кнопки в полёт, затем admission. Исход owned —
\*     апдейт в очереди, offset сдвинут; исход write-failed — offset не сдвинут, Telegram
\*     выдаст ТОТ ЖЕ апдейт снова (scripts/poller/main.ts: write-failed -> ingressBlocked).
\* Повторная выдача того же update_id обязана пройти как свежая: иначе кнопка уже «✅», а
\* нажатие пропало (spec-w2, раздел 6: повторная выдача).
\*
\* Тап разрешён и по помеченной кнопке: что клиенты не дают нажать disabled-кнопку, не
\* доказано (шаг 0 проверял правку без disabled), поэтому от двойного тапа держит только
\* память. Это строже, чем «Tap только при ~marked».
\*
\* Действие модели -> код (scripts/poller/control.ts)
\*   Tap        владелец жмёт кнопку: Telegram копит апдейт с новым update_id
\*   Handle(u)  handleButtonTap: дубликат (isRepeatTap) — ack «Уже выбрано», return true;
\*              иначе applyTelegramButtonTap, rememberTap, scheduleImpl(tap:<key>) с правкой,
\*              return false — admission (inbox.ts) с исходом owned или write-failed
\*   EditLands  editTapImpl -> true: кнопка «✅» на экране
\*   EditFails  editTapImpl -> false: строка журнала, кнопка прежняя, ключ в памяти
\*   Restart    рестарт моста: память и фоновые задачи пусты, Telegram и inbox на месте
\*
\* Мутанты (свидетели): KeyOnly = TRUE — дубликат по одному ключу без сверки update_id;
\* Memory = FALSE — памяти нет, каждый тап становится сообщением.
EXTENDS Naturals, FiniteSets

CONSTANTS
  MaxTaps,      \* сколько тапов владельца
  MaxRestarts,  \* сколько рестартов моста
  Memory,       \* TRUE — память «уже нажато» есть
  EvictMemory,  \* TRUE — другие кнопки вытесняют память (свидетель старого кода)
  KeyOnly       \* TRUE — дубликат по ключу без сверки update_id (мутант)

Updates == 1..MaxTaps
None == 0

VARIABLES
  otherTaps,    \* абстракция нажатий других кнопок (256 ключей старого кода)
  taps,         \* сколько апдейтов уже создано (следующий update_id = taps + 1)
  pending,      \* апдейты в Telegram, ещё не подтверждённые offset
  memory,       \* update_id в памяти по ключу кнопки; None — пусто
  admitted,     \* апдейты, ставшие сообщением в очереди
  marked,       \* кнопка на экране помечена «✅»
  editInFlight, \* правка кнопки в полёте
  restarts      \* сколько рестартов было

bridgeVars == <<otherTaps, taps, pending, memory, admitted, marked, editInFlight, restarts>>

\* Отдельный путь eve: (не кнопка модели): один принятый ответ на открытый вопрос.
\* Сопоставление и снятие вопроса — InputQuestion.tla. Здесь проверяем, кто продолжил ход,
\* что ignored/повторный/устаревший тап не меняет auth сессии, и что auth переживает рестарт
\* между принятием ответа (sessions.save) и завершением продолжения.
VARIABLE hitl
Actors == {7, 8}                          \* владелец и гость, как в тесте telegramChannel
RespondAuth(tapper) == tapper             \* telegramChannel: query.from, не автор сообщения
MissingAuth(tapper) == None               \* мутант #395: respond без auth
PersistTapAuth == TRUE                    \* server.ts: запись record.auth до sessions.save
NoPersistTapAuth == FALSE                 \* мутант: auth только в памяти, теряется при рестарте
IgnoredMutatesAuth == FALSE               \* server.ts: ignored/повторный тап не меняет record.auth
IgnoredOverwritesAuth == TRUE             \* мутант: ignored тап переписывает record.auth

HitlTypeOK ==
  /\ hitl.starter \in Actors
  /\ hitl.sessionAuth \in Actors
  /\ hitl.tapper \in {None} \cup Actors
  /\ hitl.inFlightAuth \in {None} \cup Actors
  /\ hitl.pending \in BOOLEAN
  /\ hitl.turn \in {None} \cup Actors
  /\ hitl.restarts \in 0..1

HitlInit ==
  \E s \in Actors :
    hitl = [
      starter |-> s,
      sessionAuth |-> s,
      tapper |-> None,
      inFlightAuth |-> None,
      pending |-> FALSE,
      turn |-> None,
      restarts |-> 0
    ]

\* Первый принятый ответ (acceptInputResponses = true) + completeInputBatch -> sessions.save + scheduleSessionTurn.
HitlRespond ==
  /\ hitl.tapper = None
  /\ \E who \in Actors :
       LET a == RespondAuth(who) IN
       hitl' = [hitl EXCEPT
         !.tapper = who,
         !.inFlightAuth = a,
         !.sessionAuth = IF PersistTapAuth /\ a # None THEN a ELSE @,
         !.pending = TRUE]

\* Повторный или устаревший тап (acceptInputResponses = false): не должен менять auth сессии.
HitlIgnoredTap ==
  \E who \in Actors :
    LET a == RespondAuth(who) IN
    hitl' = [hitl EXCEPT
      !.sessionAuth = IF IgnoredMutatesAuth /\ a # None THEN a ELSE @]

\* Рестарт процесса пока принятый ответ ещё в pendingInputs: in-memory opts.auth пропадает,
\* продолжение перезапускается из сохранённой записи (resumePendingInputs).
HitlCrashRestart ==
  /\ hitl.pending
  /\ hitl.restarts < 1
  /\ hitl' = [hitl EXCEPT
       !.inFlightAuth = None,
       !.turn = None,
       !.restarts = @ + 1]

\* Продолжение хода (runSessionTurn): берёт inFlightAuth, а после рестарта — сохранённый sessionAuth.
HitlContinue ==
  /\ hitl.pending
  /\ hitl.turn = None
  /\ LET effective == IF hitl.inFlightAuth # None THEN hitl.inFlightAuth ELSE hitl.sessionAuth IN
     hitl' = [hitl EXCEPT !.turn = effective, !.sessionAuth = effective]

\* finishInputContinuation снимает pendingInputs после завершения продолжения.
HitlFinish ==
  /\ hitl.pending
  /\ hitl.turn # None
  /\ hitl' = [hitl EXCEPT !.pending = FALSE, !.inFlightAuth = None]

TurnUsesTapper == hitl.turn # None => hitl.turn = hitl.tapper
SessionAuthIntact ==
  IF hitl.tapper = None THEN hitl.sessionAuth = hitl.starter
  ELSE hitl.sessionAuth = hitl.tapper
vars == <<bridgeVars, hitl>>

TypeOK ==
  /\ HitlTypeOK
  /\ otherTaps \in 0..2
  /\ taps \in 0..MaxTaps
  /\ pending \subseteq Updates
  /\ memory \in {None} \cup Updates
  /\ admitted \subseteq Updates
  /\ marked \in BOOLEAN
  /\ editInFlight \in BOOLEAN
  /\ restarts \in 0..MaxRestarts

Init ==
  /\ HitlInit
  /\ otherTaps = 0
  /\ taps = 0
  /\ pending = {}
  /\ memory = None
  /\ admitted = {}
  /\ marked = FALSE
  /\ editInFlight = FALSE
  /\ restarts = 0

Tap ==
  /\ taps < MaxTaps
  /\ taps' = taps + 1
  /\ pending' = pending \cup {taps + 1}
  /\ UNCHANGED <<otherTaps, memory, admitted, marked, editInFlight, restarts>>

\* Дубликат: в памяти уже есть нажатие этой кнопки другим апдейтом.
Repeat(u) ==
  /\ Memory
  /\ memory # None
  /\ (KeyOnly \/ memory # u)

HandleRepeat(u) ==
  /\ u \in pending
  /\ Repeat(u)
  /\ pending' = pending \ {u}
  /\ UNCHANGED <<otherTaps, taps, memory, admitted, marked, editInFlight, restarts>>

\* Свежий апдейт: память, правка в полёт, admission с одним из двух исходов.
HandleFresh(u) ==
  /\ u \in pending
  /\ ~Repeat(u)
  /\ memory' = IF Memory THEN u ELSE memory
  /\ editInFlight' = TRUE
  /\ \/ /\ pending' = pending \ {u}          \* owned
        /\ admitted' = admitted \cup {u}
     \/ /\ UNCHANGED <<otherTaps, pending, admitted>>   \* write-failed
  /\ UNCHANGED <<otherTaps, taps, marked, restarts>>

EditLands ==
  /\ editInFlight
  /\ marked' = TRUE
  /\ editInFlight' = FALSE
  /\ UNCHANGED <<otherTaps, taps, pending, memory, admitted, restarts>>

EditFails ==
  /\ editInFlight
  /\ editInFlight' = FALSE
  /\ UNCHANGED <<otherTaps, taps, pending, memory, admitted, marked, restarts>>

Restart ==
  /\ restarts < MaxRestarts
  /\ restarts' = restarts + 1
  /\ memory' = None
  /\ editInFlight' = FALSE
  /\ UNCHANGED <<otherTaps, taps, pending, admitted, marked>>

\* Чужие кнопки проходят в том же процессе. Основной код хранит ключ до Restart;
\* свидетель воспроизводит вытеснение старого ключа по числу других нажатий.
OtherTap ==
  /\ otherTaps < 2
  /\ otherTaps' = otherTaps + 1
  /\ memory' = IF EvictMemory THEN None ELSE memory
  /\ UNCHANGED <<taps, pending, admitted, marked, editInFlight, restarts>>

BridgeNext ==
  \/ Tap
  \/ OtherTap
  \/ \E u \in Updates : HandleRepeat(u) \/ HandleFresh(u)
  \/ EditLands
  \/ EditFails
  \/ Restart

HitlNext ==
  \/ HitlRespond
  \/ HitlIgnoredTap
  \/ HitlCrashRestart
  \/ HitlContinue
  \/ HitlFinish

Next ==
  \/ BridgeNext /\ UNCHANGED hitl
  \/ HitlNext /\ UNCHANGED bridgeVars

Spec == Init /\ [][Next]_vars

\* Кнопка не помечена (и правка не летит) без нажатия, которое уже в очереди или ещё будет
\* обработано: «✅» на экране без хода — потерянное нажатие.
NoSwallow ==
  (marked \/ editInFlight) => (admitted \cup pending) # {}

\* Пока мост жив, одна кнопка — не больше одного сообщения.
OnePerProcess ==
  restarts = 0 => Cardinality(admitted) <= 1
====
