# The turn step ceiling warns and gives coyote time; runaway protection is separate

Owner decision, 2026-12-13 (W1428): «вынести хардкод в настройки, чтобы можно было
легко его поменять и не делать лимит детским а дать coyote time модели,
предупреждать о превышении, а не блокировать».

## Decision

A turn's step ceiling is a soft ceiling. Crossing it does not end the turn and does
not remove tools. Near the ceiling the model sees how many steps remain; after it the
model receives coyote steps with tools and is asked to finish. When coyote time is
over the warning becomes stronger, but the soft ceiling still does not cut the turn.

The protection against a looping model is separate: a hard runaway-insurance step,
derived as `ceiling + coyoteSteps + runawayMarginSteps`. Only that step removes
executable tools and asks for the partial outcome. By default it omits all tool
schemas. A provider verified to honor `tool_choice: "none"` (Codex) may retain
the schemas for prefix reuse, without execution handlers. Claude by subscription
ignores tool choice and receives no schemas. The step's completion carries
`turn.completed.reason = "runaway-protection"`, so the turn never ends with dangling
tool calls. The owner's `/stop` is unchanged. The 4,000,000 input-token marker is
outside this decision and unchanged.

The numbers live in `data/settings.json` and are read fresh for every turn — no
rebuild or restart:

```json
{
  "turnSteps": {
    "ceilings": {
      "chat": 120,
      "watch": 100,
      "brief": 120,
      "insight": 100,
      "reminder": 100,
      "signal": 100,
      "alert": 100,
      "helper": 160
    },
    "coyoteSteps": 30,
    "runawayMarginSteps": 130
  }
}
```

Every field is optional. An invalid field falls back to its default while valid
neighbouring fields stay in force. `runawayMarginSteps` is a margin rather than an
absolute step number, so the insurance remains beyond the chosen ceiling and coyote
time when the ceiling is edited.

## Default values

The old 40/60/80 ceilings were chosen for short chores and repeatedly cut real work
(reminders hit 40). The new defaults roughly double the working room while keeping a
difference by responsibility: autonomous Watch, Insight, Reminder, Signal and Alert
turns get 100 steps; the synthesis-heavy Brief and the interactive chat get 120; a
Helper gets 160 because it owns long multi-tool work. Thirty coyote steps are enough
to close an open file write, summarise evidence and send the outcome without making
the warning immediate noise. A 130-step runaway margin puts insurance at 260–320
total steps, far beyond the expected end of coyote time, while still bounding a model
that ignores every warning. Per-step compaction and all existing token accounting are unchanged; cumulative token enforcement is outside this decision.

## Alternatives rejected

- Keeping the hard ceiling and only moving its numbers to settings: contradicts the
  owner's “warn, do not block”.
- Ending the turn exactly when coyote steps end: would make the same childish hard
  cut one step later and punish a model that is close to finishing.
- Repeat-identical-tool-call detection as the first protection: attractive, but
  legitimate polling and retries can repeat a call. The hard insurance margin is the
  smallest correct mechanism; repeat detection can be added later as a nearer,
  semantic guard.
- Editing the numbers through a new CLI command: settings are already the live
  runtime surface used by proactive and language. This task does not add another
  command surface; operators edit `data/settings.json` atomically on the host.

## Consequences

- `reason: "step-limit"` is no longer emitted for the soft ceiling because the soft
  ceiling never finishes a turn. Consumers that mark a helper's ceiling outcome read
  `"runaway-protection"`; old journals with `"step-limit"` remain readable.
- A model can continue past its ceiling and spend more tokens. That is the explicit
  coyote-time trade-off; the hard runaway step bounds the number of model calls.
- The legacy static `maxStepsPerTurn` core embedder setting remains a hard ceiling
  for tests and external embeddings, but Iva itself uses only `turnStepPolicy` fed
  from settings.
