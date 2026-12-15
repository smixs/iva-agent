-------------------------- MODULE BackgroundReply --------------------------
EXTENDS Naturals, Sequences, FiniteSets
CONSTANT Mode
\* Two independent routes (bot, chat), including a colliding Telegram ID.
\* A receipt is the confirmed chunk and the turn that generated it.
Receipts == { [route |-> "a", id |-> 1, origin |-> "watch", turn |-> 11],
              [route |-> "b", id |-> 1, origin |-> "reminder", turn |-> 12],
              [route |-> "a", id |-> 2, origin |-> "brief", turn |-> 13],
              [route |-> "a", id |-> 3, origin |-> "watch", turn |-> 14] }
Keep == 2
VARIABLES pending, saved, disk, fresh
vars == <<pending, saved, disk, fresh>>
Rows(s) == {s[i] : i \in DOMAIN s}
Init == /\ pending = {} /\ saved = <<>> /\ disk = <<>> /\ fresh = {}

\* Failed attempts produce no receipt. Writers may finish out of order.
Ack(r) == /\ r \notin pending \cup Rows(saved)
          /\ pending' = pending \cup {r}
          /\ fresh' = fresh \cup {r}
          /\ UNCHANGED <<saved, disk>>
\* One locked read/append/atomic replace; saved is the unbounded reference log.
Publish(r) == /\ r \in pending
              /\ pending' = pending \ {r}
              /\ saved' = Append(saved, r)
              /\ disk' = IF Mode = "before" THEN disk ELSE
                          Append(IF Len(disk) = Keep THEN Tail(disk) ELSE disk, r)
              /\ UNCHANGED fresh
Restart == /\ pending' = {}
           /\ fresh' = fresh \ pending
           /\ disk' = IF Mode = "volatile" THEN <<>> ELSE disk
           /\ UNCHANGED saved
Expire == /\ fresh' = {}
          /\ UNCHANGED <<pending, saved, disk>>
Next == (\E r \in Receipts : Ack(r) \/ Publish(r)) \/ Restart \/ Expire
Spec == Init /\ [][Next]_vars

Retained == {saved[i] : i \in {j \in DOMAIN saved : j + Keep > Len(saved)}}
Reply(r) == {x \in Rows(disk) : x.route = r.route /\ x.id = r.id}
Latest(s) == {r \in s : \A x \in s : x.route # r.route \/ x.id <= r.id}
Hint(s) == {r \in Latest(s) \cap fresh : r.origin = "watch"}
Bounded == Len(disk) <= Keep
ConfirmedOnly == Rows(disk) \subseteq Retained
ReplyHasTurn == \A r \in Retained : Reply(r) = {r}
RecentWatch == Hint(Rows(disk)) = Hint(Retained)
=============================================================================
