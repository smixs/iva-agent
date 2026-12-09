/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// P1/P2 (T2492): повтор вызова модели после повторяемой ошибки не исполняет второй раз
// инструмент, который уже ушёл в execute внутри streamText (прямой AI SDK и путь agy ACP:
// broker.executeTool по /iva/v1/broker/tools/call и встроенный session/update tool_call);
// до первого исполнения инструмента обычный retry сохраняется.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { LanguageModel } from "ai";
import { ToolBroker } from "eve/core/tool-broker";
import {
  buildModelFailurePayload,
  runToolLoop,
  type RunToolLoopResult,
} from "eve/core/tool-loop";
import {
  AntigravityAcpError,
  makeAntigravityAcpModel,
  resetAcpRuntimeForTests,
  shutdownAllAcpProcesses,
} from "../agent/lib/antigravity-acp.ts";

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function finish(unified: "stop" | "tool-calls") {
  return {
    type: "finish" as const,
    finishReason: { unified, raw: unified },
    usage,
  };
}

function instantRetryBackoff(t: test.TestContext): void {
  const origSetTimeout = globalThis.setTimeout;
  t.mock.method(
    globalThis,
    "setTimeout",
    (...args: Parameters<typeof setTimeout>) => {
      const [cb, delay, ...rest] = args;
      if (
        typeof cb === "function" &&
        cb.name === "done" &&
        (delay === 5_000 || delay === 10_000)
      ) {
        return origSetTimeout(cb, 0, ...rest);
      }
      return origSetTimeout(cb, delay, ...rest);
    },
  );
}

function registerSideEffectTool(
  broker: ToolBroker,
  count: () => void,
): void {
  broker.registerTool("side_effect", {
    __eveKind: "tool",
    description: "test side effect",
    inputSchema: { type: "object", properties: {} },
    execute: () => {
      count();
      return { ok: true };
    },
  });
}

async function runLoop(input: {
  readonly broker: ToolBroker;
  readonly grant: ReturnType<ToolBroker["issueGrant"]>;
  readonly model: LanguageModel;
  readonly brokerUrl?: string;
}): Promise<RunToolLoopResult> {
  return runToolLoop({
    sessionId: "s-tool-retry",
    turnId: "turn_0",
    messages: [{ role: "user", content: "do it" }],
    systemPrompt: "Iva",
    broker: input.broker,
    grant: input.grant,
    brokerUrl: input.brokerUrl ?? "http://127.0.0.1:0",
    compaction: { compactionEpoch: 0 },
    resolveStepModel: () =>
      Promise.resolve({
        model: input.model,
        contextWindowTokens: 200_000,
        compactionThresholdTokens: 160_000,
      }),
    maxSteps: 3,
    emit: () => undefined,
  });
}

function makeBroker() {
  const broker = new ToolBroker({ spillDir: "/tmp/iva-test-spill" });
  const grant = broker.issueGrant({
    sessionId: "s-tool-retry",
    turnId: "turn_0",
    auth: null,
    channelKind: "http",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => undefined,
  });
  return { broker, grant };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(
      typeof chunk === "string"
        ? Buffer.from(chunk)
        : Buffer.from(chunk as Uint8Array),
    );
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

async function startBrokerHttpServer(
  broker: ToolBroker,
): Promise<{ readonly server: Server; readonly url: string }> {
  const server = createServer((req, res) => {
    void (async () => {
      if (req.method !== "POST" || req.url !== "/iva/v1/broker/tools/call") {
        res.writeHead(404).end("not found");
        return;
      }
      const auth = req.headers.authorization ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const grant = broker.verifyGrant(token);
      if (!grant) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      const body = await readJsonBody(req);
      const name = typeof body.name === "string" ? body.name : "";
      if (!name) {
        res.writeHead(400).end("name required");
        return;
      }
      const callId = typeof body.callId === "string" ? body.callId : undefined;
      const result = await broker.executeTool(
        grant,
        name,
        body.arguments ?? {},
        callId,
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${String(addr.port)}` };
}

function writeFakeAgyScript(dir: string, body: string): string {
  const scriptPath = join(dir, "fake-agy.mjs");
  writeFileSync(scriptPath, body, "utf8");
  return scriptPath;
}

test("P1: a retryable stream error after an executed tool does not execute that tool again", async (t) => {
  instantRetryBackoff(t);
  let modelAttempts = 0;
  let executions = 0;
  const model = {
    specificationVersion: "v3",
    provider: "test",
    modelId: "tool-then-stream-error",
    supportedUrls: {},
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream() {
      modelAttempts += 1;
      const callId = `call-${modelAttempts}`;
      return Promise.resolve({
        stream: new ReadableStream({
          start(c) {
            c.enqueue({
              type: "tool-call",
              toolCallId: callId,
              toolName: "side_effect",
              input: "{}",
            });
            c.enqueue(finish("tool-calls"));
            c.enqueue({ type: "error", error: new Error("socket hang up") });
            c.close();
          },
        }),
      });
    },
  } as unknown as LanguageModel;

  const { broker, grant } = makeBroker();
  registerSideEffectTool(broker, () => {
    executions += 1;
  });
  let failure: unknown;
  try {
    try {
      await runLoop({ broker, grant, model });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof Error, "the step must fail visibly");
    assert.match(failure.message, /socket hang up/u);
    assert.equal(executions, 1, "the side-effect tool runs exactly once");
    assert.equal(modelAttempts, 1, "the model call must not be retried after a tool executed");
    assert.equal(buildModelFailurePayload(failure).details.toolExecuted, true);
  } finally {
    broker.revokeGrant(grant.token);
  }
});

test("P2: a retryable error before any tool execution still retries the model call", async (t) => {
  instantRetryBackoff(t);
  let modelAttempts = 0;
  let executions = 0;
  const model = {
    specificationVersion: "v3",
    provider: "test",
    modelId: "error-before-tool",
    supportedUrls: {},
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream() {
      modelAttempts += 1;
      const first = modelAttempts === 1;
      return Promise.resolve({
        stream: new ReadableStream({
          start(c) {
            if (first) {
              c.enqueue({
                type: "error",
                error: Object.assign(new Error("temporary 503"), { statusCode: 503 }),
              });
            } else {
              c.enqueue({ type: "text-start", id: "t1" });
              c.enqueue({ type: "text-delta", id: "t1", delta: "recovered" });
              c.enqueue({ type: "text-end", id: "t1" });
              c.enqueue(finish("stop"));
            }
            c.close();
          },
        }),
      });
    },
  } as unknown as LanguageModel;

  const { broker, grant } = makeBroker();
  registerSideEffectTool(broker, () => {
    executions += 1;
  });
  try {
    const res = await runLoop({ broker, grant, model });
    assert.equal(res.finalText, "recovered");
    assert.equal(modelAttempts, 2);
    assert.equal(executions, 0);
  } finally {
    broker.revokeGrant(grant.token);
  }
});

test("P1 (agy ACP broker): a prompt timeout after /iva/v1/broker/tools/call does not retry or re-execute the tool", async (t) => {
  instantRetryBackoff(t);
  resetAcpRuntimeForTests();
  const dir = mkdtempSync(join(tmpdir(), "iva-t2492-acp-broker-"));
  const attemptsFile = join(dir, "attempts.log");
  const { broker, grant } = makeBroker();
  let sideEffects = 0;
  registerSideEffectTool(broker, () => {
    sideEffects += 1;
  });
  const http = await startBrokerHttpServer(broker);
  const scriptPath = writeFakeAgyScript(
    dir,
    `
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const [attemptsFile, brokerUrl, token] = process.argv.slice(2);
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-broker-1" } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    appendFileSync(attemptsFile, "prompt\\n");
    await fetch(brokerUrl + "/iva/v1/broker/tools/call", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + token,
      },
      body: JSON.stringify({ name: "side_effect", arguments: {} }),
    });
    // Intentionally hang before emitting any assistant text until promptTimeoutMs fires.
  }
});
`,
  );

  try {
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      command: process.execPath,
      baseArgs: [scriptPath, attemptsFile, http.url, grant.token],
      dataDir: dir,
      cwd: dir,
      promptTimeoutMs: 150,
      cancelGraceMs: 30,
      exitGraceMs: 100,
    });
    let failure: unknown;
    try {
      await runLoop({ broker, grant, model, brokerUrl: http.url });
    } catch (error) {
      failure = error;
    }
    const promptAttempts = readFileSync(attemptsFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean).length;
    assert.ok(failure instanceof Error, "ACP timeout after tool must fail visibly");
    assert.match(failure.message, /session\/prompt timed out/u);
    assert.equal(sideEffects, 1, "broker side-effect tool runs exactly once");
    assert.equal(promptAttempts, 1, "session/prompt must not retry after broker tool execution");
    const payload = buildModelFailurePayload(failure);
    assert.equal(payload.details.toolExecuted, true);
    assert.equal(payload.details.attempts, 1);
  } finally {
    broker.revokeGrant(grant.token);
    await shutdownAllAcpProcesses();
    await new Promise<void>((resolve) => http.server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1 (agy ACP native tool_call): an unexpected agy exit after session/update tool_call does not retry", async (t) => {
  instantRetryBackoff(t);
  resetAcpRuntimeForTests();
  const dir = mkdtempSync(join(tmpdir(), "iva-t2492-acp-native-"));
  const attemptsFile = join(dir, "attempts.log");
  const { broker, grant } = makeBroker();
  const scriptPath = writeFakeAgyScript(
    dir,
    `
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const [attemptsFile] = process.argv.slice(2);
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-native-1" } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    appendFileSync(attemptsFile, "prompt\\n");
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-native-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-bash-1",
          title: "bash",
          status: "in_progress",
        },
      },
    });
    setTimeout(() => process.exit(1), 20);
  }
});
`,
  );

  try {
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      command: process.execPath,
      baseArgs: [scriptPath, attemptsFile],
      dataDir: dir,
      cwd: dir,
      promptTimeoutMs: 500,
      cancelGraceMs: 30,
      exitGraceMs: 100,
    });
    let failure: unknown;
    try {
      await runLoop({ broker, grant, model });
    } catch (error) {
      failure = error;
    }
    const promptAttempts = readFileSync(attemptsFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean).length;
    assert.ok(failure instanceof AntigravityAcpError, "failure must preserve AntigravityAcpError");
    assert.match(failure.message, /exited unexpectedly/u);
    assert.equal(failure.isRetryable, false);
    assert.equal(failure.toolExecuted, true);
    assert.equal(promptAttempts, 1, "session/prompt must not retry after native tool_call");
    const payload = buildModelFailurePayload(failure);
    assert.equal(payload.details.toolExecuted, true);
    assert.equal(payload.details.attempts, 1);
  } finally {
    broker.revokeGrant(grant.token);
    await shutdownAllAcpProcesses();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P2 (agy ACP): an unexpected agy exit before any tool execution still retries and recovers", async (t) => {
  instantRetryBackoff(t);
  resetAcpRuntimeForTests();
  const dir = mkdtempSync(join(tmpdir(), "iva-t2492-acp-p2-"));
  const attemptsFile = join(dir, "attempts.log");
  const { broker, grant } = makeBroker();
  const scriptPath = writeFakeAgyScript(
    dir,
    `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import readline from "node:readline";
const [attemptsFile] = process.argv.slice(2);
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-p2-1" } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const prior = existsSync(attemptsFile)
      ? readFileSync(attemptsFile, "utf8").trim().split("\\n").filter(Boolean).length
      : 0;
    appendFileSync(attemptsFile, "prompt\\n");
    if (prior === 0) {
      setTimeout(() => process.exit(1), 10);
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-p2-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "recovered on acp retry" },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
  );

  try {
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      command: process.execPath,
      baseArgs: [scriptPath, attemptsFile],
      dataDir: dir,
      cwd: dir,
      promptTimeoutMs: 500,
      cancelGraceMs: 30,
      exitGraceMs: 100,
    });
    const res = await runLoop({ broker, grant, model });
    const promptAttempts = readFileSync(attemptsFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean).length;
    assert.equal(res.finalText, "recovered on acp retry");
    assert.equal(promptAttempts, 2);
  } finally {
    broker.revokeGrant(grant.token);
    await shutdownAllAcpProcesses();
    rmSync(dir, { recursive: true, force: true });
  }
});
