---
name: reminder-progress
description: "Use inside a Reminder task that checks several sources or writes anything outside its final answer, especially after an interrupted turn; keeps per-source cursors and effect keys durable so the next turn continues without repeats."
---

# Reminder progress

A reminder turn can be interrupted by the owner, the provider, a process restart, a token ceiling or runaway protection. Durable progress is the resume input for the next turn. Save it as soon as a fact becomes true; a note kept only in the conversation dies with the turn.

## State shape

`reminder_progress` stores one independent entry per source:

- `source`: stable name you choose, for example `telegram:family` or `mail:inbox`.
- `cursor`: the source-specific point checked through — message id, timestamp, offset or another exact boundary.
- `status`: `done` when the current gap is checked, `pending` when part of it is checked, `failed` when reading failed before the gap closed.
- `note`: one short fact needed to resume, not a transcript.

External effects use stable idempotency keys: `write:promise:<id>`, `send:digest:<date>`, `mark:source:<message-id>`. A key names one real-world action once.

## Procedure

1. Read the durable block already present in the reminder prompt. Treat recorded effect keys as already done. Treat a missing or `failed` source as an unchecked gap starting at its cursor. For a `done` source, start after its cursor, with only the overlap the source needs for correctness.
2. Check one or more sources to exact boundaries, then save them with `reminder_progress` (prefer `action: "batch"` with `updates: [...]` when saving multiple sources or effects in one call instead of calling the tool repeatedly):

```json
{
  "action": "batch",
  "reminderId": "<reminder id from the prompt>",
  "updates": [
    { "kind": "source", "source": "mail:inbox", "status": "done", "cursor": "message-42", "note": "through 2026-12-13 01:00 UTC" },
    { "kind": "effect", "key": "write:promise:42", "note": "promise card written" }
  ]
}
```

For a single update, `action: "source"` or `action: "effect"` works the same way. Use `pending` when the boundary is partial. When reading fails, call the same tool with `status: "failed"` and the first unchecked cursor; with no earlier cursor that is the start of the window you were checking. Omit `cursor` only when the saved entry already has it. A failure never lowers a cursor and never touches another source.
3. Choose the effect key before the write. Make the write itself carry or honour that key when the target supports it; otherwise check the target for that key before writing. Complete one external write, then immediately record its key:

```json
{
  "action": "effect",
  "reminderId": "<reminder id from the prompt>",
  "key": "write:promise:42",
  "note": "promise card written"
}
```

If the process can die between the write and this record, the same key is what lets the next attempt collapse into one real-world effect or verify the outcome before trying. If `alreadyRecorded` is true, continue without repeating that action. External write tools journaled by Owner action confirmation (ADR-0039) also persist write-ahead `uncertain` / `confirmed` operation keys in `data/owner-action-ops.json` and reconcile before any repeat; pass a stable `operation_key` when calling an external write tool so code can deduplicate, sync its effect key automatically and avoid a second owner warning.
4. Finish with every source either checked or explicitly left with a durable `failed`/`pending` cursor. The final text says what was done and what remains; the code delivers that final text.
