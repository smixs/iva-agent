/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { afterEach } from "node:test";
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import type { ModelMessage } from "ai";
import fc from "fast-check";
import { compactMessages, renderResumptionReplay } from "eve/core/compaction";
import { outcomeFromFinalText } from "eve/client";
import { ToolBroker } from "eve/core/tool-broker";
import { runToolLoop } from "eve/core/tool-loop";
import { MAX_ATTACHED_IMAGES } from "./attachment-ref.ts";
import {
  ACP_SESSIONS_FILENAME,
  ANTIGRAVITY_PROVIDER_ID,
  AcpSessionStore,
  AntigravityAcpError,
  buildAcpChildEnv,
  estimateAcpContextTokens,
  extractPromptParts,
  makeAntigravityAcpModel,
  resetAcpRuntimeForTests,
  resolveAcpThoughtLevel,
  shutdownAllAcpProcesses,
  type AcpMcpServer,
} from "./antigravity-acp.ts";

// ─── Fake ACP stdio server ───────────────────────────────────────────────────
// Realistic ACP v1 JSON-RPC 2.0 server running in a child Node process.
// Reads its scenario config from process.argv[2] so the child process does not
// need any non-allowlisted environment variables.
const FAKE_ACP_SERVER = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";

const configPath = process.argv[2];
const argvAfterScript = process.argv.slice(3);
const config = JSON.parse(readFileSync(configPath, "utf8"));
const logPath = config.logPath;
const statePath = config.statePath;

const log = (event) => {
  appendFileSync(logPath, JSON.stringify({ ...event, pid: process.pid, ts: Date.now() }) + "\\n", "utf8");
};

const readState = () => {
  if (!statePath || !existsSync(statePath)) {
    return {
      nextSession: 1,
      sessions: {},
      resumeFailuresLeft: config.failResumeCount ?? 0,
      activePrompts: 0,
      maxActivePrompts: 0,
    };
  }
  return JSON.parse(readFileSync(statePath, "utf8"));
};

const writeState = (state) => {
  if (!statePath) return;
  writeFileSync(statePath, JSON.stringify(state), "utf8");
};

const send = (msg) => {
  process.stdout.write(JSON.stringify(msg) + "\\n");
};

log({
  event: "boot",
  argv: argvAfterScript,
  cwd: process.cwd(),
  envKeys: Object.keys(process.env).sort(),
  env: { ...process.env },
});

let grandchild = null;
if (config.spawnGrandchild) {
  grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], {
    stdio: "ignore",
  });
  log({ event: "grandchild", grandchildPid: grandchild.pid });
}

let pendingPermissionResolve = null;
let activePromptTimer = null;
let activePromptId = null;

function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  log({ event: "request", method, params });

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-antigravity", version: "1.5.21-test" },
        agentCapabilities: { loadSession: true },
        authMethods: [],
      },
    });
    return;
  }

  if (method === "session/new") {
    const state = readState();
    const sessionId = "acp-sess-" + String(state.nextSession++);
    state.sessions[sessionId] = {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
      systemAppend: params._meta?.antigravity?.systemPrompt?.append ?? "",
      model: "",
      thoughtLevel: "",
    };
    writeState(state);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId,
        models: { currentModelId: "gemini-2.5-pro", availableModels: [] },
        configOptions: [],
      },
    });
    return;
  }

  if (method === "session/resume") {
    const state = readState();
    if (state.resumeFailuresLeft > 0) {
      state.resumeFailuresLeft -= 1;
      writeState(state);
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32001, message: "Session expired or not found" },
      });
      return;
    }
    if (config.emitReplayChunkOnResume) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "REPLAYED_OLD_HISTORY_SHOULD_NOT_LEAK" },
          },
        },
      });
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: params.sessionId,
        models: { currentModelId: "gemini-2.5-pro", availableModels: [] },
        configOptions: [],
      },
    });
    return;
  }

  if (method === "session/set_config_option") {
    const state = readState();
    const sess = state.sessions[params.sessionId];
    if (sess) {
      if (params.configId === "model") sess.model = params.value;
      if (params.configId === "thought_level") sess.thoughtLevel = params.value;
      writeState(state);
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        configOptions: [
          { id: params.configId, currentValue: params.value },
        ],
      },
    });
    return;
  }

  if (method === "session/close") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/prompt") {
    const promptText = (params.prompt ?? [])
      .map((block) => block?.type === "text" ? block.text ?? "" : "")
      .join("\\n");
    if (config.failCompactionPrompt && promptText.includes("<previous-checkpoint>")) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32002, message: "Synthetic compaction failure" },
      });
      return;
    }

    const state = readState();
    state.activePrompts = (state.activePrompts ?? 0) + 1;
    state.maxActivePrompts = Math.max(state.maxActivePrompts ?? 0, state.activePrompts);
    writeState(state);
    log({ event: "prompt_start", sessionId: params.sessionId, activePrompts: state.activePrompts });

    const finishPrompt = (stopReason = "end_turn") => {
      const s2 = readState();
      s2.activePrompts = Math.max(0, (s2.activePrompts ?? 1) - 1);
      writeState(s2);
      log({ event: "prompt_end", sessionId: params.sessionId, stopReason });
      activePromptId = null;
      activePromptTimer = null;
      send({
        jsonrpc: "2.0",
        id,
        result: {
          stopReason,
          usage: config.usage ?? {
            inputTokens: 120,
            outputTokens: 45,
            cachedReadTokens: 30,
            cachedWriteTokens: 10,
            thoughtTokens: 15,
            totalTokens: 165,
          },
        },
      });
    };

    const runBody = () => {
      const thoughts = config.thoughtChunks ?? ["Thinking step 1. ", "Thinking step 2."];
      for (const chunk of thoughts) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: chunk },
            },
          },
        });
      }
      if (config.hangingToolCall) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "task-29",
              title: "bash: iva trace tail -n 5",
              status: "in_progress",
            },
          },
        });
      }
      for (const update of config.updates ?? []) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update } });
      }
      const textChunks = config.textChunks ?? ["Hello ", "from ACP!"];
      for (const chunk of textChunks) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: chunk },
            },
          },
        });
      }
      if (config.usageUpdate) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "usage_update",
              usage: typeof config.usageUpdate === "object" ? config.usageUpdate : { inputTokens: 800, outputTokens: 40 },
            },
          },
        });
      }

      if (config.hangUntilCancel) {
        activePromptId = id;
        return;
      }

      const delayMs = config.promptDelayMs ?? 0;
      if (delayMs > 0) {
        activePromptId = id;
        activePromptTimer = setTimeout(() => finishPrompt("end_turn"), delayMs);
      } else {
        finishPrompt("end_turn");
      }
    };

    if (config.requestPermission) {
      const permId = "perm-1";
      pendingPermissionResolve = (outcome) => {
        log({ event: "permission_response", outcome });
        runBody();
      };
      send({
        jsonrpc: "2.0",
        id: permId,
        method: "session/request_permission",
        params: {
          sessionId: params.sessionId,
          toolCall: { toolCallId: "tc-1", title: "Run command" },
          options: [
            { optionId: "opt-allow", kind: "allow_always", name: "Allow always" },
            { optionId: "opt-reject", kind: "reject_once", name: "Reject once" },
          ],
        },
      });
    } else {
      runBody();
    }
    return;
  }

  send({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: "Unknown method: " + method },
  });
}

function handleNotification(msg) {
  log({ event: "notification", method: msg.method, params: msg.params });
  if (msg.method === "session/cancel") {
    if (config.ignoreCancel) {
      return;
    }
    if (activePromptTimer) {
      clearTimeout(activePromptTimer);
      activePromptTimer = null;
    }
    if (activePromptId !== null) {
      const cancelledId = activePromptId;
      activePromptId = null;
      const s2 = readState();
      s2.activePrompts = Math.max(0, (s2.activePrompts ?? 1) - 1);
      writeState(s2);
      send({
        jsonrpc: "2.0",
        id: cancelledId,
        result: { stopReason: "cancelled" },
      });
    }
  }
}

process.stdin.setEncoding("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const idx = buffer.indexOf("\\n");
    if (idx < 0) return;
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const hasId = msg.id !== undefined;
    const hasMethod = typeof msg.method === "string";
    if (hasId && hasMethod) {
      handleRequest(msg);
    } else if (hasId && !hasMethod) {
      if (pendingPermissionResolve) {
        const fn = pendingPermissionResolve;
        pendingPermissionResolve = null;
        fn(msg.result?.outcome);
      }
    } else if (!hasId && hasMethod) {
      handleNotification(msg);
    }
  }
});

process.stdin.on("end", () => {
  if (!config.ignoreCancel) {
    process.exit(0);
  }
});
`;

type FakeServerConfig = {
  readonly logPath: string;
  readonly statePath: string;
  readonly failResumeCount?: number;
  readonly failCompactionPrompt?: boolean;
  readonly emitReplayChunkOnResume?: boolean;
  readonly thoughtChunks?: readonly string[];
  readonly updates?: readonly Record<string, unknown>[];
  readonly textChunks?: readonly string[];
  readonly usage?: Record<string, number>;
  readonly promptDelayMs?: number;
  readonly requestPermission?: boolean;
  readonly hangUntilCancel?: boolean;
  readonly hangingToolCall?: boolean;
  readonly usageUpdate?: boolean | { readonly inputTokens?: number; readonly outputTokens?: number };
  readonly ignoreCancel?: boolean;
  readonly spawnGrandchild?: boolean;
};

type LogEntry = Record<string, unknown>;

type TestHarness = {
  readonly dir: string;
  readonly dataDir: string;
  readonly serverPath: string;
  readonly configPath: string;
  readonly logPath: string;
  readonly statePath: string;
  readonly readLogs: () => LogEntry[];
  readonly readState: () => Record<string, unknown>;
  readonly updateConfig: (patch: Partial<FakeServerConfig>) => void;
  readonly cleanup: () => void;
};

function createHarness(initial: Partial<FakeServerConfig> = {}): TestHarness {
  const dir = mkdtempSync(join(tmpdir(), "iva-acp-test-"));
  const dataDir = join(dir, "data");
  const serverPath = join(dir, "fake-acp-server.mjs");
  const configPath = join(dir, "config.json");
  const logPath = join(dir, "events.jsonl");
  const statePath = join(dir, "state.json");

  writeFileSync(serverPath, FAKE_ACP_SERVER, "utf8");
  let currentConfig: FakeServerConfig = {
    logPath,
    statePath,
    ...initial,
  };
  writeFileSync(configPath, JSON.stringify(currentConfig), "utf8");

  return {
    dir,
    dataDir,
    serverPath,
    configPath,
    logPath,
    statePath,
    readLogs: () => {
      if (!existsSync(logPath)) return [];
      return readFileSync(logPath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as LogEntry);
    },
    readState: () =>
      existsSync(statePath)
        ? (JSON.parse(readFileSync(statePath, "utf8")) as Record<
            string,
            unknown
          >)
        : {},
    updateConfig: (patch) => {
      currentConfig = { ...currentConfig, ...patch };
      writeFileSync(configPath, JSON.stringify(currentConfig), "utf8");
    },
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function collectStream(
  stream: ReadableStream<LanguageModelV4StreamPart>,
): Promise<LanguageModelV4StreamPart[]> {
  const parts: LanguageModelV4StreamPart[] = [];
  const reader = stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    parts.push(next.value);
  }
  return parts;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForLogEvents(
  harness: TestHarness,
  event: string,
  count: number,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (harness.readLogs().filter((entry) => entry.event === event).length < count) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${count} ${event} events`);
    await sleep(20);
  }
}

function eveCompactionPrompt(): LanguageModelV4Prompt {
  return [
    {
      role: "system",
      content:
        "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.",
    },
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `<previous-checkpoint>
(none)
</previous-checkpoint>

<conversation>
Conversation transcript:
### user
Tell me what we decided.
</conversation>

Update the previous checkpoint with the newer information in the conversation.`,
        },
      ],
    },
  ];
}

function modelMessageText(message: ModelMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

function compactionResultPrompt(
  messages: readonly ModelMessage[],
): LanguageModelV4Prompt {
  return messages.map((message) => {
    const text = modelMessageText(message);
    if (message.role === "user") {
      if (typeof message.content === "string") {
        return {
          role: "user",
          content: [{ type: "text", text }],
        };
      }
      return {
        role: "user",
        content: message.content.flatMap((part) => {
          if (part.type === "text")
            return [{ type: "text" as const, text: part.text }];
          if (
            part.type === "file" &&
            typeof part.data === "object" &&
            part.data !== null &&
            "type" in part.data
          ) {
            return [
              part as Extract<
                LanguageModelV4Prompt[number],
                { role: "user" }
              >["content"][number],
            ];
          }
          return [];
        }),
      };
    }
    if (message.role === "assistant") {
      return {
        role: "assistant",
        content: [{ type: "text", text }],
      };
    }
    throw new Error(`unexpected compacted role in test: ${message.role}`);
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForPidDeath(
  pid: number,
  timeoutMs = 3_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return !isPidAlive(pid);
}

afterEach(() => {
  resetAcpRuntimeForTests();
});

// ─── 1. First turn: session/new, systemPrompt, mcpServers, model, thought_level, streaming, usage, permissions ───

test("first turn calls session/new with systemPrompt.append, mcpServers, model, thought_level, streams reasoning+text+usage, and auto-approves in autonomous mode", async () => {
  const harness = createHarness({
    requestPermission: true,
    thoughtChunks: ["First thought. ", "Second thought."],
    textChunks: ["Hello ", "world!"],
    usage: {
      inputTokens: 200,
      outputTokens: 60,
      cachedReadTokens: 50,
      cachedWriteTokens: 20,
      thoughtTokens: 25,
      totalTokens: 260,
    },
  });

  try {
    const mcpServers: AcpMcpServer[] = [
      {
        name: "iva-memory",
        command: process.execPath,
        args: ["memory-mcp.mjs"],
        env: [{ name: "IVA_VAULT_DIR", value: "/tmp/vault" }],
      },
    ];

    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-chat-1",
      thinkingEffort: "high",
      mcpServers: () => Promise.resolve(mcpServers),
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      permissions: "autonomous",
    });

    const prompt: LanguageModelV4Prompt = [
      { role: "system", content: "You are Iva." },
      { role: "system", content: "Be concise." },
      { role: "user", content: [{ type: "text", text: "Hi Iva!" }] },
    ];

    const { stream } = await model.doStream({ prompt });
    const parts = await collectStream(stream);

    // Stream ordering: stream-start -> reasoning -> text -> response-metadata -> finish
    assert.equal(parts[0]?.type, "stream-start");

    const reasoningDeltas = parts
      .filter((p) => p.type === "reasoning-delta")
      .map((p) => p.delta)
      .join("");
    assert.equal(reasoningDeltas, "First thought. Second thought.");
    assert.equal(parts.filter((p) => p.type === "reasoning-start").length, 1);
    assert.equal(parts.filter((p) => p.type === "reasoning-end").length, 1);

    const textDeltas = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    assert.equal(textDeltas, "Hello world!");
    assert.equal(parts.filter((p) => p.type === "text-start").length, 1);
    assert.equal(parts.filter((p) => p.type === "text-end").length, 1);

    const finish = parts.find((p) => p.type === "finish");
    assert.ok(finish !== undefined);
    assert.deepEqual(finish.finishReason, {
      unified: "stop",
      raw: "end_turn",
    });
    assert.deepEqual(finish.usage.inputTokens, {
      total: 200,
      noCache: 130,
      cacheRead: 50,
      cacheWrite: 20,
    });
    assert.deepEqual(finish.usage.outputTokens, {
      total: 60,
      text: 35,
      reasoning: 25,
    });

    // Verify wire protocol calls
    const logs = harness.readLogs();
    const boot = logs.find((entry) => entry.event === "boot");
    assert.ok(boot !== undefined);
    assert.deepEqual(boot.argv, ["acp", "--dangerously-skip-permissions"]);

    const newReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/new",
    );
    assert.ok(newReq !== undefined);
    const newParams = newReq.params as Record<string, unknown>;
    assert.deepEqual(newParams._meta, {
      antigravity: {
        systemPrompt: {
          append: "You are Iva.\n\nBe concise.",
        },
      },
    });
    assert.deepEqual(newParams.mcpServers, mcpServers);

    const configReqs = logs.filter(
      (entry) =>
        entry.event === "request" &&
        entry.method === "session/set_config_option",
    );
    assert.equal(configReqs.length, 2);
    assert.deepEqual(
      configReqs.map((r) => {
        const p = r.params as Record<string, unknown>;
        return [p.configId, p.value];
      }),
      [
        ["model", "gemini-2.5-pro"],
        ["thought_level", "high"],
      ],
    );

    const permResponse = logs.find(
      (entry) => entry.event === "permission_response",
    );
    assert.deepEqual(permResponse?.outcome, {
      outcome: "selected",
      optionId: "opt-allow",
    });

    // Durable session persisted in ${dataDir}/acp-sessions.json
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    const saved = store.get("eve-chat-1");
    assert.ok(saved !== undefined);
    assert.equal(saved.acpSessionId, "acp-sess-1");
    assert.equal(saved.model, "gemini-2.5-pro");
    assert.equal(saved.thoughtLevel, "high");

    // Durable turn must NOT call session/close
    const closeReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/close",
    );
    assert.equal(closeReq, undefined);
  } finally {
    harness.cleanup();
  }
});

test("sandbox and default permission profiles pass proper flags and decline permission requests", async () => {
  const harness = createHarness({
    requestPermission: true,
    thoughtChunks: [],
    textChunks: ["Done."],
  });

  try {
    const sandboxModel = makeAntigravityAcpModel("gemini-2.5-pro", {
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      permissions: "sandbox",
    });
    const sandboxResult = await sandboxModel.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "Check" }] }],
    });
    assert.equal(
      sandboxResult.providerMetadata?.[ANTIGRAVITY_PROVIDER_ID]
        ?.permissionDenials,
      1,
    );

    const defaultModel = makeAntigravityAcpModel("gemini-2.5-pro", {
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      permissions: "default",
    });
    const defaultResult = await defaultModel.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "Check 2" }] }],
    });
    assert.equal(
      defaultResult.providerMetadata?.[ANTIGRAVITY_PROVIDER_ID]
        ?.permissionDenials,
      1,
    );

    const logs = harness.readLogs();
    const boots = logs.filter((entry) => entry.event === "boot");
    assert.deepEqual(boots[0]?.argv, ["acp", "--sandbox"]);
    assert.deepEqual(boots[1]?.argv, ["acp"]);

    const permResponses = logs.filter(
      (entry) => entry.event === "permission_response",
    );
    assert.equal(permResponses.length, 2);
    for (const response of permResponses) {
      assert.deepEqual(response.outcome, {
        outcome: "selected",
        optionId: "opt-reject",
      });
    }
  } finally {
    harness.cleanup();
  }
});

// ─── 2. Second turn reuses acpSessionId via session/resume and sends only new user message ───

test("second turn on same eveSessionId resumes via session/resume, sends only new user turn, and ignores resume replay chunks", async () => {
  const harness = createHarness({
    emitReplayChunkOnResume: true,
    thoughtChunks: [],
    textChunks: ["Turn reply"],
  });

  try {
    const mcpServers: AcpMcpServer[] = [
      { name: "iva-tools", command: "node", args: ["srv.mjs"], env: [] },
    ];
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-chat-resume",
      mcpServers,
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    // Turn 1
    const first = await model.doStream({
      prompt: [
        { role: "system", content: "System rules" },
        { role: "user", content: [{ type: "text", text: "First question" }] },
      ],
    });
    await collectStream(first.stream);

    // Turn 2 with full history in prompt
    const second = await model.doStream({
      prompt: [
        { role: "system", content: "System rules" },
        { role: "user", content: [{ type: "text", text: "First question" }] },
        { role: "assistant", content: [{ type: "text", text: "Turn reply" }] },
        {
          role: "user",
          content: [{ type: "text", text: "[Current time: 2026-12-02 10:00]" }],
        },
        { role: "user", content: [{ type: "text", text: "Second question" }] },
      ],
    });
    const secondParts = await collectStream(second.stream);
    const secondText = secondParts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    assert.equal(secondText, "Turn reply");
    assert.ok(!secondText.includes("REPLAYED_OLD_HISTORY_SHOULD_NOT_LEAK"));

    const logs = harness.readLogs();
    const resumeReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/resume",
    );
    assert.ok(resumeReq !== undefined);
    const resumeParams = resumeReq.params as Record<string, unknown>;
    assert.equal(resumeParams.sessionId, "acp-sess-1");
    assert.deepEqual(resumeParams.mcpServers, mcpServers);

    const promptReqs = logs.filter(
      (entry) => entry.event === "request" && entry.method === "session/prompt",
    );
    assert.equal(promptReqs.length, 2);
    const secondPromptBlocks = (
      promptReqs[1].params as { prompt: Array<{ type: string; text?: string }> }
    ).prompt;
    assert.equal(secondPromptBlocks.length, 1);
    const secondPromptText = secondPromptBlocks[0].text ?? "";
    assert.ok(secondPromptText.includes("[Current time: 2026-12-02 10:00]"));
    assert.ok(secondPromptText.includes("Second question"));
    assert.ok(!secondPromptText.includes("First question"));
    assert.ok(!secondPromptText.includes("<conversation_history>"));
  } finally {
    harness.cleanup();
  }
});

// ─── 3. Stale session/resume falls back automatically to fresh session/new with history ───

test("stale session/resume failure triggers automatic fallback to fresh session/new with history context", async () => {
  const harness = createHarness({
    failResumeCount: 1,
    thoughtChunks: [],
    textChunks: ["Recovered cleanly"],
  });

  try {
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    store.set("eve-stale-chat", {
      acpSessionId: "acp-expired-999",
      model: "gemini-2.5-pro",
    });

    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-stale-chat",
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const { stream } = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        {
          role: "user",
          content: [{ type: "text", text: "Remember my name is Sergey." }],
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "Got it, Sergey." }],
        },
        {
          role: "user",
          content: [{ type: "text", text: "What is my name?" }],
        },
      ],
    });
    const parts = await collectStream(stream);
    const text = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    assert.equal(text, "Recovered cleanly");

    const logs = harness.readLogs();
    const methods = logs
      .filter((entry) => entry.event === "request")
      .map((entry) => entry.method);
    assert.ok(methods.includes("session/resume"));
    assert.ok(methods.includes("session/new"));
    assert.ok(
      methods.indexOf("session/resume") < methods.indexOf("session/new"),
    );

    // Fallback session/new carried systemPrompt.append
    const newReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/new",
    );
    assert.deepEqual((newReq?.params as Record<string, unknown>)._meta, {
      antigravity: {
        systemPrompt: {
          append: "Iva core instructions",
        },
      },
    });

    // Fallback session/prompt carried compact history + latest user message
    const promptReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/prompt",
    );
    const promptText =
      (
        promptReq?.params as {
          prompt: Array<{ type: string; text?: string }>;
        }
      ).prompt[0].text ?? "";
    assert.ok(promptText.includes("<conversation_history>"));
    assert.ok(promptText.includes("Remember my name is Sergey."));
    assert.ok(promptText.includes("Got it, Sergey."));
    assert.ok(promptText.includes("What is my name?"));

    // Store updated with fresh acpSessionId
    const updated = store.get("eve-stale-chat");
    assert.equal(updated?.acpSessionId, "acp-sess-1");
  } finally {
    harness.cleanup();
  }
});

// ─── 4. Compaction uses an ephemeral session and rotates the durable mapping ───

test("compaction doGenerate does not resume the live session; an Eve-applied checkpoint rotates with the recent tail", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Normal reply"],
  });

  try {
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-compaction-rotation",
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const first = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    await collectStream(first.stream);
    assert.equal(
      store.get("eve-compaction-rotation")?.acpSessionId,
      "acp-sess-1",
    );

    harness.updateConfig({
      textChunks: ["Checkpoint summary: keep cobalt release notes."],
    });
    const conversation: ModelMessage[] = [
      { role: "user", content: `OLD_QUESTION ${"x".repeat(30_000)}` },
      { role: "assistant", content: `OLD_ANSWER ${"y".repeat(30_000)}` },
      {
        role: "user",
        content: `Remember the fact cobalt-417. ${"detail ".repeat(3_600)} FACT_END_MARKER`,
      },
      { role: "assistant", content: "Fact cobalt-417 saved." },
      { role: "user", content: "Repeat the fact?" },
    ];
    const compacted = await compactMessages(conversation, model, {
      threshold: 10_000,
      recentWindowTokens: 8_000,
      summaryMaxOutputTokens: 100,
    });
    assert.ok(compacted !== null, "Eve accepts the checkpoint summary");

    let requests = harness
      .readLogs()
      .filter((entry) => entry.event === "request");
    assert.equal(
      requests.filter((entry) => entry.method === "session/resume").length,
      0,
      "compaction must not resume the live durable ACP session",
    );
    assert.equal(
      requests.filter((entry) => entry.method === "session/new").length,
      2,
      "compaction itself creates only the initial durable session and the ephemeral summary session",
    );
    assert.equal(
      store.get("eve-compaction-rotation")?.acpSessionId,
      "acp-sess-1",
      "the durable mapping waits for Eve to apply the checkpoint",
    );

    const closeReqs = requests.filter(
      (entry) => entry.method === "session/close",
    );
    assert.deepEqual(
      closeReqs.map((entry) => entry.params),
      [{ sessionId: "acp-sess-2" }],
      "only the ephemeral compaction session is closed",
    );

    harness.updateConfig({ textChunks: ["Post-compaction reply"] });
    const next = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...compactionResultPrompt(compacted),
      ],
    });
    await collectStream(next.stream);

    requests = harness.readLogs().filter((entry) => entry.event === "request");
    assert.equal(
      requests.filter((entry) => entry.method === "session/new").length,
      3,
      "the first step with Eve-applied compaction creates the rotated durable session",
    );
    assert.equal(
      requests.filter((entry) => entry.method === "session/resume").length,
      0,
      "rotation uses a fresh session instead of resuming the pre-compaction one",
    );
    const newReqs = requests.filter((entry) => entry.method === "session/new");
    const rotationAppend = (
      (newReqs[2].params as Record<string, unknown>)._meta as {
        antigravity: { systemPrompt: { append: string } };
      }
    ).antigravity.systemPrompt.append;
    assert.ok(rotationAppend.includes("Iva core instructions"));
    assert.ok(rotationAppend.includes("Summary of our conversation so far:"));
    assert.ok(
      rotationAppend.includes("Checkpoint summary: keep cobalt release notes."),
    );

    const rotatedPrompt = requests.find(
      (entry) =>
        entry.method === "session/prompt" &&
        (entry.params as Record<string, unknown>).sessionId === "acp-sess-3",
    );
    assert.ok(
      rotatedPrompt,
      "the rotated session receives the first ordinary prompt",
    );
    const promptText = (
      ((rotatedPrompt.params as Record<string, unknown>).prompt ?? []) as {
        text?: string;
      }[]
    )
      .map((block) => block.text ?? "")
      .join("\n");
    assert.ok(
      promptText.includes("Remember the fact cobalt-417."),
      "the recent tail saved by Eve reaches the rotated session",
    );
    assert.ok(promptText.includes("Fact cobalt-417 saved."));
    assert.ok(
      promptText.includes("FACT_END_MARKER"),
      "the rotation prompt is not limited to the smaller resume-fallback history cap",
    );
    assert.ok(promptText.includes("Repeat the fact?"));

    const saved = store.get("eve-compaction-rotation");
    assert.equal(saved?.acpSessionId, "acp-sess-3");
    harness.updateConfig({ textChunks: ["Second post-compaction reply"] });
    const later = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        {
          role: "user",
          content: [{ type: "text", text: "Continue after compaction" }],
        },
      ],
    });
    await collectStream(later.stream);
    const resumeReqs = harness
      .readLogs()
      .filter(
        (entry) =>
          entry.event === "request" && entry.method === "session/resume",
      );
    assert.equal(resumeReqs.length, 1);
    assert.equal(
      (resumeReqs[0].params as Record<string, unknown>).sessionId,
      "acp-sess-3",
      "later ordinary steps resume the rotated checkpoint session",
    );
  } finally {
    harness.cleanup();
  }
});


test("an ephemeral compaction prompt overlaps an in-flight durable ACP turn", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Slow ordinary reply"],
    promptDelayMs: 2_000,
  });

  try {
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-compaction-concurrency",
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const ordinary = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        { role: "user", content: [{ type: "text", text: "Answer slowly" }] },
      ],
    });
    const ordinaryParts = collectStream(ordinary.stream);
    await waitForLogEvents(harness, "prompt_start", 1);

    harness.updateConfig({
      promptDelayMs: 0,
      textChunks: ["Checkpoint summary: concurrent compaction."],
    });
    await model.doGenerate({ prompt: eveCompactionPrompt() });
    assert.equal(
      harness.readState().maxActivePrompts,
      2,
      "the ephemeral checkpoint call must not queue behind the durable user turn",
    );
    await ordinaryParts;
  } finally {
    harness.cleanup();
  }
});

test("an old-history turn during compaction keeps the pending checkpoint until Eve applies it", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Normal reply"],
  });

  try {
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    const eveSessionId = "eve-compaction-race-keeps-pending";
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: eveSessionId,
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const first = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    await collectStream(first.stream);
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-1");

    harness.updateConfig({
      textChunks: ["Checkpoint summary: survive the intervening turn."],
    });
    const conversation: ModelMessage[] = [
      { role: "user", content: `OLD_QUESTION ${"x".repeat(30_000)}` },
      { role: "assistant", content: `OLD_ANSWER ${"y".repeat(30_000)}` },
      { role: "user", content: `Remember cobalt-417. ${"tail ".repeat(500)}` },
      { role: "assistant", content: "Cobalt-417 saved." },
      { role: "user", content: "Repeat the fact?" },
    ];
    const compacted = await compactMessages(conversation, model, {
      threshold: 10_000,
      recentWindowTokens: 8_000,
      summaryMaxOutputTokens: 100,
    });
    assert.ok(compacted !== null, "Eve accepts the checkpoint summary");

    // The race window: the user wrote before the background summary became
    // ready, so this turn correctly goes to the pre-compaction ACP session and
    // its prompt does not contain the checkpoint yet.
    harness.updateConfig({ textChunks: ["Intervening old-history reply"] });
    const intervening = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...compactionResultPrompt([
          ...conversation,
          { role: "user", content: "New message while compacting" },
        ]),
      ],
    });
    await collectStream(intervening.stream);
    assert.equal(
      store.get(eveSessionId)?.acpSessionId,
      "acp-sess-1",
      "the intervening turn stays on the old durable session",
    );

    harness.updateConfig({ textChunks: ["Post-compaction reply"] });
    const appliedInput: ModelMessage[] = [
      ...compacted,
      { role: "user", content: "New message while compacting" },
      { role: "assistant", content: "Intervening old-history reply" },
      { role: "user", content: "Continue after the checkpoint" },
    ];
    const applied = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...compactionResultPrompt(appliedInput),
      ],
    });
    await collectStream(applied.stream);

    const requests = harness
      .readLogs()
      .filter((entry) => entry.event === "request");
    assert.equal(
      requests.filter((entry) => entry.method === "session/new").length,
      3,
      "applying the checkpoint rotates exactly once after the intervening turn",
    );
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-3");

    harness.updateConfig({ textChunks: ["Ordinary post-rotation reply"] });
    const later = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        { role: "user", content: [{ type: "text", text: "Keep going" }] },
      ],
    });
    await collectStream(later.stream);
    const resumes = harness
      .readLogs()
      .filter(
        (entry) => entry.event === "request" && entry.method === "session/resume",
      );
    assert.equal(
      (resumes.at(-1)?.params as Record<string, unknown>).sessionId,
      "acp-sess-3",
      "the next ordinary turn resumes the rotated session instead of rotating twice",
    );
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-3");
  } finally {
    harness.cleanup();
  }
});

test("a first accepted checkpoint quoting compressed text rotates when Eve replays the compressed user message", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Normal reply"],
  });

  try {
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    const eveSessionId = "eve-compaction-quoted-replay-acceptance";
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: eveSessionId,
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const first = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    await collectStream(first.stream);
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-1");

    const quotedInstruction = `Keep the release checklist verbatim: ${"cobalt gate stays closed ".repeat(8)}`;
    assert.ok(quotedInstruction.length >= 160);
    const latestUserBeforeCheckpoint: ModelMessage = {
      role: "user",
      content: `What remains before the release? ${"release detail ".repeat(3_000)}`,
    };
    const summary = `Checkpoint summary. Verbatim instruction: ${quotedInstruction}`;
    harness.updateConfig({ textChunks: [summary] });
    const conversation: ModelMessage[] = [
      {
        role: "user",
        content: `${quotedInstruction}\nOLD_QUESTION ${"x".repeat(30_000)}`,
      },
      { role: "assistant", content: `Understood. ${"y".repeat(30_000)}` },
      latestUserBeforeCheckpoint,
      { role: "assistant", content: "The release notes are ready." },
    ];
    const compacted = await compactMessages(conversation, model, {
      threshold: 10_000,
      recentWindowTokens: 8_000,
      summaryMaxOutputTokens: 100,
    });
    assert.ok(compacted !== null, "Eve accepts the quoted checkpoint summary");
    assert.equal(
      modelMessageText(compacted[compacted.length - 1]),
      renderResumptionReplay(latestUserBeforeCheckpoint),
      "the compacted tail replays the compressed latest user message",
    );

    harness.updateConfig({ textChunks: ["Post-compaction reply"] });
    const next = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...compactionResultPrompt(compacted),
      ],
    });
    await collectStream(next.stream);

    const requests = harness
      .readLogs()
      .filter((entry) => entry.event === "request");
    assert.equal(
      requests.filter((entry) => entry.method === "session/new").length,
      3,
      "the first accepted checkpoint rotates despite the verbatim quote and replay",
    );
    assert.equal(
      requests.filter((entry) => entry.method === "session/resume").length,
      0,
      "rotation must not resume the pre-compaction durable session",
    );
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-3");
  } finally {
    harness.cleanup();
  }
});

test("a repeated checkpoint summary rejected by Eve does not rotate the durable session again", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Normal reply"],
  });

  try {
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    const eveSessionId = "eve-compaction-repeat-rejection";
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: eveSessionId,
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const first = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    await collectStream(first.stream);
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-1");

    const summary = `Checkpoint summary: repeated handoff facts. ${"fact ".repeat(300)}`;
    harness.updateConfig({ textChunks: [summary] });
    const conversation: ModelMessage[] = [
      { role: "user", content: `OLD_QUESTION ${"x".repeat(30_000)}` },
      { role: "assistant", content: `OLD_ANSWER ${"y".repeat(30_000)}` },
      {
        role: "user",
        content: `Remember the fact cobalt-417. ${"tail ".repeat(100)} FACT_END_MARKER`,
      },
      { role: "assistant", content: "Fact cobalt-417 saved." },
      { role: "user", content: "Repeat the fact?" },
    ];
    const compacted = await compactMessages(conversation, model, {
      threshold: 10_000,
      recentWindowTokens: 8_000,
      summaryMaxOutputTokens: 100,
    });
    assert.ok(compacted !== null, "the first checkpoint summary is accepted");

    harness.updateConfig({ textChunks: ["Post-compaction reply"] });
    const rotated = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...compactionResultPrompt(compacted),
      ],
    });
    await collectStream(rotated.stream);
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-3");

    harness.updateConfig({ textChunks: [summary] });
    const repeatedInput: ModelMessage[] = [
      ...compacted,
      { role: "assistant", content: "We continued after the checkpoint." },
      {
        role: "user",
        content: `A newer detail after compaction. ${"newer ".repeat(500)}`,
      },
    ];
    const repeated = await compactMessages(repeatedInput, model, {
      threshold: 1_100,
      recentWindowTokens: 900,
      summaryMaxOutputTokens: 100,
    });
    assert.equal(
      repeated,
      null,
      "Eve rejects the verbatim repeated checkpoint summary",
    );
    assert.equal(
      harness
        .readLogs()
        .filter(
          (entry) =>
            entry.event === "request" && entry.method === "session/new",
        ).length,
      4,
      "the repeated compaction itself ran in one ephemeral session",
    );

    harness.updateConfig({ textChunks: ["Ordinary reply"] });
    const next = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...compactionResultPrompt(repeatedInput),
      ],
    });
    await collectStream(next.stream);

    const requests = harness
      .readLogs()
      .filter((entry) => entry.event === "request");
    assert.equal(
      requests.filter((entry) => entry.method === "session/new").length,
      4,
      "the rejected repeated checkpoint must not create another durable session",
    );
    const resumeReqs = requests.filter(
      (entry) => entry.method === "session/resume",
    );
    assert.equal(resumeReqs.length, 1);
    assert.equal(
      (resumeReqs[0].params as Record<string, unknown>).sessionId,
      "acp-sess-3",
      "the ordinary step resumes the current rotated session",
    );
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-3");
  } finally {
    harness.cleanup();
  }
});

test("a repeated checkpoint summary accepted by Eve rotates the durable session again", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Normal reply"],
  });

  try {
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    const eveSessionId = "eve-compaction-repeat-acceptance";
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: eveSessionId,
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const first = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    await collectStream(first.stream);
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-1");

    const retainedQuote = `Use cobalt-417 exactly as the release token. ${"release detail must stay verbatim ".repeat(6)}`;
    const retainedOlderMessage = `${retainedQuote}\nOLD_ANSWER ${"y".repeat(30_000)}`;
    const tailMessage = `Remember the fact cobalt-417. ${"tail ".repeat(100)} FACT_END_MARKER`;
    const summary = `Checkpoint summary: repeated handoff facts. Verbatim retained instruction: ${retainedQuote}`;
    harness.updateConfig({ textChunks: [summary] });
    const conversation: ModelMessage[] = [
      { role: "user", content: `OLD_QUESTION ${"x".repeat(30_000)}` },
      { role: "assistant", content: retainedOlderMessage },
      {
        role: "user",
        content: tailMessage,
      },
      { role: "assistant", content: "Fact cobalt-417 saved." },
      { role: "user", content: "Repeat the fact?" },
    ];
    const compacted = await compactMessages(conversation, model, {
      threshold: 10_000,
      recentWindowTokens: 8_000,
      summaryMaxOutputTokens: 100,
    });
    assert.ok(compacted !== null, "the first checkpoint summary is accepted");
    assert.equal(
      modelMessageText(compacted[2]),
      retainedOlderMessage,
      "the verbatim quote in the repeated summary is the oldest post-checkpoint message",
    );

    harness.updateConfig({ textChunks: ["Post-compaction reply"] });
    const rotated = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...compactionResultPrompt(compacted),
      ],
    });
    await collectStream(rotated.stream);
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-3");

    harness.updateConfig({ textChunks: [summary] });
    const repeatedInput: ModelMessage[] = [
      ...compacted,
      {
        role: "assistant",
        content: `POST_COMPACTION_OLDER_ANSWER ${"post compaction detail 0123456789abcdef ".repeat(45_000)} POST_OLDER_END`,
      },
      { role: "user", content: "What changed after the checkpoint?" },
    ];
    const repeated = await compactMessages(repeatedInput, model, {
      threshold: 300_000,
      recentWindowTokens: 20_000,
      summaryMaxOutputTokens: 100,
    });
    assert.ok(
      repeated !== null,
      "Eve accepts the repeated checkpoint summary when it still shrinks the older region",
    );
    assert.equal(modelMessageText(repeated[1]), summary);
    assert.equal(
      harness
        .readLogs()
        .filter(
          (entry) =>
            entry.event === "request" && entry.method === "session/new",
        ).length,
      4,
      "the repeated compaction itself ran in one ephemeral session",
    );

    harness.updateConfig({ textChunks: ["Ordinary reply"] });
    const next = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...compactionResultPrompt(repeated),
      ],
    });
    await collectStream(next.stream);

    const requests = harness
      .readLogs()
      .filter((entry) => entry.event === "request");
    assert.equal(
      requests.filter((entry) => entry.method === "session/new").length,
      5,
      "the accepted repeated checkpoint must rotate to another durable session",
    );
    assert.equal(
      requests.filter((entry) => entry.method === "session/resume").length,
      0,
      "rotation must not resume the pre-compaction durable session",
    );
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-5");
  } finally {
    harness.cleanup();
  }
});

test("a repeated checkpoint accepted with the same short fresh tail rotates the durable session", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Normal reply"],
  });

  try {
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    const eveSessionId = "eve-compaction-repeat-short-tail-acceptance";
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: eveSessionId,
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const first = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    await collectStream(first.stream);
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-1");

    const summary =
      "Checkpoint summary: the short-tail handoff stays identical.";
    harness.updateConfig({ textChunks: [summary] });
    const conversation: ModelMessage[] = [
      { role: "user", content: `OLD_QUESTION ${"x".repeat(30_000)}` },
      { role: "assistant", content: `OLD_ANSWER ${"y".repeat(30_000)}` },
      { role: "user", content: "Продолжай." },
      { role: "assistant", content: "Готово." },
    ];
    const compactionOptions = {
      threshold: 10_000,
      recentWindowTokens: 11,
      summaryMaxOutputTokens: 100,
    };
    const compacted = await compactMessages(
      conversation,
      model,
      compactionOptions,
    );
    assert.ok(compacted !== null, "Eve accepts the first checkpoint summary");
    assert.deepEqual(
      compacted.map((message) => [message.role, modelMessageText(message)]),
      [
        ["user", "Summary of our conversation so far:"],
        ["assistant", summary],
        ["assistant", "Готово."],
        ["user", "Продолжай."],
      ],
      "the first compacted tail is the short pair from the scenario",
    );

    harness.updateConfig({ textChunks: ["Post-compaction reply"] });
    const rotated = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...compactionResultPrompt(compacted),
      ],
    });
    await collectStream(rotated.stream);
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-3");

    const repeatedInput: ModelMessage[] = [
      ...compacted,
      { role: "assistant", content: "Post-compaction reply" },
    ];
    for (let index = 0; index < 5; index += 1) {
      repeatedInput.push(
        {
          role: "user",
          content: `Inspect output ${index}. ${"new evidence ".repeat(700)}`,
        },
        {
          role: "assistant",
          content: `Output ${index} checked. ${"inspection detail ".repeat(700)}`,
        },
      );
    }
    repeatedInput.push(
      { role: "user", content: "Продолжай." },
      { role: "assistant", content: "Готово." },
    );

    harness.updateConfig({ textChunks: [summary] });
    const repeated = await compactMessages(
      repeatedInput,
      model,
      compactionOptions,
    );
    assert.ok(
      repeated !== null,
      "Eve accepts the verbatim repeated checkpoint summary",
    );
    assert.deepEqual(
      repeated.map((message) => [message.role, modelMessageText(message)]),
      [
        ["user", "Summary of our conversation so far:"],
        ["assistant", summary],
        ["assistant", "Готово."],
        ["user", "Продолжай."],
      ],
      "Eve keeps only the same short fresh tail after the repeated compaction",
    );

    harness.updateConfig({ textChunks: ["Ordinary reply"] });
    const next = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...compactionResultPrompt(repeated),
      ],
    });
    await collectStream(next.stream);

    const requests = harness
      .readLogs()
      .filter((entry) => entry.event === "request");
    assert.equal(
      requests.filter((entry) => entry.method === "session/new").length,
      5,
      "the accepted repeated checkpoint rotates despite the unchanged short tail",
    );
    assert.equal(
      requests.filter((entry) => entry.method === "session/resume").length,
      0,
      "rotation must not resume the pre-compaction durable session",
    );
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-5");
  } finally {
    harness.cleanup();
  }
});

test("a repeated checkpoint rejected after a new photo album does not rotate when an old image marker disappears", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Normal reply"],
  });

  try {
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    const eveSessionId = "eve-compaction-repeat-photo-marker-rejection";
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: eveSessionId,
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const first = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    await collectStream(first.stream);
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-1");

    const summary = `Checkpoint summary: repeated handoff facts. ${"fact ".repeat(300)}`;
    harness.updateConfig({ textChunks: [summary] });
    const oldPhotoText =
      "Photo before checkpoint shows the cobalt coin. attachments/2026-12-01/old-photo.png";
    const conversation: ModelMessage[] = [
      { role: "user", content: `OLD_QUESTION ${"x".repeat(30_000)}` },
      { role: "assistant", content: `OLD_ANSWER ${"y".repeat(30_000)}` },
      { role: "user", content: oldPhotoText },
      { role: "assistant", content: "I saw the cobalt coin." },
      { role: "user", content: "Продолжай." },
    ];
    const compacted = await compactMessages(conversation, model, {
      threshold: 10_000,
      recentWindowTokens: 1_000,
      summaryMaxOutputTokens: 100,
    });
    assert.ok(compacted !== null, "Eve accepts the first checkpoint summary");
    const oldPhotoMessage = compacted[2];
    assert.equal(modelMessageText(oldPhotoMessage), oldPhotoText);

    process.env.MODEL_PROVIDER = "ollama";
    const { attachVaultImages } = await import("../provider.ts");
    const albumImageBytes = new Map<string, Uint8Array>([
      [
        "attachments/2026-12-01/old-photo.png",
        new Uint8Array([0x89, 0x50, 0x4e, 0x01]),
      ],
    ]);
    for (let index = 0; index < MAX_ATTACHED_IMAGES; index += 1) {
      albumImageBytes.set(
        `attachments/2026-12-05/album-${index}.png`,
        new Uint8Array([0x89, 0x50, 0x4e, index]),
      );
    }
    const readImage = (rel: string): Uint8Array => {
      const data = albumImageBytes.get(rel);
      if (data === undefined) throw new Error(`unexpected image ref ${rel}`);
      return data;
    };
    const firstRotatedPrompt = attachVaultImages(
      compactionResultPrompt(compacted),
      { readImage },
    );
    const oldPhotoPromptContent = firstRotatedPrompt[2]?.content;
    assert.ok(
      Array.isArray(oldPhotoPromptContent) &&
        oldPhotoPromptContent.some((part) => part.type === "file"),
      "attachVaultImages attaches the old photo before the album arrives",
    );

    harness.updateConfig({ textChunks: ["Post-compaction reply"] });
    const rotated = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...firstRotatedPrompt,
      ],
    });
    await collectStream(rotated.stream);
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-3");

    const albumTurns: ModelMessage[] = [];
    for (let index = 0; index < MAX_ATTACHED_IMAGES; index += 1) {
      albumTurns.push(
        {
          role: "user",
          content: `New album photo ${index}. attachments/2026-12-05/album-${index}.png`,
        },
        {
          role: "assistant",
          content: `I saw new album photo ${index}.`,
        },
      );
    }
    const repeatedInput: ModelMessage[] = [
      ...compacted,
      { role: "assistant", content: "Post-compaction reply" },
      ...albumTurns,
      {
        role: "user",
        content: `A newer detail after compaction. ${"newer ".repeat(500)}`,
      },
    ];

    harness.updateConfig({ textChunks: [summary] });
    const repeated = await compactMessages(repeatedInput, model, {
      threshold: 1_100,
      recentWindowTokens: 900,
      summaryMaxOutputTokens: 100,
    });
    assert.equal(
      repeated,
      null,
      "Eve rejects the verbatim repeated checkpoint summary",
    );

    const promptAfterRejection = attachVaultImages(
      compactionResultPrompt(repeatedInput),
      { readImage },
    );
    const evictedOldPhotoContent = promptAfterRejection[2]?.content;
    assert.ok(
      Array.isArray(evictedOldPhotoContent) &&
        !evictedOldPhotoContent.some((part) => part.type === "file"),
      "the ten-photo album evicts the old image attachment",
    );
    const attachedAlbumImages = promptAfterRejection.flatMap((message) =>
      message.role === "user" && Array.isArray(message.content)
        ? message.content.filter((part) => part.type === "file")
        : [],
    );
    assert.equal(attachedAlbumImages.length, MAX_ATTACHED_IMAGES);

    harness.updateConfig({ textChunks: ["Ordinary reply"] });
    const next = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...promptAfterRejection,
      ],
    });
    await collectStream(next.stream);

    const requests = harness
      .readLogs()
      .filter((entry) => entry.event === "request");
    assert.equal(
      requests.filter((entry) => entry.method === "session/new").length,
      4,
      "the rejected repeated checkpoint must not create another durable session",
    );
    const resumeReqs = requests.filter(
      (entry) => entry.method === "session/resume",
    );
    assert.equal(resumeReqs.length, 1);
    assert.equal(
      (resumeReqs[0].params as Record<string, unknown>).sessionId,
      "acp-sess-3",
      "the ordinary step resumes the current rotated session despite the evicted old image attachment",
    );
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-3");
  } finally {
    harness.cleanup();
  }
});

test("recent photos survive the move to the rotated compaction session within attachment limits", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Normal reply"],
  });

  try {
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    const eveSessionId = "eve-compaction-photo-carryover";
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: eveSessionId,
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const first = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    await collectStream(first.stream);
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-1");

    harness.updateConfig({
      textChunks: ["Checkpoint summary: remember the recent photo album."],
    });
    const photoCount = MAX_ATTACHED_IMAGES + 1;
    const photoBase64 = Array.from({ length: photoCount }, (_, index) =>
      Buffer.from(new Uint8Array([0x89, 0x50, 0x4e, index])).toString("base64"),
    );
    const photoTurns: ModelMessage[] = Array.from(
      { length: photoCount },
      (_, index) => [
        {
          role: "user" as const,
          content: [
            {
              type: "text" as const,
              text: `Photo ${index} shows object-${index}.`,
            },
            {
              type: "file" as const,
              mediaType: "image/png",
              data: {
                type: "data" as const,
                data: photoBase64[index],
              },
            },
          ],
        },
        {
          role: "assistant" as const,
          content: `I saw object-${index} in photo ${index}.`,
        },
      ],
    ).flat();
    const conversation: ModelMessage[] = [
      { role: "user", content: `OLD_QUESTION ${"x".repeat(30_000)}` },
      { role: "assistant", content: `OLD_ANSWER ${"y".repeat(30_000)}` },
      ...photoTurns,
      { role: "user", content: "Which object was in the latest photo?" },
    ];
    const compacted = await compactMessages(conversation, model, {
      threshold: 10_000,
      recentWindowTokens: 8_000,
      summaryMaxOutputTokens: 100,
    });
    assert.ok(compacted !== null, "Eve accepts the checkpoint summary");

    harness.updateConfig({ textChunks: ["It was object-10."] });
    const next = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...compactionResultPrompt(compacted),
      ],
    });
    await collectStream(next.stream);

    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-3");
    const rotatedPrompt = harness
      .readLogs()
      .filter((entry) => entry.event === "request")
      .find(
        (entry) =>
          entry.method === "session/prompt" &&
          (entry.params as Record<string, unknown>).sessionId === "acp-sess-3",
      );
    assert.ok(rotatedPrompt, "the rotated session receives the question");
    const promptBlocks = ((rotatedPrompt.params as Record<string, unknown>)
      .prompt ?? []) as Record<string, unknown>[];
    const imageBlocks = promptBlocks.filter((block) => block.type === "image");
    assert.equal(
      imageBlocks.length,
      MAX_ATTACHED_IMAGES,
      "only the latest photos within the attachment count limit are carried",
    );
    assert.deepEqual(
      imageBlocks.map((block) => block.data),
      photoBase64.slice(-MAX_ATTACHED_IMAGES),
      "carried photo blocks keep the original image bytes",
    );
    for (const block of imageBlocks) {
      assert.equal(block.mimeType, "image/png");
    }
    const promptText = promptBlocks
      .map((block) => (typeof block.text === "string" ? block.text : ""))
      .join("\n");
    assert.ok(promptText.includes("Which object was in the latest photo?"));
  } finally {
    harness.cleanup();
  }
});

test("an Eve-rejected checkpoint summary keeps the previous durable ACP session mapping", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Normal reply"],
  });

  try {
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-compaction-eve-rejection",
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const first = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    await collectStream(first.stream);
    assert.equal(
      store.get("eve-compaction-eve-rejection")?.acpSessionId,
      "acp-sess-1",
    );

    harness.updateConfig({ textChunks: ["x".repeat(4_000)] });
    const conversation: ModelMessage[] = [
      { role: "user", content: `OLD_QUESTION ${"x".repeat(300)}` },
      { role: "assistant", content: "older answer" },
      { role: "user", content: "What did I ask?" },
    ];
    const compacted = await compactMessages(conversation, model, {
      threshold: 500,
      recentWindowTokens: 200,
      summaryMaxOutputTokens: 100,
    });
    assert.equal(
      compacted,
      null,
      "Eve rejects the oversized checkpoint summary",
    );
    assert.equal(
      store.get("eve-compaction-eve-rejection")?.acpSessionId,
      "acp-sess-1",
      "a summary rejected by Eve must not replace the durable mapping",
    );
    assert.equal(
      harness
        .readLogs()
        .filter(
          (entry) =>
            entry.event === "request" && entry.method === "session/new",
        ).length,
      2,
      "no rotated session is created before Eve applies the checkpoint",
    );

    harness.updateConfig({ textChunks: ["Ordinary reply"] });
    const next = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...compactionResultPrompt(conversation),
      ],
    });
    await collectStream(next.stream);

    const resumeReqs = harness
      .readLogs()
      .filter(
        (entry) =>
          entry.event === "request" && entry.method === "session/resume",
      );
    assert.equal(resumeReqs.length, 1);
    assert.equal(
      (resumeReqs[0].params as Record<string, unknown>).sessionId,
      "acp-sess-1",
      "the ordinary step after rejection resumes the pre-compaction session",
    );
    assert.equal(
      store.get("eve-compaction-eve-rejection")?.acpSessionId,
      "acp-sess-1",
    );
  } finally {
    harness.cleanup();
  }
});

test("failed compaction leaves the previous durable ACP session mapping untouched", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Normal reply"],
  });

  try {
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-compaction-failure",
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const first = await model.doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    await collectStream(first.stream);
    assert.equal(
      store.get("eve-compaction-failure")?.acpSessionId,
      "acp-sess-1",
    );

    harness.updateConfig({ failCompactionPrompt: true });
    await assert.rejects(
      async () => model.doGenerate({ prompt: eveCompactionPrompt() }),
      /Synthetic compaction failure/u,
    );

    const logs = harness.readLogs();
    const requests = logs.filter((entry) => entry.event === "request");
    assert.equal(
      requests.filter((entry) => entry.method === "session/resume").length,
      0,
    );
    assert.equal(
      requests.filter((entry) => entry.method === "session/new").length,
      2,
      "no fresh durable session is created after a failed compaction",
    );
    assert.equal(
      store.get("eve-compaction-failure")?.acpSessionId,
      "acp-sess-1",
    );
  } finally {
    harness.cleanup();
  }
});

// ─── 5. Concurrent calls on same eveSessionId serialize strictly (SingleActiveTurn) ───

test("concurrent doStream calls on same eveSessionId serialize strictly without overlap", async () => {
  const harness = createHarness({
    promptDelayMs: 180,
    thoughtChunks: [],
    textChunks: ["ok"],
  });

  try {
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-serialized",
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const call1: LanguageModelV4CallOptions = {
      prompt: [{ role: "user", content: [{ type: "text", text: "Turn 1" }] }],
    };
    const call2: LanguageModelV4CallOptions = {
      prompt: [
        { role: "user", content: [{ type: "text", text: "Turn 1" }] },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: [{ type: "text", text: "Turn 2" }] },
      ],
    };

    const [res1, res2] = await Promise.all([
      model.doStream(call1).then(({ stream }) => collectStream(stream)),
      model.doStream(call2).then(({ stream }) => collectStream(stream)),
    ]);

    assert.ok(res1.some((p) => p.type === "finish"));
    assert.ok(res2.some((p) => p.type === "finish"));

    const state = harness.readState();
    assert.equal(state.maxActivePrompts, 1);

    const logs = harness.readLogs();
    const promptEvents = logs.filter(
      (entry) => entry.event === "prompt_start" || entry.event === "prompt_end",
    );
    assert.deepEqual(
      promptEvents.map((e) => e.event),
      ["prompt_start", "prompt_end", "prompt_start", "prompt_end"],
    );

    // Second turn must have resumed the session persisted by the first turn
    const resumeReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/resume",
    );
    assert.ok(resumeReq !== undefined);
    assert.equal(
      (resumeReq.params as Record<string, unknown>).sessionId,
      "acp-sess-1",
    );
  } finally {
    harness.cleanup();
  }
});

// ─── 5. abortSignal sends session/cancel and cleans up detached process group without orphans ───

test("abortSignal sends session/cancel and terminates child process cleanly without orphans", async () => {
  const harness = createHarness({
    hangUntilCancel: true,
    thoughtChunks: [],
    textChunks: ["Partial"],
  });

  try {
    const ac = new AbortController();
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-abort-graceful",
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      cancelGraceMs: 400,
    });

    const { stream } = await model.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "Long task" }] },
      ],
      abortSignal: ac.signal,
    });

    const reader = stream.getReader();
    // A hanging prompt has no final segment to emit.
    await waitForLogEvents(harness, "prompt_start", 1);

    const abortErr = new Error("user pressed /stop");
    ac.abort(abortErr);

    await assert.rejects(
      async () => {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
        }
      },
      (err: unknown) => err === abortErr,
    );

    const logs = harness.readLogs();
    const cancelNotification = logs.find(
      (entry) =>
        entry.event === "notification" && entry.method === "session/cancel",
    );
    assert.ok(cancelNotification !== undefined);
    assert.deepEqual(cancelNotification.params, { sessionId: "acp-sess-1" });

    const boot = logs.find((entry) => entry.event === "boot");
    assert.ok(typeof boot?.pid === "number");
    assert.equal(await waitForPidDeath(boot.pid), true);
  } finally {
    harness.cleanup();
  }
});

test("abortSignal kills entire detached process group after grace timer when server ignores session/cancel", async () => {
  const harness = createHarness({
    hangUntilCancel: true,
    ignoreCancel: true,
    spawnGrandchild: true,
    thoughtChunks: [],
    textChunks: ["Stuck"],
  });

  try {
    const ac = new AbortController();
    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      sessionId: "eve-abort-force",
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      cancelGraceMs: 150,
      exitGraceMs: 150,
    });

    const { stream } = await model.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "Stuck task" }] },
      ],
      abortSignal: ac.signal,
    });

    const reader = stream.getReader();
    await waitForLogEvents(harness, "prompt_start", 1);

    const abortErr = new Error("hard cancel");
    ac.abort(abortErr);

    await assert.rejects(
      async () => {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
        }
      },
      (err: unknown) => err === abortErr,
    );

    const logs = harness.readLogs();
    const boot = logs.find((entry) => entry.event === "boot");
    const grandchild = logs.find((entry) => entry.event === "grandchild");
    assert.ok(typeof boot?.pid === "number");
    assert.ok(typeof grandchild?.grandchildPid === "number");
    assert.equal(await waitForPidDeath(boot.pid), true);
    assert.equal(await waitForPidDeath(grandchild.grandchildPid), true);
  } finally {
    harness.cleanup();
  }
});

test("pre-aborted abortSignal rejects immediately without spawning a child process", async () => {
  const harness = createHarness();
  try {
    const ac = new AbortController();
    const reason = new Error("already aborted");
    ac.abort(reason);

    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      abortSignal: ac.signal,
    });

    await assert.rejects(
      () => collectStream(stream),
      (err: unknown) => err === reason,
    );
    assert.equal(harness.readLogs().length, 0);
  } finally {
    harness.cleanup();
  }
});

// ─── 6. Multimodal image block passes through as base64 ACP image block ───

test("T3128: image bytes do not count as text in the one-context estimate", () => {
  const imageBytes = new Uint8Array(400_000);
  const extracted = extractPromptParts([
    {
      role: "user",
      content: [
        { type: "text", text: "Describe this image." },
        {
          type: "file",
          mediaType: "image/png",
          data: { type: "data", data: imageBytes },
        },
      ],
    },
  ]);

  assert.equal(extracted.latestUserImages.length, 1);
  assert.ok(
    estimateAcpContextTokens(extracted) < 3_000,
    "a large encoded image is estimated as an image, not as base64 text",
  );
});

test("multimodal image file parts pass through as base64 ACP image blocks", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["I see a cat and a dog."],
  });

  try {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const expectedPngBase64 = Buffer.from(pngBytes).toString("base64");
    const jpegBase64 = Buffer.from("fake-jpeg-bytes", "utf8").toString(
      "base64",
    );

    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const result = await model.doGenerate({
      prompt: [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe these images." },
            {
              type: "file",
              mediaType: "image/png",
              data: { type: "data", data: pngBytes },
            },
            {
              type: "file",
              mediaType: "image/jpeg",
              data: {
                type: "data",
                data: `data:image/jpeg;base64,${jpegBase64}`,
              },
            },
          ],
        },
      ],
    });

    const textPart = result.content.find((part) => part.type === "text");
    assert.equal(textPart?.text, "I see a cat and a dog.");

    const logs = harness.readLogs();
    const promptReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/prompt",
    );
    assert.deepEqual((promptReq?.params as Record<string, unknown>).prompt, [
      { type: "text", text: "Describe these images." },
      { type: "image", data: expectedPngBase64, mimeType: "image/png" },
      { type: "image", data: jpegBase64, mimeType: "image/jpeg" },
    ]);
  } finally {
    harness.cleanup();
  }
});

// ─── 7. Ephemeral doGenerate (no sessionId, responseFormat: json) closes session cleanly ───

test("ephemeral doGenerate with responseFormat json appends schema instructions, calls session/close, and does not persist session", async () => {
  const harness = createHarness({
    thoughtChunks: ["Formatting JSON..."],
    textChunks: ['{"summary":"All clear","score":5}'],
  });

  try {
    const model = makeAntigravityAcpModel("gemini-2.5-flash", {
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
    });

    const schema = {
      type: "object" as const,
      properties: {
        summary: { type: "string" as const },
        score: { type: "number" as const },
      },
      required: ["summary", "score"],
    };

    const result = await model.doGenerate({
      prompt: [
        { role: "system", content: "Rollup extractor." },
        { role: "user", content: [{ type: "text", text: "Summarize today." }] },
      ],
      responseFormat: {
        type: "json",
        name: "DailyRollup",
        description: "Structured summary of the day",
        schema,
      },
    });

    const textPart = result.content.find((part) => part.type === "text");
    assert.ok(textPart !== undefined);
    assert.deepEqual(JSON.parse(textPart.text), {
      summary: "All clear",
      score: 5,
    });

    const logs = harness.readLogs();
    const promptReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/prompt",
    );
    const promptText =
      (
        promptReq?.params as {
          prompt: Array<{ type: string; text?: string }>;
        }
      ).prompt[0].text ?? "";
    assert.ok(
      promptText.includes("Respond with a single valid JSON value only."),
    );
    assert.ok(promptText.includes("Output name: DailyRollup"));
    assert.ok(promptText.includes('"summary"'));

    const closeReq = logs.find(
      (entry) => entry.event === "request" && entry.method === "session/close",
    );
    assert.ok(closeReq !== undefined);
    assert.deepEqual(closeReq.params, { sessionId: "acp-sess-1" });

    assert.equal(
      existsSync(join(harness.dataDir, ACP_SESSIONS_FILENAME)),
      false,
    );
  } finally {
    harness.cleanup();
  }
});

// ─── 8. Secret env isolation probe ───

test("TELEGRAM_BOT_TOKEN and other secrets never reach the child agy acp process", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Isolated!"],
  });

  try {
    const fakeEnv: Record<string, string | undefined> = {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp/test-user",
      USER: "test-user",
      LOGNAME: "test-user",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      LC_CTYPE: "UTF-8",
      TERM: "xterm-256color",
      TMPDIR: "/tmp",
      XDG_CONFIG_HOME: "/tmp/test-user/.config",
      XDG_DATA_HOME: "/tmp/test-user/.local/share",
      HTTPS_PROXY: "http://proxy.local:8080",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/extra.pem",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      GEMINI_API_KEY: "gemini-allowed-key",
      GOOGLE_CLOUD_PROJECT: "my-gcp-project",
      // Secrets that MUST NEVER leak:
      TELEGRAM_BOT_TOKEN: "123456:SUPER_SECRET_BOT_TOKEN",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      ANTHROPIC_AUTH_TOKEN: "ant-token-secret",
      OPENAI_API_KEY: "sk-openai-secret",
      OPENROUTER_API_KEY: "sk-or-secret",
      OLLAMA_API_KEY: "ollama-secret",
      OPENCODE_API_KEY: "opencode-secret",
      CUSTOM_API_KEY: "custom-secret",
      IVA_BEARER_SECRET: "iva-bearer-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
    };

    const model = makeAntigravityAcpModel("gemini-2.5-pro", {
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      env: fakeEnv,
    });

    await model.doGenerate({
      prompt: [
        { role: "user", content: [{ type: "text", text: "Probe env" }] },
      ],
    });

    const logs = harness.readLogs();
    const boot = logs.find((entry) => entry.event === "boot");
    assert.ok(boot !== undefined);
    const childEnv = boot.env as Record<string, string>;

    for (const forbidden of [
      "TELEGRAM_BOT_TOKEN",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "OPENAI_API_KEY",
      "OPENROUTER_API_KEY",
      "OLLAMA_API_KEY",
      "OPENCODE_API_KEY",
      "CUSTOM_API_KEY",
      "IVA_BEARER_SECRET",
      "AWS_SECRET_ACCESS_KEY",
    ]) {
      assert.equal(
        childEnv[forbidden],
        undefined,
        `Secret ${forbidden} must never reach child process`,
      );
    }

    assert.equal(childEnv.HOME, "/tmp/test-user");
    assert.equal(childEnv.LC_CTYPE, "UTF-8");
    assert.equal(childEnv.XDG_CONFIG_HOME, "/tmp/test-user/.config");
    assert.equal(childEnv.HTTPS_PROXY, "http://proxy.local:8080");
    assert.equal(childEnv.GEMINI_API_KEY, "gemini-allowed-key");
    assert.equal(childEnv.GOOGLE_CLOUD_PROJECT, "my-gcp-project");

    const pathSegments = (childEnv.PATH ?? "").split(delimiter);
    assert.ok(pathSegments.includes("/tmp/test-user/.local/bin"));
    assert.ok(pathSegments.includes(dirname(process.execPath)));
  } finally {
    harness.cleanup();
  }
});

// ─── 9. AcpSessionStore caps persisted entries at 100 most recent ───

test("AcpSessionStore persists atomically and retains at most 100 most recent sessions", () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-acp-store-test-"));
  try {
    const store = new AcpSessionStore(join(dir, ACP_SESSIONS_FILENAME));
    const baseTime = Date.parse("2026-12-01T00:00:00.000Z");

    for (let i = 0; i < 105; i += 1) {
      store.set(`eve-${String(i).padStart(3, "0")}`, {
        acpSessionId: `acp-${String(i)}`,
        model: "gemini-2.5-pro",
        thoughtLevel: "medium",
        updatedAt: new Date(baseTime + i * 1_000).toISOString(),
      });
    }

    const all = store.list();
    assert.equal(Object.keys(all).length, 100);
    // Oldest 5 evicted, newest 100 retained
    assert.equal(store.get("eve-000"), undefined);
    assert.equal(store.get("eve-004"), undefined);
    assert.equal(store.get("eve-005")?.acpSessionId, "acp-5");
    assert.equal(store.get("eve-104")?.acpSessionId, "acp-104");

    assert.equal(store.delete("eve-104"), true);
    assert.equal(store.get("eve-104"), undefined);
    assert.equal(store.delete("eve-104"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractPromptParts rejects non-inline image URL references cleanly", () => {
  const prompt: LanguageModelV4Prompt = [
    {
      role: "user",
      content: [
        {
          type: "file",
          mediaType: "image/png",
          data: { type: "url", url: new URL("https://example.com/a.png") },
        },
      ],
    },
  ];
  assert.throws(
    () => extractPromptParts(prompt),
    (error: unknown) =>
      error instanceof AntigravityAcpError &&
      /inline image data only/iu.test(error.message),
  );
});

// ─── 10. Property-based tests (fast-check with printed seed) ───

test("property: extractPromptParts preserves system, trailing user text/images, and history without mutating input", () => {
  const seed = Date.now() ^ 0x5a5a5a5a;
  console.log(`[property:extractPromptParts] fast-check seed=${String(seed)}`);

  const nonEmptyToken = fc
    .string({ minLength: 1, maxLength: 24 })
    .filter((s) => s.trim().length > 0 && !s.includes("\0"));

  const imageMimeArb = fc.constantFrom(
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
  );

  const rawBytesArb = fc.uint8Array({ minLength: 1, maxLength: 32 });

  const scenarioArb = fc.record({
    systems: fc.array(nonEmptyToken, { minLength: 0, maxLength: 3 }),
    priorTurns: fc.array(
      fc.record({
        userText: nonEmptyToken,
        includePriorImage: fc.boolean(),
        assistantText: nonEmptyToken,
      }),
      { minLength: 0, maxLength: 4 },
    ),
    trailingUsers: fc.array(
      fc.record({
        text: nonEmptyToken,
        images: fc.array(
          fc.record({
            mimeType: imageMimeArb,
            bytes: rawBytesArb,
            asDataUrl: fc.boolean(),
          }),
          { minLength: 0, maxLength: 2 },
        ),
      }),
      { minLength: 1, maxLength: 3 },
    ),
  });

  fc.assert(
    fc.property(scenarioArb, (scenario) => {
      const prompt: LanguageModelV4Prompt = [];

      for (const sys of scenario.systems) {
        prompt.push({ role: "system", content: sys });
      }

      for (const turn of scenario.priorTurns) {
        const userParts: Extract<
          LanguageModelV4Prompt[number],
          { role: "user" }
        >["content"] = [{ type: "text", text: turn.userText }];
        if (turn.includePriorImage) {
          userParts.push({
            type: "file",
            mediaType: "image/png",
            data: { type: "data", data: new Uint8Array([1, 2, 3]) },
          });
        }
        prompt.push({ role: "user", content: userParts });
        prompt.push({
          role: "assistant",
          content: [{ type: "text", text: turn.assistantText }],
        });
      }

      const expectedImages: Array<{ data: string; mimeType: string }> = [];
      for (const trailing of scenario.trailingUsers) {
        const content: Extract<
          LanguageModelV4Prompt[number],
          { role: "user" }
        >["content"] = [{ type: "text", text: trailing.text }];
        for (const img of trailing.images) {
          const b64 = Buffer.from(img.bytes).toString("base64");
          expectedImages.push({ data: b64, mimeType: img.mimeType });
          content.push({
            type: "file",
            mediaType: img.mimeType,
            data: {
              type: "data",
              data: img.asDataUrl
                ? `data:${img.mimeType};base64,${b64}`
                : img.bytes,
            },
          });
        }
        prompt.push({ role: "user", content });
      }

      const snapshotBefore = JSON.stringify(prompt);
      const extracted = extractPromptParts(prompt);

      // Input prompt is never mutated
      assert.equal(JSON.stringify(prompt), snapshotBefore);

      // System prompt equals joined system messages
      assert.equal(extracted.systemPrompt, scenario.systems.join("\n\n"));

      // Trailing user texts appear in order in latestUserText
      assert.equal(
        extracted.latestUserText,
        scenario.trailingUsers.map((u) => u.text).join("\n\n"),
      );

      // Only trailing user images appear in latestUserImages, with exact mimeType and pure base64
      assert.equal(extracted.latestUserImages.length, expectedImages.length);
      for (let i = 0; i < expectedImages.length; i += 1) {
        assert.equal(
          extracted.latestUserImages[i].mimeType,
          expectedImages[i].mimeType,
        );
        assert.equal(
          extracted.latestUserImages[i].data,
          expectedImages[i].data,
        );
      }

      // History captures all prior turns (2 entries per prior turn: user + assistant)
      assert.equal(extracted.history.length, scenario.priorTurns.length * 2);
      if (scenario.priorTurns.length === 0) {
        assert.equal(extracted.compactHistoryText, "");
      } else {
        assert.ok(
          extracted.compactHistoryText.startsWith("<conversation_history>"),
        );
        assert.ok(
          extracted.compactHistoryText.endsWith("</conversation_history>"),
        );
      }
    }),
    { seed, numRuns: 100 },
  );
});

test("property: buildAcpChildEnv strictly enforces allowlist and always augments PATH", () => {
  const seed = Date.now() ^ 0x13572468;
  console.log(`[property:buildAcpChildEnv] fast-check seed=${String(seed)}`);

  const exactAllowlisted = new Set([
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "TERM",
    "TMPDIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "all_proxy",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_GENAI_USE_VERTEXAI",
  ]);

  const secretKeyArb = fc.constantFrom(
    "TELEGRAM_BOT_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "OLLAMA_API_KEY",
    "OPENCODE_API_KEY",
    "CUSTOM_API_KEY",
    "IVA_SECRET",
    "ASSISTANT_TOKEN",
    "GITHUB_TOKEN",
    "AWS_SECRET_ACCESS_KEY",
  );

  const allowKeyArb = fc.oneof(
    fc.constantFrom(...exactAllowlisted),
    fc.constantFrom(
      "LC_ALL",
      "LC_CTYPE",
      "LC_MESSAGES",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "XDG_DATA_HOME",
    ),
  );

  const safeValueArb = fc
    .string({ minLength: 1, maxLength: 30 })
    .filter((s) => s.trim().length > 0 && !s.includes(delimiter));

  const envArb = fc.record({
    secrets: fc.dictionary(secretKeyArb, safeValueArb, { maxKeys: 8 }),
    allowed: fc.dictionary(allowKeyArb, safeValueArb, { maxKeys: 10 }),
    home: fc.option(fc.constantFrom("/tmp/alice", "/tmp/bob", "/var/lib/iva"), {
      nil: undefined,
    }),
  });

  fc.assert(
    fc.property(envArb, ({ secrets, allowed, home }) => {
      const inherited: Record<string, string | undefined> = {
        ...secrets,
        ...allowed,
      };
      if (home !== undefined) inherited.HOME = home;

      const out = buildAcpChildEnv(inherited);

      // Every single emitted key MUST be allowlisted
      for (const key of Object.keys(out)) {
        const ok =
          exactAllowlisted.has(key) ||
          key.startsWith("LC_") ||
          key.startsWith("XDG_");
        assert.equal(ok, true, `Unexpected key leaked into child env: ${key}`);
      }

      // No secret key may ever appear
      for (const secretKey of Object.keys(secrets)) {
        assert.equal(out[secretKey], undefined);
      }

      // PATH always includes node bin dir, plus ${HOME}/.local/bin when HOME is set
      const pathEntries = (out.PATH ?? "").split(delimiter);
      assert.ok(pathEntries.includes(dirname(process.execPath)));
      const effectiveHome = (inherited.HOME ?? "").trim();
      if (effectiveHome.length > 0) {
        assert.ok(pathEntries.includes(join(effectiveHome, ".local", "bin")));
      }
    }),
    { seed, numRuns: 100 },
  );
});

const messageChunk = (text: string) => ({
  sessionUpdate: "agent_message_chunk",
  content: { type: "text", text },
});

async function acpReply(
  updates: FakeServerConfig["updates"],
  textChunks: string[],
) {
  const harness = createHarness({ updates, textChunks });
  try {
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      cwd: harness.dir,
      dataDir: harness.dataDir,
    });
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Check" }] }],
    });
    return (await collectStream(stream))
      .filter((part) => part.type === "text-delta")
      .map((part) => part.delta)
      .join("");
  } finally {
    harness.cleanup();
  }
}

test("ACP final segment: reminder trace 2026-12-14 22:31, turn_0", async () => {
  // Trace records the actions and joined reply, not wire chunks. Reconstruct
  // the two lines, nine line breaks and marker without the private content.
  const loads = Array<string>(12).fill("load_skill");
  const tools = [
    ...loads,
    "reminder_progress",
    "tasks",
    ...Array<string>(15).fill("reminder_progress"),
  ];
  const updates = tools.flatMap((title, index) => {
    const toolCallId = String(index);
    return [
      { sessionUpdate: "tool_call", toolCallId, title, status: "in_progress" },
      { sessionUpdate: "tool_call_update", toolCallId, status: "completed" },
    ];
  });
  const afterLoads = loads.length * 2;
  const reply = await acpReply(
    [
      ...updates.slice(0, afterLoads),
      messageChunk("Проверяю данные.\n"),
      messageChunk("Сверяю результаты."),
      ...updates.slice(afterLoads),
    ],
    ["\n".repeat(9), "<!-- iva:", "none -->\n", "Изменений нет."],
  );
  assert.equal(reply.trim(), "<!-- iva:none -->\nИзменений нет.");
  assert.deepEqual(outcomeFromFinalText(reply), {
    kind: "none",
    note: "Изменений нет.",
  });
});

test("ACP final segment: a tool update discards intervening text, not later chunks", async () => {
  const reply = await acpReply(
    [
      { sessionUpdate: "tool_call", toolCallId: "1" },
      messageChunk("Подождите."),
      { sessionUpdate: "tool_call_update", toolCallId: "1", status: "completed" },
      messageChunk("Итог: "),
      { sessionUpdate: "plan", entries: [] },
    ],
    ["всё ", "готово."],
  );
  assert.equal(reply, "Итог: всё готово.");
});

test("ACP final segment: no text after tool_call leaves an empty reply, not the draft", async () => {
  const reply = await acpReply(
    [messageChunk("Проверяю."), { sessionUpdate: "tool_call", toolCallId: "1" }],
    [],
  );
  assert.equal(reply, "");
  assert.equal(outcomeFromFinalText(reply).kind, "failed");
});

test("P2: a turn with an early draft and a background tool continues after the tool finishes", async () => {
  resetAcpRuntimeForTests();
  const dir = mkdtempSync(join(tmpdir(), "iva-acp-activity-"));
  const fakeScript = join(dir, "fake-acp-activity.mjs");
  writeFileSync(
    fakeScript,
    `#!${process.execPath}
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-act-1" } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    // Emit an early draft, then background-tool activity spaced so the turn crosses the 300ms promptTimeoutMs.
    setTimeout(() => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Черновик. " } } } }), 50);
    setTimeout(() => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "plan", entries: [{ content: "Check inbox", status: "in_progress" }] } } }), 100);
    setTimeout(() => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc1", title: "memory_search", status: "in_progress" } } }), 220);
    setTimeout(() => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call_update", toolCallId: "tc1", title: "memory_search", status: "completed" } } }), 340);
    setTimeout(() => {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Итог после продолжения" } } } });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
    }, 440);
  }
});
`,
    "utf8",
  );
  chmodSync(fakeScript, 0o755);

  try {
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      command: fakeScript,
      dataDir: dir,
      cwd: dir,
      promptTimeoutMs: 300,
    });
    const { stream } = await model.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "Run check" }] },
      ],
    });
    const parts = await collectStream(stream);
    const reasoning = parts
      .filter((p) => p.type === "reasoning-delta")
      .map((p) => p.delta)
      .join("");
    const text = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    assert.match(reasoning, /\[plan\] Check inbox/u);
    assert.match(reasoning, /\[tool\] memory_search \(in_progress\)/u);
    assert.match(reasoning, /\[tool\] memory_search \(completed\)/u);
    // Tool progress must never pollute the reply text, and the early draft is not treated as final.
    assert.equal(text, "Итог после продолжения");
  } finally {
    await shutdownAllAcpProcesses();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("genuine silence past promptTimeoutMs still times out cleanly", async () => {
  resetAcpRuntimeForTests();
  const dir = mkdtempSync(join(tmpdir(), "iva-acp-silence-"));
  const fakeScript = join(dir, "fake-acp-silent.mjs");
  writeFileSync(
    fakeScript,
    `#!${process.execPath}
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-silent-1" } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  // session/prompt intentionally never answers
});
`,
    "utf8",
  );
  chmodSync(fakeScript, 0o755);

  try {
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      command: fakeScript,
      dataDir: dir,
      cwd: dir,
      promptTimeoutMs: 250,
    });
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hang" }] }],
    });
    await assert.rejects(
      async () => {
        await collectStream(stream);
      },
      (err: unknown) =>
        err instanceof Error && /session\/prompt timed out/u.test(err.message),
    );
  } finally {
    await shutdownAllAcpProcesses();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L6 regression: a prompt timeout after the answer started is not retried and closes the hanging ACP work", async () => {
  resetAcpRuntimeForTests();
  const harness = createHarness({
    hangUntilCancel: true,
    hangingToolCall: true,
    usageUpdate: true,
    textChunks: ["Договорённости проверены: новых нет."],
  });
  const broker = new ToolBroker({ spillDir: join(harness.dir, "spill") });
  const abortController = new AbortController();
  const emitted: Array<{ readonly type: string; readonly data?: unknown }> = [];
  const emit = (event: { readonly type: string; readonly data?: unknown }) => {
    emitted.push(event);
  };
  const grant = broker.issueGrant({
    sessionId: "l6-session",
    turnId: "turn_0",
    auth: null,
    channelKind: "http",
    abortController,
    skills: new Map(),
    emit,
  });

  try {
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      dataDir: harness.dataDir,
      cwd: harness.dir,
      promptTimeoutMs: 120,
      cancelGraceMs: 30,
      exitGraceMs: 100,
    });
    const started = Date.now();

    await assert.rejects(
      runToolLoop({
        sessionId: "l6-session",
        turnId: "turn_0",
        messages: [{ role: "user", content: "check promises" }],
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
        maxSteps: 3,
        emit,
      }),
      /session\/prompt timed out/u,
    );

    const elapsed = Date.now() - started;
    const logs = harness.readLogs();
    assert.equal(
      logs.filter((entry) => entry.event === "prompt_start").length,
      1,
      "the answered prompt attempt is not repeated twice more",
    );
    assert.ok(
      elapsed < 5_000,
      `one prompt threshold closes the turn, elapsed=${String(elapsed)}ms`,
    );
    const boot = logs.find((entry) => entry.event === "boot");
    assert.ok(boot !== undefined);
    assert.equal(
      await waitForPidDeath(Number(boot.pid)),
      true,
      "the ACP process group is closed",
    );
    const draft = emitted
      .filter((event) => event.type === "message.appended")
      .map((event) => {
        const data = event.data as { readonly delta?: unknown; readonly messageDelta?: unknown } | undefined;
        return typeof data?.delta === "string"
          ? data.delta
          : typeof data?.messageDelta === "string"
            ? data.messageDelta
            : "";
      })
      .join("");
    assert.equal(draft, "Договорённости проверены: новых нет.");
  } finally {
    broker.revokeGrant(grant.token);
    await shutdownAllAcpProcesses();
    harness.cleanup();
  }
});

test("resolveAcpThoughtLevel skips Orchestrator models without thought_level and clamps Carbon xhigh to high", () => {
  const orchestratorRes = {
    configOptions: [
      {
        id: "model",
        currentValue: "gemini-pro-orchestrator-neon",
        options: [{ value: "gemini-pro-orchestrator-neon" }],
      },
    ],
  };
  assert.equal(resolveAcpThoughtLevel("medium", orchestratorRes), undefined);
  assert.equal(resolveAcpThoughtLevel("high", orchestratorRes), undefined);

  const carbonRes = {
    configOptions: [
      { id: "model", options: [{ value: "gemini-4-carbon" }] },
      {
        id: "thought_level",
        currentValue: "high",
        options: [{ value: "low" }, { value: "medium" }, { value: "high" }],
      },
    ],
  };
  assert.equal(resolveAcpThoughtLevel("xhigh", carbonRes), "high");
  assert.equal(resolveAcpThoughtLevel("medium", carbonRes), "medium");
  assert.equal(resolveAcpThoughtLevel(undefined, carbonRes), undefined);

  assert.equal(
    resolveAcpThoughtLevel("high", {
      configOptions: [{ id: "model", currentValue: "gemini-4-neon" }],
    }),
    "high",
  );
});

test("Orchestrator model without thought_level and Carbon xhigh clamp succeed without -32602 failure", async () => {
  resetAcpRuntimeForTests();
  const dir = mkdtempSync(join(tmpdir(), "iva-acp-thought-"));
  const fakeScript = join(dir, "fake-acp-thought.mjs");
  const seenConfigsPath = join(dir, "seen.json");
  writeFileSync(
    fakeScript,
    `#!${process.execPath}
import fs from "node:fs";
import readline from "node:readline";
const seen = [];
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let activeModel = "gemini-4-neon";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-thought-1" } });
  } else if (msg.method === "session/set_config_option") {
    fs.appendFileSync(${JSON.stringify(seenConfigsPath)}, JSON.stringify([msg.params.configId, msg.params.value]) + "\\n");
    if (msg.params.configId === "model") {
      activeModel = msg.params.value;
      if (activeModel === "gemini-pro-orchestrator-neon") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { configOptions: [{ id: "model", options: [{ value: activeModel }] }] },
        });
      } else {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            configOptions: [
              { id: "model", options: [{ value: activeModel }] },
              { id: "thought_level", options: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
            ],
          },
        });
      }
      return;
    }
    if (msg.params.configId === "thought_level") {
      if (activeModel === "gemini-pro-orchestrator-neon" || msg.params.value === "xhigh") {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: 'Thinking level "' + msg.params.value + '" is not offered for model "' + activeModel + '"' },
        });
        return;
      }
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
    }
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + activeModel } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    "utf8",
  );
  chmodSync(fakeScript, 0o755);

  try {
    const orch = makeAntigravityAcpModel("gemini-pro-orchestrator-neon", {
      command: fakeScript,
      dataDir: dir,
      cwd: dir,
      thinkingEffort: "medium",
    });
    const orchRes = await orch.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    });
    const orchParts = await collectStream(orchRes.stream);
    const orchText = orchParts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    assert.equal(orchText, "ok:gemini-pro-orchestrator-neon");

    const carbon = makeAntigravityAcpModel("gemini-4-carbon", {
      command: fakeScript,
      dataDir: dir,
      cwd: dir,
      thinkingEffort: "xhigh",
    });
    const carbonRes = await carbon.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    });
    const carbonParts = await collectStream(carbonRes.stream);
    const carbonText = carbonParts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("");
    assert.equal(carbonText, "ok:gemini-4-carbon");

    const seen = readFileSync(seenConfigsPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as [string, string]);
    assert.deepEqual(seen, [
      ["model", "gemini-pro-orchestrator-neon"],
      ["model", "gemini-4-carbon"],
      ["thought_level", "high"],
    ]);
  } finally {
    await shutdownAllAcpProcesses();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AcpCompactionRotation PendingSummaryDurableUntilDelivered: intervening turn before restart preserves pendingCheckpointSummary on disk", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Initial reply"],
  });

  try {
    const storePath = join(harness.dataDir, ACP_SESSIONS_FILENAME);
    const store = new AcpSessionStore(storePath);
    const eveSessionId = "eve-intervening-restart-keeps-pending";
    const makeModel = () =>
      makeAntigravityAcpModel("gemini-4-neon", {
        sessionId: eveSessionId,
        cwd: harness.dir,
        dataDir: harness.dataDir,
        command: process.execPath,
        baseArgs: [harness.serverPath, harness.configPath],
      });

    const first = await makeModel().doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    await collectStream(first.stream);
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-1");

    // Background compaction persists pendingCheckpointSummary to disk
    harness.updateConfig({
      textChunks: ["Checkpoint summary: survive intervening turn and restart."],
    });
    const conversation: ModelMessage[] = [
      { role: "user", content: `OLD_Q ${"x".repeat(30_000)}` },
      { role: "assistant", content: `OLD_A ${"y".repeat(30_000)}` },
      { role: "user", content: `Remember amber-912. ${"tail ".repeat(500)}` },
      { role: "assistant", content: "Amber-912 saved." },
      { role: "user", content: "Next question?" },
    ];
    const compacted = await compactMessages(conversation, makeModel(), {
      threshold: 10_000,
      recentWindowTokens: 8_000,
      summaryMaxOutputTokens: 100,
    });
    assert.ok(compacted !== null);
    assert.equal(
      store.get(eveSessionId)?.pendingCheckpointSummary,
      "Checkpoint summary: survive intervening turn and restart.",
    );

    // Intervening old-history turn runs before Eve applies the checkpoint
    harness.updateConfig({ textChunks: ["Intervening reply"] });
    const intervening = await makeModel().doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...compactionResultPrompt([
          ...conversation,
          { role: "user", content: "Quick follow-up before checkpoint lands" },
        ]),
      ],
    });
    await collectStream(intervening.stream);
    assert.equal(
      store.get(eveSessionId)?.pendingCheckpointSummary,
      "Checkpoint summary: survive intervening turn and restart.",
      "intervening non-rotating turn must NOT erase pendingCheckpointSummary from disk",
    );

    // Simulate full process restart: wipes in-memory pendingCompactionCheckpoints
    resetAcpRuntimeForTests();
    const storeAfterRestart = new AcpSessionStore(storePath);
    assert.equal(
      storeAfterRestart.get(eveSessionId)?.pendingCheckpointSummary,
      "Checkpoint summary: survive intervening turn and restart.",
    );

    // Post-restart turn with Eve-applied checkpoint MUST rotate via session/new
    harness.updateConfig({ textChunks: ["Post-restart rotated reply"] });
    const postRestart = await makeModel().doStream({
      prompt: [
        { role: "system", content: "Iva core instructions" },
        ...compactionResultPrompt([
          ...compacted,
          { role: "user", content: "Continue after restart" },
        ]),
      ],
    });
    await collectStream(postRestart.stream);
    assert.equal(
      storeAfterRestart.get(eveSessionId)?.acpSessionId,
      "acp-sess-3",
      "post-restart turn must rotate to a fresh session/new",
    );
    assert.equal(
      storeAfterRestart.get(eveSessionId)?.pendingCheckpointSummary,
      undefined,
      "pendingCheckpointSummary is cleared only after session/new + prompt delivery",
    );
  } finally {
    harness.cleanup();
  }
});

test("cumulative final ACP usage alone does not trigger durable session rotation", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Small reply"],
    usage: { inputTokens: 400_000, outputTokens: 20 },
  });

  try {
    const storePath = join(harness.dataDir, ACP_SESSIONS_FILENAME);
    const store = new AcpSessionStore(storePath);
    const eveSessionId = "eve-cumulative-usage-is-not-context";
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      sessionId: eveSessionId,
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      compactionThresholdTokens: 250_000,
    });

    for (const text of ["First", "Second"]) {
      const stream = await model.doStream({
        prompt: [
          { role: "system", content: "System" },
          { role: "user", content: [{ type: "text", text }] },
        ],
      });
      await collectStream(stream.stream);
    }

    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-1");
    assert.ok((store.get(eveSessionId)?.lastPeakInputTokens ?? 0) < 250_000);
  } finally {
    harness.cleanup();
  }
});

test("T3128: threshold rotation does not install an invisible rejected checkpoint summary", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["First reply"],
    usage: { inputTokens: 400_000, outputTokens: 20 },
    usageUpdate: { inputTokens: 350_000, outputTokens: 20 },
  });

  try {
    const storePath = join(harness.dataDir, ACP_SESSIONS_FILENAME);
    const store = new AcpSessionStore(storePath);
    const eveSessionId = "eve-threshold-rejected-summary-stays-out";
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      sessionId: eveSessionId,
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      compactionThresholdTokens: 250_000,
    });

    const first = await model.doStream({
      prompt: [
        { role: "system", content: "System" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    await collectStream(first.stream);
    const current = store.get(eveSessionId);
    assert.ok(current);
    store.set(eveSessionId, {
      ...current,
      pendingCheckpointSummary: "Rejected checkpoint summary must stay out",
    });

    harness.updateConfig({
      textChunks: ["Rotated clean reply"],
      usage: { inputTokens: 5_000, outputTokens: 20 },
      usageUpdate: { inputTokens: 5_000, outputTokens: 20 },
    });
    const second = await model.doStream({
      prompt: [
        { role: "system", content: "System" },
        { role: "user", content: [{ type: "text", text: "Continue" }] },
      ],
    });
    await collectStream(second.stream);

    const news = harness
      .readLogs()
      .filter(
        (entry) => entry.event === "request" && entry.method === "session/new",
      );
    assert.equal(
      news.length,
      2,
      "high per-request peak still rotates the durable session",
    );
    const append = (
      news.at(-1)?.params as {
        _meta?: { antigravity?: { systemPrompt?: { append?: string } } };
      }
    )._meta?.antigravity?.systemPrompt?.append;
    assert.equal(append, "System");
    assert.equal(
      store.get(eveSessionId)?.pendingCheckpointSummary,
      "Rejected checkpoint summary must stay out",
      "an unconsumed pending summary survives threshold-only rotation",
    );
  } finally {
    harness.cleanup();
  }
});

test("AcpCompactionRotation PendingSummaryDurableUntilDelivered: threshold rotation does not wipe a concurrently persisted pendingCheckpointSummary", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Turn 1 reply"],
    usage: { inputTokens: 300_000, outputTokens: 20 },
    usageUpdate: { inputTokens: 300_000, outputTokens: 20 },
  });

  try {
    const storePath = join(harness.dataDir, ACP_SESSIONS_FILENAME);
    const store = new AcpSessionStore(storePath);
    const eveSessionId = "eve-threshold-race-preserves-bg-summary";
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      sessionId: eveSessionId,
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      compactionThresholdTokens: 250_000,
    });

    // Turn 1 crosses threshold (300k >= 250k) -> lastPeakInputTokens persisted
    const t1 = await model.doStream({
      prompt: [
        { role: "system", content: "System" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
    });
    await collectStream(t1.stream);
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-1");
    assert.ok((store.get(eveSessionId)?.lastPeakInputTokens ?? 0) >= 250_000);

    // Hold Turn 2 (threshold-triggered rotation with no pendingSummary at start)
    // while a concurrent background compaction writes pendingCheckpointSummary mid-prompt!
    harness.updateConfig({
      promptDelayMs: 400,
      textChunks: ["Rotated reply"],
      usage: { inputTokens: 5_000, outputTokens: 20 },
      usageUpdate: { inputTokens: 5_000, outputTokens: 20 },
    });
    const turn2Promise = (async () => {
      const s = await model.doStream({
        prompt: [
          { role: "system", content: "System" },
          { role: "user", content: [{ type: "text", text: "Turn 2 over threshold" }] },
        ],
      });
      return collectStream(s.stream);
    })();

    // Wait deterministically until Turn 2 has already sent session/new (without any summary)
    // and is in-flight on session/prompt, then simulate concurrent bg compaction writing to disk.
    const deadline = Date.now() + 5_000;
    while (
      harness
        .readLogs()
        .filter((e) => e.event === "request" && e.method === "session/prompt")
        .length < 2 &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const currentBeforeBg = store.get(eveSessionId);
    assert.ok(currentBeforeBg);
    store.set(eveSessionId, {
      ...currentBeforeBg,
      pendingCheckpointSummary: "Fresh concurrent bg summary",
    });

    await turn2Promise;
    assert.equal(
      store.get(eveSessionId)?.pendingCheckpointSummary,
      "Fresh concurrent bg summary",
      "threshold rotation that did not consume the concurrent summary must preserve it on disk",
    );
  } finally {
    harness.cleanup();
  }
});

test("AcpCompactionRotation RotationAfterCompactionOrThreshold: lazy compactionEpoch callback forces session/new rotation", async () => {
  const harness = createHarness({
    thoughtChunks: [],
    textChunks: ["Reply"],
  });

  try {
    const store = new AcpSessionStore(
      join(harness.dataDir, ACP_SESSIONS_FILENAME),
    );
    const eveSessionId = "eve-lazy-epoch-rotation";
    let currentEpoch = 0;
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      sessionId: eveSessionId,
      cwd: harness.dir,
      dataDir: harness.dataDir,
      command: process.execPath,
      baseArgs: [harness.serverPath, harness.configPath],
      compactionEpoch: () => currentEpoch,
    });

    const t1 = await model.doStream({
      prompt: [
        { role: "system", content: "System" },
        { role: "user", content: [{ type: "text", text: "Turn 1" }] },
      ],
    });
    await collectStream(t1.stream);
    assert.equal(store.get(eveSessionId)?.acpSessionId, "acp-sess-1");
    assert.equal(store.get(eveSessionId)?.compactionEpoch, 0);

    // Pre-step fallback compaction bumps epoch without calling ACP directly
    currentEpoch = 1;
    const t2 = await model.doStream({
      prompt: [
        { role: "system", content: "System" },
        { role: "user", content: [{ type: "text", text: "Turn 2 after fallback compaction" }] },
      ],
    });
    await collectStream(t2.stream);
    assert.equal(
      store.get(eveSessionId)?.acpSessionId,
      "acp-sess-2",
      "lazy compactionEpoch increment must rotate ACP session via session/new",
    );
    assert.equal(store.get(eveSessionId)?.compactionEpoch, 1);
  } finally {
    harness.cleanup();
  }
});
