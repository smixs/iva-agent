// The runtime checks THINKING_EFFORT against this vocabulary. Telegram offers
// a model's live subset, with a conservative fallback when capability data is
// missing. Codex advertises `ultra` and `persistent` as UI modes.
// Its Responses endpoint rejects both strings as reasoning.effort values.
export const CANONICAL_REASONING_EFFORTS = Object.freeze([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const FALLBACK_REASONING_EFFORTS = Object.freeze([
  "low",
  "medium",
  "high",
]);
