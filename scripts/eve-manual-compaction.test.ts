/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
import assert from "node:assert/strict";
import test from "node:test";
import type { LanguageModel, ModelMessage } from "ai";
import { createToolLoopHarness } from "eve/core/tool-loop";

function fakeModel(replies: string[]): LanguageModel {
  let i = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "test-model",
    supportedUrls: {},
    doGenerate() {
      const text = replies[Math.min(i++, replies.length - 1)] ?? "summary";
      return Promise.resolve({
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 500, noCache: 500, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 50, text: 50, reasoning: 0 },
        },
        warnings: [],
      });
    },
    doStream() {
      const text = replies[Math.min(i++, replies.length - 1)] ?? "reply";
      const stream = new ReadableStream({
        start(c) {
          c.enqueue({ type: "text-start", id: "t1" });
          c.enqueue({ type: "text-delta", id: "t1", delta: text });
          c.enqueue({ type: "text-end", id: "t1" });
          c.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 500, noCache: 500, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 50, text: 50, reasoning: 0 },
            },
          });
          c.close();
        },
      });
      return Promise.resolve({ stream });
    },
  } as unknown as LanguageModel;
}

test("manual compaction flag compacts history before the next model step", async () => {
  const events: Array<{ type: string }> = [];
  const step = createToolLoopHarness({
    resolveModel: () => Promise.resolve(fakeModel(["Checkpoint summary", "Answer after compact"])),
    handleEvent: (ev) => {
      events.push(ev);
    },
  });
  const history: ModelMessage[] = [
    { role: "user", content: "First old question " + "a".repeat(2000) },
    { role: "assistant", content: "First old answer " + "b".repeat(2000) },
    { role: "user", content: "Second old question " + "c".repeat(2000) },
    { role: "assistant", content: "Second old answer " + "d".repeat(2000) },
  ];
  const res = await step(
    {
      agent: { system: "You are Iva." },
      compaction: { threshold: 100_000, manualRequested: true },
      history,
    },
    { message: "Continue" },
  );
  assert.equal(res.settledTurn.output, "Answer after compact");
  assert.ok(events.some((e) => e.type === "compaction.requested"));
  assert.ok(events.some((e) => e.type === "compaction.completed"));
});
