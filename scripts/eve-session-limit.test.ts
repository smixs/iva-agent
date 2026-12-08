// Граница с eve: лимит сессии владельца продолжается без английского HITL,
// а ответ «continue» переживает отмену хода новым сообщением (turn_38–40).
import assert from "node:assert/strict";
import test from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { createToolLoopHarness } from "../node_modules/eve/dist/src/harness/tool-loop.js";
import type { HarnessSession } from "../node_modules/eve/dist/src/harness/types.js";
import {
  getSessionRuntimeUsageLimits,
  getSessionUsageLimitViolation,
} from "../node_modules/eve/dist/src/harness/turn-tag-state.js";
import { createSessionLimitContinuationRequest } from "../node_modules/eve/dist/src/harness/session-limit-continuation.js";
import { detectSessionLimitContinuationDecision } from "../node_modules/eve/dist/src/execution/session-limit-continuation-grant.js";
import type { DurableSessionState } from "../node_modules/eve/dist/src/execution/durable-session-store.js";
import { settleCancelledTurnStep } from "../node_modules/eve/dist/src/execution/settle-cancelled-turn-step.js";
import { withBundledCompiledArtifacts } from "../node_modules/eve/dist/src/runtime/loaders/bundled-artifacts.js";
import {
  createCompiledAgentManifest,
  ROOT_COMPILED_AGENT_NODE_ID,
  type CompiledAgentManifest,
} from "../node_modules/eve/dist/src/compiler/manifest.js";
import type { CompiledModuleMap } from "../node_modules/eve/dist/src/compiler/module-map.js";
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
          inputTokens: {
            total: inputTokens,
            noCache: inputTokens,
            cacheRead: 0,
            cacheWrite: 0,
          },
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

async function runWithContext<T>(
  auth: typeof ownerAuth | null,
  fn: () => Promise<T>,
) {
  const ctx = new ContextContainer();
  ctx.set(AuthKey, auth);
  return contextStorage.run(ctx, fn);
}

const flushMicrotasks = async () => {
  for (let index = 0; index < 80; index += 1) await Promise.resolve();
};

const probeModuleBinding = (logicalPath: string) => ({
  backing: {
    externalDependencies: [],
    kind: "filesystem" as const,
    sourcePath: `/virtual/${logicalPath}`,
  },
  logicalPath,
  owner: { kind: "application" as const },
  usage: { compile: true, runtimeEntry: true },
});

function probeCompiledArtifacts(): {
  readonly manifest: CompiledAgentManifest;
  readonly moduleMap: CompiledModuleMap;
} {
  return {
    manifest: createCompiledAgentManifest({
      agentRoot: "/virtual/agent",
      appRoot: "/virtual",
      bindings: {
        "agent-source": probeModuleBinding("agent/agent.ts"),
        "sandbox-source": probeModuleBinding("agent/sandbox.ts"),
      },
      channelRoutes: { effective: [], preflight: [], shadowed: [] },
      config: {
        model: {
          id: "iva/test-model",
          routing: { kind: "external", provider: "test" },
        },
        name: "session-limit-test-agent",
        source: {
          logicalPath: "agent/agent.ts",
          sourceId: "agent-source",
          sourceKind: "module",
        },
      },
      sandbox: {
        logicalPath: "agent/sandbox.ts",
        sourceHash: "session-limit-test",
        sourceId: "sandbox-source",
        sourceKind: "module",
      },
      sourceComposition: { entries: [] },
    }),
    moduleMap: {
      nodes: {
        [ROOT_COMPILED_AGENT_NODE_ID]: {
          modules: {
            "agent-source": { default: {} },
            "sandbox-source": { default: {} },
          },
        },
      },
    },
  };
}

function rollbackDurableState(input: {
  readonly includeRequest: boolean;
  readonly request: ReturnType<typeof createSessionLimitContinuationRequest>;
  readonly sessionId: string;
}): DurableSessionState {
  const emissionState = {
    sequence: 38,
    sessionStarted: true,
    stepIndex: 0,
    turnId: "turn_38",
  };
  const usedInputTokens = input.includeRequest ? 100 : 150;
  const state: Record<string, unknown> = {
    "eve.harness.emission": emissionState,
    "eve.harness.turnUsage": {
      ...zeroUsage,
      session: { ...zeroUsage, inputTokens: usedInputTokens },
      turnId: "turn_38",
    },
  };
  if (input.includeRequest) {
    state["eve.runtime.pendingInputBatches"] = [
      { requests: [input.request], responseMessages: [] },
    ];
  } else {
    state["eve.harness.sessionRuntimeTokenLimit"] = { inputTokens: 200 };
  }

  return {
    continuationToken: "test",
    emissionState,
    hasProxyInputRequests: false,
    sessionId: input.sessionId,
    snapshot: {
      version: 1,
      session: {
        agent: { system: "Reply once." },
        continuationToken: "test",
        history: [],
        limits: { maxInputTokensPerSession: 100 },
        sessionId: input.sessionId,
        state,
      },
    },
    version: 1,
  };
}

const serializedSettleContext = (
  sessionId: string,
): Record<string, unknown> => ({
  "eve.auth": null,
  "eve.bundle": { source: { kind: "bundled" } },
  "eve.channel": { kind: "http", state: {} },
  "eve.continuationToken": "test",
  "eve.initiatorAuth": null,
  "eve.mode": "conversation",
  "eve.sessionId": sessionId,
});

async function settleCancelledRollback(input: {
  readonly includeRequest: boolean;
}) {
  const sessionId = "wrun_turn38";
  const request = createSessionLimitContinuationRequest({
    sessionId,
    violation: { kind: "input", limit: 100, usedTokens: 100 },
  });
  const sessionState = rollbackDurableState({
    includeRequest: input.includeRequest,
    request,
    sessionId,
  });
  const detected = input.includeRequest
    ? detectSessionLimitContinuationDecision({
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
        sessionState,
      })
    : undefined;
  if (input.includeRequest) {
    assert.deepEqual(detected, { granted: true, requestId: request.requestId });
  }
  const continuation = detected ?? {
    granted: true,
    requestId: request.requestId,
  };
  const chunks: string[] = [];
  const parentWritable = new WritableStream<Uint8Array>({
    write(chunk) {
      chunks.push(Buffer.from(chunk).toString("utf8"));
    },
  });

  return withBundledCompiledArtifacts(probeCompiledArtifacts(), async () => ({
    chunks,
    settled: await settleCancelledTurnStep({
      parentWritable,
      serializedContext: serializedSettleContext(sessionId),
      sessionLimitContinuation: continuation,
      sessionState,
    }),
  }));
}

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
    harness({ ...limitedSession(0, 1_000_000), limits: {} }, input),
  );
  await flushMicrotasks();

  assert.equal(result.session.compaction.lastKnownInputTokens, 150_000);
  assert.equal(result.session.compaction.lastKnownPromptMessageCount, 1);
  assert.equal(events.includes("compaction.requested"), true);
});

void test("turn_38-40 regression: settleCancelledTurnStep re-applies a rolled-back continue grant once", async () => {
  const { chunks, settled } = await settleCancelledRollback({
    includeRequest: true,
  });
  const session = settled.sessionState.snapshot?.session;
  if (session === undefined) assert.fail("settled session snapshot is missing");

  assert.equal(getSessionRuntimeUsageLimits(session).inputTokens, 200);
  assert.equal(getSessionUsageLimitViolation(session), null);
  assert.equal(
    chunks.some((chunk) => chunk.includes('"type":"turn.cancelled"')),
    true,
  );
  assert.equal(
    chunks.some((chunk) => chunk.includes('"type":"session.waiting"')),
    true,
  );
});

void test("turn_38-40 regression: settleCancelledTurnStep does not double-grant without the rolled-back request", async () => {
  const { settled } = await settleCancelledRollback({ includeRequest: false });
  const session = settled.sessionState.snapshot?.session;
  if (session === undefined) assert.fail("settled session snapshot is missing");

  assert.equal(getSessionRuntimeUsageLimits(session).inputTokens, 200);
  assert.equal(getSessionUsageLimitViolation(session), null);
});
