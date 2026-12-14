/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { ToolBroker } from "eve/core/tool-broker";
import { runToolLoop } from "eve/core/tool-loop";

test("T3128: runaway guard keeps tool schemas and disables selection with toolChoice none", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "iva-runaway-tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls: Array<{
    readonly tools?: unknown;
    readonly toolChoice?: unknown;
  }> = [];
  const model = new MockLanguageModelV4({
    doStream: (options) => {
      calls.push({
        tools: options.tools,
        toolChoice: options.toolChoice,
      });
      return Promise.resolve({
        stream: convertArrayToReadableStream([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "final" },
          { type: "text-end", id: "t1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: 10,
                noCache: 10,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 2, text: 2, reasoning: 0 },
            },
          },
        ]),
      });
    },
  });
  const broker = new ToolBroker({ spillDir: dir });
  broker.registerTool("side_effect", {
    __eveKind: "tool",
    description: "test side effect",
    inputSchema: { type: "object", properties: {} },
    execute: () => ({ ok: true }),
  });
  const grant = broker.issueGrant({
    sessionId: "s-runaway-tools",
    turnId: "turn_0",
    auth: null,
    channelKind: "http",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => undefined,
  });
  t.after(() => broker.revokeGrant(grant.token));

  const result = await runToolLoop({
    sessionId: "s-runaway-tools",
    turnId: "turn_0",
    messages: [{ role: "user", content: "finish" }],
    systemPrompt: "Iva",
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
    maxSteps: 1,
    emit: () => undefined,
  });

  assert.equal(result.finishReason, "stop");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.toolChoice, { type: "none" });
  assert.ok(
    Array.isArray(calls[0]?.tools) &&
      calls[0].tools.some(
        (tool) => (tool as { name?: unknown }).name === "side_effect",
      ),
    "the final guard request keeps the same tool schemas on the wire",
  );
});
