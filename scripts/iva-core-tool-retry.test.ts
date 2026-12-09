/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// P1/P2 (T2492): повтор вызова модели после повторяемой ошибки не исполняет второй раз
// инструмент, который уже ушёл в execute внутри streamText; до первого исполнения
// инструмента обычный retry сохраняется.
import assert from "node:assert/strict";
import test from "node:test";
import type { LanguageModel } from "ai";
import { ToolBroker } from "eve/core/tool-broker";
import {
  buildModelFailurePayload,
  runToolLoop,
  type RunToolLoopResult,
} from "eve/core/tool-loop";

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function finish(unified: "stop" | "tool-calls") {
  return {
    type: "finish" as const,
    finishReason: { unified, raw: unified },
    usage,
  };
}

function instantRetryBackoff(t: test.TestContext): void {
  const origSetTimeout = globalThis.setTimeout;
  t.mock.method(
    globalThis,
    "setTimeout",
    ((cb: (...args: unknown[]) => void, _ms?: number, ...rest: unknown[]) =>
      origSetTimeout(cb, 0, ...rest)) as typeof setTimeout,
  );
}

function registerSideEffectTool(
  broker: ToolBroker,
  count: () => void,
): void {
  broker.registerTool("side_effect", {
    __eveKind: "tool",
    description: "test side effect",
    inputSchema: { type: "object", properties: {} },
    execute: () => {
      count();
      return { ok: true };
    },
  });
}

async function runLoop(input: {
  readonly broker: ToolBroker;
  readonly grant: ReturnType<ToolBroker["issueGrant"]>;
  readonly model: LanguageModel;
}): Promise<RunToolLoopResult> {
  return runToolLoop({
    sessionId: "s-tool-retry",
    turnId: "turn_0",
    messages: [{ role: "user", content: "do it" }],
    systemPrompt: "Iva",
    broker: input.broker,
    grant: input.grant,
    brokerUrl: "http://127.0.0.1:0",
    compaction: { compactionEpoch: 0 },
    resolveStepModel: () =>
      Promise.resolve({
        model: input.model,
        contextWindowTokens: 200_000,
        compactionThresholdTokens: 160_000,
      }),
    maxSteps: 3,
    emit: () => undefined,
  });
}

function makeBroker() {
  const broker = new ToolBroker({ spillDir: "/tmp/iva-test-spill" });
  const grant = broker.issueGrant({
    sessionId: "s-tool-retry",
    turnId: "turn_0",
    auth: null,
    channelKind: "http",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => undefined,
  });
  return { broker, grant };
}

test("P1: a retryable stream error after an executed tool does not execute that tool again", async (t) => {
  instantRetryBackoff(t);
  let modelAttempts = 0;
  let executions = 0;
  const model = {
    specificationVersion: "v3",
    provider: "test",
    modelId: "tool-then-stream-error",
    supportedUrls: {},
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream() {
      modelAttempts += 1;
      const callId = `call-${modelAttempts}`;
      return Promise.resolve({
        stream: new ReadableStream({
          start(c) {
            c.enqueue({
              type: "tool-call",
              toolCallId: callId,
              toolName: "side_effect",
              input: "{}",
            });
            c.enqueue(finish("tool-calls"));
            c.enqueue({ type: "error", error: new Error("socket hang up") });
            c.close();
          },
        }),
      });
    },
  } as unknown as LanguageModel;

  const { broker, grant } = makeBroker();
  registerSideEffectTool(broker, () => {
    executions += 1;
  });
  let failure: unknown;
  try {
    try {
      await runLoop({ broker, grant, model });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof Error, "the step must fail visibly");
    assert.match(failure.message, /socket hang up/u);
    assert.equal(executions, 1, "the side-effect tool runs exactly once");
    assert.equal(modelAttempts, 1, "the model call must not be retried after a tool executed");
    assert.equal(buildModelFailurePayload(failure).details.toolExecuted, true);
  } finally {
    broker.revokeGrant(grant.token);
  }
});

test("P2: a retryable error before any tool execution still retries the model call", async (t) => {
  instantRetryBackoff(t);
  let modelAttempts = 0;
  let executions = 0;
  const model = {
    specificationVersion: "v3",
    provider: "test",
    modelId: "error-before-tool",
    supportedUrls: {},
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream() {
      modelAttempts += 1;
      const first = modelAttempts === 1;
      return Promise.resolve({
        stream: new ReadableStream({
          start(c) {
            if (first) {
              c.enqueue({
                type: "error",
                error: Object.assign(new Error("temporary 503"), { statusCode: 503 }),
              });
            } else {
              c.enqueue({ type: "text-start", id: "t1" });
              c.enqueue({ type: "text-delta", id: "t1", delta: "recovered" });
              c.enqueue({ type: "text-end", id: "t1" });
              c.enqueue(finish("stop"));
            }
            c.close();
          },
        }),
      });
    },
  } as unknown as LanguageModel;

  const { broker, grant } = makeBroker();
  registerSideEffectTool(broker, () => {
    executions += 1;
  });
  try {
    const res = await runLoop({ broker, grant, model });
    assert.equal(res.finalText, "recovered");
    assert.equal(modelAttempts, 2);
    assert.equal(executions, 0);
  } finally {
    broker.revokeGrant(grant.token);
  }
});
