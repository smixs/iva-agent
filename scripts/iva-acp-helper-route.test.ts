/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// T2279: the Gemini chat model on the antigravity path hands long work to `helper`.
// The whole route runs without a live model: makeAntigravityModel (agent/provider.ts) →
// fake `agy acp` → the real iva-tools bridge it spawns from `mcpServers` → data/helpers.json.
// The fake plays a model that obeys the delegation rule from 15-skills.md: with `helper`
// listed and a long request it calls `helper start` as its first tool call, then answers.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import {
  acpTurnAuthOf,
  ACP_TURN_AUTH_ENV,
} from "../agent/lib/acp-turn-auth.ts";
import {
  resetAcpRuntimeForTests,
  shutdownAllAcpProcesses,
} from "../agent/lib/antigravity-acp.ts";
import {
  makeAntigravityModel,
  resolveAntigravityMcpServers,
} from "../agent/provider.ts";

const DELEGATION_RULE = readFileSync(
  new URL("../agent/instructions/15-skills.md", import.meta.url),
  "utf8",
);

const FAKE_AGY = String.raw`
import { appendFileSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
const log = (event) => appendFileSync(config.logPath, JSON.stringify(event) + "\n");
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const sessions = new Map();

function startMcp(spec) {
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" };
  for (const entry of spec.env) env[entry.name] = entry.value;
  const child = spawn(spec.command, spec.args, { env, stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const call = async (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    return JSON.parse((await lines.next()).value).result;
  };
  return { call, close: () => child.stdin.end() };
}

async function prompt(id, params) {
  const session = sessions.get(params.sessionId);
  const text = params.prompt.map((block) => block.text ?? "").join("\n");
  const spec = session.mcpServers.find((server) => server.name === "iva-tools");
  const mcp = startMcp(spec);
  try {
    await mcp.call("initialize", { protocolVersion: "2025-11-25" });
    const tools = (await mcp.call("tools/list", {})).tools.map((tool) => tool.name);
    log({ event: "tools", tools });
    const rule = session.system.includes("Delegate long work from the owner");
    const long = /research|исследуй|сравни|проверь по/iu.test(text);
    let reply = "Коротко: всё в порядке.";
    if (rule && long && tools.includes("helper")) {
      const result = await mcp.call("tools/call", {
        name: "helper",
        arguments: { action: "start", task: text.slice(0, 300), may: "" },
      });
      log({ event: "tool_call", name: "helper", result });
      reply = "Взяла, вернусь к ~12:40.";
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } },
      },
    });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  } finally {
    mcp.close();
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const params = msg.params ?? {};
  if (msg.method === "session/new" || msg.method === "session/resume") {
    const sessionId = params.sessionId ?? "acp-" + String(sessions.size + 1);
    sessions.set(sessionId, {
      mcpServers: params.mcpServers ?? [],
      system: params._meta?.antigravity?.systemPrompt?.append ?? "",
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId, configOptions: [] } });
    return;
  }
  if (msg.method === "session/prompt") {
    void prompt(msg.id, params);
    return;
  }
  const result = msg.method === "initialize" ? { protocolVersion: 1, agentCapabilities: {} } : {};
  send({ jsonrpc: "2.0", id: msg.id, result });
});
`;

type Harness = {
  readonly root: string;
  readonly dataDir: string;
  readonly logPath: string;
  readonly env: NodeJS.ProcessEnv;
};

function makeHarness(t: {
  after: (fn: () => void | Promise<void>) => void;
}): Harness {
  const root = mkdtempSync(join(tmpdir(), "iva-acp-helper-route-"));
  const dataDir = join(root, "data");
  const vaultDir = join(root, "vault");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(vaultDir, { recursive: true });
  const logPath = join(root, "agy.log");
  const configPath = join(root, "agy.json");
  const serverPath = join(root, "fake-agy.mjs");
  const agyPath = join(root, "agy");
  writeFileSync(serverPath, FAKE_AGY, "utf8");
  writeFileSync(configPath, JSON.stringify({ logPath }), "utf8");
  writeFileSync(
    agyPath,
    `#!/bin/sh\nexec "${process.execPath}" "${serverPath}" "${configPath}"\n`,
    "utf8",
  );
  chmodSync(agyPath, 0o755);
  // resolveAntigravityMcpServers reads the data dir from the process (dataDir()).
  const previousData = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = dataDir;
  t.after(async () => {
    await shutdownAllAcpProcesses();
    resetAcpRuntimeForTests();
    if (previousData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = previousData;
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    dataDir,
    logPath,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      ANTIGRAVITY_COMMAND: agyPath,
      ASSISTANT_VAULT_DIR: vaultDir,
    },
  };
}

function ownerAuth(chatId: string, sessionId: string) {
  const owner = {
    authenticator: "telegram-webhook",
    principalType: "user",
    attributes: { chat_id: chatId, chat_type: "private", user_id: chatId },
  };
  return acpTurnAuthOf(
    { initiator: owner, current: owner },
    { sessionId, turnId: "turn_1" },
  );
}

async function runTurn(
  harness: Harness,
  chatId: string,
  text: string,
): Promise<{ reply: string; ms: number }> {
  const sessionId = `wrun_${chatId}`;
  const model = makeAntigravityModel("gemini-4-neon", {
    sessionId,
    env: harness.env,
    turnAuth: ownerAuth(chatId, sessionId),
  });
  const started = Date.now();
  const { stream } = await model.doStream({
    prompt: [
      { role: "system", content: DELEGATION_RULE },
      { role: "user", content: [{ type: "text", text }] },
    ],
  });
  let reply = "";
  for await (const part of stream as AsyncIterable<LanguageModelV4StreamPart>)
    if (part.type === "text-delta") reply += part.delta;
  return { reply, ms: Date.now() - started };
}

function agyLog(harness: Harness): Array<Record<string, unknown>> {
  if (!existsSync(harness.logPath)) return [];
  return readFileSync(harness.logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function helperRows(harness: Harness) {
  const file = join(harness.dataDir, "helpers.json");
  if (!existsSync(file)) return [];
  return (
    JSON.parse(readFileSync(file, "utf8")) as {
      rows: Array<{ task: string; chat: { id: string }; status: string }>;
    }
  ).rows;
}

test("the provider hands the chat of the turn to the iva-tools bridge env", async (t) => {
  const harness = makeHarness(t);
  const specs = await resolveAntigravityMcpServers(
    harness.env,
    ownerAuth("777001", "wrun_777001"),
  );
  const bridge = specs.find((spec) => spec.name === "iva-tools");
  assert.ok(bridge);
  const entry = bridge.env.find((item) => item.name === ACP_TURN_AUTH_ENV);
  assert.ok(entry, "IVA_TURN_AUTH reaches the bridge");
  const decoded = JSON.parse(entry.value) as {
    sessionId: string;
    current: { attributes: Record<string, string> };
  };
  assert.equal(decoded.sessionId, "wrun_777001");
  assert.deepEqual(decoded.current.attributes, {
    chat_id: "777001",
    chat_type: "private",
  });
  const bare = await resolveAntigravityMcpServers(harness.env);
  assert.equal(
    bare
      .find((spec) => spec.name === "iva-tools")
      ?.env.some((item) => item.name === ACP_TURN_AUTH_ENV),
    false,
  );
});

test("Gemini + a long request: helper start is the first tool call and the reply is short", async (t) => {
  const harness = makeHarness(t);
  const { reply, ms } = await runTurn(
    harness,
    "777001",
    "Сравни тарифы трёх CRM по их сайтам и отзывам, research нужен по нескольким источникам",
  );
  assert.equal(reply, "Взяла, вернусь к ~12:40.");
  assert.ok(ms < 20_000, `first answer took ${ms} ms`);
  const events = agyLog(harness);
  const tools = events.find((event) => event.event === "tools");
  assert.ok((tools?.tools as string[]).includes("helper"));
  const calls = events.filter((event) => event.event === "tool_call");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "helper");
  const rows = helperRows(harness);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].chat.id, "777001");
  assert.equal(rows[0].status, "pending");
});

test("a short chat message calls no helper", async (t) => {
  const harness = makeHarness(t);
  const { reply } = await runTurn(harness, "777001", "Привет, как дела?");
  assert.equal(reply, "Коротко: всё в порядке.");
  assert.equal(
    agyLog(harness).filter((event) => event.event === "tool_call").length,
    0,
  );
  assert.deepEqual(helperRows(harness), []);
});
