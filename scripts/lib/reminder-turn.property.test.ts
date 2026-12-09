/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// Свойство редуктора событий хода: терминальный итог ядра один и липкий, статус берётся с
// последней границы сессии, внешняя отмена липкая, а мусорные события не бросают. Якоря
// контракта — в reminder-turn.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { reduceTurnEvents } from "./reminder-turn.ts";

const EVENT_TYPES = [
  "step.started",
  "message.appended",
  "message.completed",
  "session.waiting",
  "session.completed",
  "session.failed",
  "turn.completed",
  "turn.failed",
  "turn.cancelled",
  "zzz.unknown",
] as const;

const boundaryStatus = {
  "session.waiting": "waiting",
  "session.completed": "completed",
  "session.failed": "failed",
} as const;

const terminalTypes = new Set(["turn.completed", "turn.failed", "turn.cancelled"]);

const validOutcome = fc.oneof(
  fc.record({ kind: fc.constant("text"), text: fc.string() }),
  fc.record({ kind: fc.constant("none"), note: fc.string() }),
  fc.record({ kind: fc.constant("failed"), reason: fc.string() }),
);

const event = fc.record({
  type: fc.constantFrom(...EVENT_TYPES),
  data: fc.oneof(
    fc.constant(undefined),
    fc.record({ outcome: validOutcome }),
    fc.record({ outcome: fc.constant(null) }),
    fc.record({ message: fc.string() }),
  ),
});

test("reduceTurnEvents never throws and keeps the first terminal core outcome", () => {
  fc.assert(
    fc.property(fc.array(event, { maxLength: 30 }), (events) => {
      const result = reduceTurnEvents(events);

      let expectedStatus: string | undefined;
      let expectedCancelled = false;
      let firstTerminal: (typeof events)[number] | undefined;
      for (const item of events) {
        if (terminalTypes.has(item.type)) firstTerminal ??= item;
        if (item.type === "turn.cancelled") expectedCancelled = true;
        const status = boundaryStatus[item.type as keyof typeof boundaryStatus];
        if (status !== undefined) expectedStatus = status;
      }

      assert.equal(result.status, expectedStatus);
      assert.equal(result.cancelled, expectedCancelled);
      if (firstTerminal === undefined) {
        assert.equal(result.outcome, undefined);
        return;
      }
      const outcome = (
        firstTerminal.data as { readonly outcome?: unknown } | undefined
      )?.outcome;
      if (
        typeof outcome === "object" &&
        outcome !== null &&
        "kind" in outcome &&
        ["text", "none", "failed"].includes(String(outcome.kind))
      ) {
        assert.equal(result.outcome?.kind, outcome.kind);
      } else {
        assert.deepEqual(result.outcome, {
          kind: "failed",
          reason: "the turn ended without its core outcome",
          ...(firstTerminal.type === "turn.cancelled" ? { cancelled: true } : {}),
        });
      }
    }),
    { numRuns: 200 },
  );
});
