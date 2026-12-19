---
name: background-check
description: "Use when checking a long-running external job from a Reminder or a chat, or diagnosing a background job that stopped, including an interrupted memory night."
---

# Check a background job

A check observes a job; it does not keep a model turn open until the job finishes.

1. Read a bounded status snapshot: the job's checkpoint/progress file, a short tail
   of its log, or `systemctl --user show <unit> -p ActiveState -p SubState -p Result -p ExecMainStatus`.
   For the cause, read `journalctl --user -u <unit> -n 50 --no-pager`.
   A PID alone does not prove progress or completion. Use a short
   tool timeout; no `sleep`, `tail -f`, status checks in a loop or wait for process exit.
2. Return the observed state and its evidence: completed, still running, failed
   or unknown. Still running means say what remains; never report it as complete.
   A failed job is your work, not the owner's news (ADR-0040): go to step 3 and
   repair or resume it yourself; the owner gets only the result or exactly the
   step only the owner can take, never the failure text.
   Stop checking after that snapshot. A Reminder returns the status as its final
   text: code automatically delivers it to the owner's chat via Outbox and
   outbound-Gate (sending that same status report yourself risks delivering a
   duplicate; any separate external action requires an active confirmed Owner
   action authority verified by code). Do not invent a keepalive or
   create another Reminder inside that turn. Arrange a later check only in the
   owner's chat, if asked.
3. A failed custom script: preserve its output and resume checkpoint, find the
   failing input and the cause, then fix the input and resume. Colliding PDF
   basenames need a job-owned temporary directory and unique paths per input,
   not overwriting `/tmp/<basename>`. A restart can repeat external side effects:
   resume only when it is safe; a step that needs the owner's authorization is the
   one thing you ask for.
4. An interrupted `memory-night`: read `iva diagnose` and its Schedules section, the failed job's log, the raw
   day in `vault/daily/` and its cache in `data/memory/night/`. A day not processed
   that night is not proof that a Card was deleted. The next night resumes an
   unfinished day from its cache. Never delete that cache, raw days or Cards to
   repair a provider timeout; never switch the night model behind the owner's
   back. Restore the configured provider, then check the next run. `iva jobs ack`
   acknowledges a failure; it does not perform the missing work. If bytes are
   actually missing, preserve the files and Git evidence and load `report-problem`.
   The night raises its own model limits and Git wait within `iva night show`; leave caches and limits intact, and at a ceiling ask the owner to raise it with `iva night set`.

Existing Watch and Brief read failures of user timer services and installed
plugin/MCP services. They do not supervise arbitrary detached processes, detect
a hung but live process, or restart a custom script. Keep a persistent capability
in a plugin, and use a Routine for recurring work; do not build another scheduler
or watchdog in the chat. A Watch failure comes to you as a wake: fix it yourself
as `watch` says, without asking the owner.
