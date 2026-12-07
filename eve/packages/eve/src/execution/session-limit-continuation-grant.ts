import type { InputResponse } from "#shared/input.js";
import type { TurnStepPayload } from "#execution/durable-session-migrations/turn-workflow.js";
import type { DurableSessionState } from "#execution/durable-session-store.js";
import { getPendingInputBatches } from "#harness/pending-input-batches.js";
import { resolveSessionLimitContinuation } from "#harness/session-limit-continuation.js";

/** User decision on a session-limit continuation prompt, ferried across turn cancellation. */
export interface SessionLimitContinuationDecision {
  readonly granted: boolean;
  /** Optional for decisions emitted by a pinned driver built before this marker existed. */
  readonly requestId?: string;
}

/**
 * Reads the continuation answer that started this turn before the turn's
 * in-memory state existed. Cancellation intentionally rolls back to the
 * pre-turn durable snapshot, so without this wire-level extraction the grant
 * itself would be rolled back with the cancelled model call.
 */
export function detectSessionLimitContinuationDecision(input: {
  readonly payload: TurnStepPayload | undefined;
  readonly sessionState: DurableSessionState;
}): SessionLimitContinuationDecision | undefined {
  if (input.payload?.kind !== "deliver") return undefined;

  const responses: InputResponse[] = [];
  for (const payload of input.payload.payloads) {
    if (payload.inputResponses !== undefined) responses.push(...payload.inputResponses);
  }
  if (responses.length === 0) return undefined;

  for (const batch of getPendingInputBatches(input.sessionState.snapshot?.session.state)) {
    const decision = resolveSessionLimitContinuation({
      requests: batch.requests,
      responses,
    });
    if (decision !== undefined) return decision;
  }
  return undefined;
}
