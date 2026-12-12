/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
import assert from "node:assert/strict";
import test from "node:test";
import type { LanguageModel } from "ai";
import { classifyModelCallError, createToolLoopHarness } from "eve/core/tool-loop";

test("transient 5xx/429/network errors are retried while 400/AbortError stay terminal", async (t) => {
  assert.equal(classifyModelCallError(Object.assign(new Error("overloaded"), { statusCode: 503 })), "retry");
  assert.equal(classifyModelCallError(Object.assign(new Error("rate limited"), { statusCode: 429 })), "retry");
  assert.equal(classifyModelCallError(Object.assign(new Error("bad request"), { statusCode: 400 })), "terminal");
  assert.equal(classifyModelCallError(Object.assign(new Error("aborted"), { name: "AbortError" })), "terminal");

  const origSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", ((cb: (...a: unknown[]) => void, _ms?: number, ...rest: unknown[]) =>
    origSetTimeout(cb, 0, ...rest)) as typeof setTimeout);

  let attempts = 0;
  const flakyModel = {
    specificationVersion: "v3",
    provider: "test",
    modelId: "flaky",
    supportedUrls: {},
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream() {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(Object.assign(new Error("temporary 503"), { statusCode: 503 }));
      }
      const stream = new ReadableStream({
        start(c) {
          c.enqueue({ type: "text-start", id: "t1" });
          c.enqueue({ type: "text-delta", id: "t1", delta: "Recovered on retry" });
          c.enqueue({ type: "text-end", id: "t1" });
          c.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 10, text: 10, reasoning: 0 },
            },
          });
          c.close();
        },
      });
      return Promise.resolve({ stream });
    },
  } as unknown as LanguageModel;

  const step = createToolLoopHarness({
    resolveModel: () => Promise.resolve(flakyModel),
  });
  const res = await step(
    { agent: { system: "Iva" }, history: [] },
    { message: "hello" },
  );
  assert.equal(attempts, 2);
  assert.equal(res.settledTurn.output, "Recovered on retry");
});
