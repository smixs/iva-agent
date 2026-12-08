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
function io(
  postId = 77,
  editResults: Array<{ ok: boolean; retryAfterMs?: number }> = [],
) {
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
  assert.equal(
    runStatus.progressMessageOf(runStatus.getChatStatus(key)),
    "shown",
  );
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

await test("a second message during a live turn is acknowledged in the same status message", async () => {
  let now = 5_000_000;
  const key = "presence-followup:";
  claim(key, now);
  const fake = io(86);
  const first = await presence.startTelegramPresence({
    chatKey: key,
    updateKey: "tg:1:7",
    io: fake.io,
    now: () => now,
  });
  assert.ok(first);

  now += 2_000;
  const second = await presence.startTelegramPresence({
    chatKey: key,
    updateKey: "tg:1:8",
    io: fake.io,
    now: () => now,
  });
  assert.equal(second, first);
  await first.flush();

  assert.deepEqual(fake.posts, [presence.TELEGRAM_PRESENCE_ACCEPT_TEXT]);
  assert.equal(fake.edits.length, 1);
  assert.equal(fake.edits[0]?.id, 86);
  assert.match(
    fake.edits[0]?.text ?? "",
    new RegExp(presence.TELEGRAM_PRESENCE_FOLLOWUP_STEP),
  );
  await first.close("completed");
});

await test("step dictionary speaks in simple Russian and never leaks tool names or paths", () => {
  const expected: Array<[string, string]> = [
    ["bash", "выполняю команду"],
    ["read_file", "читаю"],
    ["write_file", "пишу"],
    ["memory_search", "ищу в памяти"],
    ["web_search", "ищу в интернете"],
    ["web_fetch", "ищу в интернете"],
    ["glob", "ищу"],
    ["goal", "уточняю задачу"],
    ["grep", "ищу"],
    ["helper", "помощник делает задачу"],
    ["send_file", "отправляю файл"],
    ["remind", "ставлю напоминание"],
    ["schedule", "планирую"],
    ["tasks", "смотрю задачи"],
    ["write_card", "записываю"],
    ["colleague", "передаю коллеге"],
  ];
  for (const [toolName, phrase] of expected) {
    assert.equal(presence.presenceStepOfAction({ toolName }), phrase, toolName);
  }
  assert.equal(
    presence.presenceStepOfAction({ toolName: "unknown_tool" }),
    "работаю",
  );
  assert.equal(presence.presenceStepOfAction({ kind: "read_file" }), "читаю");
  assert.equal(presence.presenceStepOfAction(null), "работаю");
  for (const [, phrase] of expected) {
    assert.doesNotMatch(phrase, /[a-z_]/u);
    assert.doesNotMatch(phrase, /[\\/]/u);
  }
});
