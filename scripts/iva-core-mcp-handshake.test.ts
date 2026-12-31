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

/** Ждёт, пока условие станет истинным; жёсткий предел — не зависнуть на сломанном сценарии. */
async function waitFor(condition: () => boolean): Promise<void> {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > 5_000) throw new Error("waitFor timed out");
    await new Promise((settle) => setTimeout(settle, 5));
  }
}

/**
 * Мини-сервер MCP для проверок одновременных чтений: задержка, отказ, потеря сеанса и смена
 * каталога по требованию. Ответы `initialize`/`tools/list`/`tools/call` — минимальные и
 * похожие на `services/mcp-proxy/proxy.ts`.
 */
async function startCoalesceServer(t: TestContext) {
  const state = {
    tools: [{ name: "alpha", description: "A", inputSchema: { type: "object", properties: {} } }],
    listCalls: 0,
    callCalls: 0,
    inFlight: 0,
    maxInFlight: 0,
    delayMs: 0,
    failLists: 0,
    dropSession: false,
    sessionId: "s1",
    listHeaders: [] as IncomingHttpHeaders[],
    listSessionIds: [] as Array<string | undefined>,
  };
  const server = createServer((request, response) => {
    void (async () => {
      const body = (await readBody(request)) as { method?: unknown; id?: unknown };
      const method = String(body.method);
      if (method === "initialize") {
        response
          .writeHead(200, { "content-type": "application/json", "mcp-session-id": state.sessionId })
          .end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2025-06-18" },
            }),
          );
        return;
      }
      if (method === "notifications/initialized") {
        response.writeHead(202).end();
        return;
      }
      if (method === "tools/list") {
        state.listCalls += 1;
        state.listHeaders.push(request.headers);
        state.listSessionIds.push(request.headers["mcp-session-id"] as string | undefined);
        state.inFlight += 1;
        state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
        try {
          if (state.delayMs > 0) {
            await new Promise((settle) => setTimeout(settle, state.delayMs));
          }
          if (state.failLists > 0) {
            state.failLists -= 1;
            response.writeHead(503).end("unavailable");
            return;
          }
          if (state.dropSession) {
            response
              .writeHead(404, { "content-type": "application/json" })
              .end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: body.id,
                  error: { code: -32001, message: "session lost" },
                }),
              );
            return;
          }
          response
            .writeHead(200, { "content-type": "application/json" })
            .end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { tools: state.tools },
              }),
            );
        } finally {
          state.inFlight -= 1;
        }
        return;
      }
      if (method === "tools/call") {
        state.callCalls += 1;
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: "called" }] },
            }),
          );
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    })();
  });
  await new Promise<void>((settle) => server.listen(0, "127.0.0.1", settle));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((settle) => server.close(settle));
  });
  const { port } = server.address() as AddressInfo;
  return { state, url: `http://127.0.0.1:${port}/mcp` };
}

function coalesceBroker(client: ReturnType<typeof createMcpConnectionClient>) {
  const dir = mkdtempSync(join(tmpdir(), "iva-mcp-coalesce-"));
  const broker = new ToolBroker({ spillDir: dir });
  broker.registerMcpServer(client);
  return { broker, dir };
}

function searchForAlpha(broker: ToolBroker, grant: ReturnType<ToolBroker["issueGrant"]>) {
  return broker.executeTool(grant, "connection_search", { query: "alpha" });
}

function matchNames(result: { readonly output: unknown }) {
  return (result.output as { matches: { name: string }[] }).matches.map((match) => match.name);
}

test("eight concurrent connection_search calls share one tools/list", async (t) => {
  const fake = await startCoalesceServer(t);
  fake.state.delayMs = 40;
  const client = createMcpConnectionClient(
    "mcp-magnific--magnific",
    defineMcpClientConnection({ url: fake.url }),
  );
  const { broker, dir } = coalesceBroker(client);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const grant = grantFor(broker);

  const results = await Promise.all(
    Array.from({ length: 8 }, () => searchForAlpha(broker, grant)),
  );

  for (const result of results) {
    assert.equal(result.isError, false);
    assert.deepEqual(matchNames(result), ["connection__mcp-magnific--magnific__alpha"]);
  }
  assert.equal(fake.state.listCalls, 1, "eight concurrent readers share one tools/list");
  assert.equal(fake.state.maxInFlight, 1, "the shared request does not overlap");
});

test("concurrent readers of two clients keep separate tools/list requests", async (t) => {
  const fake = await startCoalesceServer(t);
  fake.state.delayMs = 30;
  const definition = defineMcpClientConnection({ url: fake.url, headers: { "x-key": "same" } });
  const one = createMcpConnectionClient("mcp-magnific--magnific", definition);
  const two = createMcpConnectionClient("mcp-magnific--magnific", definition);
  const first = coalesceBroker(one);
  const second = coalesceBroker(two);
  t.after(() => {
    rmSync(first.dir, { recursive: true, force: true });
    rmSync(second.dir, { recursive: true, force: true });
  });

  const results = await Promise.all([
    searchForAlpha(first.broker, grantFor(first.broker)),
    searchForAlpha(second.broker, grantFor(second.broker)),
  ]);

  for (const result of results) {
    assert.equal(result.isError, false);
    assert.deepEqual(matchNames(result), ["connection__mcp-magnific--magnific__alpha"]);
  }
  assert.equal(fake.state.listCalls, 2, "each client sends its own tools/list");
});

test("a key changed while a tools/list is in flight gets its own request", async (t) => {
  const fake = await startCoalesceServer(t);
  fake.state.delayMs = 40;
  let key = "first";
  const client = createMcpConnectionClient(
    "mcp-magnific--magnific",
    defineMcpClientConnection({ url: fake.url, headers: { "x-key": () => key } }),
  );
  const { broker, dir } = coalesceBroker(client);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const grant = grantFor(broker);

  const first = searchForAlpha(broker, grant);
  await waitFor(() => fake.state.inFlight > 0);
  key = "second";
  const second = searchForAlpha(broker, grant);
  const [a, b] = await Promise.all([first, second]);

  assert.equal(a.isError, false);
  assert.equal(b.isError, false);
  assert.equal(fake.state.listCalls, 2, "the changed key is its own tools/list");
  assert.deepEqual(
    fake.state.listHeaders.map((headers) => headers["x-key"]),
    ["first", "second"],
  );
});

test("the shared tools/list reply is dated from its start, not from its answer", async (t) => {
  const fake = await startCoalesceServer(t);
  fake.state.delayMs = 60;
  let now = 1_700_000_000_000;
  const client = createMcpConnectionClient(
    "mcp-magnific--magnific",
    defineMcpClientConnection({ url: fake.url }),
  );
  const { broker, dir } = coalesceBroker(client);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const grant = grantFor(broker);

  const clock = t.mock.method(Date, "now", () => now);
  t.after(() => clock.mock.restore());

  const first = searchForAlpha(broker, grant);
  await waitFor(() => fake.state.inFlight > 0);
  const second = searchForAlpha(broker, grant);
  // The reply lands 60 ms later, so the cache is dated from the start, not from here.
  now += 20_000;
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.isError, false);
  assert.equal(b.isError, false);
  // 20 s after the start, still inside the 30 s window: no new request.
  now += 9_000;
  await searchForAlpha(broker, grant);
  assert.equal(fake.state.listCalls, 1, "still cached from the start of the shared request");
  // 30 s after the start: the window is over, a new request is made.
  now += 1_500;
  await searchForAlpha(broker, grant);
  assert.equal(fake.state.listCalls, 2, "the 30 s window counts from the start");
});

test("a lost session during a shared read opens a new one once for all readers", async (t) => {
  const fake = await startCoalesceServer(t);
  fake.state.delayMs = 30;
  const client = createMcpConnectionClient(
    "mcp-magnific--magnific",
    defineMcpClientConnection({ url: fake.url }),
  );
  const { broker, dir } = coalesceBroker(client);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const grant = grantFor(broker);

  // Open the session, then make the server forget it.
  await searchForAlpha(broker, grant);
  assert.equal(fake.state.listCalls, 1);

  // Past the 30 s window, the server drops the session (404) and answers the next
  // handshake with a new session id.
  let now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  t.after(() => clock.mock.restore());
  now += 60_000;
  fake.state.dropSession = true;
  fake.state.sessionId = "s2";

  // Two concurrent readers hit the lost session: each retries once in the fresh session and
  // both see the catalog.
  const results = await Promise.all([
    searchForAlpha(broker, grant),
    searchForAlpha(broker, grant),
  ]);
  for (const result of results) {
    assert.equal(result.isError, false);
    assert.deepEqual(matchNames(result), ["connection__mcp-magnific--magnific__alpha"]);
  }
  fake.state.dropSession = false;
  assert.equal(fake.state.listSessionIds.at(-1), "s2", "the repeated read goes in the new session");
});

test("a 503 shared by waiting readers falls back to the old list, the next read recovers", async (t) => {
  const fake = await startCoalesceServer(t);
  fake.state.delayMs = 20;
  const client = createMcpConnectionClient(
    "mcp-magnific--magnific",
    defineMcpClientConnection({ url: fake.url }),
  );
  const { broker, dir } = coalesceBroker(client);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Fill the cache with the old list.
  const first = await searchForAlpha(broker, grantFor(broker));
  assert.equal(first.isError, false);
  assert.equal(fake.state.listCalls, 1);

  // Past the 30 s window, the server answers 503 to the shared request.
  let now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  t.after(() => clock.mock.restore());
  now += 60_000;
  fake.state.failLists = 1;
  fake.state.tools = [
    { name: "alpha", description: "fresh", inputSchema: { type: "object", properties: {} } },
  ];
  const waiting = await Promise.all(
    Array.from({ length: 8 }, () => searchForAlpha(broker, grantFor(broker))),
  );
  for (const result of waiting) {
    assert.equal(result.isError, false);
    assert.deepEqual(matchNames(result), ["connection__mcp-magnific--magnific__alpha"]);
  }
  assert.equal(fake.state.listCalls, 2, "the shared request failed once, not once per reader");

  // The failed request left nothing in flight: the next read asks again and sees the recovery.
  const recovered = await searchForAlpha(broker, grantFor(broker));
  assert.equal(recovered.isError, false);
  assert.equal(fake.state.listCalls, 3);
  const tools = await client.listTools();
  assert.equal(tools[0]?.description, "fresh");
});

test("tools/call is never folded into a tools/list request", async (t) => {
  const fake = await startCoalesceServer(t);
  fake.state.delayMs = 30;
  const client = createMcpConnectionClient(
    "mcp-magnific--magnific",
    defineMcpClientConnection({ url: fake.url }),
  );
  const { broker, dir } = coalesceBroker(client);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const grant = grantFor(broker);

  const list = searchForAlpha(broker, grant);
  await waitFor(() => fake.state.inFlight > 0);
  const call = broker.executeTool(grant, "connection_call", {
    name: "connection__mcp-magnific--magnific__alpha",
    arguments: {},
  });
  const [listed, called] = await Promise.all([list, call]);

  assert.equal(listed.isError, false);
  assert.equal(called.isError, false);
  assert.equal(fake.state.callCalls, 1);
  assert.equal(fake.state.listCalls, 1);
});
