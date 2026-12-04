// Stable reasoning vocabulary understood by the runtime protocol: agent/provider.ts checks
// THINKING_EFFORT against it, the /think buttons and `iva config` offer it. One list for
// both trees, loadable on installs whose agent/ is missing.
// Telegram shows a model's live subset, with a conservative fallback when the
// catalog is unavailable. `ultra` is intentionally unsupported.
export const CANONICAL_REASONING_EFFORTS = Object.freeze([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

// Subset accepted by eve's authored-definition normalizer (`normalizeAgentReasoningDefinition`)
// for OpenAI-compatible chat/completions endpoints. Canonical `"max"` is absent from eve and
// requires a provider-side wire override (OpenCode Go).
export const COMPATIBLE_REASONING_EFFORTS = Object.freeze([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const);

export type CompatibleReasoningEffort =
  (typeof COMPATIBLE_REASONING_EFFORTS)[number];

export const FALLBACK_REASONING_EFFORTS = Object.freeze([
  "low",
  "medium",
  "high",
]);
