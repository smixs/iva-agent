/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// Обещание eve (R290-5 / I-75 / T2437): MCP-связь с подчёркиванием в имени файла
// (data/custom/agent/connections/my_crm.ts) видна модели и вызывается через ToolBroker.
// Разбор имени connection__<server>__<tool> опирается на список известных связей,
// а не на запрещающую `_` регулярку, поэтому работают `_`, `-`, `--`, `__` в имени
// инструмента и неоднозначные префиксы.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { defineMcpClientConnection } from "eve/connections";
import {
  createMcpConnectionClient,
  type ConnectedMcpServer,
  type McpToolMetadata,
} from "eve/core/mcp-client";
import { ToolBroker } from "eve/core/tool-broker";

interface RecordedCall {
  readonly serverName: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
}

function fakeMcpServer(
  name: string,
  toolNames: readonly string[],
  calls: RecordedCall[],
): ConnectedMcpServer {
  const tools: McpToolMetadata[] = toolNames.map((toolName) => ({
    connectionName: name,
    toolName,
    qualifiedName: `connection__${name}__${toolName}`,
    description: `${name}:${toolName}`,
    inputSchema: { type: "object", properties: {} },
  }));
  return {
    name,
    definition: defineMcpClientConnection({ url: `http://127.0.0.1/mcp/${name}` }),
    listTools: () => Promise.resolve(tools),
    callTool: (toolName, args) => {
      calls.push({ serverName: name, toolName, args });
      return Promise.resolve({ ok: true, server: name, tool: toolName, args });
    },
  };
}

function grantFor(broker: ToolBroker) {
  return broker.issueGrant({
    sessionId: "s-mcp-underscore",
    turnId: "t-mcp-underscore",
    auth: null,
    channelKind: "test",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => {},
  });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

async function startStatelessMcpServer(
  t: TestContext,
  toolNames: readonly string[],
): Promise<{ readonly url: string; readonly called: Array<{ name: string; arguments: unknown }> }> {
  const called: Array<{ name: string; arguments: unknown }> = [];
  const server = createServer((req, res) => {
    void (async () => {
      const body = await readJsonBody(req);
      const id = body.id;
      const method = typeof body.method === "string" ? body.method : "";
      if (method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "test-crm", version: "1.0.0" },
            },
          }),
        );
        return;
      }
      if (method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              tools: toolNames.map((name) => ({
                name,
                description: `Tool ${name}`,
                inputSchema: { type: "object", properties: {} },
              })),
            },
          }),
        );
        return;
      }
      if (method === "tools/call") {
        const params = (body.params ?? {}) as { name?: string; arguments?: unknown };
        called.push({ name: String(params.name ?? ""), arguments: params.arguments });
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `pong:${String(params.name ?? "")}` }],
            },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/mcp`, called };
}

test("MCP connection with underscore in name is discoverable and callable end-to-end", async (t) => {
  const remote = await startStatelessMcpServer(t, ["ping", "users__list"]);
  const broker = new ToolBroker({ spillDir: join(tmpdir(), "iva-mcp-underscore-e2e") });
  broker.registerMcpServer(
    createMcpConnectionClient("my_crm", defineMcpClientConnection({ url: remote.url })),
  );

  // ADR-0035: MCP connections stay lazy behind connection_search + connection_call by default.
  const listed = await broker.listTools();
  assert.ok(listed.some((spec) => spec.name === "connection_search"));
  assert.ok(listed.some((spec) => spec.name === "connection_call"));
  assert.equal(listed.some((spec) => spec.name === "connection__my_crm__ping"), false);

  const grant = grantFor(broker);
  const search = await broker.executeTool(grant, "connection_search", { query: "ping" });
  assert.equal(search.isError, false);
  const matches = (search.output as { matches: Array<{ name: string }> }).matches;
  assert.ok(matches.some((m) => m.name === "connection__my_crm__ping"));

  const pingRes = await broker.executeTool(grant, "connection__my_crm__ping", { id: 1 });
  assert.equal(pingRes.isError, false);
  assert.deepEqual(pingRes.output, { content: [{ type: "text", text: "pong:ping" }] });

  const nestedRes = await broker.executeTool(grant, "connection__my_crm__users__list", { page: 2 });
  assert.equal(nestedRes.isError, false);
  assert.deepEqual(nestedRes.output, { content: [{ type: "text", text: "pong:users__list" }] });

  assert.deepEqual(remote.called, [
    { name: "ping", arguments: { id: 1 } },
    { name: "users__list", arguments: { page: 2 } },
  ]);
});

test("ToolBroker dispatches _, -, --, and __ inside tool names by registered connections", async () => {
  const calls: RecordedCall[] = [];
  const broker = new ToolBroker({ spillDir: join(tmpdir(), "iva-mcp-underscore-dispatch") });
  broker.registerMcpServer(fakeMcpServer("my_crm", ["ping", "users__list", "_private"], calls));
  broker.registerMcpServer(fakeMcpServer("my_crm_v2", ["ping"], calls));
  broker.registerMcpServer(fakeMcpServer("telegram-userbot", ["list_chats", "admin__ban"], calls));
  broker.registerMcpServer(
    fakeMcpServer("mcp-magnific--magnific", ["images_generate", "v2__upscale"], calls),
  );

  const grant = grantFor(broker);
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ["connection__my_crm__ping", "my_crm", "ping"],
    ["connection__my_crm__users__list", "my_crm", "users__list"],
    ["connection__my_crm___private", "my_crm", "_private"],
    ["connection__my_crm_v2__ping", "my_crm_v2", "ping"],
    ["connection__telegram-userbot__list_chats", "telegram-userbot", "list_chats"],
    ["connection__telegram-userbot__admin__ban", "telegram-userbot", "admin__ban"],
    [
      "connection__mcp-magnific--magnific__images_generate",
      "mcp-magnific--magnific",
      "images_generate",
    ],
    [
      "connection__mcp-magnific--magnific__v2__upscale",
      "mcp-magnific--magnific",
      "v2__upscale",
    ],
  ];

  for (const [qualifiedName, expectedServer, expectedTool] of cases) {
    const res = await broker.executeTool(grant, qualifiedName, { q: expectedTool });
    assert.equal(res.isError, false, `expected success for ${qualifiedName}: ${JSON.stringify(res.output)}`);
    assert.deepEqual(res.output, {
      ok: true,
      server: expectedServer,
      tool: expectedTool,
      args: { q: expectedTool },
    });
  }

  assert.equal(calls.length, cases.length);
});

test("ambiguous __ split is resolved by registered connections and their advertised tools", async () => {
  // Case A: only server "a__b" is registered (double underscore in server name)
  {
    const calls: RecordedCall[] = [];
    const broker = new ToolBroker({ spillDir: join(tmpdir(), "iva-mcp-ambig-a") });
    broker.registerMcpServer(fakeMcpServer("a__b", ["ping"], calls));
    const res = await broker.executeTool(grantFor(broker), "connection__a__b__ping", {});
    assert.equal(res.isError, false);
    assert.deepEqual(calls, [{ serverName: "a__b", toolName: "ping", args: {} }]);
  }

  // Case B: only server "a" is registered (double underscore in tool name)
  {
    const calls: RecordedCall[] = [];
    const broker = new ToolBroker({ spillDir: join(tmpdir(), "iva-mcp-ambig-b") });
    broker.registerMcpServer(fakeMcpServer("a", ["b__ping"], calls));
    const res = await broker.executeTool(grantFor(broker), "connection__a__b__ping", {});
    assert.equal(res.isError, false);
    assert.deepEqual(calls, [{ serverName: "a", toolName: "b__ping", args: {} }]);
  }

  // Case C: both "a" and "a__b" are registered; advertised tools decide
  {
    const calls: RecordedCall[] = [];
    const broker = new ToolBroker({ spillDir: join(tmpdir(), "iva-mcp-ambig-c") });
    broker.registerMcpServer(fakeMcpServer("a", ["b__ping"], calls));
    broker.registerMcpServer(fakeMcpServer("a__b", ["other"], calls));

    const resA = await broker.executeTool(grantFor(broker), "connection__a__b__ping", {});
    assert.equal(resA.isError, false);
    assert.deepEqual(calls[0], { serverName: "a", toolName: "b__ping", args: {} });

    const resB = await broker.executeTool(grantFor(broker), "connection__a__b__other", {});
    assert.equal(resB.isError, false);
    assert.deepEqual(calls[1], { serverName: "a__b", toolName: "other", args: {} });
  }
});

test("unconfigured MCP connections and regular tools keep distinct error behavior", async () => {
  const broker = new ToolBroker({ spillDir: join(tmpdir(), "iva-mcp-unconfigured") });
  broker.registerTool("connection__search", {
    __eveKind: "tool",
    description: "Regular tool with one __",
    inputSchema: { type: "object", properties: {} },
    execute: () => Promise.resolve({ regular: true }),
  });

  const grant = grantFor(broker);

  const regular = await broker.executeTool(grant, "connection__search", {});
  assert.equal(regular.isError, false);
  assert.deepEqual(regular.output, { regular: true });

  const missingUnderscore = await broker.executeTool(grant, "connection__missing_crm__ping", {});
  assert.equal(missingUnderscore.isError, true);
  assert.deepEqual(missingUnderscore.output, {
    error: 'MCP connection "missing_crm" is not configured',
  });

  const missingDash = await broker.executeTool(grant, "connection__missing-crm__ping", {});
  assert.equal(missingDash.isError, true);
  assert.deepEqual(missingDash.output, {
    error: 'MCP connection "missing-crm" is not configured',
  });

  const unknown = await broker.executeTool(grant, "connection__only_one_sep", {});
  assert.equal(unknown.isError, true);
  assert.deepEqual(unknown.output, {
    error: "Unknown tool: connection__only_one_sep",
  });
});
