/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns test registrations. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ACP_TURN_AUTH_ENV,
  acpTurnAuthOf,
  encodeAcpTurnAuth,
} from "#lib/acp-turn-auth.ts";
import { MCP_SCHEMA_URL, PLUGIN_SCHEMA_URL } from "#lib/plugin-reader.ts";
import {
  buildAcpMcpServerSpecs,
  createIvaToolsDispatcher,
  handleMcpLine,
  IVA_TOOLS_SERVER_NAME,
  IVA_TOOLS_SERVER_VERSION,
  loadIvaDotEnv,
  type IvaToolsDispatcher,
  type JsonRpcResponse,
} from "./iva-acp-tools-mcp.ts";

const MCP_SCRIPT = fileURLToPath(
  new URL("./iva-acp-tools-mcp.ts", import.meta.url),
);

function makeTempWorkspace(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeValidPlugin(
  dataDir: string,
  name: string,
  mcpServers: Record<string, unknown>,
  pluginEnvText?: string,
): string {
  const root = join(dataDir, "custom", "plugins", name);
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(
    join(root, "plugin.json"),
    JSON.stringify({
      $schema: PLUGIN_SCHEMA_URL,
      name,
      version: "1.0.0",
      description: `Test plugin ${name}`,
    }),
    "utf8",
  );
  writeFileSync(
    join(root, "mcp.json"),
    JSON.stringify({
      $schema: MCP_SCHEMA_URL,
      mcpServers,
    }),
    "utf8",
  );
  writeFileSync(join(root, "bin", "server.mjs"), "// dummy server\n", "utf8");
  if (pluginEnvText !== undefined) {
    writeFileSync(
      join(dataDir, "custom", "plugins", `${name}.env`),
      pluginEnvText,
      "utf8",
    );
  }
  return root;
}

test("stdio server replays full agy acp handshake and runs memory_search, write_card round-trip, and remind", async (t) => {
  const root = makeTempWorkspace("iva-acp-mcp-stdio-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const vaultDir = join(root, "vault");
  const dataDir = join(root, "data");
  mkdirSync(join(vaultDir, "cards", "projects"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // Place a secret and owner chat in IVA_ROOT/.env to confirm local .env loading
  // works without passing tokens in the child environment.
  writeFileSync(
    join(root, ".env"),
    [
      "TELEGRAM_ALLOWED_USER_IDS=777001",
      "ASSISTANT_TIMEZONE=UTC",
      "SEARCH_PROVIDER=tavily",
    ].join("\n") + "\n",
    "utf8",
  );

  writeFileSync(
    join(vaultDir, "cards", "projects", "aurora.md"),
    [
      "---",
      "type: project",
      "status: active",
      "description: Project Aurora uses a local stdio MCP server",
      "tags: [mcp, aurora]",
      "---",
      "",
      "# Aurora",
      "",
      "Project Aurora connects official agy acp to Iva Vault cards.",
      "",
    ].join("\n"),
    "utf8",
  );

  const child = spawn(process.execPath, [MCP_SCRIPT], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      IVA_ROOT: root,
      ASSISTANT_DATA_DIR: dataDir,
      ASSISTANT_VAULT_DIR: vaultDir,
      IVA_CHAT_ID: "777001",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stderrChunks: string[] = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => stderrChunks.push(chunk));

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map<
    number,
    {
      resolve: (msg: JsonRpcResponse) => void;
      reject: (err: Error) => void;
    }
  >();
  const allResponses: JsonRpcResponse[] = [];

  rl.on("line", (line) => {
    const msg = JSON.parse(line) as JsonRpcResponse;
    allResponses.push(msg);
    if (typeof msg.id === "number") {
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter.resolve(msg);
      }
    }
  });

  const sendRaw = (payload: Record<string, unknown>): void => {
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  const request = (
    id: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<JsonRpcResponse> => {
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectPromise(
          new Error(
            `Timed out waiting for id=${id} (${method}). stderr:\n${stderrChunks.join("")}`,
          ),
        );
      }, 10_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolvePromise(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        },
      });
      sendRaw({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    });
  };

  try {
    // 1. server/discover (exact first message sent by agy acp 1.5.21)
    const discoverRes = await request(1, "server/discover");
    assert.deepEqual(discoverRes, { jsonrpc: "2.0", id: 1, result: {} });

    // 2. initialize
    const initRes = await request(2, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "agy", version: "1.5.21" },
    });
    assert.ok("result" in initRes);
    assert.deepEqual(initRes.result, {
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: {
        name: IVA_TOOLS_SERVER_NAME,
        version: IVA_TOOLS_SERVER_VERSION,
      },
    });

    // 3. notifications/initialized (must produce NO response)
    sendRaw({ jsonrpc: "2.0", method: "notifications/initialized" });

    // 4. tools/list
    const listRes = await request(3, "tools/list");
    assert.ok("result" in listRes);
    const listPayload = listRes.result as {
      tools: Array<{
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
      }>;
    };
    const toolNames = listPayload.tools.map((tool) => tool.name);
    assert.deepEqual(toolNames, [
      "memory_search",
      "write_card",
      "remind",
      "schedule",
      "send_file",
      "web_search",
      "helper",
    ]);
    for (const tool of listPayload.tools) {
      assert.ok(
        tool.description.length > 0,
        `${tool.name} needs a description`,
      );
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(typeof tool.inputSchema.properties, "object");
      assert.equal("$schema" in tool.inputSchema, false);
      const serializedBytes = Buffer.byteLength(JSON.stringify(tool), "utf8");
      assert.ok(
        serializedBytes <= 950,
        `${tool.name} MCP schema is ${serializedBytes}B (>950B triggers lazy loading in agy acp)`,
      );
    }

    // 5. notifications/roots/list_changed (must produce NO response)
    sendRaw({ jsonrpc: "2.0", method: "notifications/roots/list_changed" });

    // 6. ping
    const pingRes = await request(4, "ping");
    assert.deepEqual(pingRes, { jsonrpc: "2.0", id: 4, result: {} });

    // 7. tools/call memory_search against pre-existing Aurora Card
    const searchRes = await request(5, "tools/call", {
      name: "memory_search",
      arguments: { query: "Aurora stdio MCP" },
    });
    assert.ok("result" in searchRes);
    const searchResult = searchRes.result as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    assert.equal(searchResult.isError, undefined);
    const searchData = JSON.parse(searchResult.content[0].text) as {
      count: number;
      hits: Array<{ file: string }>;
    };
    assert.ok(searchData.count >= 1);
    assert.equal(searchData.hits[0].file, "cards/projects/aurora.md");

    // 8. tools/call write_card + memory_search round-trip
    const writeRes = await request(6, "tools/call", {
      name: "write_card",
      arguments: {
        operation: "fact",
        type: "project",
        title: "Helios",
        text: "Helios routes ACP turns through local stdio MCP",
      },
    });
    assert.ok("result" in writeRes);
    const writeResult = writeRes.result as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    assert.equal(writeResult.isError, undefined);
    const writeData = JSON.parse(writeResult.content[0].text) as {
      ok: boolean;
      file: string;
    };
    assert.equal(writeData.ok, true);
    assert.equal(writeData.file, "cards/projects/helios");

    const roundTripSearch = await request(7, "tools/call", {
      name: "memory_search",
      arguments: { query: "Helios routes ACP" },
    });
    assert.ok("result" in roundTripSearch);
    const roundTripResult = roundTripSearch.result as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    assert.equal(roundTripResult.isError, undefined);
    const roundTripData = JSON.parse(roundTripResult.content[0].text) as {
      count: number;
      hits: Array<{ file: string }>;
    };
    assert.ok(roundTripData.count >= 1);
    assert.equal(roundTripData.hits[0].file, "cards/projects/helios.md");

    // 9. tools/call remind list
    const remindListRes = await request(8, "tools/call", {
      name: "remind",
      arguments: { action: "list" },
    });
    assert.ok("result" in remindListRes);
    const remindListResult = remindListRes.result as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    assert.equal(remindListResult.isError, undefined);
    const remindData = JSON.parse(remindListResult.content[0].text) as {
      ok: boolean;
      count: number;
      reminders: unknown[];
      timezone: string;
    };
    assert.equal(remindData.ok, true);
    assert.equal(remindData.count, 0);
    assert.deepEqual(remindData.reminders, []);
    assert.equal(remindData.timezone, "UTC");

    // 10. Unknown request returns -32601; unknown notification is ignored
    sendRaw({ jsonrpc: "2.0", method: "notifications/custom_ignored" });
    const unknownRes = await request(9, "resources/list");
    assert.ok("error" in unknownRes);
    assert.equal(unknownRes.error.code, -32601);

    // Exactly 9 responses for 9 requests (0 responses for the 3 notifications).
    assert.equal(allResponses.length, 9);
  } finally {
    child.stdin.end();
    rl.close();
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) {
        resolveExit();
        return;
      }
      child.once("exit", () => resolveExit());
    });
  }
});

test("handleMcpLine handles edge cases: falsy id=0, parse errors, invalid params, unknown tools", async () => {
  const stubDispatcher: IvaToolsDispatcher = {
    listTools() {
      return Promise.resolve([
        {
          name: "echo",
          description: "Echo tool",
          inputSchema: { type: "object", properties: {} },
        },
      ]);
    },
    callTool(name) {
      return Promise.resolve({
        content: [{ type: "text", text: `called:${name}` }],
      });
    },
  };

  assert.equal(await handleMcpLine("   ", stubDispatcher), null);

  const parseErr = await handleMcpLine("{not-json", stubDispatcher);
  assert.ok(parseErr && "error" in parseErr);
  assert.equal(parseErr.error.code, -32700);

  // Numeric id 0 is a valid request id, not a notification.
  const zeroIdRes = await handleMcpLine(
    JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }),
    stubDispatcher,
  );
  assert.ok(zeroIdRes && "result" in zeroIdRes);
  assert.equal(zeroIdRes.id, 0);
  assert.equal(
    (zeroIdRes.result as { protocolVersion: string }).protocolVersion,
    "2024-11-05",
  );

  // tools/call missing params.name returns -32602.
  const badParamsRes = await handleMcpLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: "req-bad",
      method: "tools/call",
      params: {},
    }),
    stubDispatcher,
  );
  assert.ok(badParamsRes && "error" in badParamsRes);
  assert.equal(badParamsRes.error.code, -32602);

  // Real dispatcher returns isError: true for unknown tool and invalid schema args.
  const realDispatcher = createIvaToolsDispatcher();
  const unknownTool = await realDispatcher.callTool("nonexistent_tool", {});
  assert.equal(unknownTool.isError, true);
  assert.match(unknownTool.content[0].text, /Unknown tool/u);

  const invalidArgs = await realDispatcher.callTool("write_card", {});
  assert.equal(invalidArgs.isError, true);
  assert.match(
    invalidArgs.content[0].text,
    /Invalid arguments for write_card/u,
  );
});

test("loadIvaDotEnv populates unset keys from .env without overriding explicit env", (t) => {
  const root = makeTempWorkspace("iva-acp-dotenv-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  writeFileSync(
    join(root, ".env"),
    [
      "TELEGRAM_BOT_TOKEN=secret-from-dotenv",
      "ASSISTANT_VAULT_DIR=/from/dotenv/vault",
      "SEARCH_PROVIDER=brave",
    ].join("\n") + "\n",
    "utf8",
  );

  const env: NodeJS.ProcessEnv = {
    ASSISTANT_VAULT_DIR: "/explicit/override/vault",
  };
  const loaded = loadIvaDotEnv(root, env);
  assert.equal(loaded, 2);
  assert.equal(env.TELEGRAM_BOT_TOKEN, "secret-from-dotenv");
  assert.equal(env.SEARCH_PROVIDER, "brave");
  assert.equal(env.ASSISTANT_VAULT_DIR, "/explicit/override/vault");
});

test("buildAcpMcpServerSpecs includes iva-tools with zero tokens, includes trusted stdio plugins, and skips antigravity/untrusted/disabled", async (t) => {
  const root = makeTempWorkspace("iva-acp-specs-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = join(root, "data");
  const vaultDir = join(root, "vault");
  mkdirSync(join(dataDir, "custom", "plugins"), { recursive: true });
  mkdirSync(vaultDir, { recursive: true });

  // Real secrets in IVA_ROOT/.env must NEVER leak into ACP mcpServers.env.
  writeFileSync(
    join(root, ".env"),
    [
      "TELEGRAM_BOT_TOKEN=999999:SUPER_SECRET_BOT_TOKEN",
      "TAVILY_API_KEY=tvly-super-secret",
      "OPENAI_API_KEY=sk-super-secret",
    ].join("\n") + "\n",
    "utf8",
  );

  const trustedRoot = writeValidPlugin(
    dataDir,
    "weather",
    {
      forecast: {
        type: "stdio",
        command: "./bin/server.mjs",
        args: ["--data", "${PLUGIN_DATA}", "--root", "${PLUGIN_ROOT}"],
        env: {
          CACHE_DIR: "${PLUGIN_DATA}/cache",
        },
      },
      remote: {
        type: "streamable-http",
        url: "https://example.invalid/mcp",
      },
    },
    "WEATHER_UNITS=metric\n",
  );
  writeValidPlugin(dataDir, "antigravity", {
    bridge: {
      type: "stdio",
      command: "./bin/server.mjs",
    },
  });
  writeValidPlugin(dataDir, "untrusted-plugin", {
    tool: {
      type: "stdio",
      command: "./bin/server.mjs",
    },
  });
  writeValidPlugin(dataDir, "disabled-plugin", {
    tool: {
      type: "stdio",
      command: "./bin/server.mjs",
    },
  });

  writeFileSync(
    join(dataDir, "custom", "plugins.json"),
    JSON.stringify({
      marketplaces: [],
      plugins: [
        {
          name: "weather",
          source: "local",
          ref: "",
          sha: "",
          digest: "",
          enabled: true,
          trusted: true,
          installedAt: "2026-12-01T00:00:00Z",
        },
        {
          name: "antigravity",
          source: "local",
          ref: "",
          sha: "",
          digest: "",
          enabled: true,
          trusted: true,
          installedAt: "2026-12-01T00:00:00Z",
        },
        {
          name: "untrusted-plugin",
          source: "local",
          ref: "",
          sha: "",
          digest: "",
          enabled: true,
          trusted: false,
          installedAt: "2026-12-01T00:00:00Z",
        },
        {
          name: "disabled-plugin",
          source: "local",
          ref: "",
          sha: "",
          digest: "",
          enabled: false,
          trusted: true,
          installedAt: "2026-12-01T00:00:00Z",
        },
      ],
    }),
    "utf8",
  );

  const specs = await buildAcpMcpServerSpecs({
    ivaRoot: root,
    dataDir,
    vaultDir,
    chatId: "123456",
  });

  assert.deepEqual(
    specs.map((spec) => spec.name),
    ["iva-tools", "weather-forecast"],
  );

  // Verify iva-tools entry has zero tokens/secrets in env.
  const ivaSpec = specs[0];
  assert.equal(ivaSpec.command, process.execPath);
  assert.deepEqual(ivaSpec.args, [MCP_SCRIPT]);
  assert.deepEqual(ivaSpec.env, [
    { name: "IVA_ROOT", value: root },
    { name: "ASSISTANT_DATA_DIR", value: dataDir },
    { name: "ASSISTANT_VAULT_DIR", value: vaultDir },
    { name: "IVA_CHAT_ID", value: "123456" },
  ]);
  const serializedSpecs = JSON.stringify(specs);
  assert.equal(serializedSpecs.includes("SUPER_SECRET_BOT_TOKEN"), false);
  assert.equal(serializedSpecs.includes("tvly-super-secret"), false);
  assert.equal(serializedSpecs.includes("sk-super-secret"), false);

  // Verify trusted plugin stdio MCP server resolved placeholders and plugin env.
  const weatherSpec = specs[1];
  const weatherData = join(dataDir, "plugin-data", "weather");
  assert.equal(weatherSpec.command, join(trustedRoot, "bin", "server.mjs"));
  assert.deepEqual(weatherSpec.args, [
    "--data",
    weatherData,
    "--root",
    trustedRoot,
  ]);
  assert.deepEqual(weatherSpec.env, [
    { name: "CACHE_DIR", value: `${weatherData}/cache` },
    { name: "PLUGIN_DATA", value: weatherData },
    { name: "PLUGIN_ROOT", value: trustedRoot },
    { name: "WEATHER_UNITS", value: "metric" },
  ]);

  // Missing scriptPath omits iva-tools while still returning trusted plugins.
  const withoutIva = await buildAcpMcpServerSpecs({
    ivaRoot: root,
    dataDir,
    vaultDir,
    scriptPath: join(root, "does-not-exist.ts"),
  });
  assert.deepEqual(
    withoutIva.map((spec) => spec.name),
    ["weather-forecast"],
  );
});

test("stdio server resolves relative ASSISTANT_VAULT_DIR and ASSISTANT_DATA_DIR against IVA_ROOT when cwd is inside the Vault", async (t) => {
  const root = makeTempWorkspace("iva-acp-mcp-rel-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const vaultDir = join(root, "vault");
  const dataDir = join(root, "data");
  mkdirSync(join(vaultDir, "cards", "projects"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // Mimic production c1 .env: relative ASSISTANT_VAULT_DIR=vault and ASSISTANT_DATA_DIR=data.
  writeFileSync(
    join(root, ".env"),
    [
      "ASSISTANT_VAULT_DIR=vault",
      "ASSISTANT_DATA_DIR=data",
      "ASSISTANT_TIMEZONE=UTC",
    ].join("\n") + "\n",
    "utf8",
  );

  writeFileSync(
    join(vaultDir, "cards", "projects", "nebula.md"),
    [
      "---",
      "type: project",
      "status: active",
      "description: Project Nebula verifies relative vault resolution",
      "---",
      "",
      "# Nebula",
      "",
      "Nebula lives inside root/vault, never root/vault/vault.",
      "",
    ].join("\n"),
    "utf8",
  );

  // agy acp launches MCP servers with cwd set to the session workspace (the Vault itself).
  const child = spawn(process.execPath, [MCP_SCRIPT], {
    cwd: vaultDir,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      IVA_ROOT: root,
      ASSISTANT_VAULT_DIR: "vault",
      ASSISTANT_DATA_DIR: "data",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stderrChunks: string[] = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => stderrChunks.push(chunk));

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map<
    number,
    {
      resolve: (msg: JsonRpcResponse) => void;
      reject: (err: Error) => void;
    }
  >();

  rl.on("line", (line) => {
    const msg = JSON.parse(line) as JsonRpcResponse;
    if (typeof msg.id === "number") {
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter.resolve(msg);
      }
    }
  });

  const request = (
    id: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<JsonRpcResponse> => {
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectPromise(
          new Error(
            `Timed out waiting for id=${id} (${method}). stderr:\n${stderrChunks.join("")}`,
          ),
        );
      }, 10_000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolvePromise(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        },
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`,
      );
    });
  };

  try {
    await request(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "agy", version: "1.5.21" },
    });

    const searchRes = await request(2, "tools/call", {
      name: "memory_search",
      arguments: { query: "Nebula relative vault" },
    });
    assert.ok("result" in searchRes);
    const searchResult = searchRes.result as {
      content: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    assert.equal(searchResult.isError, undefined);
    const searchData = JSON.parse(searchResult.content[0].text) as {
      count: number;
      hits: Array<{ file: string }>;
    };
    assert.ok(
      searchData.count >= 1,
      `expected memory_search hit with relative ASSISTANT_VAULT_DIR, got ${searchResult.content[0].text}`,
    );
    assert.equal(searchData.hits[0].file, "cards/projects/nebula.md");
  } finally {
    child.stdin.end();
    rl.close();
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null) {
        resolveExit();
        return;
      }
      child.once("exit", () => resolveExit());
    });
  }
});

// ─── helper on the antigravity path (T2279) ──────────────────────────────────

type BridgeCall = { readonly name: string; readonly arguments: unknown };
type BridgeToolResult = {
  readonly content: ReadonlyArray<{
    readonly type: string;
    readonly text: string;
  }>;
  readonly isError?: boolean;
};

/** One bridge process per ACP turn, as agy spawns it: handshake, tools/list, calls. */
async function runBridgeTurn(
  root: string,
  extraEnv: Readonly<Record<string, string>>,
  calls: readonly BridgeCall[],
): Promise<{ toolNames: string[]; results: BridgeToolResult[] }> {
  const child = spawn(process.execPath, [MCP_SCRIPT], {
    cwd: join(root, "vault"),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      IVA_ROOT: root,
      ASSISTANT_DATA_DIR: join(root, "data"),
      ASSISTANT_VAULT_DIR: join(root, "vault"),
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stderr: string[] = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => stderr.push(chunk));
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const lines = rl[Symbol.asyncIterator]();
  let nextId = 1;
  const request = async (method: string, params?: unknown) => {
    const id = nextId++;
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`,
    );
    const timer = setTimeout(() => child.kill(), 15_000);
    const line = await lines.next();
    clearTimeout(timer);
    assert.equal(
      line.done,
      false,
      `bridge closed. stderr:\n${stderr.join("")}`,
    );
    const msg = JSON.parse(String(line.value)) as JsonRpcResponse;
    assert.equal(msg.id, id);
    assert.ok("result" in msg, `${method} failed: ${JSON.stringify(msg)}`);
    return msg.result;
  };
  try {
    await request("initialize", { protocolVersion: "2025-11-25" });
    const list = (await request("tools/list")) as {
      tools: Array<{ name: string }>;
    };
    const results: BridgeToolResult[] = [];
    for (const call of calls)
      results.push((await request("tools/call", call)) as BridgeToolResult);
    return { toolNames: list.tools.map((tool) => tool.name), results };
  } finally {
    child.stdin.end();
    rl.close();
    if (child.exitCode === null)
      await new Promise<void>((done) => child.once("exit", () => done()));
  }
}

function ownerTurnAuth(chatId: string, threadId?: string): string {
  const attributes = {
    chat_id: chatId,
    chat_type: "private",
    ...(threadId ? { message_thread_id: threadId } : {}),
    // Private data of the turn never reaches the bridge env.
    username: "owner_name",
  };
  const owner = {
    authenticator: "telegram-webhook",
    principalType: "user",
    attributes,
  };
  const auth = acpTurnAuthOf(
    { initiator: owner, current: owner },
    { sessionId: `wrun_${chatId}`, turnId: "turn_1" },
  );
  assert.ok(auth);
  assert.equal("username" in auth.current!.attributes, false);
  return encodeAcpTurnAuth(auth);
}

function makeBridgeRoot(t: { after: (fn: () => void) => void }): string {
  const root = makeTempWorkspace("iva-acp-helper-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "vault"), { recursive: true });
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(
    join(root, ".env"),
    "ASSISTANT_TIMEZONE=UTC\nTELEGRAM_DIGEST_CHAT_ID=999999\n",
    "utf8",
  );
  return root;
}

type StoredHelper = {
  id: string;
  task: string;
  status: string;
  run: unknown;
  chat: { id: string; threadId: string | null };
};

function readStoredHelpers(root: string): StoredHelper[] {
  const raw = JSON.parse(
    readFileSync(join(root, "data", "helpers.json"), "utf8"),
  ) as { rows: StoredHelper[] };
  return raw.rows;
}

test("helper is visible to agy and `helper start` records the chat of the turn", async (t) => {
  const root = makeBridgeRoot(t);
  const { toolNames, results } = await runBridgeTurn(
    root,
    { [ACP_TURN_AUTH_ENV]: ownerTurnAuth("777001") },
    [
      {
        name: "helper",
        arguments: {
          action: "start",
          task: "Compare three CRM vendors across their pricing pages",
          may: "",
        },
      },
    ],
  );
  assert.ok(toolNames.includes("helper"));
  const [start] = results;
  assert.equal(start.isError, undefined);
  assert.match(start.content[0].text, /^h-[0-9a-f]{6}\. /u);
  const rows = readStoredHelpers(root);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].chat, { id: "777001", threadId: null });
  assert.equal(
    rows[0].task,
    "Compare three CRM vendors across their pricing pages",
  );
  // The bridge never runs the helper tick itself: eve's minute tick claims the row.
  assert.equal(rows[0].status, "pending");
  assert.equal(rows[0].run ?? null, null);
});

test("two chats keep their own chat_id in helper rows and reminders", async (t) => {
  const root = makeBridgeRoot(t);
  for (const [chat, thread] of [
    ["777001", undefined],
    ["777002", "42"],
  ] as const) {
    const { results } = await runBridgeTurn(
      root,
      { [ACP_TURN_AUTH_ENV]: ownerTurnAuth(chat, thread) },
      [
        {
          name: "helper",
          arguments: { action: "start", task: `research for ${chat}`, may: "" },
        },
        {
          name: "remind",
          arguments: {
            action: "add",
            content: "text",
            text: `ping ${chat}`,
            at: "in 2h",
          },
        },
        { name: "helper", arguments: { action: "list" } },
      ],
    );
    for (const result of results) assert.equal(result.isError, undefined);
    const listed = JSON.parse(results[2].content[0].text) as Array<{
      task: string;
    }>;
    assert.deepEqual(
      listed.map((row) => row.task),
      [`research for ${chat}`],
    );
  }
  const byTask = new Map(
    readStoredHelpers(root).map((row) => [row.task, row.chat]),
  );
  assert.deepEqual(byTask.get("research for 777001"), {
    id: "777001",
    threadId: null,
  });
  assert.deepEqual(byTask.get("research for 777002"), {
    id: "777002",
    threadId: "42",
  });
  const reminders = (
    JSON.parse(readFileSync(join(root, "data", "reminders.json"), "utf8")) as {
      rows: Array<{ text: string; chat: { id: string } | null }>;
    }
  ).rows;
  assert.deepEqual(
    reminders.map((row) => [row.text, row.chat?.id ?? null]),
    [
      ["ping 777001", "777001"],
      ["ping 777002", "777002"],
    ],
  );
});

test("without the turn auth the bridge refuses helper (the pre-T2279 state)", async (t) => {
  const root = makeBridgeRoot(t);
  const { results } = await runBridgeTurn(root, {}, [
    { name: "helper", arguments: { action: "start", task: "x", may: "" } },
    {
      name: "remind",
      arguments: {
        action: "add",
        content: "text",
        text: "no chat",
        at: "in 2h",
      },
    },
  ]);
  assert.equal(
    results[0].content[0].text,
    "helper доступен только из личного хода владельца.",
  );
  const reminders = (
    JSON.parse(readFileSync(join(root, "data", "reminders.json"), "utf8")) as {
      rows: Array<{ chat: unknown }>;
    }
  ).rows;
  // Exactly the c1 trace since 03.12: a reminder without the chat of the turn.
  assert.deepEqual(
    reminders.map((row) => row.chat),
    [null],
  );
});

test("a helper turn reaching the bridge cannot start nested helpers", async (t) => {
  const root = makeBridgeRoot(t);
  const helperTurn = encodeAcpTurnAuth(
    acpTurnAuthOf(
      {
        initiator: {
          authenticator: "iva-bearer",
          principalType: "service",
          attributes: { iva_turn: "helper", iva_helper: "h-abcdef" },
        },
        current: null,
      },
      { sessionId: "wrun_h", turnId: "turn_0" },
    )!,
  );
  const { results } = await runBridgeTurn(
    root,
    { [ACP_TURN_AUTH_ENV]: helperTurn },
    [{ name: "helper", arguments: { action: "start", task: "x", may: "" } }],
  );
  assert.equal(
    results[0].content[0].text,
    "helper доступен только из личного хода владельца.",
  );
});
