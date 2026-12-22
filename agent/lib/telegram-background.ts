// A small reply index, not a second delivery journal. Only Telegram's confirmed
// chunks enter it; losing the index must never turn a send into a retry.
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { dataDir } from "./data-dir.ts";
import {
  acquireFileLock,
  releaseFileLock,
  writeFileAtomic,
} from "./fs-atomic.ts";

export const BACKGROUND_RECEIPTS = 64;
const PREVIEW_CHARS = 480;
const HINT_MS = 5 * 60_000;
const id = z.string().min(1).max(128);
const receipt = z.object({
  botId: z.string().regex(/^\d{1,20}$/u),
  chatId: z.string().regex(/^-?\d{1,20}$/u),
  threadId: z
    .string()
    .regex(/^\d{1,20}$/u)
    .optional(),
  messageId: z.int().positive(),
  origin: z.enum(["brief", "watch", "reminder"]),
  sessionId: id,
  turnId: id,
  sentAt: z.int().nonnegative(),
  preview: z.string().max(PREVIEW_CHARS).optional(),
});
const index = z.array(receipt).max(BACKGROUND_RECEIPTS);
type Receipt = z.infer<typeof receipt>;
type SpooledReceipt = { name: string; row: Receipt };

const file = () => join(dataDir(), "telegram-background.json");
const spoolDir = (path: string) => `${path}.receipts`;

const receiptKey = (row: Receipt) =>
  JSON.stringify([
    row.botId,
    row.chatId,
    row.threadId ?? null,
    row.messageId,
    row.origin,
    row.sessionId,
    row.turnId,
    row.sentAt,
    row.preview ?? null,
  ]);

function readMainStrict(path: string): Receipt[] {
  try {
    return index.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function readMain(path: string): Receipt[] {
  try {
    return readMainStrict(path);
  } catch {
    console.warn("telegram: cannot read background reply index");
    return [];
  }
}

function readSpool(path: string): SpooledReceipt[] {
  let names: string[];
  try {
    names = readdirSync(spoolDir(path)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      console.warn("telegram: cannot read background receipt spill");
    return [];
  }
  const rows: SpooledReceipt[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = receipt.safeParse(
        JSON.parse(readFileSync(join(spoolDir(path), name), "utf8")),
      );
      if (parsed.success) rows.push({ name, row: parsed.data });
      else console.warn("telegram: cannot read background receipt spill");
    } catch {
      console.warn("telegram: cannot read background receipt spill");
    }
  }
  return rows;
}

function mergeRows(mainRows: Receipt[], spilledRows: Receipt[]): Receipt[] {
  const rows: Receipt[] = [];
  const seen = new Set<string>();
  for (const row of [...mainRows, ...spilledRows]) {
    const key = receiptKey(row);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
  }
  return rows.slice(-BACKGROUND_RECEIPTS);
}

function read(path: string): Receipt[] {
  // Read spool before main so concurrent compaction (write main -> unlink spool)
  // leaves every durable receipt visible in at least one of the two reads.
  const spooled = readSpool(path).map(({ row }) => row);
  const main = readMain(path);
  return mergeRows(main, spooled);
}

const sleep = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function writeSpooledReceipt(
  path: string,
  entry: Receipt,
): Promise<void> {
  const name = `${entry.sentAt}-${process.pid}-${randomUUID()}.json`;
  const target = join(spoolDir(path), name);
  let failure: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await writeFileAtomic(target, JSON.stringify(entry), { mode: 0o600 });
      return;
    } catch (error) {
      failure = error;
      if (attempt < 2) await sleep(25 * (attempt + 1));
    }
  }
  throw failure;
}

async function removeSpooledReceipts(
  path: string,
  spooled: SpooledReceipt[],
): Promise<void> {
  for (const { name } of spooled)
    await rm(join(spoolDir(path), name), { force: true }).catch(
      () => undefined,
    );
}

async function compactReceipts(
  path: string,
  extraRows: Receipt[] = [],
): Promise<void> {
  const lock = await acquireFileLock(`${path}.lock`, { timeoutMs: 500 });
  if (!lock) throw new Error("busy");
  try {
    const spooled = readSpool(path);
    const rows = mergeRows(readMainStrict(path), [
      ...spooled.map(({ row }) => row),
      ...extraRows,
    ]);
    await writeFileAtomic(path, JSON.stringify(rows), { mode: 0o600 });
    await removeSpooledReceipts(path, spooled);
  } finally {
    releaseFileLock(lock);
  }
}

export async function rememberBackgroundMessage(
  row: Omit<Receipt, "sentAt" | "preview">,
  text: string,
): Promise<void> {
  const path = file();
  let entry: Receipt;
  try {
    entry = receipt.parse({
      ...row,
      sentAt: Date.now(),
      preview:
        row.origin === "watch" ? text.slice(0, PREVIEW_CHARS) : undefined,
    });
  } catch {
    console.warn("telegram: background message sent but reply index not saved");
    return;
  }

  try {
    await writeSpooledReceipt(path, entry);
  } catch {
    try {
      await compactReceipts(path, [entry]);
    } catch {
      console.warn("telegram: background message sent but reply index not saved");
      return;
    }
    console.warn(
      "telegram: background receipt spill unavailable; receipt kept in index",
    );
    return;
  }

  try {
    await compactReceipts(path);
  } catch {
    console.warn(
      "telegram: background reply index not compacted; receipt kept",
    );
  }
}

export function backgroundOrigin(
  botId: string,
  chatId: string,
  messageId: string,
) {
  const row = read(file())
    .reverse()
    .find(
      (r) =>
        r.botId === botId &&
        r.chatId === chatId &&
        String(r.messageId) === messageId,
    );
  if (!row) return undefined;
  const { origin, sessionId, turnId, sentAt } = row;
  return { origin, sessionId, turnId, sentAt };
}

export function recentWatch(botId: string, chatId: string, threadId?: string) {
  // Telegram orders messages in this chat; concurrent writers may take the lock out of order.
  let latest: Receipt | undefined;
  for (const row of read(file())) {
    if (
      row.botId === botId &&
      row.chatId === chatId &&
      row.threadId === threadId &&
      (!latest || row.messageId > latest.messageId)
    )
      latest = row;
  }
  if (latest?.origin !== "watch" || !latest.preview) return null;
  const age = Date.now() - latest.sentAt;
  return age >= 0 && age <= HINT_MS ? latest : null;
}
