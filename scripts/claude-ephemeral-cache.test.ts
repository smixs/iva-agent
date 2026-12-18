/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// Кэш Claude переживает служебную приписку шага (метр ADR-0035, заметка потолка): метка кэша
// шага N стоит на префиксе, который целиком есть в запросе шага N+1.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { ToolBroker } from "eve/core/tool-broker";
import { runToolLoop } from "eve/core/tool-loop";
import { pinMessageBreakpoint } from "../agent/lib/claude-admission.ts";
import { claudeHistory, claudeStableQuery } from "../agent/lib/claude-cli.ts";

process.env.MODEL_PROVIDER = "ollama";
const { makeTextModel, withReplayableReasoning } =
  await import("../agent/provider.ts");

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 2, text: 2, reasoning: 0 },
};

async function prompts(calls: number): Promise<LanguageModelV4Prompt[]> {
  const dir = mkdtempSync(join(tmpdir(), "iva-ephemeral-cache-"));
  try {
    const seen: LanguageModelV4Prompt[] = [];
    const model = withReplayableReasoning(
      makeTextModel({
        provider: "claude",
        model: "test",
        chatModelSeesImages: () => Promise.resolve(false),
      }),
      false,
    );
    const mock = new MockLanguageModelV4({
      doStream: (options) => {
        seen.push(structuredClone(options.prompt));
        const i = seen.length - 1;
        const parts =
          i < calls
            ? [
                {
                  type: "tool-call",
                  toolCallId: `toolu_${i}`,
                  toolName: "lookup",
                  input: JSON.stringify({ n: i }),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_use" },
                  usage,
                },
              ]
            : [
                { type: "text-start", id: "t" },
                { type: "text-delta", id: "t", delta: "done" },
                { type: "text-end", id: "t" },
                {
                  type: "finish",
                  finishReason: { unified: "stop", raw: "end_turn" },
                  usage,
                },
              ];
        return Promise.resolve({
          stream: convertArrayToReadableStream(parts as never[]),
        });
      },
    });
    Object.assign(model, { doStream: mock.doStream.bind(mock) });
    const broker = new ToolBroker({ spillDir: dir });
    broker.registerTool("lookup", {
      __eveKind: "tool",
      description: "lookup",
      inputSchema: { type: "object", properties: { n: { type: "number" } } },
      execute: (input: { n: number }) => `rows for ${String(input.n)}`,
    } as never);
    const grant = broker.issueGrant({
      sessionId: "s-ephemeral-cache",
      turnId: "turn_0",
      auth: null,
      channelKind: "http",
      abortController: new AbortController(),
      skills: new Map(),
      emit: () => undefined,
    });
    await runToolLoop({
      sessionId: "s-ephemeral-cache",
      turnId: "turn_0",
      messages: [{ role: "user", content: "go" }],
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
      maxSteps: calls + 2,
      emit: () => undefined,
    });
    broker.revokeGrant(grant.token);
    return seen;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Блоки провода до метки кэша включительно: CLI ставит метку на последний блок, реле переносит. */
function cachedPrefix(prompt: LanguageModelV4Prompt): {
  cached: string[];
  all: string[];
} {
  const { frames } = claudeHistory(prompt);
  const messages = frames.map((f) => ({
    role: f.message.role,
    content: structuredClone(f.message.content),
  }));
  const last = messages.at(-1)!.content as Array<Record<string, unknown>>;
  last[last.length - 1].cache_control = { type: "ephemeral" };
  const pinned = JSON.parse(
    pinMessageBreakpoint(
      Buffer.from(JSON.stringify({ messages })),
      claudeStableQuery(prompt, frames),
    ).toString("utf8"),
  ) as {
    messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
  };
  const all: string[] = [];
  let mark = -1;
  pinned.messages.forEach((m, mi) =>
    m.content.forEach((block) => {
      const { cache_control: marker, ...plain } = block;
      all.push(`${String(mi)}|${m.role}|${JSON.stringify(plain)}`);
      if (marker !== undefined) mark = all.length - 1;
    }),
  );
  return { cached: all.slice(0, mark + 1), all };
}

test("the Claude cache prefix of every step survives into the next step despite the turn meter", async () => {
  const seen = await prompts(6);
  assert.ok(seen.length >= 7);
  assert.ok(
    seen.some((p) => JSON.stringify(p).includes("[iva-meter:")),
    "the meter must be on the wire for this regression to mean anything",
  );
  for (let step = 1; step < seen.length - 1; step += 1) {
    const now = cachedPrefix(seen[step]);
    const next = cachedPrefix(seen[step + 1]);
    assert.deepEqual(
      next.all.slice(0, now.cached.length),
      now.cached,
      `step ${String(step + 1)} cannot read the prefix step ${String(step)} wrote`,
    );
  }
});
