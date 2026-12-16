/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// TLA+ conformance: specs/TurnLimitCompaction.tla
// Mode: CoreNoSessionLimit = TRUE (TurnLimitCompaction-iva-core.cfg)
// Invariants: HiddenUsageIsRecorded, HiddenBulkIsCompacted, NeverParkedOnSessionLimit
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type { LanguageModel, ModelMessage } from "ai";
import type { MessageStreamEvent } from "eve/client";
import { ToolBroker } from "eve/core/tool-broker";
import { runToolLoop } from "eve/core/tool-loop";

type CompactionState = Parameters<typeof runToolLoop>[0]["compaction"];

function makeStream(chunks: readonly Record<string, unknown>[]) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

test("TurnLimitCompaction HiddenUsageIsRecorded + HiddenBulkIsCompacted: large model-reported usage triggers pre-step compaction despite tiny visible messages", async () => {
  const broker = new ToolBroker({ spillDir: "/tmp/iva-turn-limit-compaction-test" });
  broker.registerTool("ping", {
    __eveKind: "tool",
    description: "ping",
    inputSchema: { type: "object", properties: {} },
    execute: () => ({ ok: true }),
  });
  const grant = broker.issueGrant({
    sessionId: "s-turn-limit-compaction",
    turnId: "turn_0",
    auth: null,
    channelKind: "http",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => undefined,
  });

  const savedSnapshots: number[] = [];
  const events: MessageStreamEvent[] = [];
  let streamCalls = 0;
  let compactionGenerateCalls = 0;

  // Step 0 reports hidden bulk (190k input tokens, above 160k threshold) with tiny visible history.
  // Step 1 must run pre-step compaction before calling the model again.
  const model = {
    specificationVersion: "v3",
    provider: "test",
    modelId: "acp-hidden-bulk",
    supportedUrls: {},
    doGenerate() {
      compactionGenerateCalls += 1;
      return Promise.resolve({
        content: [{ type: "text", text: "Compact checkpoint of earlier turns." }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 500, noCache: 500, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 40, text: 40, reasoning: 0 },
        },
        warnings: [],
      });
    },
    doStream() {
      streamCalls += 1;
      if (streamCalls === 1) {
        return Promise.resolve({
          stream: makeStream([
            {
              type: "tool-call",
              toolCallId: "call_1",
              toolName: "ping",
              input: "{}",
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
              usage: {
                inputTokens: { total: 190_000, noCache: 190_000, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 20, text: 20, reasoning: 0 },
              },
            },
          ]),
        });
      }
      return Promise.resolve({
        stream: makeStream([
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: "done after hidden-bulk compaction" },
          { type: "text-end", id: "t" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 2_000, noCache: 2_000, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 15, text: 15, reasoning: 0 },
            },
          },
        ]),
      });
    },
  } as unknown as LanguageModel;

  const compaction: CompactionState = { compactionEpoch: 0 };
  // Visible history is tiny (~500 tokens, far below the 160k threshold), yet older turns
  // exceed the compact checkpoint size so summarization genuinely shrinks them.
  const pad = "summary context ".repeat(20);
  const messages: ModelMessage[] = [
    { role: "user", content: `turn 1 ${pad}` },
    { role: "assistant", content: `reply 1 ${pad}` },
    { role: "user", content: `turn 2 ${pad}` },
    { role: "assistant", content: `reply 2 ${pad}` },
    { role: "user", content: `turn 3 ${pad}` },
    { role: "assistant", content: `reply 3 ${pad}` },
    { role: "user", content: "turn 4" },
  ];

  const res = await runToolLoop({
    sessionId: "s-turn-limit-compaction",
    turnId: "turn_0",
    messages,
    systemPrompt: "Iva",
    broker,
    grant,
    brokerUrl: "http://127.0.0.1:0",
    compaction,
    resolveStepModel: () => Promise.resolve({
      model,
      contextWindowTokens: 200_000,
      compactionThresholdTokens: 160_000,
    }),
    maxSteps: 4,
    emit: (ev) => events.push(ev),
    onSaveState: () => {
      if (compaction.lastKnownInputTokens !== undefined) {
        savedSnapshots.push(compaction.lastKnownInputTokens);
      }
    },
  });

  // HiddenUsageIsRecorded: step 0 recorded >= 160_000 even though visible messages are ~50 tokens.
  assert.ok(
    savedSnapshots.some((tokens) => tokens >= 160_000),
    `expected saved lastKnownInputTokens >= 160000, got ${JSON.stringify(savedSnapshots)}`,
  );
  // HiddenBulkIsCompacted: pre-step compaction ran before step 1.
  assert.ok(
    events.some(
      (ev) => ev.type === "compaction.requested" && ev.data?.mode === "pre-step",
    ),
    `expected pre-step compaction.requested, got ${JSON.stringify(events.map((e) => e.type))}`,
  );
  assert.ok(
    compactionGenerateCalls >= 1,
    `expected compaction summarizer to run, got ${compactionGenerateCalls}`,
  );
  assert.equal(compaction.compactionEpoch, 1);
  assert.equal(res.finalText, "done after hidden-bulk compaction");
  broker.revokeGrant(grant.token);
});

test("TurnLimitCompaction NeverParkedOnSessionLimit: cumulative input tokens past 40M never park the turn on session-limit", async () => {
  const broker = new ToolBroker({ spillDir: "/tmp/iva-turn-limit-compaction-test" });
  broker.registerTool("ping", {
    __eveKind: "tool",
    description: "ping",
    inputSchema: { type: "object", properties: {} },
    execute: () => ({ ok: true }),
  });
  const grant = broker.issueGrant({
    sessionId: "s-turn-no-session-limit",
    turnId: "turn_0",
    auth: null,
    channelKind: "http",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => undefined,
  });

  const events: MessageStreamEvent[] = [];
  let calls = 0;
  const model = {
    specificationVersion: "v3",
    provider: "test",
    modelId: "huge-usage",
    supportedUrls: {},
    doGenerate() {
      return Promise.resolve({
        content: [{ type: "text", text: "summary" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 10, text: 10, reasoning: 0 },
        },
        warnings: [],
      });
    },
    doStream() {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve({
          stream: makeStream([
            { type: "tool-call", toolCallId: "c1", toolName: "ping", input: "{}" },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
              usage: {
                inputTokens: { total: 45_000_000, noCache: 45_000_000, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 10, text: 10, reasoning: 0 },
              },
            },
          ]),
        });
      }
      return Promise.resolve({
        stream: makeStream([
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: "finished past 40M" },
          { type: "text-end", id: "t" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 45_000_000, noCache: 45_000_000, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 10, text: 10, reasoning: 0 },
            },
          },
        ]),
      });
    },
  } as unknown as LanguageModel;

  const res = await runToolLoop({
    sessionId: "s-turn-no-session-limit",
    turnId: "turn_0",
    messages: [{ role: "user", content: "keep going" }],
    systemPrompt: "Iva",
    broker,
    grant,
    brokerUrl: "http://127.0.0.1:0",
    compaction: { compactionEpoch: 0 },
    resolveStepModel: () => Promise.resolve({
      model,
      contextWindowTokens: 1_000_000,
      compactionThresholdTokens: 300_000,
    }),
    maxSteps: 4,
    emit: (ev) => events.push(ev),
  });

  assert.equal(res.finalText, "finished past 40M");
  assert.equal(res.cancelled, false);
  assert.equal(res.inputCalls, undefined);
  assert.ok(
    !events.some((ev) => ev.type === "input.requested"),
    `expected no session-limit park, got ${JSON.stringify(events.map((e) => e.type))}`,
  );
  broker.revokeGrant(grant.token);
});
