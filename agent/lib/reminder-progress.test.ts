import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";

const root = mkdtempSync(join(tmpdir(), "iva-reminder-progress-"));

beforeEach(() => {
  process.env.ASSISTANT_DATA_DIR = mkdtempSync(join(root, "case-"));
});
after(() => rmSync(root, { recursive: true, force: true }));

void test("source failure keeps its own cursor and never resets another source", async () => {
  const progress = await import("#lib/reminder-progress.ts");
  await progress.saveReminderSourceProgress("trap", {
    source: "mail",
    status: "done",
    cursor: "mail-42",
    note: "checked through message 42",
  });
  await progress.saveReminderSourceProgress("trap", {
    source: "telegram:alpha",
    status: "pending",
    cursor: "alpha-10",
  });
  await progress.saveReminderSourceProgress("trap", {
    source: "telegram:alpha",
    status: "failed",
    note: "chat read failed",
  });

  const saved = await progress.readReminderProgress("trap");
  assert.equal(saved?.sources.mail?.status, "done");
  assert.equal(saved?.sources.mail?.cursor, "mail-42");
  assert.equal(saved?.sources["telegram:alpha"]?.status, "failed");
  assert.equal(
    saved?.sources["telegram:alpha"]?.cursor,
    "alpha-10",
    "failure must not erase the unchecked gap cursor",
  );
});

void test("effect keys are idempotent and survive for the next turn prompt", async () => {
  const progress = await import("#lib/reminder-progress.ts");
  const first = await progress.recordReminderEffect("trap", {
    key: "write:promise:42",
    note: "promise card written",
  });
  const second = await progress.recordReminderEffect("trap", {
    key: "write:promise:42",
    note: "duplicate attempt",
  });
  assert.equal(first.alreadyRecorded, false);
  assert.equal(second.alreadyRecorded, true);

  const saved = await progress.readReminderProgress("trap");
  assert.equal(
    saved?.effects["write:promise:42"]?.note,
    "promise card written",
  );
  assert.notEqual(saved, null);
  const prompt = progress.formatReminderProgressForPrompt(saved);
  assert.match(prompt, /write:promise:42/u);
  assert.equal(
    prompt.includes("promise card written"),
    false,
    "prompt carries keys, not journal notes",
  );
});

void test("effect history keeps the newest bounded window", async () => {
  const progress = await import("#lib/reminder-progress.ts");
  for (
    let index = 0;
    index < progress.REMINDER_PROGRESS_EFFECTS_KEEP + 3;
    index++
  ) {
    await progress.recordReminderEffect("trap", {
      key: `effect:${String(index).padStart(3, "0")}`,
    });
  }
  const saved = await progress.readReminderProgress("trap");
  assert.equal(
    Object.keys(saved?.effects ?? {}).length,
    progress.REMINDER_PROGRESS_EFFECTS_KEEP,
  );
  assert.equal(saved?.effects["effect:000"], undefined);
  assert.notEqual(
    saved?.effects[
      `effect:${String(progress.REMINDER_PROGRESS_EFFECTS_KEEP + 2).padStart(3, "0")}`
    ],
    undefined,
  );
});
