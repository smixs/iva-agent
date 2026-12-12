/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// Связи MCP в iva-core против сервера с требованиями services/mcp-proxy/proxy.ts:
// без `initialize` и `Mcp-Session-Id` он отвечает 400, сессия одна, новая отнимает
// сервер у старой. Связь берётся из того же текста, что пишет сборка плагинов
// (scripts/lib/plugin-build.ts:connectionSource) — с токеном и верхнеуровневыми headers.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  isInitializeRequest,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  defineMcpClientConnection,
  type McpConnectionDefinition,
} from "eve/connections";
import { createMcpConnectionClient } from "eve/core/mcp-client";
import { ToolBroker } from "eve/core/tool-broker";
import { connectionSource } from "./lib/plugin-build.ts";
import { pluginEnvFile, pluginTokenFile } from "../agent/lib/plugin-store.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "proxy-token";

interface Seen {
  readonly method: string;
  readonly headers: IncomingHttpHeaders;
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

/** Сервер с порядком proxy.ts:233-316: bearer, `initialize` открывает сессию, без неё — 400. */
async function startProxyLike(t: TestContext) {
  const seen: Seen[] = [];
  let session: StreamableHTTPServerTransport | null = null;

  async function openSession(): Promise<StreamableHTTPServerTransport> {
    const previous = session;
    const mcp = new Server(
      { name: "fake-plugin", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    mcp.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [
        {
          name: "images_generate",
          description: "Generate images from a prompt",
          inputSchema: {
            type: "object",
            properties: { prompt: { type: "string" } },
          },
        },
      ],
    }));
    mcp.setRequestHandler(CallToolRequestSchema, (request) => ({
      content: [{ type: "text", text: `called ${request.params.name}` }],
    }));
    const http = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });
    await mcp.connect(http);
    session = http;
    if (previous) await previous.close();
    return http;
  }

  const server = createServer((request, response) => {
    void (async () => {
      if (request.headers.authorization !== `Bearer ${TOKEN}`) {
        response
          .writeHead(401, { "content-type": "application/json" })
          .end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const body = await readBody(request);
      seen.push({
        method: String((body as { method?: unknown }).method),
        headers: request.headers,
      });
      const http = isInitializeRequest(body) ? await openSession() : session;
      if (!http) {
        response
          .writeHead(400, { "content-type": "application/json" })
          .end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: "Bad Request: Server not initialized",
              },
              id: null,
            }),
          );
        return;
      }
      await http.handleRequest(request, response, body);
    })();
  });
  await new Promise<void>((settle) => server.listen(0, "127.0.0.1", settle));
  t.after(async () => {
    await session?.close();
    server.closeAllConnections();
    await new Promise((settle) => server.close(settle));
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/mcp`, seen };
}

/** Связь плагина ровно в том виде, что пишет сборка: файл connectionSource, импорт как на бою. */
async function builtPluginConnection(
  t: TestContext,
  url: string,
): Promise<McpConnectionDefinition> {
  const dir = mkdtempSync(join(tmpdir(), "iva-mcp-handshake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, "data");
  const previous = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = data;
  t.after(() => {
    if (previous === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = previous;
  });
  const tokenFile = pluginTokenFile(data, "magnific", "magnific");
  mkdirSync(dirname(tokenFile), { recursive: true });
  writeFileSync(tokenFile, `${TOKEN}\n`);
  const envFile = pluginEnvFile(data, "magnific");
  mkdirSync(dirname(envFile), { recursive: true });
  writeFileSync(envFile, "MAGNIFIC_KEY=key-from-env\n");

  const source = connectionSource({
    plugin: "magnific",
    server: "magnific",
    description: 'MCP server "magnific" of the plugin magnific',
    url,
    tokenFile: true,
    headers: { "X-Magnific-Key": "${MAGNIFIC_KEY}", "X-Plain": "yes" },
  })
    .replace(
      '"eve/connections"',
      JSON.stringify(
        pathToFileURL(join(ROOT, "packages/iva-core/src/connections.ts")).href,
      ),
    )
    .replaceAll(/"\.\.\/lib\/([a-z-]+\.ts)"/gu, (_, file: string) =>
      JSON.stringify(pathToFileURL(join(ROOT, "agent/lib", file)).href),
    );
  assert.match(
    source,
    /^ {2}headers: \{$/mu,
    "the build writes top-level headers",
  );
  const file = join(dir, "mcp-magnific--magnific.ts");
  writeFileSync(file, source);
  const loaded = (await import(pathToFileURL(file).href)) as {
    default: McpConnectionDefinition;
  };
  return loaded.default;
}

function grantFor(broker: ToolBroker) {
  return broker.issueGrant({
    sessionId: "s1",
    turnId: "t1",
    auth: null,
    channelKind: "test",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => {},
  });
}

test("connection_search finds the tools of a connection behind a session-mode MCP server", async (t) => {
  const fake = await startProxyLike(t);
  const definition = await builtPluginConnection(t, fake.url);
  const broker = new ToolBroker({
    spillDir: join(tmpdir(), "iva-mcp-handshake-spill"),
  });
  broker.registerMcpServer(
    createMcpConnectionClient("mcp-magnific--magnific", definition),
  );

  const { output, isError } = await broker.executeTool(
    grantFor(broker),
    "connection_search",
    {
      query: "generate images",
      limit: 20,
    },
  );
  assert.equal(isError, false);
  const names = (output as { matches: { name: string }[] }).matches.map(
    (m) => m.name,
  );
  assert.deepEqual(names, [
    "connection__mcp-magnific--magnific__images_generate",
  ]);

  // Рукопожатие по жизненному циклу MCP, дальше — в открытой сессии.
  assert.deepEqual(
    fake.seen.map((s) => s.method),
    ["initialize", "notifications/initialized", "tools/list"],
  );
  assert.equal(fake.seen[0]?.headers["mcp-session-id"], undefined);
  const sessionId = fake.seen[1]?.headers["mcp-session-id"];
  assert.ok(
    sessionId,
    "the session id from initialize goes back to the server",
  );
  assert.equal(fake.seen[2]?.headers["mcp-session-id"], sessionId);
  assert.ok(fake.seen[2]?.headers["mcp-protocol-version"]);

  // Верхнеуровневые headers (функции из env плагина и строки) — в каждом запросе.
  for (const request of fake.seen) {
    assert.equal(
      request.headers["x-magnific-key"],
      "key-from-env",
      request.method,
    );
    assert.equal(request.headers["x-plain"], "yes", request.method);
    assert.equal(
      request.headers.authorization,
      `Bearer ${TOKEN}`,
      request.method,
    );
  }
});

test("tools/call runs in the session and opens a new one once the server drops it", async (t) => {
  const fake = await startProxyLike(t);
  const definition = await builtPluginConnection(t, fake.url);
  const client = createMcpConnectionClient(
    "mcp-magnific--magnific",
    definition,
  );

  assert.deepEqual(
    await client.callTool("images_generate", { prompt: "cat" }),
    {
      content: [{ type: "text", text: "called images_generate" }],
    },
  );
  const first = fake.seen.at(-1)?.headers["mcp-session-id"];

  // Другой клиент открыл свою сессию (рестарт агента): прокси закрыл нашу, ответ 404.
  await createMcpConnectionClient("other", definition).listTools();
  assert.deepEqual(
    await client.callTool("images_generate", { prompt: "dog" }),
    {
      content: [{ type: "text", text: "called images_generate" }],
    },
  );

  const calls = fake.seen.filter((s) => s.method === "tools/call");
  assert.equal(
    calls.length,
    3,
    "the call refused for a lost session is sent once more",
  );
  assert.equal(calls[0]?.headers["mcp-session-id"], first);
  const last = calls.at(-1)?.headers["mcp-session-id"];
  assert.ok(last && last !== first, "the repeat goes in a fresh session");
  assert.equal(fake.seen.filter((s) => s.method === "initialize").length, 3);
});

test("a tools/list failure lands in the journal with the connection name and the HTTP code", async (t) => {
  const fake = await startProxyLike(t);
  const errors = t.mock.method(console, "error", () => {});
  const client = createMcpConnectionClient(
    "telegram-userbot",
    defineMcpClientConnection({
      url: fake.url,
      auth: { getToken: () => Promise.resolve({ token: "wrong" }) },
    }),
  );

  assert.deepEqual(await client.listTools(), []);
  assert.deepEqual(
    await client.listTools(),
    [],
    "a dead connection does not take the tool list down",
  );
  const lines = errors.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(
    lines.length,
    1,
    "the same failure is logged once, not at every model step",
  );
  assert.match(
    lines[0] ?? "",
    /MCP connection "telegram-userbot": tools\/list failed: .*HTTP 401/u,
  );
});

async function loadUserbotConnection(
  t: TestContext,
  port: number,
): Promise<{
  readonly dataDir: string;
  readonly definition: McpConnectionDefinition;
}> {
  const dir = mkdtempSync(join(tmpdir(), "iva-userbot-unconfigured-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true });

  const prevData = process.env.ASSISTANT_DATA_DIR;
  const prevPort = process.env.TELEGRAM_MCP_PORT;
  const prevToken = process.env.TELEGRAM_MCP_TOKEN;
  process.env.ASSISTANT_DATA_DIR = dataDir;
  process.env.TELEGRAM_MCP_PORT = String(port);
  delete process.env.TELEGRAM_MCP_TOKEN;
  t.after(() => {
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    if (prevPort === undefined) delete process.env.TELEGRAM_MCP_PORT;
    else process.env.TELEGRAM_MCP_PORT = prevPort;
    if (prevToken === undefined) delete process.env.TELEGRAM_MCP_TOKEN;
    else process.env.TELEGRAM_MCP_TOKEN = prevToken;
  });

  const moduleUrl = new URL(
    "../agent/connections/telegram-userbot.ts",
    import.meta.url,
  );
  moduleUrl.searchParams.set("case", randomUUID());
  const loaded = (await import(moduleUrl.href)) as {
    default: McpConnectionDefinition;
  };
  return { dataDir, definition: loaded.default };
}

async function closedLoopbackPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((settle) => probe.listen(0, "127.0.0.1", settle));
  const { port } = probe.address() as AddressInfo;
  await new Promise((settle) => probe.close(settle));
  return port;
}

test("unconfigured telegram-userbot logs one setup warning without ECONNREFUSED errors or 10-minute repeats", async (t) => {
  const port = await closedLoopbackPort();
  const { definition } = await loadUserbotConnection(t, port);
  const errors = t.mock.method(console, "error", () => {});
  const warns = t.mock.method(console, "warn", () => {});
  let now = 1_700_000_000_000;
  t.mock.method(Date, "now", () => now);

  const client = createMcpConnectionClient("telegram-userbot", definition);

  assert.deepEqual(await client.listTools(), []);
  now += 11 * 60_000;
  assert.deepEqual(await client.listTools(), []);
  now += 60 * 60_000;
  assert.deepEqual(await client.listTools(), []);

  assert.equal(
    errors.mock.calls.length,
    0,
    "unconfigured opt-in userbot must not emit console.error ECONNREFUSED noise",
  );
  const warnLines = warns.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(
    warnLines.length,
    1,
    "unconfigured warning is logged once without repeating every 10 minutes",
  );
  assert.match(
    warnLines[0] ?? "",
    /MCP connection "telegram-userbot": userbot не настроен: iva userbot setup/u,
  );
  await assert.rejects(
    () => client.callTool("list_chats", {}),
    /MCP connection "telegram-userbot": userbot не настроен: iva userbot setup/u,
  );
});

test("telegram-userbot connects without restart once setup writes telegram-userbot.token", async (t) => {
  const fake = await startProxyLike(t);
  const fakePort = Number(new URL(fake.url).port);
  const { dataDir, definition } = await loadUserbotConnection(t, fakePort);
  const errors = t.mock.method(console, "error", () => {});
  const warns = t.mock.method(console, "warn", () => {});

  const client = createMcpConnectionClient("telegram-userbot", definition);

  assert.deepEqual(await client.listTools(), []);
  assert.equal(
    fake.seen.length,
    0,
    "unconfigured connection does not probe the port before setup",
  );
  assert.equal(warns.mock.calls.length, 1);
  assert.equal(errors.mock.calls.length, 0);

  writeFileSync(join(dataDir, "telegram-userbot.token"), `${TOKEN}\n`);
  const tools = await client.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.qualifiedName),
    ["connection__telegram-userbot__images_generate"],
  );
  assert.equal(errors.mock.calls.length, 0);
});
