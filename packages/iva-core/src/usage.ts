import type { LanguageModelUsage } from "ai";
import type { StepUsage } from "./types.ts";

/** SDK results may still carry legacy counters at the top level. */
export interface SdkUsage extends StepUsage {
  readonly inputTokenDetails?: Partial<LanguageModelUsage["inputTokenDetails"]>;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
}

/** Keep the flat step.completed contract. A reported zero overrides legacy values. */
export function stepUsageFromSdk(usage?: SdkUsage) {
  const details = usage?.inputTokenDetails;
  return {
    inputTokens: usage?.inputTokens ?? usage?.promptTokens ?? 0,
    outputTokens: usage?.outputTokens ?? usage?.completionTokens ?? 0,
    cacheReadTokens:
      details?.cacheReadTokens ??
      usage?.cachedInputTokens ??
      usage?.cacheReadTokens ??
      0,
    cacheWriteTokens: details?.cacheWriteTokens ?? usage?.cacheWriteTokens ?? 0,
  };
}
