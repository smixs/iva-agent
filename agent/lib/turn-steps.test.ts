import assert from "node:assert/strict";
import test from "node:test";
import { legacyTurnStepPolicy, runawayStepOf, sanitizeTurnStepPolicy } from "eve/core/step-ceiling";
import { parseTurnSteps, turnStepPolicyFromSettings } from "./turn-steps.ts";

void test("turnSteps defaults are the long-task ceilings and every kind is covered", () => {
  const parsed = parseTurnSteps({}, () => {});
  assert.deepEqual(parsed, {
    ceilings: {
      chat: 120,
      watch: 100,
      brief: 120,
      insight: 100,
      reminder: 100,
      signal: 100,
      alert: 100,
      helper: 160,
    },
    coyoteSteps: 30,
    runawayMarginSteps: 130,
  });
  assert.deepEqual(turnStepPolicyFromSettings({}, "reminder"), {
    ceilingSteps: 100,
    coyoteSteps: 30,
    runawayMarginSteps: 130,
  });
});

void test("turnSteps settings override one kind and keep neighbours", () => {
  const settings = {
    turnSteps: {
      ceilings: { reminder: 7, helper: 9 },
      coyoteSteps: 3,
      runawayMarginSteps: 4,
    },
  };
  assert.deepEqual(turnStepPolicyFromSettings(settings, "reminder"), {
    ceilingSteps: 7,
    coyoteSteps: 3,
    runawayMarginSteps: 4,
  });
  assert.equal(turnStepPolicyFromSettings(settings, "watch").ceilingSteps, 100);
  assert.equal(turnStepPolicyFromSettings(settings, "helper").ceilingSteps, 9);
  assert.equal(
    turnStepPolicyFromSettings(settings, "unknown").ceilingSteps,
    120,
  );
});

void test("turnSteps invalid fields fall back field by field", () => {
  const lines: string[] = [];
  const parsed = parseTurnSteps(
    {
      turnSteps: {
        ceilings: { reminder: 0, watch: 12 },
        coyoteSteps: "30",
        runawayMarginSteps: -1,
      },
    },
    (line) => lines.push(line),
  );
  assert.equal(parsed.ceilings.reminder, 100);
  assert.equal(parsed.ceilings.watch, 12);
  assert.equal(parsed.coyoteSteps, 30);
  assert.equal(parsed.runawayMarginSteps, 130);
  assert.equal(lines.length, 3);
});

void test("a valid reminder ceiling moves runaway protection without changing the chat policy", () => {
  const chat = turnStepPolicyFromSettings({}, "chat");
  const defaults = turnStepPolicyFromSettings({}, "reminder");
  const margin = defaults.coyoteSteps + defaults.runawayMarginSteps;
  for (let reminder = 1; reminder <= 10_000; reminder++) {
    const settings = { turnSteps: { ceilings: { reminder } } };
    const policy = turnStepPolicyFromSettings(settings, "reminder");
    assert.equal(policy.ceilingSteps, reminder);
    assert.equal(runawayStepOf(policy), reminder + margin);
    assert.deepEqual(turnStepPolicyFromSettings(settings, "chat"), chat);
  }
  for (const invalid of [0, 10_001]) {
    const parsed = parseTurnSteps(
      { turnSteps: { ceilings: { reminder: invalid } } },
      () => {},
    );
    assert.equal(parsed.ceilings.reminder, defaults.ceilingSteps);
  }
});

void test("core keeps an explicit legacy maxSteps ceiling hard, without coyote time", () => {
  const legacy = legacyTurnStepPolicy(2);
  assert.deepEqual(sanitizeTurnStepPolicy(legacy, {
    ceilingSteps: 120,
    coyoteSteps: 30,
    runawayMarginSteps: 130,
  }), legacy);
  assert.equal(runawayStepOf(legacy), 2);
});
