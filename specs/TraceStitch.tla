-------------------------- MODULE TraceStitch --------------------------
EXTENDS Naturals, FiniteSets

\* Абстракция склейки scripts/cli/trace.ts:lineKeys. События идут уже в порядке ts;
\* журнал выбирается недетерминированно, а не читается из файла. update-строка — это
\* bridge.* или update-keyed inbound вроде inbound/media.failed: событие не eve, но у него
\* может быть session. Ключевая eve-строка знает свой turn_N, бесключевая — только session.
\* Мутант any-keyed повторяет прежний код: любая строка с ключом и session открывала ход
\* этой сессии, даже если её группа была update-orphan или парой другой сессии.

CONSTANT Mutant
ASSUME Mutant \in {"fixed", "any-keyed"}

Sessions == {"sess-a", "sess-night"}
Turns == {"turn_0"}
Updates == {"tg:1:cb:9"}
MaxEvents == 5

PairKeys == [kind: {"pair"}, session: Sessions, turn: Turns, update: {""}]
UpdateKeys == [kind: {"update"}, session: {""}, turn: {""}, update: Updates]
SessionKeys == [kind: {"session"}, session: Sessions, turn: {""}, update: {""}]
Keys == PairKeys \cup UpdateKeys \cup SessionKeys
NoKey == [kind |-> "none", session |-> "", turn |-> "", update |-> ""]

VARIABLES step, openTurn, boundTurn, eveInGroup
vars == <<step, openTurn, boundTurn, eveInGroup>>

Pair(s, t) == [kind |-> "pair", session |-> s, turn |-> t, update |-> ""]
UpdateKey(u) == [kind |-> "update", session |-> "", turn |-> "", update |-> u]
SessionKey(s) == [kind |-> "session", session |-> s, turn |-> "", update |-> ""]
OwnPair(s, key) == key \in PairKeys /\ key.session = s

UpdateGroup(u) ==
  IF boundTurn[u] = NoKey THEN UpdateKey(u) ELSE boundTurn[u]

KeylessGroup(s) ==
  IF openTurn[s] = NoKey THEN SessionKey(s) ELSE openTurn[s]

TypeOK ==
  /\ step \in 0..MaxEvents
  /\ openTurn \in [Sessions -> (Keys \cup {NoKey})]
  /\ boundTurn \in [Updates -> (PairKeys \cup {NoKey})]
  /\ eveInGroup \in [Keys -> SUBSET Sessions]

Init ==
  /\ step = 0
  /\ openTurn = [s \in Sessions |-> NoKey]
  /\ boundTurn = [u \in Updates |-> NoKey]
  /\ eveInGroup = [key \in Keys |-> {}]

\* turn.bound: единственная строка, где update key встречается с turn_N. Первое
\* связывание update key выигрывает, как в bindChatTurns.
BoundTurn(s, t, u) ==
  /\ step < MaxEvents
  /\ step' = step + 1
  /\ boundTurn' =
       IF boundTurn[u] = NoKey
       THEN [boundTurn EXCEPT ![u] = Pair(s, t)]
       ELSE boundTurn
  /\ openTurn' = [openTurn EXCEPT ![s] = Pair(s, t)]
  /\ UNCHANGED eveInGroup

\* Update-keyed строка с session. Сама она не eve; опасность в том, открывает ли она
\* ход для позднейших бесключевых строк этой session.
UpdateLine(s, u) ==
  /\ step < MaxEvents
  /\ step' = step + 1
  /\ openTurn' =
       IF (Mutant = "any-keyed") \/ OwnPair(s, UpdateGroup(u))
       THEN [openTurn EXCEPT ![s] = UpdateGroup(u)]
       ELSE openTurn
  /\ UNCHANGED <<boundTurn, eveInGroup>>

\* Обычная eve-строка turn_N всегда принадлежит паре своей session.
KeyedEve(s, t) ==
  /\ step < MaxEvents
  /\ step' = step + 1
  /\ openTurn' = [openTurn EXCEPT ![s] = Pair(s, t)]
  /\ eveInGroup' =
       [eveInGroup EXCEPT ![Pair(s, t)] = eveInGroup[Pair(s, t)] \cup {s}]
  /\ UNCHANGED boundTurn

\* gate.outbound/outbox ночного хода: turn пустой, известна только session.
KeylessEve(s) ==
  /\ step < MaxEvents
  /\ step' = step + 1
  /\ eveInGroup' =
       [eveInGroup EXCEPT ![KeylessGroup(s)] = eveInGroup[KeylessGroup(s)] \cup {s}]
  /\ UNCHANGED <<openTurn, boundTurn>>

Next ==
  \/ \E s \in Sessions, t \in Turns, u \in Updates: BoundTurn(s, t, u)
  \/ \E s \in Sessions, u \in Updates: UpdateLine(s, u)
  \/ \E s \in Sessions, t \in Turns: KeyedEve(s, t)
  \/ \E s \in Sessions: KeylessEve(s)

Spec == Init /\ [][Next]_vars

NoMixedEve ==
  \A key \in Keys: Cardinality(eveInGroup[key]) <= 1

=============================================================================
