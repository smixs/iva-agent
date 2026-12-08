// Граница с eve: лимит сессии владельца продолжается без английского HITL,
// а ответ «continue» переживает отмену хода новым сообщением (turn_38–40).
import assert from "node:assert/strict";
import test from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { createToolLoopHarness } from "../node_modules/eve/dist/src/harness/tool-loop.js";
import type { HarnessSession } from "../node_modules/eve/dist/src/harness/types.js";
import {
  bumpSessionRuntimeUsageLimits,
  getSessionRuntimeUsageLimits,
  getSessionUsageLimitViolation,
} from "../node_modules/eve/dist/src/harness/turn-tag-state.js";
import { createSessionLimitContinuationRequest } from "../node_modules/eve/dist/src/harness/session-limit-continuation.js";
import { detectSessionLimitContinuationDecision } from "../node_modules/eve/dist/src/execution/session-limit-continuation-grant.js";
import type { DurableSessionState } from "../node_modules/eve/dist/src/execution/durable-session-store.js";
import {
  ContextContainer,
  contextStorage,
} from "../node_modules/eve/dist/src/context/container.js";
import { AuthKey } from "../node_modules/eve/dist/src/context/keys.js";

const streamResponse = (inputTokens = 1) => ({
  stream: new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "text" });
      controller.enqueue({ type: "text-delta", id: "text", delta: "answer" });
      controller.enqueue({ type: "text-end", id: "text" });
      controller.enqueue({
        type: "finish",
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: {
          inputTokens: { total: inputTokens, noCache: inputTokens, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
      });
      controller.close();
    },
  }),
});

const generateResponse = () => ({
  content: [{ type: "text" as const, text: "checkpoint" }],
  finishReason: { unified: "stop" as const, raw: "stop" },
  usage: {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  },
  warnings: [],
});

const model = (inputTokens = 1) =>
  new MockLanguageModelV4({
    doGenerate: () => Promise.resolve(generateResponse()),
    doStream: () => Promise.resolve(streamResponse(inputTokens)),
  });

const zeroUsage = {
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: 0,
  inputTokens: 0,
  outputTokens: 0,
  sawCost: false,
};

function limitedSession(inputTokens = 100, limit = 100): HarnessSession {
  return {
    agent: {
      modelReference: { id: "iva/test-model" },
      system: "Reply once.",
      tools: [],
    },
    compaction: {
      recentWindowTokens: 20_000,
      summaryMaxOutputTokens: 1_000,
      threshold: 100_000,
    },
    continuationToken: "test",
    history: [],
    limits: { maxInputTokensPerSession: limit },
    sessionId: `limit-${Math.random().toString(36).slice(2)}`,
    state: {
      "eve.harness.turnUsage": {
        ...zeroUsage,
        session: { ...zeroUsage, inputTokens },
        turnId: "turn_38",
      },
    },
  };
}

function harnessFor(used: ReturnType<typeof model>, events: string[]) {
  return createToolLoopHarness({
    mode: "conversation",
    tools: new Map(),
    resolveModel: () => Promise.resolve(used),
    handleEvent: (event: { type: string }) => {
      events.push(event.type);
      return Promise.resolve();
    },
  } as unknown as Parameters<typeof createToolLoopHarness>[0]);
}

const ownerAuth = {
  attributes: { iva_session_limit_auto_continue: "1" },
  authenticator: "telegram-webhook",
  issuer: "telegram",
  principalId: "telegram:42",
  principalType: "user",
} as const;

async function runWithContext<T>(auth: typeof ownerAuth | null, fn: () => Promise<T>) {
  const ctx = new ContextContainer();
  ctx.set(AuthKey, auth);
  return contextStorage.run(ctx, fn);
}

const flushMicrotasks = async () => {
  for (let index = 0; index < 80; index += 1) await Promise.resolve();
};

void test("owner session limit auto-continues without input.requested and starts compaction", async () => {
  const events: string[] = [];
  const used = model();
  const harness = harnessFor(used, events);
  const result = await runWithContext(ownerAuth, () =>
    harness(limitedSession(), { message: "continue the work" }),
  );
  await flushMicrotasks();

  assert.equal(events.includes("input.requested"), false);
  assert.equal(used.doStreamCalls.length, 1, "модель продолжила ход сразу");
  assert.equal(events.includes("compaction.requested"), true);
  assert.equal(
    getSessionRuntimeUsageLimits(result.session).inputTokens,
    200,
    "прибавка равна одному новому окну лимита",
  );
});


void test("a configured token-cost ceiling is never auto-granted with the input window", async () => {
  const events: string[] = [];
  const used = model();
  const harness = harnessFor(used, events);
  const session = limitedSession();
  const withCostCeiling = {
    ...session,
    limits: { ...session.limits, maxTokenCostUsdPerSession: 1 },
  };
  await runWithContext(ownerAuth, () =>
    harness(withCostCeiling, { message: "continue the work" }),
  );

  assert.equal(events.includes("input.requested"), true);
  assert.equal(used.doStreamCalls.length, 0);
});

void test("without the owner marker the same limit still parks on the continuation prompt", async () => {
  const events: string[] = [];
  const used = model();
  const harness = harnessFor(used, events);
  await runWithContext(null, () =>
    harness(limitedSession(), { message: "continue the work" }),
  );

  assert.equal(events.includes("input.requested"), true);
  assert.equal(used.doStreamCalls.length, 0);
});


void test("ephemeral turn context does not hide model-reported bulk from compaction", async () => {
  const events: string[] = [];
  const used = model(150_000);
  const harness = harnessFor(used, events);
  const input = { message: "large hidden provider history" } as {
    message: string;
    __eveClientContext?: readonly string[];
  };
  input.__eveClientContext = ["current time and channel metadata"];
  const result = await runWithContext(null, () =>
    harness(
      { ...limitedSession(0, 1_000_000), limits: {} },
      input,
    ),
  );
  await flushMicrotasks();

  assert.equal(result.session.compaction.lastKnownInputTokens, 150_000);
  assert.equal(result.session.compaction.lastKnownPromptMessageCount, 1);
  assert.equal(events.includes("compaction.requested"), true);
});

void test("turn_38-40 regression: the continue grant survives cancellation rollback", () => {
  const sessionId = "wrun_turn38";
  const request = createSessionLimitContinuationRequest({
    sessionId,
    violation: { kind: "input", limit: 100, usedTokens: 100 },
  });
  const durableState = {
    continuationToken: "test",
    emissionState: {
      sequence: 38,
      sessionStarted: true,
      stepIndex: 0,
      turnId: "turn_38",
    },
    hasProxyInputRequests: false,
    sessionId,
    snapshot: {
      version: 1,
      session: {
        agent: { system: "Reply once." },
        continuationToken: "test",
        history: [],
        sessionId,
        state: {
          "eve.runtime.pendingInputBatches": [
            { requests: [request], responseMessages: [] },
          ],
        },
      },
    },
    version: 1,
  } as unknown as DurableSessionState;
  const decision = detectSessionLimitContinuationDecision({
    payload: {
      kind: "deliver",
      payloads: [
        {
          inputResponses: [
            { optionId: "continue", requestId: request.requestId },
          ],
        },
      ],
    },
    sessionState: durableState,
  });

  assert.deepEqual(decision, { granted: true, requestId: request.requestId });

  // The cancelled turn rolls back to the pre-turn snapshot. Re-applying the
  // ferried decision, as settleCancelledTurnStep does, leaves turn_40 inside
  // the granted window instead of parking on the same prompt again.
  const rolledBack = limitedSession(100, 100);
  const settled = bumpSessionRuntimeUsageLimits(rolledBack);
  assert.equal(getSessionUsageLimitViolation(settled), null);
  assert.equal(getSessionRuntimeUsageLimits(settled).inputTokens, 200);
});
