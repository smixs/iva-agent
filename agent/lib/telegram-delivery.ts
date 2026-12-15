import {
  NONE_MARKER,
  SILENT_MARKER,
  turnMarker,
} from "../../packages/iva-core/src/turn-outcome.ts";

/** Extract the delivery choice from a model reply before it reaches the Outbox. */
export function parseTelegramDelivery(
  message: string,
  { requireChatReply = false } = {},
): { text: string; silent: boolean } {
  const choice = turnMarker(message);
  if (!choice) return { text: message, silent: false };
  if (choice.marker === SILENT_MARKER)
    return { text: choice.body, silent: true };
  // In an ordinary chat a leading none cannot cancel the reply (ADR-0030).
  // Never forward a prefixed journal entry, even in that chat.
  const text =
    requireChatReply && choice.index === 0 && !choice.body.includes(SILENT_MARKER)
      ? choice.body
      : "";
  return { text, silent: false };
}

/** Explicit silence in a colleague chat or a Reminder turn. */
export function parseTelegramQuiet(message: string): {
  readonly quiet: boolean;
  readonly note: string;
} {
  const choice = turnMarker(message);
  return choice?.marker === NONE_MARKER
    ? { quiet: true, note: choice.body.trim() }
    : { quiet: false, note: "" };
}
