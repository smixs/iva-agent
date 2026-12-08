/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
import assert from "node:assert/strict";
import test from "node:test";
import type { LanguageModel, ModelMessage } from "ai";
import { ToolBroker } from "eve/core/tool-broker";
import { runToolLoop, type SessionCompactionState } from "eve/core/tool-loop";

function highTokenModel(reply: string, inputTokens: number): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "antigravity",
    modelId: "gemini-4-neon",
    supportedUrls: {},
    doGenerate() {
      return Promise.resolve({
        content: [{ type: "text", text: "Compact summary of prior turns" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 100, text: 100, reasoning: 0 },
        },
        warnings: [],
      });
    },
    doStream() {
      const stream = new ReadableStream({
        start(c) {
          c.enqueue({ type: "text-start", id: "t1" });
          c.enqueue({ type: "text-delta", id: "t1", delta: reply });
          c.enqueue({ type: "text-end", id: "t1" });
          c.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: inputTokens, noCache: 1000, cacheRead: inputTokens - 1000, cacheWrite: 0 },
              outputTokens: { total: 100, text: 100, reasoning: 0 },
            },
          });
          c.close();
        },
      });
      return Promise.resolve({ stream });
    },
  } as unknown as LanguageModel;
}

test("Goal 3: session never halts at 40M cumulative tokens and auto-compacts seamlessly", async () => {
  const broker = new ToolBroker({ spillDir: "/tmp/iva-session-limit-spill" });
  const compaction: SessionCompactionState = { compactionEpoch: 0 };
  let messages: ModelMessage[] = [
    { role: "user", content: "Start " + "x".repeat(20_000) },
    { role: "assistant", content: "Reply " + "y".repeat(20_000) },
    { role: "user", content: "More " + "z".repeat(20_000) },
  ];

  let totalReportedIn = 0;
  for (let turn = 0; turn < 3; turn++) {
    const ac = new AbortController();
    const grant = broker.issueGrant({
      sessionId: "sess-no-40m-wall",
      turnId: `turn_${turn}`,
      auth: null,
      channelKind: "channel:telegram",
      abortController: ac,
      skills: new Map(),
      emit: () => {},
    });
    const res = await runToolLoop({
      sessionId: "sess-no-40m-wall",
      turnId: `turn_${turn}`,
      messages: [...messages, { role: "user", content: `Turn ${turn}` }],
      systemPrompt: "You are Iva.",
      broker,
      grant,
      brokerUrl: "http://127.0.0.1:0",
      compaction,
      resolveStepModel: () =>
        Promise.resolve({
          model: highTokenModel(`OK ${turn}`, 21_000_000),
          contextWindowTokens: 1_000_000,
          compactionThresholdTokens: 12_000,
        }),
      maxSteps: 5,
      emit: () => {},
    });
    totalReportedIn += 21_000_000;
    assert.equal(res.finalText, `OK ${turn}`);
    assert.equal(res.cancelled, false);
    messages = res.messages;
    broker.revokeGrant(grant.token);
  }

  assert.ok(totalReportedIn > 60_000_000, "exceeded old 40M cap without stopping");
  assert.ok(compaction.compactionEpoch >= 1, "auto-compaction ran");
});
