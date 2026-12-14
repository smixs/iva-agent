import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { ToolBroker } from "eve/core/tool-broker";
import { runToolLoop } from "eve/core/tool-loop";
import type { UsageRecord } from "#lib/usage.ts";

await import("./lib/ts-esm-hooks.ts");
const { claudeUsage } = await import("#lib/claude-cli.ts");
const { default: hook } = await import("#hooks/usage.ts");

await test("#452: Claude fixture → ai@7 stream → step.completed → helper usage.jsonl", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "iva-step-usage-"));
  const previous = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  });
  const model = new MockLanguageModelV4({
    doStream: () =>
      Promise.resolve({
        stream: convertArrayToReadableStream([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "ok" },
          { type: "text-end", id: "t1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: claudeUsage({
              input_tokens: 221,
              cache_read_input_tokens: 30976,
              cache_creation_input_tokens: 64,
              output_tokens: 12,
            }),
          },
        ]),
      }),
  });
  const ids = { sessionId: "s1", turnId: "turn_0" };
  const broker = new ToolBroker({ spillDir: dir });
  const grant = broker.issueGrant({
    ...ids,
    auth: null,
    channelKind: "http",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => undefined,
  });
  t.after(() => broker.revokeGrant(grant.token));
  const events: unknown[] = [];
  await runToolLoop({
    ...ids,
    messages: [{ role: "user", content: "test" }],
    systemPrompt: "test",
    broker,
    grant,
    brokerUrl: "http://127.0.0.1:0",
    compaction: { compactionEpoch: 0 },
    resolveStepModel: () =>
      Promise.resolve({
        model,
        contextWindowTokens: 200_000,
        compactionThresholdTokens: 160_000,
      }),
    emit(event) {
      if (event.type !== "step.completed") return;
      events.push(event.data.usage);
      hook.events[event.type](event, {
        session: {
          id: ids.sessionId,
          auth: {
            current: null,
            initiator: {
              authenticator: "iva-bearer",
              principalId: "helper-test",
              attributes: { iva_turn: "helper" },
            },
          },
        },
        channel: { kind: "http" },
        getSandbox: () => assert.fail("usage must not open a sandbox"),
      });
    },
  });
  const row = JSON.parse(
    readFileSync(join(dir, "usage.jsonl"), "utf8"),
  ) as UsageRecord;
  assert.deepEqual(
    {
      events,
      row: [
        row.source,
        row.in,
        row.out,
        row.cacheRead,
        row.cacheWrite,
        row.total,
      ],
    },
    {
      events: [
        {
          inputTokens: 31261,
          outputTokens: 12,
          cacheReadTokens: 30976,
          cacheWriteTokens: 64,
        },
      ],
      row: ["helper", 31261, 12, 30976, 64, 31273],
    },
  );
});

await test("T3128: cumulative ACP turn usage stays accounting metadata; per-request peak drives compaction", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "iva-acp-peak-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const model = new MockLanguageModelV4({
    doStream: () =>
      Promise.resolve({
        stream: convertArrayToReadableStream([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "ok" },
          { type: "text-end", id: "t1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: 400_000,
                noCache: 400_000,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 20, text: 20, reasoning: 0 },
            },
            providerMetadata: {
              "iva-antigravity": {
                peakInputTokens: 1_000,
                turnInputTokens: 400_000,
              },
            },
          },
        ]),
      }),
  });
  const broker = new ToolBroker({ spillDir: dir });
  const grant = broker.issueGrant({
    sessionId: "s-acp-usage",
    turnId: "turn_0",
    auth: null,
    channelKind: "http",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => undefined,
  });
  t.after(() => broker.revokeGrant(grant.token));
  const compaction = { compactionEpoch: 0 };
  const events: string[] = [];
  const result = await runToolLoop({
    sessionId: "s-acp-usage",
    turnId: "turn_0",
    messages: [{ role: "user", content: "small prompt" }],
    systemPrompt: "stable system",
    broker,
    grant,
    brokerUrl: "http://127.0.0.1:0",
    compaction,
    resolveStepModel: () =>
      Promise.resolve({
        model,
        contextWindowTokens: 1_000_000,
        compactionThresholdTokens: 8_000,
      }),
    emit(event) {
      events.push(event.type);
    },
  });
  assert.equal(result.finishReason, "stop");
  assert.equal(
    events.filter((type) => type === "compaction.requested").length,
    0,
    "cumulative session/prompt usage must not compact a small per-request context",
  );
  assert.equal(compaction.compactionEpoch, 0);
});
