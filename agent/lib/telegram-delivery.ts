import {
  CONFETTI_EFFECT_ID,
  CONFETTI_MARKER,
  NONE_MARKER,
  SILENT_MARKER,
  turnMarker,
} from "eve/core/turn-outcome";

// A 4xx refusal is definitive, except a timeout. A 5xx or an unexpected response
// may come from an intermediary after Telegram took the write.
export function telegramSendStatusUnknown(status: number): boolean {
  return status < 400 || status >= 500 || status === 408;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || !error || !("code" in error)) return;
  const { code } = error;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : undefined;
}

export function telegramSendNetworkCode(error: unknown): string | undefined {
  return errorCode(error instanceof Error ? error.cause : undefined) ?? errorCode(error);
}

export function telegramSendDidNotConnect(code: string | undefined): boolean {
  // Only evidence of failure before a connection is safe. ECONNRESET, generic
  // timeouts/aborts and UND_ERR_SOCKET may all arrive after sending the body.
  return code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN" ||
    code === "UND_ERR_CONNECT_TIMEOUT";
}

/** Extract the delivery choice from a model reply before it reaches the Outbox. */
export function parseTelegramDelivery(
  raw: string,
  { requireChatReply = false } = {},
): { text: string; silent: boolean; confetti: boolean } {
  const confetti = raw.includes(CONFETTI_MARKER);
  const message = confetti
    ? raw.replaceAll(CONFETTI_MARKER, "").replace(/^\s*\n/u, "")
    : raw;
  const choice = turnMarker(message);
  if (!choice) return { text: message, silent: false, confetti };
  if (choice.marker === SILENT_MARKER)
    return { text: choice.body, silent: true, confetti };
  // In an ordinary chat a leading none cannot cancel the reply (ADR-0030).
  // Never forward a prefixed journal entry, even in that chat.
  const text =
    requireChatReply && choice.index === 0 && !choice.body.includes(SILENT_MARKER)
      ? choice.body
      : "";
  return { text, silent: false, confetti };
}

/**
 * The confetti field for the first send of a reply, then nothing. Telegram plays the effect once
 * per message and refuses it outside a private chat, so later chunks and the fallback after a
 * refusal go without it.
 */
export function confettiOnce(
  confetti: boolean,
  chatId: unknown,
): () => { message_effect_id?: string } {
  let left = confetti && Number(chatId) > 0;
  return () => {
    if (!left) return {};
    left = false;
    return { message_effect_id: CONFETTI_EFFECT_ID };
  };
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
