// T3127. Synthetic stream providers only. Run via bash run.sh from an isolated checkout.
import { mock } from "node:test";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
const home = process.env.HOME,
  dir = import.meta.dirname,
  out = dir + "/wire";
assert.match(home, /^\/tmp\/prefix\.\w+$/);
process.chdir(home);
mkdirSync(out, { recursive: true });
const models = {
  custom: "lab-chat",
  codex: "gpt-6.3-astra",
  claude: "claude-opus-5-5",
  antigravity: "gemini-4-neon",
};
let provider, scenario, turn, step, seq, high, peak;
const sid = "dialog-test";
function events(body) {
  const tool = turn === 0 && step < 2,
    key = step ? "b" : "a",
    call = `call_${key}`,
    args = JSON.stringify({ key });
  const text = "Answer.",
    model = body.model;
  if (provider === "custom") {
    const delta = tool
      ? {
          tool_calls: [
            {
              index: 0,
              id: call,
              type: "function",
              function: { name: "lookup", arguments: args },
            },
          ],
        }
      : { content: text };
    return [
      {
        choices: [
          {
            index: 0,
            delta: { role: "assistant", ...delta },
            finish_reason: null,
          },
        ],
      },
      {
        choices: [
          { index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" },
        ],
        usage: { prompt_tokens: 128, completion_tokens: 4, total_tokens: 132 },
      },
    ];
  }
  if (provider === "codex") {
    const id = tool ? "fc_" + key : "msg_" + turn;
    const used = scenario === "compact" && seq === 2 ? 200000 : 128;
    const item = tool
      ? {
          type: "function_call",
          name: "lookup",
          call_id: call,
          arguments: "",
          id,
        }
      : { type: "message", role: "assistant", content: [], id };
    const done = tool
      ? { ...item, arguments: args, status: "completed" }
      : { ...item, content: [{ type: "output_text", text, annotations: [] }] };
    return [
      {
        type: "response.created",
        response: {
          id: "resp_" + seq,
          created_at: 1800000000,
          model,
          status: "in_progress",
        },
      },
      { type: "response.output_item.added", output_index: 0, item },
      {
        type: tool
          ? "response.function_call_arguments.delta"
          : "response.output_text.delta",
        item_id: id,
        output_index: 0,
        content_index: 0,
        delta: tool ? args : text,
      },
      { type: "response.output_item.done", output_index: 0, item: done },
      {
        type: "response.completed",
        response: {
          id: "resp_" + seq,
          model,
          created_at: 1800000000,
          status: "completed",
          output: [done],
          usage: {
            input_tokens: used,
            output_tokens: 4,
            total_tokens: used + 4,
          },
        },
      },
    ];
  }
  const block = tool
    ? { type: "tool_use", id: call, name: "mcp__iva__lookup", input: {} }
    : { type: "text", text: "" };
  return [
    {
      type: "message_start",
      message: {
        id: `msg_${seq}`,
        model,
        role: "assistant",
        type: "message",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 128, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: block },
    {
      type: "content_block_delta",
      index: 0,
      delta: tool
        ? { type: "input_json_delta", partial_json: args }
        : { type: "text_delta", text },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: {
        stop_reason: tool ? "tool_use" : "end_turn",
        stop_sequence: null,
      },
      usage: { output_tokens: 4 },
    },
    { type: "message_stop" },
  ];
}
const opaque = new Map();
function mask(v) {
  if (!v) return "";
  if (!opaque.has(v))
    opaque.set(v, String.fromCharCode(65 + opaque.size).repeat(v.length));
  return opaque.get(v);
}
function sanitize(raw) {
  // Only synthetic inputs. Preserve byte lengths when masking opaque CLI identifiers.
  const body = JSON.parse(raw);
  if (body.metadata?.user_id) {
    const id = body.metadata.user_id;
    raw = raw.replace(
      JSON.stringify(id),
      JSON.stringify(
        id.replace(
          /("(?:session_id|device_id|account_uuid)"\s*:\s*")([^"\\]*)/g,
          (_, k, v) => k + mask(v),
        ),
      ),
    );
  }
  raw = raw
    .replace(/prefix\.\w{8}/g, "prefix.XXXXXXXX")
    .replace(/iva-cwd-\d+/g, (x) => x.replace(/\d/g, "0"));
  assert(!/synthetic-local-only|\/home\/|[\w.-]+@[\w.-]+\.[a-z]+/i.test(raw));
  return raw;
}
const server = createServer(async (req, res) => {
  if (
    req.method !== "POST" ||
    !["/v1/messages", "/responses", "/v1/chat/completions"].includes(
      req.url.split("?")[0],
    )
  ) {
    res.writeHead(404);
    res.end();
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString();
  assert.equal(JSON.parse(raw).model, models[provider]);
  const masked = sanitize(raw);
  assert.equal(Buffer.byteLength(masked), Buffer.byteLength(raw));
  writeFileSync(`${out}/${scenario}-${seq}.json`, masked);
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const ev of events(JSON.parse(raw)))
    res.write(
      (ev.type ? `event: ${ev.type}\n` : "") +
        `data: ${JSON.stringify(ev)}\n\n`,
    );
  if (provider === "custom") res.write("data: [DONE]\n\n");
  seq++;
  res.end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
process.env.CUSTOM_BASE_URL = base + "/v1";
process.env.MODEL_PROVIDER = "antigravity";
const native = globalThis.fetch;
globalThis.fetch = (url, init) => {
  assert.equal(new URL(url.url ?? url).origin, base);
  return native(url, init);
};
const lib = (name) =>
  new URL("../../../agent/lib/" + name + ".ts", import.meta.url);
const cli = await import(lib("claude-cli")),
  acp = await import(lib("antigravity-acp"));
function seam(name, values) {
  mock.module(lib(name), { exports: values });
}
seam("codex-auth", {
  CODEX_BASE_URL: base,
  codexAuthHeaders: async () => ({}),
  forceRefreshAccessToken: async () => {
    throw Error("offline");
  },
});
seam("claude-cli", {
  ...cli,
  makeClaudeCliModel: (m, o) =>
    cli.makeClaudeCliModel(m, {
      ...o,
      upstream: base,
      silenceTimeoutMs: 12000,
    }),
});
seam("antigravity-acp", {
  ...acp,
  makeAntigravityAcpModel: (m, o) =>
    acp.makeAntigravityAcpModel(m, {
      ...o,
      command: process.execPath,
      baseArgs: [
        dir + "/acp.mjs",
        `${home}/${scenario}.ndjson`,
        String(++seq),
        String(high && turn === 0 && seq === 1 ? 400000 : 40000),
        String(peak),
      ],
      dataDir: `${home}/data/${scenario}`,
      cwd: home,
      mcpServers: [],
    }),
});
const { makeTextModel, withReplayableReasoning, providerReplaysReasoning } =
  await import("../../../agent/provider.ts");
const { resolveTurnInstructions } =
  await import("../../../packages/iva-core/src/server.ts");
const { runToolLoop } =
  await import("../../../packages/iva-core/src/tool-loop.ts");
const { compactionThreshold } = await import(lib("compaction"));
const { providerContextWindow } =
  await import("../../../packages/context-window/index.ts");
const dyn = await Promise.all(
  ["20-core", "30-owner-rules", "now"].map(
    async (name) =>
      (await import(`../../../agent/instructions/${name}.ts`)).default,
  ),
);
const tools = ["lookup", "echo"].map((name) => ({
  name,
  description: "Synthetic " + name,
  inputSchema: {
    type: "object",
    properties: { key: { type: "string" } },
    required: ["key"],
    additionalProperties: false,
  },
}));
const rules = home + "/data/custom/agent/instructions";
mkdirSync(rules, { recursive: true });
writeFileSync(rules + "/test.md", "Keep it short.");
const wanted = process.argv.slice(2);
try {
  for (scenario of wanted.length
    ? wanted
    : [
        "custom",
        "codex",
        "claude",
        "acp",
        "low",
        "sum",
        "fallback",
        "peak",
        "guard",
        "context",
        "compact",
      ]) {
    assert(/^[a-z]+$/.test(scenario));
    provider = ["guard", "compact"].includes(scenario)
      ? "codex"
      : scenario === "context"
        ? "custom"
        : models[scenario]
          ? scenario
          : "antigravity";
    high = ["sum", "fallback", "peak"].includes(scenario);
    peak = scenario === "fallback" ? 0 : 40000;
    seq = 0;
    if (provider === "claude") assert(process.env.CLAUDE_COMMAND);
    let messages = ["low", "sum"].includes(scenario)
      ? [
          { role: "user", content: "Prior. ".repeat(130) },
          { role: "assistant", content: "Prior answer." },
        ]
      : [];
    const compaction = { compactionEpoch: 0 },
      trace = [];
    for (
      turn = 0;
      turn <
      (scenario === "guard"
        ? 1
        : high || ["low", "compact"].includes(scenario)
          ? 2
          : 3);
      turn++
    ) {
      const turnId = `turn${turn}`;
      writeFileSync(
        home + "/vault/CORE.md",
        turn === 2 && scenario !== "context" ? "State B" : "State A",
      );
      const RealDate = Date;
      globalThis.Date = class extends RealDate {
        constructor(...a) {
          super(...(a.length ? a : [Date.UTC(2026, 11, 14, 9, turn)]));
        }
      };
      const dynamicInstructions = [...dyn];
      const ctx = { session: { id: sid } };
      if (scenario === "context") {
        dynamicInstructions.unshift(
          (await import("../../../agent/instructions/07-owner-action-auth.ts"))
            .default,
        );
        ctx.session.auth = {
          current: {
            authenticator: "iva-bearer",
            attributes: { iva_turn: turn ? "reminder" : "chat" },
          },
        };
        const { openFailuresMarkdown } = await import(lib("open-failures"));
        const failures =
          turn === 2
            ? [
                {
                  source: "reminder",
                  name: "reminder-test",
                  at: Date.UTC(2026, 11, 14, 9, 1),
                  reason: "lab failure",
                },
              ]
            : [];
        dynamicInstructions.push({
          events: {
            "turn.started": () => ({
              markdown: openFailuresMarkdown(failures),
            }),
          },
        });
      }
      const { systemParts, userMessages } = await resolveTurnInstructions(
        { staticInstructions: ["Lab instructions."], dynamicInstructions },
        { type: "turn.started" },
        ctx,
      );
      globalThis.Date = RealDate;
      assert.equal(userMessages.length, 1);
      assert(systemParts.join().includes("State "));
      messages.push(...userMessages, {
        role: "user",
        content: `Query ${turn}.`,
      });
      const result = await runToolLoop({
        sessionId: sid,
        turnId,
        messages,
        maxSteps: scenario === "guard" ? 3 : undefined,
        systemPrompt: systemParts.join("\n\n"),
        compaction,
        broker: {
          listTools: async () => tools,
          executeTool: async () => ({
            output: "value " + step + " " + "example ".repeat(64),
          }),
        },
        grant: {
          token: "synthetic",
          abortController: new AbortController(),
          executedToolCalls: 0,
        },
        brokerUrl: base,
        emit: (e) => {
          if (e.type.startsWith("compaction.") || e.type === "step.completed")
            trace.push([
              turnId,
              e.type,
              e.data.mode ?? e.data.usage.inputTokens,
            ]);
        },
        resolveStepModel: async (i) => {
          step = i;
          const model = models[provider];
          const w = providerContextWindow(provider, model);
          const wrapped = makeTextModel({
            provider,
            model,
            sessionId: sid,
            usage: { sessionId: sid, turnId, step },
            chatModelSeesImages: false,
          });
          return {
            model: withReplayableReasoning(
              wrapped,
              providerReplaysReasoning(provider),
            ),
            contextWindowTokens: w,
            compactionThresholdTokens: compactionThreshold(w),
          };
        },
      });
      messages = result.messages;
      assert.equal(
        result.steps,
        turn === 0 && provider !== "antigravity" ? 3 : 1,
      );
      for (let i = 0; compaction.backgroundInFlight && i < 300; i++)
        await wait(20);
      assert(!compaction.backgroundInFlight);
      trace.push([turnId, "epoch", compaction.compactionEpoch]);
    }
    if (scenario === "compact")
      writeFileSync(
        `${out}/${scenario}.trace.json`,
        JSON.stringify(trace) + "\n",
      );
    if (provider === "antigravity") {
      const raw = readFileSync(`${home}/${scenario}.ndjson`, "utf8").replaceAll(
        home,
        "/tmp/prefix.XXXXXXXX",
      );
      writeFileSync(`${out}/${scenario}.ndjson`, raw);
      writeFileSync(
        `${out}/${scenario}.trace.json`,
        JSON.stringify(trace) + "\n",
      );
    }
    console.log(scenario, JSON.stringify(trace));
  }
} finally {
  server.close();
  await acp.shutdownAllAcpProcesses();
}
