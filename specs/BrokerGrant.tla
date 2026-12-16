----------------------------- MODULE BrokerGrant -----------------------------
\* The Tool Broker grant of a turn in iva-core: issue, the ACP agent's HTTP tool call,
\* the 30-minute expiry, revoke on cancel and at the end of the turn, and the todo list that
\* lives in the grant. In eve there was no broker: tools ran inside the turn's workflow step,
\* had no time limit of their own and stopped with the turn, and `todo` was durable session
\* state that survived turns and compaction (eve/packages/eve/src/execution/tools/todo.ts:18-60).
\*
\* Code: packages/iva-core/src at 75548b70 (same as c3835f97).
\*   issue        server.ts:541-550, tool-broker.ts:246-256 (expiresAt = now + 30 min)
\*   revoke       tool-broker.ts:258-264 (abort the turn's controller, delete the grant)
\*   cancel       sessions.ts:222-233 (revoke callback, then abort), callback server.ts:469-472
\*   end          server.ts:656-659 (finally: revokeGrant, endTurn)
\*   ACP call     server.ts:958-983: verifyGrant (tool-broker.ts:266-281, deletes an expired
\*                grant and answers 401), `await webReq.json()`, executeTool
\*   execute      tool-broker.ts:355-363 (refuse when aborted), :390 dispatchTool
\*   todo         tool-broker.ts:45, :251 (empty list per grant), :453-477
\* The AI SDK path calls executeTool directly without verifyGrant (tool-loop.ts:197-199): it has
\* the same abort check and no expiry, so the model keeps it out.
\*
\* Time: TTL ticks of `clock` are the 30 minutes of a grant, MaxClock bounds the run. A run with
\* MaxClock > TTL has a turn longer than 30 minutes. Two turns of one session, one ACP tool
\* call per turn.

EXTENDS Naturals

CONSTANTS TTL, MaxClock, Mutant
ASSUME TTL \in Nat /\ MaxClock \in Nat
ASSUME Mutant \in {"none", "live-ttl", "per-grant-todo", "no-revoke", "no-abort-check", "eager-overflow"}

T == {1, 2}

VARIABLES
  ph,              \* ph[i]: turn i "before" | "live" | "cancelled" | "ended"
  g,               \* g[i]: grant of turn i in ToolBroker.grants: "none" | "valid" | "gone"
  exp,             \* exp[i]: expiresAt of grant i, in ticks
  aborted,         \* aborted[i]: abortController.signal.aborted of turn i
  clock,
  calls,           \* calls[i]: the ACP agent's tool call with token i: "none" | "verified" | "done"
  todo,            \* todo[i]: the todo list of grant i holds an item
  addedIn,         \* turns in which the model added a todo item
  refusedLive,     \* a call made while its turn was live and not cancelled was answered 401
  lateRun,         \* a tool started executing after its turn was cancelled or ended
  listed,          \* listed[i]: ACP tools/list ran with compact budget in turn i
  deferredCapable, \* deferredCapable[i]: tools are eager or reachable through connection_call
  schemaOverflow   \* compact tools/list exceeded ACP eager budget (issue #437 mutant)

vars == <<ph, g, exp, aborted, clock, calls, todo, addedIn, refusedLive, lateRun, listed, deferredCapable, schemaOverflow>>

TypeOK ==
  /\ ph \in [T -> {"before", "live", "cancelled", "ended"}]
  /\ g \in [T -> {"none", "valid", "gone"}]
  /\ exp \in [T -> 0..(MaxClock + TTL)]
  /\ aborted \in [T -> BOOLEAN]
  /\ clock \in 0..MaxClock
  /\ calls \in [T -> {"none", "verified", "done"}]
  /\ todo \in [T -> BOOLEAN]
  /\ addedIn \subseteq T
  /\ refusedLive \in BOOLEAN
  /\ lateRun \in BOOLEAN
  /\ listed \in [T -> BOOLEAN]
  /\ deferredCapable \in [T -> BOOLEAN]
  /\ schemaOverflow \in BOOLEAN

Init ==
  /\ ph = [i \in T |-> "before"]
  /\ g = [i \in T |-> "none"]
  /\ exp = [i \in T |-> 0]
  /\ aborted = [i \in T |-> FALSE]
  /\ clock = 0
  /\ calls = [i \in T |-> "none"]
  /\ todo = [i \in T |-> FALSE]
  /\ addedIn = {}
  /\ refusedLive = FALSE
  /\ lateRun = FALSE
  /\ listed = [i \in T |-> FALSE]
  /\ deferredCapable = [i \in T |-> FALSE]
  /\ schemaOverflow = FALSE

Revoke(i) ==   \* tool-broker.ts:258-264: only a grant still in the map is aborted and deleted
  /\ g' = [g EXCEPT ![i] = IF @ = "valid" THEN "gone" ELSE @]
  /\ aborted' = [aborted EXCEPT ![i] = IF g[i] = "valid" THEN TRUE ELSE @]

\* sessions.beginTurn after the previous turn's runSessionTurn returned (server.ts:468-473,
\* queue server.ts:664-694).
BeginTurn(i) ==
  /\ ph[i] = "before"
  /\ IF i = 1 THEN TRUE ELSE ph[i - 1] = "ended"
  /\ ph' = [ph EXCEPT ![i] = "live"]
  /\ UNCHANGED <<g, exp, aborted, clock, calls, todo, addedIn, refusedLive, lateRun, listed, deferredCapable, schemaOverflow>>

\* broker.issueGrant after dynamic skills and instructions resolved (server.ts:541-550). It is
\* issued also when the turn was already cancelled: the controller is then aborted already.
Issue(i) ==
  /\ ph[i] \in {"live", "cancelled"}
  /\ g[i] = "none"
  /\ g' = [g EXCEPT ![i] = "valid"]
  /\ exp' = [exp EXCEPT ![i] = clock + TTL]
  /\ UNCHANGED <<ph, aborted, clock, calls, todo, addedIn, refusedLive, lateRun, listed, deferredCapable, schemaOverflow>>

\* sessions.cancelTurn (/stop, steer, reset): revoke the grant if it was issued, abort.
Cancel(i) ==
  /\ ph[i] = "live"
  /\ ph' = [ph EXCEPT ![i] = "cancelled"]
  /\ g' = [g EXCEPT ![i] = IF @ = "valid" THEN "gone" ELSE @]
  /\ aborted' = [aborted EXCEPT ![i] = TRUE]
  /\ UNCHANGED <<exp, clock, calls, todo, addedIn, refusedLive, lateRun, listed, deferredCapable, schemaOverflow>>

Tick ==
  /\ clock < MaxClock
  /\ clock' = clock + 1
  /\ UNCHANGED <<ph, g, exp, aborted, calls, todo, addedIn, refusedLive, lateRun, listed, deferredCapable, schemaOverflow>>

\* The model adds an item with the todo tool during the turn (tool-broker.ts: session-scoped).
\* Mutant "per-grant-todo" reverts to the pre-T3520 grant-local list that was lost on turn 2.
TodoAdd(i) ==
  /\ ph[i] = "live"
  /\ g[i] = "valid"
  /\ ~aborted[i]
  /\ todo' = IF Mutant = "per-grant-todo"
               THEN [todo EXCEPT ![i] = TRUE]
               ELSE [j \in T |-> IF j >= i THEN TRUE ELSE todo[j]]
  /\ addedIn' = addedIn \cup {i}
  /\ UNCHANGED <<ph, g, exp, aborted, clock, calls, refusedLive, lateRun, listed, deferredCapable, schemaOverflow>>

\* POST /iva/v1/broker/tools/list in compact ACP mode (issue #437): oversized connections
\* (e.g. 111-tool telegram-userbot) are deferred to on-demand connection_search + connection_call
\* so total schemas stay inside agy's eager budget without evicting other connections.
\* In decimal KB, pack a small connection first; the next catalog may fit both
\* limits, exceed the remaining space, or exceed the per-connection limit.
\* The mutant sends every catalog eagerly. Check the resulting size, not the switch.
AcpListTools(i) ==
  /\ ph[i] = "live"
  /\ g[i] = "valid"
  /\ ~aborted[i]
  /\ ~listed[i]
  /\ listed' = [listed EXCEPT ![i] = TRUE]
  /\ \E coreKB \in {6, 12}, catalogKB \in {8, 16, 54, 75} :
       LET smallKB == 6
           callKB == 1
           otherServersKB == 30  \* leave the rest of agy's 62KB to direct MCP servers
           baseKB == coreKB + smallKB
           eager == Mutant = "eager-overflow" \/
                    (catalogKB <= 16 /\ baseKB + catalogKB + callKB <= 32)
           exposeCall == ~eager
           sentKB == baseKB + (IF eager THEN catalogKB ELSE 0) + (IF exposeCall THEN callKB ELSE 0)
       IN /\ schemaOverflow' = (schemaOverflow \/ sentKB + otherServersKB > 62)
          /\ deferredCapable' = [deferredCapable EXCEPT ![i] = (eager \/ exposeCall)]
  /\ UNCHANGED <<ph, g, exp, aborted, clock, calls, todo, addedIn, refusedLive, lateRun>>

\* POST /iva/v1/broker/tools/call with the token of turn i: verifyGrant.
\* Post-T3520 grants live as long as their turn (revoked on cancel or endTurn).
\* Mutant "live-ttl" models the pre-T3520 fixed 30-minute expiry while a turn is still live.
AcpVerify(i) ==
  /\ calls[i] = "none"
  /\ g[i] # "none"
  /\ LET ok == g[i] = "valid" /\ (Mutant # "live-ttl" \/ clock <= exp[i]) IN
     /\ calls' = [calls EXCEPT ![i] = IF ok THEN "verified" ELSE "done"]
     /\ g' = [g EXCEPT ![i] = IF ~ok /\ @ = "valid" THEN "gone" ELSE @]
     /\ refusedLive' = (refusedLive \/ (~ok /\ ph[i] = "live" /\ ~aborted[i]))
  /\ UNCHANGED <<ph, exp, aborted, clock, todo, addedIn, lateRun, listed, deferredCapable, schemaOverflow>>

\* After `await webReq.json()`: executeTool refuses an aborted turn (tool-broker.ts:361-363),
\* otherwise the tool runs (tool-broker.ts:390). Mutant no-abort-check drops the refusal.
AcpExecute(i) ==
  /\ calls[i] = "verified"
  /\ calls' = [calls EXCEPT ![i] = "done"]
  /\ LET runs == ~aborted[i] \/ Mutant = "no-abort-check" IN
     lateRun' = (lateRun \/ (runs /\ ph[i] # "live"))
  /\ UNCHANGED <<ph, g, exp, aborted, clock, todo, addedIn, refusedLive, listed, deferredCapable, schemaOverflow>>

\* The tool loop returns (answer, cancelled or failed): finally revokeGrant, endTurn
\* (server.ts:656-659). Mutant no-revoke drops the revoke.
EndTurn(i) ==
  /\ ph[i] \in {"live", "cancelled"}
  /\ ph' = [ph EXCEPT ![i] = "ended"]
  /\ IF Mutant = "no-revoke" THEN UNCHANGED <<g, aborted>> ELSE Revoke(i)
  /\ UNCHANGED <<exp, clock, calls, todo, addedIn, refusedLive, lateRun, listed, deferredCapable, schemaOverflow>>

\* Both turns ended, time ran out and no call is left to answer: the run is over.
Done ==
  /\ \A i \in T : ph[i] = "ended" /\ calls[i] # "verified" /\ (calls[i] = "done" \/ g[i] = "none")
  /\ clock = MaxClock
  /\ UNCHANGED vars

Next ==
  \/ Done
  \/ Tick
  \/ \E i \in T :
       \/ BeginTurn(i) \/ Issue(i) \/ Cancel(i) \/ TodoAdd(i)
       \/ AcpListTools(i) \/ AcpVerify(i) \/ AcpExecute(i) \/ EndTurn(i)

Spec == Init /\ [][Next]_vars

----------------------------------------------------------------------------

\* No tool starts executing after its turn was cancelled or ended.
NoToolAfterEnd == ~lateRun

\* A turn's token stops working when the turn ends.
TokenDiesWithTurn == \A i \in T : ph[i] = "ended" => g[i] # "valid"

\* A tool call the ACP agent makes while its turn is live and not cancelled is served:
\* a long turn does not lose its tools (eve had no such limit).
LiveCallServed == ~refusedLive

\* A todo item the model added in an earlier turn of the session is still in the list the
\* next turn sees (eve: durable session state).
TodoKept == \A i \in T : (g[i] # "none" /\ \E j \in addedIn : j < i) => todo[i]

\* Compact ACP tools/list stays within agy's eager schema budget and keeps deferred
\* connections callable via connection_call (issue #437).
SchemasWithinBudget ==
  /\ ~schemaOverflow
  /\ \A i \in T : listed[i] => deferredCapable[i]
=============================================================================
