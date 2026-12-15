// A small reply index, not a second delivery journal. Only Telegram's confirmed
// chunks enter it; losing the index must never turn a send into a retry.
import { readFileSync } from "node:fs";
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
  messageId: z.int().positive(),
  origin: z.enum(["brief", "watch", "reminder"]),
  sessionId: id,
  turnId: id,
  sentAt: z.int().nonnegative(),
  preview: z.string().max(PREVIEW_CHARS).optional(),
});
const index = z.array(receipt).max(BACKGROUND_RECEIPTS);
type Receipt = z.infer<typeof receipt>;

const file = () => join(dataDir(), "telegram-background.json");

function read(path: string): Receipt[] {
  try {
    return index.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      console.warn("telegram: cannot read background reply index");
    return [];
  }
}

export async function rememberBackgroundMessage(
  row: Omit<Receipt, "sentAt" | "preview">,
  text: string,
): Promise<void> {
  try {
    const path = file();
    const entry = receipt.parse({
      ...row,
      sentAt: Date.now(),
      preview:
        row.origin === "watch" ? text.slice(0, PREVIEW_CHARS) : undefined,
    });
    const lock = await acquireFileLock(`${path}.lock`, { timeoutMs: 500 });
    if (!lock) throw new Error("busy");
    try {
      const rows = [...read(path), entry].slice(-BACKGROUND_RECEIPTS);
      await writeFileAtomic(path, JSON.stringify(rows), { mode: 0o600 });
    } finally {
      releaseFileLock(lock);
    }
  } catch {
    console.warn("telegram: background message sent but reply index not saved");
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

export function recentWatch(botId: string, chatId: string) {
  // Telegram orders messages in this chat; concurrent writers may take the lock out of order.
  let latest: Receipt | undefined;
  for (const row of read(file())) {
    if (
      row.botId === botId &&
      row.chatId === chatId &&
      (!latest || row.messageId > latest.messageId)
    )
      latest = row;
  }
  if (latest?.origin !== "watch" || !latest.preview) return null;
  const age = Date.now() - latest.sentAt;
  return age >= 0 && age <= HINT_MS ? latest : null;
}
