import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dataDir = mkdtempSync(join(tmpdir(), "iva-telegram-presence-"));
process.env.ASSISTANT_DATA_DIR = dataDir;
process.on("exit", () => rmSync(dataDir, { recursive: true, force: true }));

const runStatus = await import("./run-status.ts");
const presence = await import("./telegram-presence.ts");

type Edit = { id: number; text: string };
function io(postId = 77, editResults: Array<{ ok: boolean; retryAfterMs?: number }> = []) {
  const posts: string[] = [];
  const edits: Edit[] = [];
  return {
    posts,
    edits,
    io: {
      post: (text: string) => {
        posts.push(text);
        return Promise.resolve({ ok: true, messageId: postId });
      },
      edit: (id: number, text: string) => {
        edits.push({ id, text });
        const next = editResults.shift();
        return Promise.resolve({
          ok: next?.ok ?? true,
          ...(next?.ok === false ? { error: "wait" } : {}),
          ...(next?.retryAfterMs === undefined
            ? {}
            : { retryAfterMs: next.retryAfterMs }),
        });
      },
    },
  };
}

function claim(key: string, at: number) {
  runStatus.setChatStatus(key, {
    status: "running",
    ingressId: `in-${key}`,
    ingressAt: at,
  });
}

await test("accept posts immediately, becomes the live status and closes before the final answer", async () => {
  let now = 1_000_000;
  const key = "presence-basic:";
  claim(key, now);
  const fake = io(81);
  const p = await presence.startTelegramPresence({
    chatKey: key,
    updateKey: "tg:1:2",
    io: fake.io,
    now: () => now,
  });
  assert.ok(p);
  assert.deepEqual(fake.posts, [presence.TELEGRAM_PRESENCE_ACCEPT_TEXT]);
  assert.equal(runStatus.progressMessageOf(runStatus.getChatStatus(key)), "shown");
  assert.equal(runStatus.getChatStatus(key)?.firstOutputAt, now);

  now += 10_000;
  p.noteStep("читаю");
  await p.flush(true);
  assert.equal(fake.edits.length, 1);
  assert.equal(fake.edits[0]?.id, 81);
  assert.match(fake.edits[0]?.text ?? "", /читаю/);
  assert.match(fake.edits[0]?.text ?? "", /10 с/);

  now += 20_000;
  await p.close("completed");
  assert.equal(fake.edits.length, 2);
  assert.match(fake.edits[1]?.text ?? "", /Готово/);
  assert.match(fake.edits[1]?.text ?? "", /30 с/);
  const after = runStatus.getChatStatus(key);
  assert.equal(after?.progressMessageId, undefined);
  assert.equal(runStatus.progressMessageOf(after), "none");

  const editCount = fake.edits.length;
  p.noteStep("пишу");
  await p.flush(true);
  assert.equal(fake.edits.length, editCount);
});

await test("stop closes the same message as stopped and silences later steps", async () => {
  let now = 2_000_000;
  const key = "presence-stop:";
  claim(key, now);
  const fake = io(82);
  const p = await presence.startTelegramPresence({
    chatKey: key,
    updateKey: "tg:1:3",
    io: fake.io,
    now: () => now,
  });
  assert.ok(p);
  now += 42_000;
  await p.close("stopped");
  assert.equal(fake.edits.length, 1);
  assert.match(fake.edits[0]?.text ?? "", /Остановлено/);
  assert.match(fake.edits[0]?.text ?? "", /42 с/);
  p.noteStep("выполняю команду");
  await p.flush(true);
  assert.equal(fake.edits.length, 1);
});

await test("a 429 on the closing edit backs off and retries until the final state lands", async () => {
  const now = 3_000_000;
  const key = "presence-retry:";
  claim(key, now);
  const fake = io(83, [{ ok: false, retryAfterMs: 0 }, { ok: true }]);
  const p = await presence.startTelegramPresence({
    chatKey: key,
    updateKey: "tg:1:4",
    io: fake.io,
    now: () => now,
  });
  assert.ok(p);
  await p.close("completed");
  assert.equal(fake.edits.length, 2);
  assert.match(fake.edits.at(-1)?.text ?? "", /Готово/);
});

await test("a closed status is not reused: the next turn posts a fresh message", async () => {
  const now = 4_000_000;
  const key = "presence-next:";
  claim(key, now);
  const first = io(84);
  const p1 = await presence.startTelegramPresence({
    chatKey: key,
    updateKey: "tg:1:5",
    io: first.io,
    now: () => now,
  });
  assert.ok(p1);
  await p1.close("completed");
  claim(key, now + 1000);
  const second = io(85);
  const p2 = await presence.startTelegramPresence({
    chatKey: key,
    updateKey: "tg:1:6",
    io: second.io,
    now: () => now,
  });
  assert.ok(p2);
  assert.notEqual(p2, p1);
  assert.deepEqual(second.posts, [presence.TELEGRAM_PRESENCE_ACCEPT_TEXT]);
  assert.equal(runStatus.getChatStatus(key)?.progressMessageId, 85);
  await p2.close("completed");
});
