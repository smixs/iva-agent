import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync } from "#lib/fs-atomic.ts";
import { isRecord } from "../../packages/guards/index.ts";

export const SINGLE_CHOICE_PREFIX = "iva_choice:";

// A wire-level opt-in that survives Telegram's Markdown → RichBlockButtons
// conversion. Keep the UTF-8 data (prefix included) within 64 bytes.
export function singleChoiceText(data: unknown): string | null {
  if (
    typeof data !== "string" ||
    !data.startsWith(SINGLE_CHOICE_PREFIX) ||
    Buffer.byteLength(data) > 64
  )
    return null;
  const text = data.slice(SINGLE_CHOICE_PREFIX.length);
  return text.trim() === "" ? null : text;
}

// Only the primary, leased Bridge calls this. Keep read → claim synchronous (no
// network or JS yield) and persist before changing either Telegram or admission.
// A replay of the *winning update* after write-failed must still reach admission.
export function singleChoiceClaim(
  dataDir: string,
  botId: string,
  chatId: number,
  messageId: number,
  updateId: number,
  callbackId: string,
  canReserve: boolean,
): "winner" | "repeat" | "not-a-choice" {
  const path = join(
    dataDir,
    "telegram-single-choice",
    `${botId}_${chatId}_${messageId}`,
  );
  const winner = JSON.stringify([updateId, callbackId]);
  try {
    return readFileSync(path, "utf8") === winner ? "winner" : "repeat";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!canReserve) return "not-a-choice";
  writeFileAtomicSync(path, winner, { mode: 0o600 });
  return "winner";
}

/** Validate one top-level rich button row and replace it with inert text. */
export function singleChoiceEdit(blocks: unknown[], data: string) {
  const rows = blocks.flatMap((block, index) =>
    isRecord(block) && block.type === "buttons" ? [{ block, index }] : [],
  );
  if (rows.length !== 1) return null;
  const [{ block, index: rowIndex }] = rows;
  if (!Array.isArray(block.buttons)) return null;
  const seen = new Set<string>();
  const labels: string[] = [];
  let label: string | undefined;
  for (const button of block.buttons as unknown[]) {
    if (!isRecord(button)) return null;
    const { text, callback_data: value } = button;
    if (
      typeof text !== "string" ||
      text.trim() === "" ||
      typeof value !== "string" ||
      singleChoiceText(value) === null ||
      seen.has(value)
    )
      return null;
    seen.add(value);
    if (value === data) label = text;
    labels.push(value === data ? `✅ ${text}` : text);
  }
  if (label === undefined) return null;
  return {
    label,
    blocks: blocks.map((item, index) =>
      index === rowIndex
        ? { type: "paragraph", text: labels.join(" · ") }
        : item,
    ),
  };
}
