/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns test registrations. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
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

test("buildAcpMcpServerSpecs skips direct stdio when the plugin HTTP proxy /health is alive and falls back when stopped (#437)", async (t) => {
  const root = makeTempWorkspace("iva-acp-specs-proxy-");
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = join(root, "data");
  const vaultDir = join(root, "vault");
  mkdirSync(join(dataDir, "custom", "plugins"), { recursive: true });
  mkdirSync(vaultDir, { recursive: true });

  writeValidPlugin(dataDir, "chrome-browser", {
    chrome: {
      type: "stdio",
      command: "./bin/server.mjs",
      args: ["--profile", "${PLUGIN_DATA}/profile"],
    },
  });

  // Start a loopback HTTP server mimicking services/mcp-proxy/proxy.ts /health.
  const healthServer = createServer((req, res) => {
    if (req.url === "/health" && req.method === "GET") {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) =>
    healthServer.listen(0, "127.0.0.1", resolve),
  );
  let serverOpen = true;
  t.after(async () => {
    if (serverOpen) {
      healthServer.closeAllConnections();
      await new Promise<void>((resolve) => healthServer.close(() => resolve()));
    }
  });
  const { port } = healthServer.address() as AddressInfo;

  writeFileSync(
    join(dataDir, "custom", "plugins.json"),
    JSON.stringify({
      marketplaces: [],
      plugins: [
        {
          name: "chrome-browser",
          source: "local",
          ref: "",
          sha: "",
          digest: "",
          enabled: true,
          trusted: true,
          installedAt: "2026-12-15T00:00:00Z",
          mcp: { chrome: { port } },
        },
      ],
    }),
    "utf8",
  );

  // Live proxy: omit direct stdio entry so agy does not spawn a second plugin process.
  const withLiveProxy = await buildAcpMcpServerSpecs({
    ivaRoot: root,
    dataDir,
    vaultDir,
  });
  assert.deepEqual(
    withLiveProxy.map((spec) => spec.name),
    ["iva-tools"],
  );

  // Stopped proxy: fall back to direct stdio.
  healthServer.closeAllConnections();
  await new Promise<void>((resolve) => healthServer.close(() => resolve()));
  serverOpen = false;

  const withoutLiveProxy = await buildAcpMcpServerSpecs({
    ivaRoot: root,
    dataDir,
    vaultDir,
  });
  assert.deepEqual(
    withoutLiveProxy.map((spec) => spec.name),
    ["iva-tools", "chrome-browser-chrome"],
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
