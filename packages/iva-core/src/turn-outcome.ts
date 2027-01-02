/** Единый итог хода: текст, явное молчание `iva:none` или провал с причиной. */
export type TurnOutcome =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "none"; readonly note: string }
  | { readonly kind: "failed"; readonly reason: string; readonly cancelled?: boolean };

export const NONE_MARKER = "<!-- iva:none -->";
export const SILENT_MARKER = "<!-- iva:silent -->";
/** The reply arrives with Telegram confetti (private chat only). */
export const CONFETTI_MARKER = "<!-- iva:confetti -->";
/** Telegram's `message_effect_id` for confetti. */
export const CONFETTI_EFFECT_ID = "5046509860389126442";

/** A draft may be glued to a marker. Silence wins even if both choices occur. */
export function turnMarker(text: string) {
  for (const marker of [NONE_MARKER, SILENT_MARKER]) {
    const index = text.lastIndexOf(marker);
    if (index < 0) continue;
    const body = text.slice(index + marker.length).replace(/^\r?\n/u, "");
    return { marker, index, body };
  }
  return null;
}

/** Семантический итог финального текста хода; пустой ответ — провал. */
export function outcomeFromFinalText(text: string): TurnOutcome {
  const trimmed = text.trim();
  const choice = turnMarker(trimmed);
  if (choice?.marker === NONE_MARKER)
    return { kind: "none", note: choice.body.trim() };
  // Scheduled replies still need the silent marker at the delivery boundary.
  if (choice) return { kind: "text", text: trimmed.slice(choice.index) };
  if (trimmed === "")
    return { kind: "failed", reason: "the model returned an empty reply" };
  return { kind: "text", text: trimmed };
}

export function failedTurnOutcome(reason: string, options?: { readonly cancelled?: boolean }): TurnOutcome {
  return {
    kind: "failed",
    reason: reason.trim() || "the turn failed for an unknown reason",
    ...(options?.cancelled === true ? { cancelled: true } : {}),
  };
}

/** Проверка итога, пришедшего в событии по JSON; чужие поля ядру не нужны. */
export function readTurnOutcome(value: unknown): TurnOutcome | null {
  if (typeof value !== "object" || value === null) return null;
  const outcome = value as { readonly kind?: unknown; readonly text?: unknown; readonly note?: unknown; readonly reason?: unknown; readonly cancelled?: unknown };
  if (outcome.kind === "text" && typeof outcome.text === "string")
    return { kind: "text", text: outcome.text };
  if (outcome.kind === "none" && typeof outcome.note === "string")
    return { kind: "none", note: outcome.note };
  if (outcome.kind === "failed" && typeof outcome.reason === "string")
    return { kind: "failed", reason: outcome.reason, ...(outcome.cancelled === true ? { cancelled: true } : {}) };
  return null;
}
