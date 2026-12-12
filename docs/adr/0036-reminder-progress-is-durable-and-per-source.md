# Reminder progress is durable, per-source and owned by the skill

Owner request, 2026-12-13 (R355, item 5): an interrupted background turn must
continue without duplicates; for the owner's multi-source promise check, failure
of one chat must not reset the mail check and unchecked gaps must not be lost.

## Decision

A reminder task has a small durable seam in `data/reminder-progress.json`. The
seam stores independent entries `source -> {status, cursor, note}` plus recently
completed external effects by idempotency key. Writes go through the
`reminder_progress` tool and are atomic under the existing JSON file lock. A
failed source keeps its previous cursor: that cursor is the beginning of the
unchecked gap. It never modifies another source's entry.

The meaning of a source name, cursor, note and effect key stays in the
`reminder-progress` skill, not in core. The harness has only one input job: when
a reminder row starts its next task turn, `scripts/reminders/fire.ts` reads the
row's saved progress and puts the compact machine-readable block into that
turn's prompt. The model continues from it, does not repeat recorded effect
keys and checks missing or failed gaps. The newest 200 effect keys are kept per
reminder (`REMINDER_PROGRESS_EFFECTS_KEEP`); source cursors are not capped
because they are the resume boundary. Progress rows are swept together with the
reminder row itself, so the file does not become an archive of dead schedules.

External effects are keyed because a crash can land between the effect and the
progress write; no local file can make an arbitrary external write exactly-once.
The skill therefore prefers effects that carry or expose their key, so the next
turn can verify the outcome instead of repeating a write. Delivery of the final
answer remains the existing reminder-row duty and keeps its own stronger
abandoned-retry protection.

## Alternatives rejected

- Resuming the old Eve session wholesale: session history is precise but heavy,
  is reset after normal turns, does not give a compact per-source contract and
  makes every retry pay for the whole interrupted transcript.
- Automatic journaling of every tool call in core: core cannot know which calls
  are independent sources, which result is a cursor, or which external effect is
  idempotent. That meaning belongs to the task procedure, so it belongs in a
  skill.
- Editing the owner's live “promise trap” reminder or its data: explicitly out
  of bounds. This product mechanism serves any reminder with several sources.
- Changing the existing retry lifecycle in this task: abandoned firings already
  have a silent retry path. The progress block is present on that retry and on
  every later task turn of the same row. This intentionally narrows the older
  byte-identical retry rule: without saved progress the retry input is still
  unchanged; with progress the durable block is the one deliberate difference.
  Widening which failures are retried is a separate lifecycle decision.

## Consequences

- `reminder_progress` is available only to bearer-authenticated `reminder`
  and `signal` turns. It validates shapes and sizes but deliberately does not interpret
  source-specific cursors.
- A recurring reminder can keep source cursors after a successful turn. That is
  intentional overlap-aware incremental state, not an error; a source may still
  be re-read with overlap when correctness requires it.
- The file is operational state, not Vault memory. It is small, bounded in its
  effect window, and must not be edited as a substitute for fixing the model's
  procedure.
- `specs/ReminderProgress.tla` models the resume contract: no repeated keyed
  external effect, gaps are not dropped, and a failed source cannot reset
  another source. Mutants cover each removed guarantee.
