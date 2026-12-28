import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  acknowledgeQueueItems,
  enqueueItem,
  enqueueQueueFile,
  enqueueQueueFileBatch,
  loadQueueFile,
  parseTelegramUpdates,
  type TelegramQueueDocument,
  type TelegramQueueUpdate,
} from "../lib/telegram-queue.ts";
import {
  admitTelegramBatch,
  inboxKeyFor,
  stageTelegramUpdate,
  type BatchEnqueueEntry,
} from "./inbox.ts";
import { processTelegramUpdateBatch } from "./main.ts";

const root = mkdtempSync(join(tmpdir(), "iva-ingest-batch-"));
process.env.ASSISTANT_DATA_DIR = join(root, "data");
mkdirSync(process.env.ASSISTANT_DATA_DIR, { recursive: true });
const trace = await import("#lib/trace.ts");
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

function traceEvents(): Record<string, unknown>[] {
  try {
    return readFileSync(
      trace.traceFilePath(trace.traceDay(), process.env.ASSISTANT_DATA_DIR),
      "utf8",
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function update(updateId: number, text = "x"): TelegramQueueUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1,
      chat: { id: updateId, type: "private" },
      from: { id: updateId, is_bot: false },
      text,
    },
  };
}

const batchToFile =
  (file: string) =>
  (entries: readonly BatchEnqueueEntry[]) =>
    enqueueQueueFileBatch(
      file,
      entries.map((entry) => ({
        chatKey: entry.key,
        update: entry.candidate,
        itemFields: entry.itemFields,
      })),
      { strict: true },
    );

function itemsFor(updates: TelegramQueueUpdate[]) {
  const items = parseTelegramUpdates(updates);
  assert.ok(items);
  return items;
}

test("enqueueQueueFileBatch keeps order, adds once and dedupes replay by updateId", async () => {
  const file = join(root, "batch-order.json");
  const entries = Array.from({ length: 30 }, (_, index) => {
    const u = update(1000 + index);
    return { chatKey: inboxKeyFor(u)!, update: u };
  });
  const first = await enqueueQueueFileBatch(file, entries, { strict: true });
  assert.deepEqual(first.added, entries.map(() => true));
  const document = (await loadQueueFile(file, { strict: true })).document;
  assert.equal(Object.keys(document.queues).length, 30);
  // Тот же порядок, что в пачке.
  const restored = entries
    .map((entry) => document.queues[entry.chatKey]?.[0]?.updateId)
    .filter((id): id is number => id !== undefined);
  assert.deepEqual(restored, entries.map((entry) => entry.update.update_id));

  // Повторная доставка той же пачки: ни одного дубля, файл тот же по смыслу.
  const replay = await enqueueQueueFileBatch(file, entries, { strict: true });
  assert.deepEqual(replay.added, entries.map(() => false));
  const after = (await loadQueueFile(file, { strict: true })).document;
  assert.deepEqual(after, document);
});

test("enqueueQueueFileBatch keeps one chat's messages in arrival order", async () => {
  const file = join(root, "batch-one-chat.json");
  const entries = [7, 8, 9].map((id) => {
    const u = update(id);
    const sameChat = {
      ...u,
      message: {
        ...u.message!,
        chat: { id: 5, type: "private" },
        from: { id: 42, is_bot: false },
      },
    };
    return { chatKey: inboxKeyFor(sameChat)!, update: sameChat };
  });
  await enqueueQueueFileBatch(file, entries, { strict: true });
  const document = (await loadQueueFile(file, { strict: true })).document;
  const queued = document.queues[entries[0]!.chatKey!] ?? [];
  assert.deepEqual(
    queued.map((item) => item.updateId),
    [7, 8, 9],
  );
  // Тот же порядок, что даёт одиночный приём по одному апдейту.
  const single = join(root, "batch-one-chat-single.json");
  for (const entry of entries)
    await enqueueQueueFile(single, entry.chatKey, entry.update, { strict: true });
  const oneByOne = (await loadQueueFile(single, { strict: true })).document;
  const ids = (doc: TelegramQueueDocument) =>
    (doc.queues[entries[0]!.chatKey!] ?? []).map((item) => item.updateId);
  assert.deepEqual(ids(document), ids(oneByOne));
  assert.deepEqual(
    (document.queues[entries[0]!.chatKey!] ?? []).map((item) => item.updateId),
    [7, 8, 9],
  );
});

test("admitTelegramBatch writes once, keeps policy order, traces owned only after the write", async () => {
  const file = join(root, "admit-batch.json");
  const updates = Array.from({ length: 10 }, (_, index) => update(500 + index));
  const staged = updates.map((u) => stageTelegramUpdate(u));
  const writes: BatchEnqueueEntry[][] = [];
  const allowed = new Set(updates.map((u) => String(u.update_id)));
  const results = await admitTelegramBatch(staged, {
    allowedUserIds: allowed,
    enqueueBatchImpl: async (entries) => {
      writes.push([...entries]);
      return batchToFile(file)(entries);
    },
    logImpl: () => {},
  });
  assert.deepEqual(results, updates.map(() => "owned"));
  assert.equal(writes.length, 1, "one durable write for the whole batch");
  assert.equal(writes[0]!.length, 10);
  const document = (await loadQueueFile(file, { strict: true })).document;
  assert.equal(Object.keys(document.queues).length, 10);

  // Один и тот же апдейт в очереди не дублируется, а второй проход пачки
  // не пишет второй копии.
  const again = await admitTelegramBatch(staged, {
    allowedUserIds: allowed,
    enqueueBatchImpl: batchToFile(file),
    logImpl: () => {},
  });
  assert.deepEqual(again, updates.map(() => "owned"));
  const after = (await loadQueueFile(file, { strict: true })).document;
  assert.deepEqual(after, document);

  const owned = traceEvents().filter(
    (event) =>
      event.kind === "bridge" &&
      event.name === "admitted" &&
      (event.data as Record<string, unknown>).decision === "owned",
  );
  assert.equal(owned.length, 20, "owned traced per admitted update, on both passes");
});

test("a failed batch write admits nothing, traces write-failed and keeps the batch replayable", async () => {
  const file = join(root, "admit-batch-fail.json");
  const updates = Array.from({ length: 5 }, (_, index) => update(900 + index));
  const staged = updates.map((u) => stageTelegramUpdate(u));
  const logs: unknown[][] = [];
  const admittedBefore = traceEvents().filter(
    (event) => event.name === "admitted",
  ).length;
  let fail = true;
  const allowed = new Set(updates.map((u) => String(u.update_id)));
  const results = await admitTelegramBatch(staged, {
    allowedUserIds: allowed,
    enqueueBatchImpl: (entries) => {
      if (fail) return Promise.reject(new Error("disk full"));
      return batchToFile(file)(entries);
    },
    logImpl: (...parts: unknown[]) => logs.push(parts),
  });
  assert.deepEqual(results, updates.map(() => "write-failed"));
  assert.equal(logs.length, 1);
  assert.match(String(logs[0]?.[0]), /inbox write failed for updates 900\.\.904 \(5\)/);
  const untouched = await loadQueueFile(file, { strict: true });
  assert.deepEqual(untouched.document.queues, {});
  const failed = traceEvents().filter(
    (event) =>
      event.kind === "bridge" &&
      event.name === "dropped" &&
      (event.data as Record<string, unknown>).decision === "write-failed",
  );
  assert.equal(failed.length, 5);
  // Ни одного "admitted" до подтверждённой записи.
  assert.equal(
    traceEvents().filter((event) => event.name === "admitted").length,
    admittedBefore,
  );

  fail = false;
  const retry = await admitTelegramBatch(staged, {
    allowedUserIds: allowed,
    enqueueBatchImpl: batchToFile(file),
    logImpl: () => {},
  });
  assert.deepEqual(retry, updates.map(() => "owned"));
  const document = (await loadQueueFile(file, { strict: true })).document;
  assert.equal(Object.keys(document.queues).length, 5);
});

test("processTelegramUpdateBatch writes a batch of messages once and saves the offset once", async () => {
  const updates = Array.from({ length: 100 }, (_, index) => update(2000 + index));
  const groups: number[][] = [];
  const saved: number[] = [];
  const result = await processTelegramUpdateBatch(itemsFor(updates), 2000, {
    handleControlImpl: () => Promise.resolve(false),
    admitBatchImpl: (staged) => {
      groups.push(staged.map((item) => item.update.update_id));
      return Promise.resolve(staged.map(() => "owned" as const));
    },
    saveOffsetImpl: (offset) => {
      saved.push(offset);
      return Promise.resolve();
    },
    logImpl: () => {},
  });
  assert.deepEqual(result, { offset: 2100, ingressBlocked: false });
  assert.equal(groups.length, 1, "one durable admission per batch");
  assert.deepEqual(groups[0], updates.map((u) => u.update_id));
  assert.deepEqual(saved, [2100]);
});

test("a message before a control command is admitted before the command takes effect", async () => {
  const items = itemsFor([
    update(1, "привет"),
    { update_id: 2, message: { message_id: 2, date: 1, chat: { id: 1, type: "private" }, from: { id: 1, is_bot: false }, text: "/new" } },
    update(3, "после сброса"),
  ]);
  const events: string[] = [];
  const saved: number[] = [];
  const result = await processTelegramUpdateBatch(items, 1, {
    handleControlImpl: (candidate) => {
      if (candidate.update_id !== 2) return Promise.resolve(false);
      events.push("control:/new");
      return Promise.resolve(true);
    },
    admitBatchImpl: (staged) => {
      events.push(`admit:${staged.map((item) => item.update.update_id).join(",")}`);
      return Promise.resolve(staged.map(() => "owned" as const));
    },
    saveOffsetImpl: (offset) => {
      saved.push(offset);
      events.push(`save:${offset}`);
      return Promise.resolve();
    },
    logImpl: () => {},
  });
  assert.deepEqual(result, { offset: 4, ingressBlocked: false });
  assert.deepEqual(events, [
    "admit:1",
    "save:2",
    "control:/new",
    "save:3",
    "admit:3",
    "save:4",
  ]);
});

test("a control retry blocks the batch after flushing the messages before it", async () => {
  const items = itemsFor([update(1), update(2, "/new"), update(3)]);
  const admitted: number[][] = [];
  const saved: number[] = [];
  const result = await processTelegramUpdateBatch(items, 1, {
    handleControlImpl: (candidate) =>
      Promise.resolve(candidate.update_id === 2 ? ("retry" as const) : false),
    admitBatchImpl: (staged) => {
      admitted.push(staged.map((item) => item.update.update_id));
      return Promise.resolve(staged.map(() => "owned" as const));
    },
    saveOffsetImpl: (offset) => {
      saved.push(offset);
      return Promise.resolve();
    },
    logImpl: () => {},
  });
  assert.deepEqual(result, { offset: 2, ingressBlocked: true });
  assert.deepEqual(admitted, [[1]]);
  assert.deepEqual(saved, [2]);
});

test("a write failure blocks the batch at its first update and a replay adds no duplicates", async () => {
  const updates = [update(1), update(2), update(3)];
  const items = itemsFor(updates);
  let fail = true;
  const saved: number[] = [];
  const run = () =>
    processTelegramUpdateBatch(items, 1, {
      handleControlImpl: () => Promise.resolve(false),
      admitBatchImpl: (staged) => {
        if (fail) return Promise.resolve(staged.map(() => "write-failed" as const));
        return Promise.resolve(staged.map(() => "owned" as const));
      },
      saveOffsetImpl: (offset) => {
        saved.push(offset);
        return Promise.resolve();
      },
      logImpl: () => {},
    });
  assert.deepEqual(await run(), { offset: 1, ingressBlocked: true });
  assert.deepEqual(saved, []);
  fail = false;
  assert.deepEqual(await run(), { offset: 4, ingressBlocked: false });
  assert.deepEqual(saved, [4]);
});

test("invalid update in the middle of a batch flushes messages before it and keeps the offset", async () => {
  const items = parseTelegramUpdates([
    update(1),
    { update_id: 2, stopped_message_generation: "unexpected" },
    update(3),
  ]);
  assert.ok(items);
  const sequence: string[] = [];
  const saved: number[] = [];
  const result = await processTelegramUpdateBatch(items, 1, {
    handleControlImpl: () => Promise.resolve(false),
    admitBatchImpl: (staged) => {
      sequence.push(`admit:${staged.map((item) => item.update.update_id).join(",")}`);
      return Promise.resolve(staged.map(() => "owned" as const));
    },
    saveOffsetImpl: (offset) => {
      saved.push(offset);
      sequence.push(`save:${offset}`);
      return Promise.resolve();
    },
    logImpl: () => {},
  });
  assert.deepEqual(result, { offset: 4, ingressBlocked: false });
  assert.deepEqual(sequence, ["admit:1", "save:2", "save:3", "admit:3", "save:4"]);
  assert.deepEqual(saved, [2, 3, 4]);
});

test("an item admitted by the batch is acknowledged like a single-item one", async () => {
  const file = join(root, "admit-equals-single.json");
  const u = update(42);
  await admitTelegramBatch([stageTelegramUpdate(u)], {
    allowedUserIds: new Set(["42"]),
    enqueueBatchImpl: batchToFile(file),
    logImpl: () => {},
  });
  const key = inboxKeyFor(u)!;
  const batched = (await loadQueueFile(file, { strict: true })).document;
  assert.deepEqual(
    batched.queues[key]?.map((item) => item.updateId),
    [42],
  );
  // Тот же элемент, что дал бы одиночный enqueueItem: снимок полей совпадает.
  const single = enqueueItem(
    { version: batched.version, queues: {} },
    key,
    batched.queues[key]![0]!,
  );
  assert.equal(single.added, true);
  const acked = await acknowledgeQueueItems(file, key, [42], { strict: true });
  assert.equal(Object.hasOwn(acked.queues, key), false);
});
