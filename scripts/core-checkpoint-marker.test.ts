/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// Обратный тест для I-72 (T2434, R290-2 CHECKPOINT-MARKER):
// обещание eve (harness/compaction-prompt.ts:5-27) — единый маркер чекпоинта свёртки
// для фонового и ручного путей. Проверяет все три потребителя:
//   1) isSingleCheckpointHistory в POST /compact (server.ts)
//   2) withResumptionGuard при повторной свёртке (compaction.ts)
//   3) ротацию Antigravity ACP без дублирования пересказа в historyText (antigravity-acp.ts)
// Плюс обратную совместимость старых сессий с прежним форматом в splitPreviousCheckpoint.
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { LanguageModel, ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import {
  COMPACTION_CHECKPOINT_MARKER,
  COMPACTION_RESUMPTION_MESSAGE,
  compactMessages,
} from "eve/core/compaction";
import { startIvaServer } from "eve/core/server";
import { ToolBroker } from "eve/core/tool-broker";
import {
  runToolLoop,
  type SessionCompactionState,
} from "eve/core/tool-loop";
import {
  makeAntigravityAcpModel,
  resetAcpRuntimeForTests,
  shutdownAllAcpProcesses,
} from "../agent/lib/antigravity-acp.ts";

const usage = {
  inputTokens: { total: 500, noCache: 500, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 20, text: 20, reasoning: 0 },
};

const big = (tag: string, chars = 4_000): string =>
  `${tag} ${"x".repeat(Math.max(1, chars - tag.length - 1))}`;

const tick = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

function scriptedModel(
  summaries: string[],
  replies: string[],
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "checkpoint-marker-test",
    supportedUrls: {},
    doGenerate() {
      const text = summaries.shift() ?? "UNEXPECTED-SUMMARY";
      return Promise.resolve({
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage,
        warnings: [],
      });
    },
    doStream() {
      const text = replies.shift() ?? "UNEXPECTED-REPLY";
      const stream = new ReadableStream({
        start(c) {
          c.enqueue({ type: "text-start", id: "t1" });
          c.enqueue({ type: "text-delta", id: "t1", delta: text });
          c.enqueue({ type: "text-end", id: "t1" });
          c.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage,
          });
          c.close();
        },
      });
      return Promise.resolve({ stream });
    },
  } as unknown as LanguageModel;
}

function legacyBackgroundCheckpointMessage(summary: string): ModelMessage {
  return {
    role: "user",
    content: [
      "<!-- eve:compaction-checkpoint -->",
      "<compacted_conversation_checkpoint>",
      summary,
      "</compacted_conversation_checkpoint>",
      "Continue the conversation naturally from the compacted checkpoint above.",
    ].join("\n"),
  };
}

async function applyBackgroundCheckpointViaToolLoop(
  summary: string,
  opts?: { readonly includeTail?: boolean },
): Promise<{
  readonly checkpointHead: ModelMessage[];
  readonly fullMessages: ModelMessage[];
}> {
  const dir = mkdtempSync(join(tmpdir(), "iva-bg-marker-"));
  try {
    const broker = new ToolBroker({ spillDir: join(dir, "spill") });
    const compaction: SessionCompactionState = {
      compactionEpoch: 0,
      pendingSummary: summary,
      pendingCompactedCount: 2,
      pendingAtMessageCount: 2,
    };
    const model = scriptedModel([], ["Ack after bg checkpoint"]);
    const baseMessages: ModelMessage[] = [
      { role: "user", content: "old question" },
      { role: "assistant", content: "old answer" },
      ...(opts?.includeTail
        ? [
            { role: "user" as const, content: "kept tail question" },
            { role: "assistant" as const, content: "kept tail answer" },
          ]
        : []),
      { role: "user", content: "NEW_TURN_PROMPT" },
    ];
    const grant = broker.issueGrant({
      sessionId: "sess-bg-marker",
      turnId: "turn_2",
      auth: null,
      channelKind: "channel:telegram",
      abortController: new AbortController(),
      skills: new Map(),
      emit: () => {},
    });
    const res = await runToolLoop({
      sessionId: "sess-bg-marker",
      turnId: "turn_2",
      messages: baseMessages,
      systemPrompt: "",
      broker,
      grant,
      brokerUrl: "http://127.0.0.1:0",
      compaction,
      resolveStepModel: () =>
        Promise.resolve({
          model,
          contextWindowTokens: 200_000,
          compactionThresholdTokens: 160_000,
        }),
      maxSteps: 4,
      emit: () => {},
    });
    broker.revokeGrant(grant.token);
    const tailLen = (opts?.includeTail ? 2 : 0) + 2; // optional tail + NEW_TURN_PROMPT + assistant reply
    return {
      checkpointHead: res.messages.slice(0, res.messages.length - tailLen),
      fullMessages: res.messages,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("I-72: applyPendingBackgroundCheckpoint writes the unified COMPACTION_CHECKPOINT_MARKER pair", async () => {
  const summary = "BG-CHECKPOINT-SUMMARY-UNIQUE-42";
  const { checkpointHead } = await applyBackgroundCheckpointViaToolLoop(summary);

  assert.equal(
    checkpointHead.length,
    2,
    `expected [user(marker), assistant(summary)], got ${JSON.stringify(checkpointHead)}`,
  );
  assert.equal(checkpointHead[0]?.role, "user");
  assert.equal(checkpointHead[0]?.content, COMPACTION_CHECKPOINT_MARKER);
  assert.equal(checkpointHead[1]?.role, "assistant");
  assert.equal(checkpointHead[1]?.content, summary);
});

test("I-72 consumer 1: POST /compact returns nothing_to_compact on background checkpoint (unified and legacy)", async () => {
  const longSummary = `BG-SUMMARY-OVER-1000-TOKENS ${"fact ".repeat(1_000)}`;
  const { checkpointHead } =
    await applyBackgroundCheckpointViaToolLoop(longSummary);

  const appDir = mkdtempSync(join(tmpdir(), "iva-compact-bg-"));
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const prevProbe = process.env.IVA_HEALTH_PROBE;
  try {
    mkdirSync(join(appDir, "agent", "channels"), { recursive: true });
    symlinkSync(
      join(process.cwd(), "node_modules"),
      join(appDir, "node_modules"),
    );
    writeFileSync(
      join(appDir, "agent", "agent.ts"),
      `import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { defineAgent } from "eve";
export default defineAgent({
  model: new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: "RECOMPACTED_UNEXPECTEDLY" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 },
      },
      warnings: [],
    }),
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "ok" },
        { type: "text-end", id: "t1" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 2, text: 2, reasoning: 0 },
          },
        },
      ]),
    }),
  }),
});
`,
      "utf8",
    );
    writeFileSync(
      join(appDir, "agent", "channels", "eve.ts"),
      `import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  auth: () => ({ authenticator: "test", attributes: {} }),
});
`,
      "utf8",
    );

    process.env.ASSISTANT_DATA_DIR = join(appDir, "data");
    process.env.IVA_HEALTH_PROBE = "1";
    const srv = await startIvaServer({
      rootDir: appDir,
      host: "127.0.0.1",
      port: 0,
    });
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      // 1) Checkpoint produced by applyPendingBackgroundCheckpoint.
      const s1 = srv.sessions.create({ channelKind: "channel:eve", auth: null });
      s1.messages = structuredClone(checkpointHead);
      srv.sessions.save(s1);

      const res1 = await fetch(
        `${base}/eve/v1/session/${encodeURIComponent(s1.id)}/compact`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        },
      );
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as { status: string };
      assert.equal(
        body1.status,
        "nothing_to_compact",
        `background checkpoint must be recognized as single checkpoint, got ${JSON.stringify(body1)}`,
      );

      // 2) Legacy on-disk session with old single-message background checkpoint (>1000 tokens).
      const s2 = srv.sessions.create({ channelKind: "channel:eve", auth: null });
      s2.messages = [legacyBackgroundCheckpointMessage(longSummary)];
      srv.sessions.save(s2);

      const res2 = await fetch(
        `${base}/eve/v1/session/${encodeURIComponent(s2.id)}/compact`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        },
      );
      assert.equal(res2.status, 200);
      const body2 = (await res2.json()) as { status: string };
      assert.equal(
        body2.status,
        "nothing_to_compact",
        `legacy single background checkpoint must return nothing_to_compact, got ${JSON.stringify(body2)}`,
      );
    } finally {
      await srv.close();
    }
  } finally {
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    if (prevProbe === undefined) delete process.env.IVA_HEALTH_PROBE;
    else process.env.IVA_HEALTH_PROBE = prevProbe;
    rmSync(appDir, { recursive: true, force: true });
  }
});

test("I-72 consumer 2: withResumptionGuard does not replay background checkpoint as user input", async () => {
  const bgSummary = `BG-GUARD-SENTINEL ${"detail ".repeat(400)}`;
  const { checkpointHead } =
    await applyBackgroundCheckpointViaToolLoop(bgSummary);

  const summarizer = () =>
    new MockLanguageModelV4({
      doGenerate: () =>
        Promise.resolve({
          content: [{ type: "text", text: "FRESH-SHORT-SUMMARY" }],
          finishReason: { unified: "stop", raw: "stop" },
          usage,
          warnings: [],
        }),
    });

  // 1) Checkpoint produced by applyPendingBackgroundCheckpoint + assistant follow-up.
  const res1 = await compactMessages({
    messages: [
      ...checkpointHead,
      { role: "assistant", content: `assistant note ${"z".repeat(4_000)}` },
    ],
    model: summarizer(),
    tailBudgetTokens: 100,
    appendResumptionGuard: true,
  });
  const last1 = res1.messages.at(-1);
  assert.equal(last1?.role, "user");
  assert.equal(
    last1?.content,
    COMPACTION_RESUMPTION_MESSAGE,
    `withResumptionGuard must emit COMPACTION_RESUMPTION_MESSAGE, got ${JSON.stringify(last1?.content)}`,
  );

  // 2) Legacy on-disk background checkpoint message + assistant follow-up.
  const res2 = await compactMessages({
    messages: [
      legacyBackgroundCheckpointMessage(bgSummary),
      { role: "assistant", content: `assistant note ${"z".repeat(4_000)}` },
    ],
    model: summarizer(),
    tailBudgetTokens: 100,
    appendResumptionGuard: true,
  });
  const last2 = res2.messages.at(-1);
  assert.equal(last2?.role, "user");
  assert.equal(
    last2?.content,
    COMPACTION_RESUMPTION_MESSAGE,
    `withResumptionGuard must skip legacy background checkpoint too, got ${JSON.stringify(last2?.content)}`,
  );
});

const MINIMAL_FAKE_ACP_SERVER = `
import { appendFileSync, readFileSync } from "node:fs";

const cfg = JSON.parse(readFileSync(process.argv[2], "utf8"));
const log = (ev) => appendFileSync(cfg.logPath, JSON.stringify(ev) + "\\n", "utf8");
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

let nextSession = 1;
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const nl = buf.indexOf("\\n");
    if (nl < 0) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const { id, method, params = {} } = msg;
    log({ event: "request", method, params });
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "fake-acp", version: "1.0.0" },
          agentCapabilities: { loadSession: true },
          authMethods: [],
        },
      });
    } else if (method === "session/new") {
      const sessionId = "acp-sess-" + String(nextSession++);
      send({
        jsonrpc: "2.0",
        id,
        result: {
          sessionId,
          models: { currentModelId: "gemini-2.5-pro", availableModels: [] },
          configOptions: [],
        },
      });
    } else if (method === "session/set_model" || method === "session/set_config_option" || method === "session/close") {
      send({ jsonrpc: "2.0", id, result: {} });
    } else if (method === "session/prompt") {
      const promptText = (params.prompt ?? []).map((b) => b.text ?? "").join("\\n");
      const reply = promptText.includes("<previous-checkpoint>")
        ? cfg.summaryText
        : cfg.replyText;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: reply },
          },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    }
  }
});
`;

test("I-72 consumer 3: ACP rotation after background compaction strips checkpoint from historyText (no duplicate summary)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-acp-bg-marker-"));
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });
  const serverPath = join(dir, "fake-acp.mjs");
  const configPath = join(dir, "config.json");
  const logPath = join(dir, "acp.ndjson");
  const bgSummary = "ACP-BG-SUMMARY-UNIQUE-991: keep cobalt release facts.";

  writeFileSync(serverPath, MINIMAL_FAKE_ACP_SERVER, "utf8");
  writeFileSync(
    configPath,
    JSON.stringify({
      logPath,
      summaryText: bgSummary,
      replyText: "Ordinary reply",
    }),
    "utf8",
  );

  try {
    const sessionId = "eve-acp-bg-marker";
    const compaction: SessionCompactionState = { compactionEpoch: 0 };
    const acpModel = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId,
      cwd: dir,
      dataDir,
      command: process.execPath,
      baseArgs: [serverPath, configPath],
      compactionEpoch: () => compaction.compactionEpoch,
      compactionThresholdTokens: 250_000,
    });
    const broker = new ToolBroker({ spillDir: join(dir, "spill") });
    const stepModel = {
      model: acpModel as unknown as LanguageModel,
      contextWindowTokens: 200_000,
      compactionThresholdTokens: 12_000,
    };

    let messages: ModelMessage[] = [
      { role: "user", content: big("H0", 22_000) },
      { role: "assistant", content: big("H1", 22_000) },
      { role: "user", content: "RETAINED_TAIL_Q" },
      { role: "assistant", content: "RETAINED_TAIL_A" },
    ];

    const runTurn = async (turnId: string, userText: string) => {
      const grant = broker.issueGrant({
        sessionId,
        turnId,
        auth: null,
        channelKind: "channel:telegram",
        abortController: new AbortController(),
        skills: new Map(),
        emit: () => {},
      });
      try {
        const res = await runToolLoop({
          sessionId,
          turnId,
          messages: [...messages, { role: "user", content: userText }],
          systemPrompt: "Iva core instructions",
          broker,
          grant,
          brokerUrl: "http://127.0.0.1:0",
          compaction,
          resolveStepModel: () => Promise.resolve(stepModel),
          maxSteps: 4,
          emit: () => {},
        });
        messages = res.messages;
      } finally {
        broker.revokeGrant(grant.token);
      }
    };

    // Turn 1: history > 85% of threshold (12_000) -> starts background compaction via ACP.
    await runTurn("turn_1", "TURN1_PROMPT");
    for (let i = 0; i < 200 && (compaction.backgroundInFlight || !compaction.pendingSummary); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(
      compaction.pendingSummary,
      bgSummary,
      "background compaction produced pendingSummary",
    );

    // Turn 2: applies background checkpoint, increments compactionEpoch, rotates ACP session.
    await runTurn("turn_2", "TURN2_AFTER_BG");

    const requests = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { event: string; method: string; params: Record<string, unknown> })
      .filter((e) => e.event === "request");

    const newReqs = requests.filter((e) => e.method === "session/new");
    assert.equal(
      newReqs.length,
      3,
      "initial durable session + ephemeral bg compaction + rotated durable session",
    );
    const rotatedAppend = (
      (newReqs[2]?.params._meta as {
        antigravity?: { systemPrompt?: { append?: string } };
      })?.antigravity?.systemPrompt?.append ?? ""
    );
    assert.ok(
      rotatedAppend.includes(bgSummary),
      "rotated ACP session/new systemPrompt must carry the background checkpoint summary",
    );

    const rotatedPromptReq = requests
      .filter(
        (e) =>
          e.method === "session/prompt" &&
          ((e.params.prompt ?? []) as { text?: string }[])
            .map((b) => b.text ?? "")
            .join("\n")
            .includes("TURN2_AFTER_BG"),
      )
      .at(-1);
    assert.ok(rotatedPromptReq, "rotated ACP session received Turn 2 prompt");
    const rotatedPromptText = (
      (rotatedPromptReq.params.prompt ?? []) as { text?: string }[]
    )
      .map((b) => b.text ?? "")
      .join("\n");

    assert.ok(
      rotatedPromptText.includes("TURN2_AFTER_BG"),
      "rotated session/prompt carries Turn 2 user message",
    );
    assert.ok(
      !rotatedPromptText.includes(bgSummary),
      `background checkpoint summary must be stripped from historyText on ACP rotation (not duplicated): ${rotatedPromptText}`,
    );
    assert.ok(
      !rotatedPromptText.includes("<!-- eve:compaction-checkpoint -->"),
      "legacy background checkpoint wrapper must not appear in rotated prompt",
    );
  } finally {
    await shutdownAllAcpProcesses();
    resetAcpRuntimeForTests();
    rmSync(dir, { recursive: true, force: true });
    await tick();
  }
});

test("I-72 compat: splitPreviousCheckpoint reads both unified and legacy checkpoint formats", async () => {
  const prior = `PRIOR-HEAD ${"a".repeat(4_500)} PRIOR-MIDDLE ${"b".repeat(4_500)} PRIOR-TAIL`;
  const newer: ModelMessage[] = Array.from({ length: 6 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: big(`N${i}`, 3_990),
  }));

  const capturePrompt = async (head: ModelMessage[]): Promise<string> => {
    const model = new MockLanguageModelV4({
      doGenerate: () =>
        Promise.resolve({
          content: [{ type: "text", text: "UPDATED-CHECKPOINT" }],
          finishReason: { unified: "stop", raw: "stop" },
          usage,
          warnings: [],
        }),
    });
    await compactMessages({
      messages: [...head, ...newer],
      model,
      tailBudgetTokens: 2_000,
    });
    return JSON.stringify(model.doGenerateCalls[0]?.prompt ?? []).replaceAll(
      "\\n",
      "\n",
    );
  };

  const block = (prompt: string): string =>
    /<previous-checkpoint>\n([\s\S]*?)\n<\/previous-checkpoint>/u.exec(
      prompt,
    )?.[1] ?? "";

  const unifiedPrompt = await capturePrompt([
    { role: "user", content: COMPACTION_CHECKPOINT_MARKER },
    { role: "assistant", content: prior },
  ]);
  assert.equal(block(unifiedPrompt), prior, "unified checkpoint preserved whole");

  const legacyPrompt = await capturePrompt([
    legacyBackgroundCheckpointMessage(prior),
  ]);
  assert.equal(block(legacyPrompt), prior, "legacy checkpoint preserved whole");
});
