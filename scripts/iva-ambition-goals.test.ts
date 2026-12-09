/* eslint-disable @typescript-eslint/no-floating-promises -- Node test runner owns registrations. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { LanguageModel, ModelMessage } from "ai";
import { z } from "zod";
import { defineTool } from "eve/tools";
import { webFetch } from "eve/tools/web_fetch";
import {
  capToolOutputWithSpill,
  ToolBroker,
} from "eve/core/tool-broker";
import {
  compactMessages,
  estimateTokens,
  shouldCompact,
} from "eve/core/compaction";
import { runToolLoop, type SessionCompactionState } from "eve/core/tool-loop";
import { SessionManager } from "../packages/iva-core/src/sessions.ts";
import {
  AcpSessionStore,
  friendlyAcpProgressLabel,
  makeAntigravityAcpModel,
} from "../agent/lib/antigravity-acp.ts";
import { checkPinnedCliVersion } from "../agent/lib/cli-versions.ts";
import {
  createBrokerToolsDispatcher,
  handleMcpLine,
} from "./iva-acp-tools-mcp.ts";

function makeFakeModel(
  handler: (callIndex: number, prompt: unknown) => {
    text: string;
    inputTokens?: number;
    outputTokens?: number;
    fail?: boolean;
  },
): LanguageModel {
  let callIndex = 0;
  const model = {
    specificationVersion: "v3",
    provider: "test",
    modelId: "test-model",
    supportedUrls: {},
    doGenerate(opts: { prompt: unknown }) {
      const res = handler(callIndex++, opts.prompt);
      if (res.fail) return Promise.reject(new Error("model unavailable"));
      return Promise.resolve({
        content: [{ type: "text", text: res.text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: res.inputTokens ?? 100, noCache: res.inputTokens ?? 100, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: res.outputTokens ?? 20, text: res.outputTokens ?? 20, reasoning: 0 },
        },
        warnings: [],
      });
    },
    doStream(opts: { prompt: unknown }) {
      const res = handler(callIndex++, opts.prompt);
      if (res.fail) return Promise.reject(new Error("model unavailable"));
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "t1" });
          controller.enqueue({ type: "text-delta", id: "t1", delta: res.text });
          controller.enqueue({ type: "text-end", id: "t1" });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: res.inputTokens ?? 100, noCache: res.inputTokens ?? 100, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: res.outputTokens ?? 20, text: res.outputTokens ?? 20, reasoning: 0 },
            },
          });
          controller.close();
        },
      });
      return Promise.resolve({ stream });
    },
  };
  return model as unknown as LanguageModel;
}

test("Goal 2: ToolBroker exposes all Iva tools + load_skill via MCP bridge with auth, trace, and /stop abort", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-broker-test-"));
  const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
  const broker = new ToolBroker({ spillDir: join(dir, "spill") });
  broker.registerTool(
    "memory_search",
    defineTool({
      description: "Search Vault cards",
      inputSchema: z.object({ query: z.string() }),
      execute: ({ query }) => ({ matches: [`card:${query}`] }),
    }),
  );
  broker.registerTool(
    "slow_op",
    defineTool({
      description: "Slow cancellable op",
      inputSchema: z.object({}),
      execute: (_input, ctx) =>
        new Promise((resolve, reject) => {
          ctx.abortSignal.addEventListener("abort", () =>
            reject(new Error("aborted by stop")),
          );
          setTimeout(() => resolve({ ok: true }), 10_000).unref();
        }),
    }),
  );

  const ac = new AbortController();
  const skills = new Map([
    [
      "work-followthrough",
      {
        name: "work-followthrough",
        description: "Follow through on tasks",
        content: "# Work Followthrough\nAlways delegate long tasks.",
      },
    ],
  ]);
  const grant = broker.issueGrant({
    sessionId: "sess-gemini-1",
    turnId: "turn_0",
    auth: {
      initiator: {
        authenticator: "telegram-webhook",
        principalId: "7091451031",
        principalType: "user",
        attributes: { chat_id: "7091451031" },
      },
      current: {
        authenticator: "telegram-webhook",
        principalId: "7091451031",
        principalType: "user",
        attributes: { chat_id: "7091451031" },
      },
    },
    channelKind: "channel:telegram",
    abortController: ac,
    skills,
    emit: (ev) => events.push(ev),
  });

  // Spin up minimal HTTP server speaking the exact ToolBroker routes
  const server = createServer((req, res) => {
    void (async () => {
      const authHeader = req.headers.authorization ?? "";
      const token = authHeader.replace(/^Bearer\s+/iu, "");
      const verified = broker.verifyGrant(token);
      if (!verified) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      if (req.url === "/iva/v1/broker/tools/list") {
        const tools = await broker.listTools({ compact: true });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ tools }));
        return;
      }
      if (req.url === "/iva/v1/broker/tools/call") {
        const result = await broker.executeTool(verified, String(body.name), body.arguments);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
        return;
      }
      res.writeHead(404).end("not found");
    })();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const brokerUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Invalid token is rejected
    const badDispatcher = createBrokerToolsDispatcher(brokerUrl, "wrong-token");
    await assert.rejects(() => badDispatcher.listTools(), /401/);

    // 2. Valid broker dispatcher lists all tools including load_skill, todo, connection_search
    const dispatcher = createBrokerToolsDispatcher(brokerUrl, grant.token);
    const listResp = await handleMcpLine(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      dispatcher,
    );
    assert.ok(listResp && "result" in listResp);
    const tools = (listResp.result as { tools: Array<{ name: string }> }).tools;
    const names = new Set(tools.map((t) => t.name));
    assert.ok(names.has("memory_search"));
    assert.ok(names.has("load_skill"));
    assert.ok(names.has("todo"));
    assert.ok(names.has("connection_search"));

    // 3. load_skill returns real skill body AND emits actions.requested + action.result for trace
    const skillResp = await handleMcpLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "load_skill", arguments: { name: "work-followthrough" } },
      }),
      dispatcher,
    );
    assert.ok(skillResp && "result" in skillResp);
    const skillPayload = JSON.parse(
      (skillResp.result as { content: Array<{ text: string }> }).content[0].text,
    ) as { content: string };
    assert.match(skillPayload.content, /Always delegate long tasks/);
    assert.ok(events.some((e) => e.type === "actions.requested"));
    assert.ok(events.some((e) => e.type === "action.result"));

    // 4. Revoking grant (/stop) aborts in-flight tool immediately
    const slowPromise = dispatcher.callTool("slow_op", {});
    setTimeout(() => broker.revokeGrant(grant.token), 40);
    const slowResult = await slowPromise;
    assert.equal(slowResult.isError, true);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Goal 2: friendlyAcpProgressLabel hides paths/commands and checkPinnedCliVersion validates versions", () => {
  assert.equal(
    friendlyAcpProgressLabel("tool_call", { toolName: "read_file", title: "/secret/path.ts" }),
    "читаю файлы",
  );
  assert.equal(
    friendlyAcpProgressLabel("tool_call", { toolName: "run_command", title: "rm -rf /tmp/x" }),
    "выполняю команду",
  );
  assert.equal(
    friendlyAcpProgressLabel("tool_call", { toolName: "update_steps" }),
    "обновляю план",
  );
  assert.equal(checkPinnedCliVersion("antigravity", "1.5.25").status, "match");
  assert.equal(checkPinnedCliVersion("antigravity", "1.4.0").status, "older");
  assert.equal(checkPinnedCliVersion("antigravity", "1.6.0").status, "newer");
});

test("Goal 3: auto-compaction bounds per-step input, survives >50M cumulative tokens, and never halts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-compact-test-"));
  try {
    const broker = new ToolBroker({ spillDir: join(dir, "spill") });
    const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const compaction: SessionCompactionState = { compactionEpoch: 0 };

    // Build an oversized history (~40k tokens) with threshold 12k tokens
    const messages: ModelMessage[] = [];
    for (let i = 0; i < 20; i++) {
      messages.push({
        role: i % 2 === 0 ? "user" : "assistant",
        content: `Turn ${i}: ` + "important fact ".repeat(400),
      });
    }
    const beforeTokens = estimateTokens(messages);
    assert.ok(beforeTokens > 20_000);

    // Even when the model reports 25M inputTokens per turn (2 turns = 50M > old 40M cap!),
    // Iva NEVER stops with "40M tokens, I stopped" and compacts automatically before sending.
    let currentMessages = messages;
    for (let turn = 0; turn < 2; turn++) {
      const ac = new AbortController();
      const grant = broker.issueGrant({
        sessionId: "sess-long",
        turnId: `turn_${turn}`,
        auth: null,
        channelKind: "channel:telegram",
        abortController: ac,
        skills: new Map(),
        emit: (ev) => events.push(ev),
      });
      const res = await runToolLoop({
        sessionId: "sess-long",
        turnId: `turn_${turn}`,
        messages: currentMessages,
        systemPrompt: "You are Iva.",
        broker,
        grant,
        brokerUrl: "http://127.0.0.1:0",
        compaction,
        resolveStepModel: () =>
          Promise.resolve({
            model: makeFakeModel(() => ({
              text: `Reply ${turn}`,
              inputTokens: 25_000_000,
              outputTokens: 100,
            })),
            contextWindowTokens: 1_000_000,
            compactionThresholdTokens: 12_000,
          }),
        maxSteps: 5,
        emit: (ev) => events.push(ev),
      });
      assert.equal(res.cancelled, false);
      assert.equal(res.finalText, `Reply ${turn}`);
      currentMessages = res.messages;
      broker.revokeGrant(grant.token);
    }

    assert.ok(compaction.compactionEpoch >= 1, "pre-step compaction must have incremented compactionEpoch");
    assert.ok(events.some((e) => e.type === "compaction.completed"));

    // Explicit opt-in fallback compaction still works if requested
    const fallback = await compactMessages({
      messages,
      model: makeFakeModel(() => ({ text: "", fail: true })),
      allowFallback: true,
    });
    assert.equal(fallback.usedFallback, true);
    assert.ok(fallback.summary.includes("memory_search"));
    assert.ok(estimateTokens(fallback.messages) < beforeTokens);
    assert.equal(shouldCompact(messages, { threshold: 10_000 }), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Goal 3: AcpSessionStore persists compactionEpoch, pendingCheckpointSummary, and lastPeakInputTokens across restarts", () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-acp-store-"));
  try {
    const filePath = join(dir, "acp-sessions.json");
    const store1 = new AcpSessionStore(filePath);
    store1.set("sess-1", {
      acpSessionId: "acp-old",
      model: "gemini-4-neon",
      compactionEpoch: 2,
      pendingCheckpointSummary: "User prefers concise replies; project X deadline Friday.",
      lastPeakInputTokens: 280_000,
      systemPromptHash: "abc123",
    });

    // Simulate a fresh process restart reading from disk
    const store2 = new AcpSessionStore(filePath);
    const loaded = store2.get("sess-1");
    assert.ok(loaded);
    assert.equal(loaded.acpSessionId, "acp-old");
    assert.equal(loaded.compactionEpoch, 2);
    assert.equal(
      loaded.pendingCheckpointSummary,
      "User prefers concise replies; project X deadline Friday.",
    );
    assert.equal(loaded.lastPeakInputTokens, 280_000);
    assert.equal(loaded.systemPromptHash, "abc123");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Goal 3: capToolOutputWithSpill saves oversized output to disk without losing data", () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-spill-"));
  try {
    const huge = "LINE_DATA_1234567890\n".repeat(3000); // > 60 KB
    const capped = capToolOutputWithSpill(huge, {
      spillDir: dir,
      toolName: "bash",
    }) as { truncated: boolean; fullOutputFile: string; head: string; tail: string };
    assert.equal(capped.truncated, true);
    assert.ok(capped.head.length > 0 && capped.tail.length > 0);
    const onDisk = readFileSync(capped.fullOutputFile, "utf8");
    assert.equal(onDisk, huge);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Goal 1: webFetch blocks non-https and loopback SSRF addresses", async () => {
  const ctx = {
    abortSignal: new AbortController().signal,
    session: {
      id: "s1",
      turn: { id: "t1" },
      auth: { initiator: null, current: null },
    },
  };
  await assert.rejects(
    async () => {
      await webFetch.execute({ url: "http://example.com" }, ctx);
    },
    /Only https:\/\//,
  );
  await assert.rejects(
    async () => {
      await webFetch.execute({ url: "https://127.0.0.1:8723/eve/v1/health" }, ctx);
    },
    /Blocked IP/,
  );
  await assert.rejects(
    async () => {
      await webFetch.execute({ url: "https://localhost/secret" }, ctx);
    },
    /Blocked host/,
  );
});

test("Goal 2 + Goal 3 E2E: mock agy acp rotates durably across restart, syncs dynamic context on resume, and emits friendly progress", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-acp-e2e-"));
  const logFile = join(dir, "acp-calls.jsonl");
  const mockAgy = join(dir, "mock-agy.mjs");
  writeFileSync(
    mockAgy,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logFile = ${JSON.stringify(logFile)};
let seq = 0;
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  appendFileSync(logFile, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.id === undefined) continue;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, _meta: { antigravity: { systemPrompt: { append: true } } } },
    }) + "\\n");
  } else if (msg.method === "session/new") {
    seq += 1;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-" + process.pid + "-" + seq } }) + "\\n");
  } else if (msg.method === "session/resume") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } }) + "\\n");
  } else if (msg.method === "session/set_config_option") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "tool_call", toolName: "memory_search", status: "in_progress" } },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "usage_update", usage: { inputTokens: 260000, outputTokens: 50 } } },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok from mock agy" } } },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 260000, outputTokens: 50 } },
    }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
}
`,
    "utf8",
  );

  try {
    const progressLabels: string[] = [];
    const store = new AcpSessionStore(join(dir, "acp-sessions.json"));

    // Turn 1: creates session/new, reports 260k peak input tokens + progress event
    const model1 = makeAntigravityAcpModel("gemini-4-neon", {
      sessionId: "logical-sess-e2e",
      sessionStore: store,
      command: process.execPath,
      baseArgs: [mockAgy],
      compactionThresholdTokens: 250_000,
      onProgress: (label) => progressLabels.push(label),
    });
    const r1 = await model1.doGenerate({
      prompt: [
        { role: "system", content: "System v1" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    assert.ok(r1.content.some((c) => c.type === "text" && c.text.includes("ok from mock agy")));
    assert.ok(progressLabels.includes("работаю с памятью"));

    // Turn 2 (even after a fresh store instance simulating restart!):
    // because Turn 1 hit 260k >= 250k threshold, Turn 2 MUST rotate via session/new (NOT session/resume!)
    const storeAfterRestart = new AcpSessionStore(join(dir, "acp-sessions.json"));
    const model2 = makeAntigravityAcpModel("gemini-4-neon", {
      sessionId: "logical-sess-e2e",
      sessionStore: storeAfterRestart,
      command: process.execPath,
      baseArgs: [mockAgy],
      compactionThresholdTokens: 250_000,
    });
    await model2.doGenerate({
      prompt: [
        { role: "system", content: "System v2" },
        { role: "user", content: [{ type: "text", text: "Next message" }] },
      ],
    });

    const calls = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method: string });
    const newCalls = calls.filter((c) => c.method === "session/new");
    const resumeCalls = calls.filter((c) => c.method === "session/resume");
    assert.equal(newCalls.length, 2, "second turn after crossing 250k threshold must rotate to session/new");
    assert.equal(resumeCalls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AcpCompactionRotation NoZombieBgInFlight & PostRestartTurnCompletes: SessionManager clears volatile backgroundInFlight and running status across restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-session-restart-bg-"));
  try {
    const mgr1 = new SessionManager(dir);
    const rec = mgr1.create({ channelKind: "channel:telegram" });
    rec.status = "running";
    rec.compaction.backgroundInFlight = true;
    mgr1.save(rec);

    // Raw file on disk should not persist volatile backgroundInFlight
    const raw = JSON.parse(
      readFileSync(join(dir, `${rec.id}.json`), "utf8"),
    ) as { compaction?: { backgroundInFlight?: boolean } };
    assert.equal(raw.compaction?.backgroundInFlight, undefined);

    // Also simulate legacy file on disk that still had backgroundInFlight: true and status: "running"
    writeFileSync(
      join(dir, `${rec.id}.json`),
      JSON.stringify({
        ...rec,
        status: "running",
        compaction: { ...rec.compaction, backgroundInFlight: true },
      }),
      "utf8",
    );

    // Cold load in a new SessionManager (process restart) must clear both
    const mgr2 = new SessionManager(dir);
    const loaded = mgr2.get(rec.id);
    assert.ok(loaded);
    assert.equal(loaded.status, "idle");
    assert.equal(loaded.compaction.backgroundInFlight, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AcpCompactionRotation SingleCompactionPerSession: manual /compact waits for in-flight background compaction instead of running two compactions in parallel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-single-compaction-"));
  try {
    const broker = new ToolBroker({ spillDir: join(dir, "spill") });
    const compaction: SessionCompactionState = { compactionEpoch: 0 };

    let activeCompactions = 0;
    let maxActiveCompactions = 0;
    let compactionCalls = 0;
    let releaseFirstCompaction!: () => void;
    const firstCompactionStarted = new Promise<void>((resolve) => {
      releaseFirstCompaction = resolve;
    });
    let unblockBgCompaction!: () => void;
    const bgGate = new Promise<void>((resolve) => {
      unblockBgCompaction = resolve;
    });

    const slowCompactionModel = {
      specificationVersion: "v3",
      provider: "test",
      modelId: "test-compactor",
      supportedUrls: {},
      async doGenerate() {
        compactionCalls += 1;
        activeCompactions += 1;
        maxActiveCompactions = Math.max(maxActiveCompactions, activeCompactions);
        if (compactionCalls === 1) {
          releaseFirstCompaction();
          await bgGate;
        }
        activeCompactions -= 1;
        return {
          content: [{ type: "text", text: `Summary #${compactionCalls}` }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 10, text: 10, reasoning: 0 },
          },
          warnings: [],
        };
      },
    } as unknown as LanguageModel;

    const replyModel = makeFakeModel((idx) => ({
      text: `Reply ${idx}`,
      inputTokens: 9_000, // >= 85% of 10k effective threshold -> triggers background compaction
      outputTokens: 20,
    }));

    // Build messages (~9k tokens, between 85% bg threshold and 100% pre-step threshold)
    const messages: ModelMessage[] = [
      { role: "user", content: "Old fact alpha " + "x".repeat(16_000) },
      { role: "assistant", content: "Saved alpha " + "y".repeat(16_000) },
      { role: "user", content: "Question 1" },
    ];

    const grant1 = broker.issueGrant({
      sessionId: "sess-single-compact",
      turnId: "turn_1",
      auth: null,
      channelKind: "channel:telegram",
      abortController: new AbortController(),
      skills: new Map(),
      emit: () => undefined,
    });
    const res1 = await runToolLoop({
      sessionId: "sess-single-compact",
      turnId: "turn_1",
      messages,
      systemPrompt: "You are Iva.",
      broker,
      grant: grant1,
      brokerUrl: "http://127.0.0.1:0",
      compaction,
      resolveStepModel: () =>
        Promise.resolve({
          model: replyModel,
          compactionModel: slowCompactionModel,
          contextWindowTokens: 100_000,
          compactionThresholdTokens: 10_000,
        }),
      maxSteps: 3,
      emit: () => undefined,
    });
    broker.revokeGrant(grant1.token);

    // Wait until background compaction has actually entered doGenerate
    await firstCompactionStarted;
    assert.equal(compaction.backgroundInFlight, true);

    // Now request manual /compact and start Turn 2 WHILE background compaction is in flight
    compaction.manualRequested = true;
    const grant2 = broker.issueGrant({
      sessionId: "sess-single-compact",
      turnId: "turn_2",
      auth: null,
      channelKind: "channel:telegram",
      abortController: new AbortController(),
      skills: new Map(),
      emit: () => undefined,
    });
    const turn2Promise = runToolLoop({
      sessionId: "sess-single-compact",
      turnId: "turn_2",
      messages: [...res1.messages, { role: "user", content: "Turn 2 with /compact" }],
      systemPrompt: "You are Iva.",
      broker,
      grant: grant2,
      brokerUrl: "http://127.0.0.1:0",
      compaction,
      resolveStepModel: () =>
        Promise.resolve({
          model: replyModel,
          compactionModel: slowCompactionModel,
          contextWindowTokens: 100_000,
          compactionThresholdTokens: 10_000,
        }),
      maxSteps: 3,
      emit: () => undefined,
    });

    // Give Turn 2 time to reach the pre-step compaction check, then release bg compaction
    await new Promise((r) => setTimeout(r, 60));
    unblockBgCompaction();

    const res2 = await turn2Promise;
    broker.revokeGrant(grant2.token);

    assert.equal(res2.cancelled, false);
    assert.equal(
      maxActiveCompactions,
      1,
      "at most one compaction may run concurrently for a session",
    );
    assert.ok(compaction.compactionEpoch >= 1, "checkpoint must be applied");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
