/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns test registrations. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { MCP_SCHEMA_URL, PLUGIN_SCHEMA_URL } from "#lib/plugin-reader.ts";
import { pluginTokenFile } from "#lib/plugin-store.ts";
import { resolveAntigravityMcpServers } from "#provider.ts";
import {
  loadAgentApp,
  startIvaServer,
} from "../packages/iva-core/src/server.ts";
import {
  ToolBroker,
  type McpToolExecutionContext,
} from "../packages/iva-core/src/tool-broker.ts";
import { activeBrokerStorage } from "../packages/iva-core/src/tool-loop.ts";
import {
  createMcpConnectionClient,
  type ConnectedMcpServer,
} from "../packages/iva-core/src/mcp-client.ts";
import { startMcpProxy } from "../services/mcp-proxy/proxy.ts";
import {
  ACP_MAX_IVA_TOOL_NAME_LENGTH,
  createBrokerToolsDispatcher,
  handleMcpLine,
  IVA_TOOLS_MCP_PREFIX,
} from "./iva-acp-tools-mcp.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ACP_TOOL_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/u;

// Real-world agy acp 1.5.x global eager MCP schema budget observed on c1 (conversations/*.db):
// agy packs valid tools across ALL MCP servers in ascending serialized JSON size order up to
// ~62,000 bytes and drops every remaining tool into executor_metadata (unknown tool on call).
const AGY_EAGER_MCP_BUDGET_BYTES = 62_000;
// Independent of the broker implementation so the same test runs on the pre-fix tree.
const COMPACT_MAX_TOTAL_SCHEMA_BYTES = 32_000;

function makeFakeMcpServer(
  connectionName: string,
  toolNames: readonly string[],
  directTools?: boolean | readonly string[],
): ConnectedMcpServer {
  return {
    name: connectionName,
    definition: {
      __eveKind: "mcp-connection",
      url: "http://127.0.0.1:0/mcp",
      ...(directTools !== undefined ? { directTools } : {}),
    },
    listTools: () =>
      Promise.resolve(
        toolNames.map((toolName) => ({
          connectionName,
          toolName,
          qualifiedName: `connection__${connectionName}__${toolName}`,
          description: `Mock tool ${toolName} from ${connectionName}`,
          inputSchema: {
            type: "object",
            properties: {
              prompt: { type: "string" },
            },
          },
        })),
      ),
    callTool: (toolName, args) =>
      Promise.resolve({ ok: true, connectionName, toolName, args }),
  };
}

/**
 * Reproduce c1's plugin-magnific-magnific 326-tool schema size distribution
 * (min=176B, rank 132 = 665B with cumulative 57,268B; total 389,656B).
 */
function syntheticMagnificDirectSizes(): number[] {
  const sizes: number[] = [];
  for (let i = 0; i < 132; i += 1) {
    sizes.push(Math.round(176 + (i / 131) * (665 - 176)));
  }
  for (let i = 0; i < 194; i += 1) {
    sizes.push(666 + i * 17);
  }
  return sizes;
}

function packAgyEagerBudget(
  items: ReadonlyArray<{ readonly id: string; readonly bytes: number }>,
  budgetBytes: number,
): { readonly kept: Set<string>; readonly dropped: Set<string> } {
  const sorted = [...items].sort((a, b) => a.bytes - b.bytes);
  const kept = new Set<string>();
  const dropped = new Set<string>();
  let used = 0;
  for (const item of sorted) {
    if (used + item.bytes <= budgetBytes) {
      used += item.bytes;
      kept.add(item.id);
    } else {
      dropped.add(item.id);
    }
  }
  return { kept, dropped };
}

test("server /iva/v1/broker/tools/list via ACP iva-tools keeps tasks and goal, removes duplicate Magnific, and enforces <=64-char names", async (t) => {
  const tmpDataDir = mkdtempSync(join(tmpdir(), "iva-t2540-server-data-"));
  t.after(() => rmSync(tmpDataDir, { recursive: true, force: true }));

  const prevDataDir = process.env.ASSISTANT_DATA_DIR;
  const prevProbe = process.env.IVA_HEALTH_PROBE;
  process.env.ASSISTANT_DATA_DIR = tmpDataDir;
  process.env.IVA_HEALTH_PROBE = "1";
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevDataDir;
    if (prevProbe === undefined) delete process.env.IVA_HEALTH_PROBE;
    else process.env.IVA_HEALTH_PROBE = prevProbe;
  });

  const srv = await startIvaServer({
    rootDir: ROOT,
    host: "127.0.0.1",
    port: 0,
  });
  t.after(() => srv.close());

  // Register duplicate Magnific proxy connection (exact name from plugin-build.ts)
  // including both <=64-char and >64-char names (213/326 exceed 64 chars with mcp_iva-tools_).
  srv.broker.registerMcpServer(
    makeFakeMcpServer("mcp-magnific--magnific", [
      "magnific_start",
      "images_upscale",
      "account_balance",
      "scene3d_search_library_objects",
    ]),
  );
  // Register a non-direct MCP connection with directTools opt-in: one short tool (<=64)
  // and one overlong tool (>64).
  srv.broker.registerMcpServer(
    makeFakeMcpServer(
      "crm",
      [
        "ping",
        "this_tool_name_is_far_too_long_for_antigravity_acp_64_char_limit",
      ],
      true,
    ),
  );

  const grant = srv.broker.issueGrant({
    sessionId: "sess-t2540",
    turnId: "turn-t2540",
    auth: null,
    channelKind: "http",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => {},
  });

  const brokerUrl = `http://127.0.0.1:${srv.port}`;

  // ACP iva-tools dispatcher with Magnific excluded (already declared directly as plugin-magnific-magnific).
  const dispatcher = createBrokerToolsDispatcher(
    brokerUrl,
    grant.token,
    fetch,
    {
      excludeConnections: ["mcp-magnific--magnific"],
    },
  );

  const rpcRes = await handleMcpLine(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    dispatcher,
  );
  assert.ok(rpcRes && "result" in rpcRes);
  const { tools } = rpcRes.result as {
    tools: Array<{
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
    }>;
  };
  const names = tools.map((tool) => tool.name);

  // P1: Core tools tasks and goal (plus other core Iva tools) are returned.
  for (const required of [
    "tasks",
    "goal",
    "write_card",
    "schedule",
    "colleague",
    "memory_search",
    "load_skill",
    "todo",
    "connection_search",
  ]) {
    assert.ok(names.includes(required), `missing core tool ${required}`);
  }

  // P2: Zero duplicate Magnific tools in iva-tools broker response.
  const dupMagnific = names.filter((n) =>
    n.startsWith("connection__mcp-magnific--magnific__"),
  );
  assert.deepEqual(
    dupMagnific,
    [],
    `unexpected duplicate Magnific tools in iva-tools: ${dupMagnific.join(", ")}`,
  );

  // P2: Non-direct short connection tool survives; overlong tool (>64 with prefix) is excluded.
  assert.ok(
    names.includes("connection__crm__ping"),
    "expected short non-direct connection tool to remain available",
  );
  for (const tool of tools) {
    const acpFullName = `${IVA_TOOLS_MCP_PREFIX}${tool.name}`;
    assert.match(
      acpFullName,
      ACP_TOOL_ID_RE,
      `ACP tool name "${acpFullName}" (${acpFullName.length} chars) violates agy 64-char limit`,
    );
  }

  // ADR-0035: Non-ACP direct path also keeps non-directTools MCP catalogs lazy behind
  // connection_search + connection_call instead of dumping 300+ schemas on every step.
  const directList = await srv.broker.listTools({ compact: false });
  assert.equal(
    directList.some((tool) =>
      tool.name.startsWith("connection__mcp-magnific--magnific__"),
    ),
    false,
    "non-ACP broker.listTools must keep Magnific lazy by default (ADR-0035)",
  );
  assert.ok(
    directList.some((tool) => tool.name === "connection_call"),
    "non-ACP broker.listTools must expose connection_call for lazy MCP connections",
  );
  assert.ok(
    directList.some((tool) => tool.name === "connection__crm__ping"),
    "directTools: true connection must still expose its tools directly",
  );
});

test("compact iva-tools schemas keep tasks, goal, and all core tools inside agy 62KB eager budget alongside 326 direct plugin-magnific tools", async (t) => {
  const spillDir = mkdtempSync(join(tmpdir(), "iva-t2540-budget-"));
  t.after(() => rmSync(spillDir, { recursive: true, force: true }));

  const app = await loadAgentApp(ROOT);
  const broker = new ToolBroker({ spillDir });
  for (const [name, tool] of app.tools.entries()) {
    broker.registerTool(name, tool);
  }
  const grant = broker.issueGrant({
    sessionId: "sess-budget",
    turnId: "turn-budget",
    auth: null,
    channelKind: "http",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => {},
  });

  const tools = await broker.listTools({
    compact: true,
    excludeNativeHostTools: true,
  });

  const allAgyItems: Array<{ id: string; bytes: number }> = [
    ...tools.map((tool) => ({
      id: `${IVA_TOOLS_MCP_PREFIX}${tool.name}`,
      bytes: Buffer.byteLength(
        JSON.stringify({
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        }),
        "utf8",
      ),
    })),
    ...syntheticMagnificDirectSizes().map((bytes, idx) => ({
      id: `mcp_plugin-magnific-magnific_tool_${idx}`,
      bytes,
    })),
  ];
  const { kept, dropped } = packAgyEagerBudget(
    allAgyItems,
    AGY_EAGER_MCP_BUDGET_BYTES,
  );
  for (const coreName of [
    "tasks",
    "goal",
    "write_card",
    "schedule",
    "colleague",
    "memory_search",
    "remind",
    "send_file",
    "web_fetch",
    "web_search",
    "helper",
    "load_skill",
    "todo",
    "connection_search",
  ]) {
    const id = `${IVA_TOOLS_MCP_PREFIX}${coreName}`;
    assert.ok(
      kept.has(id) && !dropped.has(id),
      `core tool ${coreName} was evicted by agy 62KB budget (size=${allAgyItems.find((x) => x.id === id)?.bytes}B)`,
    );
  }

  // Full runtime Zod validation still rejects bad input even with compacted wire schemas.
  const badTask = await broker.executeTool(grant, "tasks", {
    action: "add",
    text: "Check validation",
    due: "not-a-date",
  });
  assert.equal(badTask.isError, true);
});

test("resolveAntigravityMcpServers preserves direct plugin-magnific-magnific and passes IVA_BROKER_EXCLUDE_CONNECTIONS to iva-tools", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "iva-t2540-acp-specs-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const pluginRoot = join(dataDir, "custom", "plugins", "magnific");
  mkdirSync(join(pluginRoot, "bin"), { recursive: true });
  writeFileSync(
    join(pluginRoot, "plugin.json"),
    JSON.stringify({
      $schema: PLUGIN_SCHEMA_URL,
      name: "magnific",
      version: "1.0.0",
      description: "Magnific test plugin",
    }),
    "utf8",
  );
  writeFileSync(
    join(pluginRoot, "mcp.json"),
    JSON.stringify({
      $schema: MCP_SCHEMA_URL,
      mcpServers: {
        magnific: {
          type: "stdio",
          command: "./bin/server.mjs",
          args: ["--stdio"],
        },
      },
    }),
    "utf8",
  );
  writeFileSync(join(pluginRoot, "bin", "server.mjs"), "// mock\n", "utf8");
  writeFileSync(
    join(dataDir, "custom", "plugins.json"),
    JSON.stringify({
      version: 1,
      plugins: [
        {
          name: "magnific",
          enabled: true,
          trusted: true,
          source: "local",
          installedAt: "2026-12-08T00:00:00.000Z",
        },
      ],
    }),
    "utf8",
  );

  const specs = await activeBrokerStorage.run(
    {
      brokerUrl: "http://127.0.0.1:8723",
      brokerToken: "tok-test",
      sessionId: "sess-1",
      turnId: "turn-1",
      compactionEpoch: 0,
    },
    () =>
      resolveAntigravityMcpServers({
        ...process.env,
        ASSISTANT_DATA_DIR: dataDir,
      }),
  );

  const serverNames = specs.map((s) => s.name);
  assert.deepEqual(serverNames, ["iva-tools", "plugin-magnific-magnific"]);

  const ivaTools = specs.find((s) => s.name === "iva-tools")!;
  const excludeEnv = ivaTools.env.find(
    (entry) => entry.name === "IVA_BROKER_EXCLUDE_CONNECTIONS",
  );
  assert.ok(
    excludeEnv,
    "iva-tools env must declare IVA_BROKER_EXCLUDE_CONNECTIONS",
  );
  assert.deepEqual(excludeEnv.value.split(",").filter(Boolean), [
    "mcp-magnific--magnific",
  ]);
});

function makeStubStdioPluginScript(spawnLogFile: string): string {
  return `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(spawnLogFile)}, String(process.pid) + "\\n");
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "stub-chrome", version: "1.0.0" },
      },
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "list_pages",
            description: "List open Chrome pages",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "navigate_page",
            description: "Navigate active Chrome page to URL",
            inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
          },
        ],
      },
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: JSON.stringify({ pid: process.pid, tool: msg.params?.name, args: msg.params?.arguments ?? {} }) }],
      },
    }) + "\\n");
  }
});
`;
}

function makeUserbot111Server(): ConnectedMcpServer {
  const tools = Array.from({ length: 111 }, (_, i) => ({
    connectionName: "telegram-userbot",
    toolName: `tg_op_${String(i).padStart(3, "0")}`,
    qualifiedName: `connection__telegram-userbot__tg_op_${String(i).padStart(3, "0")}`,
    description: `Execute Telegram userbot operation ${i} on chats, dialogs, messages, contacts, folders or media items with pagination and filtering options.`,
    inputSchema: {
      type: "object",
      properties: {
        chat_id: { type: ["string", "number"] },
        message_id: { type: "number" },
        reply_to_msg_id: { type: "number" },
        query: { type: "string" },
        limit: { type: "number" },
        offset_id: { type: "number" },
        parse_mode: { type: "string", enum: ["html", "markdown", "plain"] },
        silent: { type: "boolean" },
        include_archived: { type: "boolean" },
        filter_kind: {
          type: "string",
          enum: ["all", "photos", "videos", "docs", "links"],
        },
      },
      required: ["chat_id"],
    },
  }));
  return {
    name: "telegram-userbot",
    definition: {
      __eveKind: "mcp-connection",
      url: "http://127.0.0.1:8724/mcp",
    },
    listTools: () => Promise.resolve(tools),
    callTool: (toolName, args) =>
      Promise.resolve({
        ok: true,
        connectionName: "telegram-userbot",
        toolName,
        args,
      }),
  };
}

function makeChromeConnectionServer(
  connectionName: string,
): ConnectedMcpServer {
  const names = [
    "list_pages",
    "select_page",
    "close_page",
    "new_page",
    "navigate_page",
    "take_snapshot",
    "take_screenshot",
    "click",
    "hover",
    "fill",
    "fill_form",
    "press_key",
    "evaluate_script",
    "upload_file",
    "wait_for",
    "emulate",
  ];
  const tools = names.map((toolName) => ({
    connectionName,
    toolName,
    qualifiedName: `connection__${connectionName}__${toolName}`,
    description: `Browser devtools action ${toolName} on the active Chrome page.`,
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "number" },
        url: { type: "string" },
        selector: { type: "string" },
        value: { type: "string" },
        timeout_ms: { type: "number" },
        full_page: { type: "boolean" },
        format: { type: "string", enum: ["png", "jpeg", "webp"] },
      },
    },
  }));
  return {
    name: connectionName,
    definition: {
      __eveKind: "mcp-connection",
      url: "http://127.0.0.1:8730/mcp",
    },
    listTools: () => Promise.resolve(tools),
    callTool: (toolName, args) =>
      Promise.resolve({ ok: true, connectionName, toolName, args }),
  };
}

function totalSchemaBytes(
  tools: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly inputSchema: Record<string, unknown>;
  }>,
): number {
  return tools.reduce(
    (sum, tool) =>
      sum +
      Buffer.byteLength(
        JSON.stringify({
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        }),
        "utf8",
      ),
    0,
  );
}

async function closedLoopbackPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

test("#437: full stdio plugin with live HTTP proxy runs 1 process via broker and falls back to direct stdio when proxy stops", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "iva-437-live-proxy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, "data");
  const vaultDir = join(dir, "vault");
  const spawnLog = join(dir, "spawns.log");
  mkdirSync(vaultDir, { recursive: true });

  const pluginRoot = join(dataDir, "custom", "plugins", "chrome-browser");
  mkdirSync(join(pluginRoot, "bin"), { recursive: true });
  writeFileSync(
    join(pluginRoot, "plugin.json"),
    JSON.stringify({
      $schema: PLUGIN_SCHEMA_URL,
      name: "chrome-browser",
      version: "1.0.0",
      description: "Chrome browser stub",
    }),
    "utf8",
  );
  writeFileSync(
    join(pluginRoot, "bin", "server.mjs"),
    makeStubStdioPluginScript(spawnLog),
    "utf8",
  );
  writeFileSync(
    join(pluginRoot, "mcp.json"),
    JSON.stringify({
      $schema: MCP_SCHEMA_URL,
      mcpServers: {
        chrome: {
          type: "stdio",
          command: "node",
          args: ["${PLUGIN_ROOT}/bin/server.mjs"],
        },
      },
    }),
    "utf8",
  );

  const token = "t3373-live-proxy-token";
  const tokenFile = pluginTokenFile(dataDir, "chrome-browser", "chrome");
  mkdirSync(join(dataDir, "plugin-data", "chrome-browser"), {
    recursive: true,
  });
  writeFileSync(tokenFile, `${token}\n`, "utf8");

  const proxy = await startMcpProxy({
    plugin: "chrome-browser",
    server: "chrome",
    port: 0,
    token,
    dataDir,
    log: () => {},
  });
  let proxyOpen = true;
  t.after(async () => {
    if (proxyOpen) await proxy.close();
  });

  writeFileSync(
    join(dataDir, "custom", "plugins.json"),
    JSON.stringify({
      version: 1,
      plugins: [
        {
          name: "chrome-browser",
          enabled: true,
          trusted: true,
          source: "local",
          installedAt: "2026-12-15T00:00:00Z",
          mcp: { chrome: { port: proxy.port } },
        },
      ],
    }),
    "utf8",
  );

  const liveSpecs = await activeBrokerStorage.run(
    {
      brokerUrl: "http://127.0.0.1:8723",
      brokerToken: "tok-live",
      sessionId: "sess-437",
      turnId: "turn-437",
      compactionEpoch: 0,
    },
    () =>
      resolveAntigravityMcpServers({
        ...process.env,
        ASSISTANT_DATA_DIR: dataDir,
        ASSISTANT_VAULT_DIR: vaultDir,
      }),
  );

  // Launch whatever direct specs ACP received. Wait for a real reply and EOF,
  // not a sleep: the old implementation must record a second plugin PID.
  function runDirectPlugins(specs: typeof liveSpecs) {
    for (const spec of specs) {
      if (spec.name === "iva-tools") continue;
      const child = spawnSync(spec.command, spec.args, {
        input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n',
        encoding: "utf8",
        timeout: 5_000,
      });
      assert.equal(child.status, 0, child.error?.message ?? child.stderr);
      assert.match(child.stdout, /"list_pages"/u);
    }
  }
  runDirectPlugins(liveSpecs);

  // 2. End-to-end tool call through ToolBroker reaches the single proxy child PID,
  // including long-named tools (>50 chars with prefix) via connection_call.
  const broker = new ToolBroker({ spillDir: join(dir, "spill") });
  broker.registerMcpServer(
    createMcpConnectionClient("mcp-chrome-browser--chrome", {
      __eveKind: "mcp-connection",
      url: `http://127.0.0.1:${proxy.port}/mcp`,
      auth: { getToken: () => Promise.resolve({ token }) },
    }),
  );
  const grant = broker.issueGrant({
    sessionId: "sess-437",
    turnId: "turn-437",
    auth: null,
    channelKind: "http",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => {},
  });
  const listed = await broker.listTools({
    compact: true,
    excludeNativeHostTools: true,
    maxToolNameLength: ACP_MAX_IVA_TOOL_NAME_LENGTH,
  });
  assert.deepEqual(liveSpecs.map((s) => s.name), ["iva-tools"]);
  assert.equal(
    liveSpecs[0].env.find((e) => e.name === "IVA_BROKER_EXCLUDE_CONNECTIONS"),
    undefined,
  );
  // ADR-0035: lazy MCP does not eagerly dump plugin tools or spawn proxy children during listTools.
  assert.ok(
    listed.some((tool) => tool.name === "connection_call"),
    "connection_call is exposed for lazy MCP plugin connections",
  );
  const navResult = await broker.executeTool(grant, "connection_call", {
    name: "connection__mcp-chrome-browser--chrome__navigate_page",
    arguments: { url: "https://example.invalid" },
  });
  assert.equal(navResult.isError, false);
  const readPids = () => readFileSync(spawnLog, "utf8").trim().split("\n");
  const pids = readPids();
  t.diagnostic(`live proxy: ${pids.length} plugin process(es)`);
  assert.equal(pids.length, 1, `expected 1 plugin process, got ${pids.length}`);
  const navPayload = JSON.parse(
    (navResult.output as { content: Array<{ text: string }> }).content[0].text,
  ) as { pid: number; tool: string; args: { url: string } };
  assert.equal(String(navPayload.pid), pids[0]);
  assert.deepEqual(readPids(), pids);
  assert.equal(navPayload.tool, "navigate_page");
  assert.equal(navPayload.args.url, "https://example.invalid");

  // 3. Stop the proxy: resolveAntigravityMcpServers falls back to direct stdio + broker exclude.
  await proxy.close();
  proxyOpen = false;
  const fallbackSpecs = await activeBrokerStorage.run(
    {
      brokerUrl: "http://127.0.0.1:8723",
      brokerToken: "tok-fallback",
      sessionId: "sess-437-fb",
      turnId: "turn-437-fb",
      compactionEpoch: 0,
    },
    () =>
      resolveAntigravityMcpServers({
        ...process.env,
        ASSISTANT_DATA_DIR: dataDir,
        ASSISTANT_VAULT_DIR: vaultDir,
      }),
  );
  assert.deepEqual(
    fallbackSpecs.map((s) => s.name),
    ["iva-tools", "plugin-chrome-browser-chrome"],
  );
  const excludeEnv = fallbackSpecs[0].env.find(
    (e) => e.name === "IVA_BROKER_EXCLUDE_CONNECTIONS",
  );
  assert.equal(excludeEnv?.value, "mcp-chrome-browser--chrome");
  runDirectPlugins(fallbackSpecs);
  assert.equal(readPids().length, 2, "one new stdio child after proxy shutdown");

  // Also verify closed port with no proxy running falls back cleanly.
  const deadPort = await closedLoopbackPort();
  writeFileSync(
    join(dataDir, "custom", "plugins.json"),
    JSON.stringify({
      version: 1,
      plugins: [
        {
          name: "chrome-browser",
          enabled: true,
          trusted: true,
          source: "local",
          installedAt: "2026-12-15T00:00:00Z",
          mcp: { chrome: { port: deadPort } },
        },
      ],
    }),
    "utf8",
  );
  const deadPortSpecs = await activeBrokerStorage.run(
    {
      brokerUrl: "http://127.0.0.1:8723",
      brokerToken: "tok-dead",
      sessionId: "sess-437-dead",
      turnId: "turn-437-dead",
      compactionEpoch: 0,
    },
    () =>
      resolveAntigravityMcpServers({
        ...process.env,
        ASSISTANT_DATA_DIR: dataDir,
        ASSISTANT_VAULT_DIR: vaultDir,
      }),
  );
  assert.deepEqual(
    deadPortSpecs.map((s) => s.name),
    ["iva-tools", "plugin-chrome-browser-chrome"],
  );
});

test("#437: 111-tool plugin stays within agy 62KB schema budget without evicting other connections and stays callable via connection_search + connection_call", async (t) => {
  const spillDir = mkdtempSync(join(tmpdir(), "iva-437-schema-budget-"));
  t.after(() => rmSync(spillDir, { recursive: true, force: true }));

  const app = await loadAgentApp(ROOT);
  const executedMcp: McpToolExecutionContext[] = [];
  const broker = new ToolBroker({
    spillDir,
    mcpToolExecutor: (ctx) => {
      executedMcp.push(ctx);
      return ctx.invoke();
    },
  });
  for (const [name, tool] of app.tools.entries()) {
    broker.registerTool(name, tool);
  }
  // Register oversized 111-tool telegram-userbot BEFORE smaller directTools chrome connection
  // to prove ordering does not let the large catalog crowd out opted-in direct connections.
  broker.registerMcpServer(makeUserbot111Server());
  const directChrome = makeChromeConnectionServer("chrome");
  broker.registerMcpServer({
    ...directChrome,
    definition: { ...directChrome.definition, directTools: true },
  });

  // Measure the actual ACP list on each revision without overriding the broker budget.
  const compactTools = await broker.listTools({
    compact: true,
    excludeNativeHostTools: true,
    maxToolNameLength: ACP_MAX_IVA_TOOL_NAME_LENGTH,
  });
  const afterBytes = totalSchemaBytes(compactTools);
  t.diagnostic(`ACP: ${compactTools.length} schemas, ${afterBytes}B`);
  assert.ok(
    afterBytes < AGY_EAGER_MCP_BUDGET_BYTES,
    `compact ACP schemas ${afterBytes}B exceeded agy ${AGY_EAGER_MCP_BUDGET_BYTES}B budget`,
  );
  assert.ok(afterBytes <= COMPACT_MAX_TOTAL_SCHEMA_BYTES);

  const packed = packAgyEagerBudget(
    compactTools.map((tool) => ({
      id: `${IVA_TOOLS_MCP_PREFIX}${tool.name}`,
      bytes: totalSchemaBytes([tool]),
    })),
    AGY_EAGER_MCP_BUDGET_BYTES,
  );
  assert.equal(
    packed.dropped.size,
    0,
    `expected zero evicted tools in agy budget, dropped: ${[...packed.dropped].join(", ")}`,
  );

  const names = new Set(compactTools.map((tool) => tool.name));
  // Smaller chrome connection and core tools survive intact.
  assert.ok(names.has("tasks"));
  assert.ok(names.has("goal"));
  assert.ok(names.has("connection_search"));
  assert.ok(names.has("connection_call"));
  assert.ok(names.has("connection__chrome__navigate_page"));
  assert.ok(names.has("connection__chrome__take_snapshot"));
  // Oversized 111-tool telegram-userbot is deferred instead of dumped eagerly.
  assert.equal(
    compactTools.some((tool) =>
      tool.name.startsWith("connection__telegram-userbot__"),
    ),
    false,
  );
  const searchSpec = compactTools.find(
    (tool) => tool.name === "connection_search",
  )!;
  assert.match(searchSpec.description, /telegram-userbot/u);

  // Discover deferred telegram-userbot tool via connection_search and invoke via connection_call.
  const grant = broker.issueGrant({
    sessionId: "sess-437-budget",
    turnId: "turn-437-budget",
    auth: null,
    channelKind: "http",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => {},
  });
  const searchRes = await broker.executeTool(grant, "connection_search", {
    query: "telegram-userbot tg_op_042",
  });
  assert.equal(searchRes.isError, false);
  const matches = (
    searchRes.output as {
      matches: Array<{ name: string; inputSchema: Record<string, unknown> }>;
    }
  ).matches;
  assert.ok(
    matches.some((m) => m.name === "connection__telegram-userbot__tg_op_042"),
  );

  const callRes = await broker.executeTool(grant, "connection_call", {
    name: "connection__telegram-userbot__tg_op_042",
    arguments: { chat_id: "123", limit: 5 },
  });
  assert.equal(callRes.isError, false);
  assert.deepEqual(callRes.output, {
    ok: true,
    connectionName: "telegram-userbot",
    toolName: "tg_op_042",
    args: { chat_id: "123", limit: 5 },
  });
  assert.equal(executedMcp.length, 1);
  assert.equal(executedMcp[0].connectionName, "telegram-userbot");
  assert.equal(executedMcp[0].remoteTool, "tg_op_042");
  assert.equal(
    executedMcp[0].qualifiedName,
    "connection__telegram-userbot__tg_op_042",
  );

  // Helpful errors on bad connection_call inputs.
  const emptyName = await broker.executeTool(grant, "connection_call", {});
  assert.equal(emptyName.isError, true);
  assert.match(JSON.stringify(emptyName.output), /connection_search/u);
  const unknownTarget = await broker.executeTool(grant, "connection_call", {
    name: "memory_search",
  });
  assert.equal(unknownTarget.isError, true);
  assert.match(JSON.stringify(unknownTarget.output), /connection_search/u);
});

test("#437 property: compact listTools never exceeds budget and keeps every deferred tool callable", async (t) => {
  const spillDir = mkdtempSync(join(tmpdir(), "iva-437-prop-"));
  t.after(() => rmSync(spillDir, { recursive: true, force: true }));

  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.record({
          name: fc
            .stringMatching(/^[a-z][a-z0-9-]{1,10}$/u)
            .filter((s) => !s.includes("--")),
          toolCount: fc.integer({ min: 1, max: 60 }),
          propCount: fc.integer({ min: 1, max: 12 }),
        }),
        { minLength: 1, maxLength: 6 },
      ),
      async (rawServers) => {
        const uniqueServers = new Map<
          string,
          { name: string; toolCount: number; propCount: number }
        >();
        for (const s of rawServers) uniqueServers.set(s.name, s);

        const broker = new ToolBroker({ spillDir });
        for (const s of uniqueServers.values()) {
          const properties: Record<string, unknown> = {};
          for (let p = 0; p < s.propCount; p += 1) {
            properties[`field_${p}`] = { type: "string" };
          }
          const tools = Array.from({ length: s.toolCount }, (_, idx) => ({
            connectionName: s.name,
            toolName: `op_${idx}`,
            qualifiedName: `connection__${s.name}__op_${idx}`,
            description: `Action ${idx} on ${s.name}`,
            inputSchema: { type: "object", properties },
          }));
          broker.registerMcpServer({
            name: s.name,
            definition: {
              __eveKind: "mcp-connection",
              url: "http://127.0.0.1:0/mcp",
            },
            listTools: () => Promise.resolve(tools),
            callTool: (toolName, args) =>
              Promise.resolve({ ok: true, server: s.name, toolName, args }),
          });
        }

        const listed = await broker.listTools({
          compact: true,
          excludeNativeHostTools: true,
          maxToolNameLength: ACP_MAX_IVA_TOOL_NAME_LENGTH,
        });
        const bytes = totalSchemaBytes(listed);
        assert.ok(
          bytes <= COMPACT_MAX_TOTAL_SCHEMA_BYTES,
          `compact listTools emitted ${bytes}B > ${COMPACT_MAX_TOTAL_SCHEMA_BYTES}B`,
        );
        const listedNames = new Set(listed.map((tool) => tool.name));
        for (const tool of listed) {
          assert.match(`${IVA_TOOLS_MCP_PREFIX}${tool.name}`, ACP_TOOL_ID_RE);
        }

        const grant = broker.issueGrant({
          sessionId: "sess-prop",
          turnId: "turn-prop",
          auth: null,
          channelKind: "http",
          abortController: new AbortController(),
          skills: new Map(),
          emit: () => {},
        });
        for (const s of uniqueServers.values()) {
          const sample = `connection__${s.name}__op_0`;
          if (!listedNames.has(sample)) {
            assert.ok(
              listedNames.has("connection_call"),
              `deferred tool ${sample} requires connection_call in tools/list`,
            );
            const res = await broker.executeTool(grant, "connection_call", {
              name: sample,
              arguments: {},
            });
            assert.equal(res.isError, false);
          }
        }
      },
    ),
    { numRuns: 25 },
  );
});
