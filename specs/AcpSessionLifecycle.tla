---- MODULE AcpSessionLifecycle ----
\* Concurrent lifecycle of agent/lib/antigravity-acp.ts managing ACP v1 sessions
\* over a persistent/restartable `agy acp` child process for multiple logical eve
\* sessions (ADR-0034).
\*
\* Model actions -> code:
\*   StartProcess        ensureClient(): spawn `agy acp`, run ACP `initialize` handshake
\*   CrashProcess        unexpected child exit / broken stdio pipe; in-flight prompts abort,
\*                       persisted ACP session ids may become stale across restart
\*   ExpireMapping       persisted ACP session id evicted/invalidated outside Iva
\*   StartTurn           per-session lock -> `session/new` (mapping = "none") or
\*                       `session/resume` (mapping = "valid" | "stale")
\*   ResumeOk            `session/resume` succeeds for a valid id -> starts `session/prompt`
\*   ResumeFail          `session/resume` rejects a stale id -> fallback to `session/new`
\*                       (or wedges the session when SkipResumeFallback = TRUE)
\*   CancelResuming      cancellation arrives while awaiting `session/resume`
\*   CompleteTurn        `session/prompt` finishes normally and releases the session lock
\*   CancelTurn          AbortSignal / `/stop` requests `session/cancel` for an active turn
\*   SettleCancel        `session/cancel` settles and clears the in-flight turn
\*                       (or returns early leaving an orphan when SkipCancelCleanup = TRUE)
\*   CancelTimeoutKill   unresponsive `session/cancel` kills the child process cleanly
\*
\* Fault-injection switches (all FALSE in the passing config; each negative config sets
\* exactly one to TRUE to verify TLC catches the corresponding invariant violation):
\*   SkipSessionLock      bypass per-session serialization -> violates SingleActiveTurn
\*   SkipResumeFallback   do not fall back to `session/new` on stale id -> violates NoStuckOnStaleResume
\*   SkipCancelCleanup    settle cancel without cleaning up the active prompt -> violates NoOrphanAfterCancel
\*   AllowDualStdioPlugin spawn direct stdio plugin even when HTTP proxy is live (#437) -> violates SinglePluginOwner
EXTENDS Naturals

CONSTANTS
  SkipSessionLock,
  SkipResumeFallback,
  SkipCancelCleanup,
  AllowDualStdioPlugin

ASSUME {SkipSessionLock, SkipResumeFallback, SkipCancelCleanup, AllowDualStdioPlugin} \subseteq BOOLEAN

Sessions == {"s1", "s2"}
MaxTurns == 3
MaxCrashes == 1

VARIABLES
  proc,          \* "down" | "ready" | "crashed"
  mapping,       \* [Sessions -> {"none", "valid", "stale"}]
  active,        \* [Sessions -> 0..2] in-flight `session/prompt` count per eve session
  turnPhase,     \* [Sessions -> {"idle", "resuming", "prompting", "cancelling"}]
  cancelPending, \* [Sessions -> BOOLEAN] cancellation requested, awaiting settlement
  orphan,        \* [Sessions -> BOOLEAN] turn abandoned running after cancel settled
  stuck,         \* [Sessions -> BOOLEAN] session permanently wedged on stale ACP id
  turns,           \* [Sessions -> 0..MaxTurns] bounded turn counter per session
  crashes,         \* 0..MaxCrashes bounded child crash/kill counter
  proxyLive,       \* BOOLEAN: external `iva-mcp-*` HTTP proxy unit is alive on loopback
  pluginTransport  \* "none" | "proxy" | "stdio" | "both" (issue #437: "both" = dual spawn)

vars == <<proc, mapping, active, turnPhase, cancelPending, orphan, stuck, turns, crashes, proxyLive, pluginTransport>>

NextPluginTransport ==
  IF proxyLive
  THEN IF AllowDualStdioPlugin THEN "both" ELSE "proxy"
  ELSE "stdio"

Init ==
  /\ proc = "down"
  /\ mapping = [s \in Sessions |-> "none"]
  /\ active = [s \in Sessions |-> 0]
  /\ turnPhase = [s \in Sessions |-> "idle"]
  /\ cancelPending = [s \in Sessions |-> FALSE]
  /\ orphan = [s \in Sessions |-> FALSE]
  /\ stuck = [s \in Sessions |-> FALSE]
  /\ turns = [s \in Sessions |-> 0]
  /\ crashes = 0
  /\ proxyLive \in BOOLEAN
  /\ pluginTransport = "none"

StartProcess ==
  /\ proc \in {"down", "crashed"}
  /\ proc' = "ready"
  /\ UNCHANGED <<mapping, active, turnPhase, cancelPending, orphan, stuck, turns, crashes, proxyLive, pluginTransport>>

ToggleProxy ==
  /\ proxyLive' = ~proxyLive
  /\ UNCHANGED <<proc, mapping, active, turnPhase, cancelPending, orphan, stuck, turns, crashes, pluginTransport>>

CrashProcess ==
  /\ proc = "ready"
  /\ crashes < MaxCrashes
  /\ proc' = "crashed"
  /\ crashes' = crashes + 1
  /\ active' = [s \in Sessions |-> 0]
  /\ turnPhase' = [s \in Sessions |-> "idle"]
  /\ cancelPending' = [s \in Sessions |-> FALSE]
  /\ orphan' = [s \in Sessions |-> FALSE]
  /\ mapping' = [s \in Sessions |-> IF mapping[s] = "valid" THEN "stale" ELSE mapping[s]]
  /\ pluginTransport' = "none"
  /\ UNCHANGED <<stuck, turns, proxyLive>>

ExpireMapping(s) ==
  /\ proc = "ready"
  /\ turnPhase[s] \in {"idle", "resuming"}
  /\ active[s] = 0
  /\ mapping[s] = "valid"
  /\ mapping' = [mapping EXCEPT ![s] = "stale"]
  /\ UNCHANGED <<proc, active, turnPhase, cancelPending, orphan, stuck, turns, crashes, proxyLive, pluginTransport>>

StartTurn(s) ==
  /\ proc = "ready"
  /\ turns[s] < MaxTurns
  /\ ~stuck[s]
  /\ IF SkipSessionLock
     THEN turnPhase[s] \in {"idle", "prompting"} /\ active[s] < 2
     ELSE turnPhase[s] = "idle" /\ active[s] = 0 /\ ~cancelPending[s]
  /\ turns' = [turns EXCEPT ![s] = @ + 1]
  /\ IF mapping[s] \in {"valid", "stale"} /\ turnPhase[s] = "idle"
     THEN /\ turnPhase' = [turnPhase EXCEPT ![s] = "resuming"]
          /\ UNCHANGED <<mapping, active, pluginTransport>>
     ELSE /\ mapping' = [mapping EXCEPT ![s] = "valid"]
          /\ turnPhase' = [turnPhase EXCEPT ![s] = "prompting"]
          /\ active' = [active EXCEPT ![s] = @ + 1]
          /\ pluginTransport' = NextPluginTransport
  /\ UNCHANGED <<proc, cancelPending, orphan, stuck, crashes, proxyLive>>

ResumeOk(s) ==
  /\ proc = "ready"
  /\ turnPhase[s] = "resuming"
  /\ mapping[s] = "valid"
  /\ active[s] < 2
  /\ turnPhase' = [turnPhase EXCEPT ![s] = "prompting"]
  /\ active' = [active EXCEPT ![s] = @ + 1]
  /\ UNCHANGED <<proc, mapping, cancelPending, orphan, stuck, turns, crashes, proxyLive, pluginTransport>>

ResumeFail(s) ==
  /\ proc = "ready"
  /\ turnPhase[s] = "resuming"
  /\ mapping[s] = "stale"
  /\ IF SkipResumeFallback
     THEN /\ stuck' = [stuck EXCEPT ![s] = TRUE]
          /\ turnPhase' = [turnPhase EXCEPT ![s] = "idle"]
          /\ UNCHANGED <<mapping, active, pluginTransport>>
     ELSE /\ mapping' = [mapping EXCEPT ![s] = "valid"]
          /\ turnPhase' = [turnPhase EXCEPT ![s] = "prompting"]
          /\ active' = [active EXCEPT ![s] = @ + 1]
          /\ pluginTransport' = NextPluginTransport
          /\ UNCHANGED stuck
  /\ UNCHANGED <<proc, cancelPending, orphan, turns, crashes, proxyLive>>

CancelResuming(s) ==
  /\ proc = "ready"
  /\ turnPhase[s] = "resuming"
  /\ turnPhase' = [turnPhase EXCEPT ![s] = "idle"]
  /\ UNCHANGED <<proc, mapping, active, cancelPending, orphan, stuck, turns, crashes, proxyLive, pluginTransport>>

CompleteTurn(s) ==
  /\ proc = "ready"
  /\ turnPhase[s] = "prompting"
  /\ active[s] > 0
  /\ active' = [active EXCEPT ![s] = @ - 1]
  /\ turnPhase' = [turnPhase EXCEPT ![s] = IF active[s] = 1 THEN "idle" ELSE "prompting"]
  /\ UNCHANGED <<proc, mapping, cancelPending, orphan, stuck, turns, crashes, proxyLive, pluginTransport>>

CancelTurn(s) ==
  /\ proc = "ready"
  /\ turnPhase[s] = "prompting"
  /\ active[s] > 0
  /\ ~cancelPending[s]
  /\ turnPhase' = [turnPhase EXCEPT ![s] = "cancelling"]
  /\ cancelPending' = [cancelPending EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<proc, mapping, active, orphan, stuck, turns, crashes, proxyLive, pluginTransport>>

SettleCancel(s) ==
  /\ proc = "ready"
  /\ turnPhase[s] = "cancelling"
  /\ cancelPending[s]
  /\ cancelPending' = [cancelPending EXCEPT ![s] = FALSE]
  /\ turnPhase' = [turnPhase EXCEPT ![s] = "idle"]
  /\ IF SkipCancelCleanup
     THEN /\ orphan' = [orphan EXCEPT ![s] = TRUE]
          /\ UNCHANGED active
     ELSE /\ active' = [active EXCEPT ![s] = 0]
          /\ UNCHANGED orphan
  /\ UNCHANGED <<proc, mapping, stuck, turns, crashes, proxyLive, pluginTransport>>

CancelTimeoutKill(s) ==
  /\ proc = "ready"
  /\ turnPhase[s] = "cancelling"
  /\ cancelPending[s]
  /\ ~SkipCancelCleanup
  /\ crashes < MaxCrashes
  /\ proc' = "down"
  /\ crashes' = crashes + 1
  /\ active' = [x \in Sessions |-> 0]
  /\ turnPhase' = [x \in Sessions |-> "idle"]
  /\ cancelPending' = [x \in Sessions |-> FALSE]
  /\ mapping' = [x \in Sessions |-> IF mapping[x] = "valid" THEN "stale" ELSE mapping[x]]
  /\ pluginTransport' = "none"
  /\ UNCHANGED <<orphan, stuck, turns, proxyLive>>

Next ==
  \/ StartProcess
  \/ ToggleProxy
  \/ CrashProcess
  \/ \E s \in Sessions :
       \/ ExpireMapping(s)
       \/ StartTurn(s)
       \/ ResumeOk(s)
       \/ ResumeFail(s)
       \/ CancelResuming(s)
       \/ CompleteTurn(s)
       \/ CancelTurn(s)
       \/ SettleCancel(s)
       \/ CancelTimeoutKill(s)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ proc \in {"down", "ready", "crashed"}
  /\ mapping \in [Sessions -> {"none", "valid", "stale"}]
  /\ active \in [Sessions -> 0..2]
  /\ turnPhase \in [Sessions -> {"idle", "resuming", "prompting", "cancelling"}]
  /\ cancelPending \in [Sessions -> BOOLEAN]
  /\ orphan \in [Sessions -> BOOLEAN]
  /\ stuck \in [Sessions -> BOOLEAN]
  /\ turns \in [Sessions -> 0..MaxTurns]
  /\ crashes \in 0..MaxCrashes
  /\ proxyLive \in BOOLEAN
  /\ pluginTransport \in {"none", "proxy", "stdio", "both"}

SingleActiveTurn ==
  \A s \in Sessions : active[s] <= 1

NoStuckOnStaleResume ==
  \A s \in Sessions : ~stuck[s]

NoOrphanAfterCancel ==
  \A s \in Sessions :
    /\ ~orphan[s]
    /\ (~cancelPending[s] /\ turnPhase[s] = "idle") => active[s] = 0

ProcessDownHasNoActiveTurn ==
  proc # "ready" => \A s \in Sessions : active[s] = 0 /\ ~cancelPending[s]

SinglePluginOwner ==
  pluginTransport # "both"

====
