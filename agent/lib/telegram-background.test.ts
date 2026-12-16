// TLA+ conformance: specs/BackgroundReply.tla (Bounded, ConfirmedOnly, RecentWatch, ReplyHasTurn)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import fc from "fast-check";
import { acquireFileLock, releaseFileLock } from "./fs-atomic.ts";
import {
  BACKGROUND_RECEIPTS,
  backgroundOrigin,
  recentWatch,
  rememberBackgroundMessage,
} from "./telegram-background.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "iva-receipts-"));
  process.env.ASSISTANT_DATA_DIR = dir;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const route = { botId: "123", chatId: "777" };
const row = {
  ...route,
  origin: "watch",
  sessionId: "s",
  turnId: "turn_0",
} as const;

void test("only the newest bounded receipts survive in a fresh process", async () => {
  for (let messageId = 1; messageId <= BACKGROUND_RECEIPTS + 1; messageId++) {
    await rememberBackgroundMessage(
      { ...row, messageId, sessionId: `s${messageId}` },
      "x".repeat(5000),
    );
  }
  const result = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { backgroundOrigin, recentWatch } from "./agent/lib/telegram-background.ts";
    const read = (id) => backgroundOrigin("123", "777", id)?.sessionId;
    const watch = recentWatch("123", "777");
    console.log(JSON.stringify([read("1"), read("2"), watch.sessionId, watch.preview.length]));
  `,
    ],
    { encoding: "utf8" },
  );
  assert.deepEqual(JSON.parse(result), [
    null,
    "s2",
    `s${BACKGROUND_RECEIPTS + 1}`,
    480,
  ]);
});

void test("colliding message IDs stay local to the bot and chat across competing writes", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 1_000_000 }),
      fc.constantFrom("brief", "reminder"),
      async (messageId, origin) => {
        await Promise.all([
          rememberBackgroundMessage({ ...row, messageId }, "watch"),
          rememberBackgroundMessage(
            { ...row, botId: "124", messageId, origin },
            "",
          ),
          rememberBackgroundMessage(
            { ...row, chatId: "778", messageId, sessionId: "other" },
            "other",
          ),
        ]);
        const id = String(messageId);
        assert.equal(backgroundOrigin("123", "777", id)?.origin, "watch");
        assert.equal(backgroundOrigin("124", "777", id)?.origin, origin);
        assert.equal(backgroundOrigin("123", "778", id)?.sessionId, "other");
        assert.equal(backgroundOrigin("124", "778", id), undefined);
      },
    ),
    { numRuns: 10 },
  );
});

void test('deterministic counterexample [1, "reminder"]: a locked index keeps colliding confirmed receipts', async () => {
  const held = await acquireFileLock(
    join(dir, "telegram-background.json.lock"),
    {
      timeoutMs: 1000,
      retryMs: 5,
    },
  );
  assert.ok(held);
  try {
    await Promise.all([
      rememberBackgroundMessage({ ...row, messageId: 1 }, "watch"),
      rememberBackgroundMessage(
        { ...row, botId: "124", messageId: 1, origin: "reminder" },
        "",
      ),
    ]);
    assert.equal(backgroundOrigin("123", "777", "1")?.origin, "watch");
    assert.equal(backgroundOrigin("124", "777", "1")?.origin, "reminder");
  } finally {
    releaseFileLock(held);
  }
});

void test(
  "a receipt spill failure falls back to the writable index without losing either bot's confirmation",
  {
    skip:
      process.getuid?.() === 0 ? "root bypasses file permission bits" : false,
  },
  async (t) => {
    t.mock.method(console, "warn", () => undefined);
    const spool = join(dir, "telegram-background.json.receipts");
    await rememberBackgroundMessage({ ...row, messageId: 1 }, "A");
    mkdirSync(spool, { recursive: true });
    chmodSync(spool, 0o500);
    try {
      await rememberBackgroundMessage(
        { ...row, botId: "124", messageId: 1, origin: "reminder" },
        "",
      );
    } finally {
      chmodSync(spool, 0o700);
    }
    assert.equal(backgroundOrigin("123", "777", "1")?.origin, "watch");
    assert.equal(backgroundOrigin("124", "777", "1")?.origin, "reminder");

    await rememberBackgroundMessage(
      { ...row, messageId: 2, origin: "brief" },
      "",
    );
    assert.equal(backgroundOrigin("123", "777", "1")?.origin, "watch");
    assert.equal(backgroundOrigin("124", "777", "1")?.origin, "reminder");
    assert.equal(backgroundOrigin("123", "777", "2")?.origin, "brief");
  },
);

void test("a newer Brief displaces a hint, not the quoted Watch, even with a late writer", async () => {
  await rememberBackgroundMessage(
    { ...row, origin: "brief", messageId: 2 },
    "",
  );
  await rememberBackgroundMessage({ ...row, messageId: 1 }, "older");
  assert.equal(recentWatch("123", "777"), null);
  assert.equal(backgroundOrigin("123", "777", "1")?.origin, "watch");
});

void test("an unreadable index neither manufactures context nor drops a confirmed receipt", async (t) => {
  const path = join(dir, "telegram-background.json");
  const warn = t.mock.method(console, "warn", () => undefined);
  writeFileSync(path, "broken");
  assert.equal(recentWatch("123", "777"), null);
  assert.equal(backgroundOrigin("123", "777", "1"), undefined);
  rmSync(path);
  mkdirSync(path);
  await rememberBackgroundMessage({ ...row, messageId: 1 }, "text");
  assert.ok(warn.mock.callCount() > 0);
  assert.equal(backgroundOrigin("123", "777", "1")?.origin, "watch");
});
