/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns test registrations. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MCP_SCHEMA_URL, PLUGIN_SCHEMA_URL } from "#lib/plugin-reader.ts";
import { resolveAntigravityMcpServers } from "#provider.ts";
import {
  loadAgentApp,
  startIvaServer,
} from "../packages/iva-core/src/server.ts";
import { ToolBroker } from "../packages/iva-core/src/tool-broker.ts";
import { activeBrokerStorage } from "../packages/iva-core/src/tool-loop.ts";
import type { ConnectedMcpServer } from "../packages/iva-core/src/mcp-client.ts";
import {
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

function makeFakeMcpServer(
  connectionName: string,
  toolNames: readonly string[],
): ConnectedMcpServer {
  return {
    name: connectionName,
    definition: {
      __eveKind: "mcp-connection",
      url: "http://127.0.0.1:0/mcp",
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
  // Register a non-direct MCP connection with one short tool (<=64) and one overlong tool (>64).
  srv.broker.registerMcpServer(
    makeFakeMcpServer("crm", [
      "ping",
      "this_tool_name_is_far_too_long_for_antigravity_acp_64_char_limit",
    ]),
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

  // Non-ACP direct path (compact: false, no exclusions) still sees Magnific tools via ToolBroker.
  const directList = await srv.broker.listTools({ compact: false });
  assert.ok(
    directList.some((tool) =>
      tool.name.startsWith("connection__mcp-magnific--magnific__"),
    ),
    "non-ACP broker.listTools must still expose plugin MCP connections",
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
