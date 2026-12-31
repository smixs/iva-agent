// TLA+ conformance: specs/NightProgress.tla (AttemptsBounded, CoreConsumedAfterCommit, PortionsAppliedOnce, PublishedProgressConsumed, SameResult, SavedNeverAsked, TransientPreservesAttempts, EventuallySettled), specs/NightWriter.tla (FileNeverPartial, ReadyOnlyAfterCommit, HumanEditWins, NoSecondCall, QueueDrains)
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import {
  A,
  DATE,
  day,
  fixture,
  night,
  read,
  spawnNight,
  summary,
} from "../fixtures/night-process-harness.ts";

void test("owner edit window: cached summary hashes preserve arbitrary owner text", async (t) => {
  const { summaryText, prefixHash } = await import("./night-input.ts");
  const { textHash } = await import("../../agent/lib/core-write.ts");
  const seed = 20261020;
  t.diagnostic(`fast-check seed=${seed}`);
  await fc.assert(
    fc.asyncProperty(fc.string(), fc.string(), async (before, edit) => {
      const fx = await fixture(t);
      day(fx, "## 10:00 [text]\nПросто день\n");
      const previous = summaryText(
        { type: "daily-summary" },
        `# Before\n${before}\n`,
      );
      const owner = summaryText(
        { type: "daily-summary" },
        `# Owner\n${edit}\n`,
      );
      mkdirSync(join(summary(fx), ".."), { recursive: true });
      writeFileSync(summary(fx), previous);
      const cache = join(fx.data, "memory/night", `${DATE}.json`);
      mkdirSync(join(cache, ".."), { recursive: true });
      writeFileSync(
        cache,
        JSON.stringify({
          v: 1,
          date: DATE,
          through: 0,
          prefixHash: prefixHash([], 0),
          touched: [],
          core: [],
          pass: {
            from: 0,
            upto: 1,
            created: {},
            b: {},
            summaryHash: textHash(previous),
          },
        }),
      );
      fx.model.replies = [A()];
      const held = fx.model.hold(1);
      const run = spawnNight(fx);
      await held.reached;
      writeFileSync(summary(fx), owner);
      held.release();
      for (const result of [await run.result, await night(fx, null)]) {
        assert.equal(result.code, 0, result.stderr);
        assert.equal(read(summary(fx)), owner);
        assert.match(result.stderr, /день ждёт владельца/u);
      }
      assert.equal(fx.model.prompts.length, 1);
    }),
    { seed, numRuns: 100 },
  );
});
