// IVA-CHECKS-1218: owner checks of a turn — reply check (rewrite in the same turn) and
// tool call guard (refusal before the tool runs), plus the plugin trust gate.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { convertArrayToReadableStream, MockLanguageModelV4 } from "ai/test";
import { defineTool } from "eve/tools";
import { ToolBroker } from "eve/core/tool-broker";
import { runToolLoop } from "eve/core/tool-loop";
import {
  MAX_REPLY_REJECTIONS,
  REPLY_CHECK_LABEL,
  runToolCallGuard,
  setReplyCheck,
  setToolCallGuard,
} from "eve/core/turn-checks";
import { z } from "zod";
import {
  __testing,
  registerReplyCheckHandler,
  registerToolCallGuardHandler,
} from "../agent/lib/turn-checks.ts";

function textModel(replies: string[]) {
  let call = 0;
  const prompts: unknown[] = [];
  const model = new MockLanguageModelV4({
    doStream: (options: { prompt: unknown }) => {
      prompts.push(options.prompt);
      const text = replies[Math.min(call++, replies.length - 1)];
      return Promise.resolve({
        stream: convertArrayToReadableStream([
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: text },
          { type: "text-end", id: "t" },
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
              outputTokens: { total: 5, text: 5, reasoning: 0 },
            },
          },
        ]),
      });
    },
  });
  return { model, prompts, calls: () => call };
}

async function runTurn(t: test.TestContext, replies: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "iva-turn-checks-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { model, prompts, calls } = textModel(replies);
  const broker = new ToolBroker({ spillDir: dir });
  const grant = broker.issueGrant({
    sessionId: "s",
    turnId: "turn_0",
    auth: null,
    channelKind: "http",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => undefined,
  });
  t.after(() => broker.revokeGrant(grant.token));
  const completed: string[] = [];
  const result = await runToolLoop({
    sessionId: "s",
    turnId: "turn_0",
    messages: [{ role: "user", content: "ответь" }],
    systemPrompt: "sys",
    broker,
    grant,
    brokerUrl: "http://127.0.0.1:0",
    compaction: { compactionEpoch: 0 },
    resolveStepModel: () =>
      Promise.resolve({
        model,
        contextWindowTokens: 100_000,
        compactionThresholdTokens: 80_000,
      }),
    emit(event) {
      if (event.type === "message.completed")
        completed.push(String((event.data as { message?: string }).message));
    },
  });
  return { result, completed, prompts, calls };
}

const contrast = (text: string) =>
  /не баг, а фича/.test(text) ? "конструкция «не X, а Y»: скажи сразу Y" : null;

await test("reply check: a finding is an error for the model, the turn rewrites and only the fix is delivered", async (t) => {
  t.after(() => setReplyCheck(null));
  setReplyCheck(contrast);
  const { result, completed, prompts, calls } = await runTurn(t, [
    "Это не баг, а фича.",
    "Это фича.",
  ]);
  assert.equal(calls(), 2);
  assert.equal(result.finalText, "Это фича.");
  assert.deepEqual(
    completed,
    ["Это фича."],
    "the rejected reply is never delivered",
  );
  const second = JSON.stringify(prompts[1]);
  assert.ok(
    second.includes(
      `[${REPLY_CHECK_LABEL}] конструкция «не X, а Y»: скажи сразу Y`,
    ),
    second,
  );
});

await test("reply check: after MAX_REPLY_REJECTIONS the last reply is delivered, the turn never loses its output", async (t) => {
  t.after(() => setReplyCheck(null));
  setReplyCheck(() => "always wrong");
  const { result, completed, calls } = await runTurn(t, [
    "v1",
    "v2",
    "v3",
    "v4",
  ]);
  assert.equal(calls(), MAX_REPLY_REJECTIONS + 1);
  assert.equal(result.finalText, `v${MAX_REPLY_REJECTIONS + 1}`);
  assert.equal(completed.length, 1);
});

await test("reply check: no check, a clean reply, a thrower and a hang all deliver the first reply", async (t) => {
  for (const check of [
    null,
    () => null,
    () => {
      throw new Error("x");
    },
    () => new Promise<string>(() => {}),
  ]) {
    setReplyCheck(check);
    const { result, calls } = await runTurn(t, ["Готово."]);
    assert.equal(result.finalText, "Готово.");
    assert.equal(calls(), 1);
  }
  setReplyCheck(null);
});

await test("tool call guard: a refused call never runs, the model gets the hint as the tool error", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "iva-tool-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.after(() => setToolCallGuard(null));
  const broker = new ToolBroker({ spillDir: dir });
  let ran = 0;
  broker.registerTool(
    "bash",
    defineTool({
      inputSchema: z.object({ command: z.string() }),
      execute: () => {
        ran++;
        return { stdout: "ran", exitCode: 0 };
      },
    }),
  );
  const grant = broker.issueGrant({
    sessionId: "s",
    turnId: "turn_0",
    auth: null,
    channelKind: "http",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => undefined,
  });
  t.after(() => broker.revokeGrant(grant.token));
  setToolCallGuard(({ toolName, input }) =>
    toolName === "bash" &&
    /iva userbot/.test(String((input as { command?: string }).command))
      ? "используй TG_AGENT=iva ~/.telegram-proxy/tg"
      : null,
  );
  const refused = await broker.executeTool(grant, "bash", {
    command: "iva userbot setup",
  });
  assert.equal(refused.isError, true);
  assert.match(
    JSON.stringify(refused.output),
    /используй TG_AGENT=iva ~\/\.telegram-proxy\/tg/,
  );
  assert.equal(ran, 0);
  const allowed = await broker.executeTool(grant, "bash", {
    command: "TG_AGENT=iva ~/.telegram-proxy/tg dialogs",
  });
  assert.equal(allowed.isError, false);
  assert.equal(ran, 1, "tg through the proxy works as before");
});

await test("trust gate: only an enabled and trusted plugin checks; untrust switches it off without a restart", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "iva-turn-checks-data-"));
  const prev = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = data;
  t.after(() => {
    if (prev === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prev;
    __testing.reset();
    rmSync(data, { recursive: true, force: true });
  });
  mkdirSync(join(data, "custom"), { recursive: true });
  const write = (trusted: boolean) =>
    writeFileSync(
      join(data, "custom/plugins.json"),
      JSON.stringify({
        marketplaces: [],
        plugins: [
          {
            name: "guard",
            source: "/x",
            ref: "",
            sha: "",
            digest: "d",
            enabled: true,
            trusted,
            installedAt: "2026-12-18T00:00:00.000Z",
          },
        ],
      }),
    );
  registerToolCallGuardHandler("guard", () => "blocked");
  registerReplyCheckHandler("guard", () => "rewrite");
  write(false);
  assert.equal(await runToolCallGuard({ toolName: "bash", input: {} }), null);
  write(true);
  assert.equal(
    await runToolCallGuard({ toolName: "bash", input: {} }),
    "blocked",
  );
  write(false);
  assert.equal(await runToolCallGuard({ toolName: "bash", input: {} }), null);
});
