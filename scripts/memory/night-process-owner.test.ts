// TLA+ conformance: specs/NightProgress.tla (AttemptsBounded, CoreConsumedAfterCommit, PortionsAppliedOnce, PublishedProgressConsumed, SameResult, SavedNeverAsked, TransientPreservesAttempts, EventuallySettled), specs/NightWriter.tla (FileNeverPartial, ReadyOnlyAfterCommit, HumanEditWins, NoSecondCall, QueueDrains)
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import {
  A,
  DATE,
  commit,
  day,
  daySummaries,
  fixture,
  git,
  night,
  periodReply,
  pinned,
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

void test(
  "night clean: SIGKILL matrix for week, month and year publication",
  { timeout: 60_000 },
  async (t) => {
    const env = pinned("2027-01-06T12:00:00.000Z");
    const files = [
      "weekly/2026-W51.md",
      "monthly/2026-12.md",
      "yearly/2026.md",
    ];
    const answers = [
      periodReply("неделя"),
      periodReply("декабрь"),
      periodReply("год"),
    ];
    const setup = async (context: TestContext) => {
      const fx = await fixture(context);
      daySummaries(
        fx,
        ["14", "15", "16", "17", "18", "19", "20"].map((d) => `2026-12-${d}`),
        "h1",
      );
      commit(fx.vault, "period inputs");
      fx.model.replies = [...answers];
      return fx;
    };
    const reference = await setup(t);
    const trace = join(reference.data, "period-boundaries.txt");
    const complete = await night(reference, null, {
      ...env,
      IVA_TEST_NIGHT_TRACE: trace,
    });
    assert.equal(complete.code, 0, complete.stderr);
    const points = read(trace).trim().split("\n");
    assert.equal(
      points.length,
      12,
      "rename and commit before/after each of three periods",
    );
    const expected = files.map((file) => read(join(reference.vault, file)));
    const outcomes: string[] = [];
    for (const point of points)
      await t.test(point, { timeout: 10_000 }, async (part) => {
        const fx = await setup(part);
        const run = spawnNight(fx, null, {
          ...env,
          IVA_TEST_NIGHT_CRASH: point,
        });
        part.after(() => run.child.kill("SIGKILL"));
        const stopped = await run.result;
        assert.equal(stopped.signal, "SIGKILL", stopped.stderr);
        assert.ok(stopped.stderr.includes(`NIGHT_CRASH ${point}`));
        fx.model.replies = answers.filter(
          (_answer, index) => !existsSync(join(fx.vault, files[index])),
        );
        const resumed = await night(fx, null, env);
        assert.equal(resumed.code, 0, resumed.stderr);
        assert.deepEqual(
          files.map((file) => read(join(fx.vault, file))),
          expected,
        );
        assert.equal(
          git(fx.vault, "status", "--porcelain", "--", ...files),
          "",
        );
        const count = fx.model.prompts.length;
        const repeated = await night(fx, null, env);
        assert.equal(repeated.code, 0, repeated.stderr);
        assert.equal(fx.model.prompts.length, count);
        outcomes.push(point);
        if (process.env.IVA_NIGHT_MATRIX_EVIDENCE)
          writeFileSync(
            `${process.env.IVA_NIGHT_MATRIX_EVIDENCE}.periods.json`,
            JSON.stringify({ points, outcomes }, null, 2),
          );
      });
  },
);
