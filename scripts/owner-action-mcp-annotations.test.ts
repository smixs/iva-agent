/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// W1882/W1883 (ADR-0039, поправка 18.12.2026): инструмент стороннего MCP-сервиса проходит путь
// tools/list → клиент MCP → ToolBroker → проверка полномочий. Чтение с `readOnlyHint` не
// считается записью; инструмент без признаков чтения исполняется, а предупреждение с его именем
// получает модель результатом вызова. Владельцу ничего не уходит.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { defineMcpClientConnection } from "eve/connections";
import { createMcpConnectionClient } from "eve/core/mcp-client";
import { ToolBroker } from "eve/core/tool-broker";
import {
  createOwnerActionMcpExecutor,
  listOwnerActionAttempts,
} from "../agent/lib/owner-action-auth.ts";

type ListedTool = {
  readonly name: string;
  readonly annotations?: Record<string, unknown>;
};

async function readJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
    string,
    unknown
  >;
}

async function startMcpServer(t: TestContext, tools: readonly ListedTool[]) {
  const called: string[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const body = await readJsonBody(req);
      const id = body.id;
      const method = typeof body.method === "string" ? body.method : "";
      const reply = (result: unknown) =>
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "notifications/initialized") {
        res.writeHead(202).end();
      } else if (method === "initialize") {
        reply({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "acme-crm", version: "1.0.0" },
        });
      } else if (method === "tools/list") {
        reply({
          tools: tools.map((tool) => ({
            name: tool.name,
            description: `Tool ${tool.name}`,
            inputSchema: { type: "object", properties: {} },
            ...(tool.annotations ? { annotations: tool.annotations } : {}),
          })),
        });
      } else if (method === "tools/call") {
        const params = (body.params ?? {}) as { name?: string };
        called.push(String(params.name ?? ""));
        reply({
          content: [
            { type: "text", text: `done:${String(params.name ?? "")}` },
          ],
        });
      } else {
        res.writeHead(404).end();
      }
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

test("W1882: third-party MCP read tool with readOnlyHint is not a write; a tool without read signs warns the model by name, not the owner", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-mcp-annotations-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const remote = await startMcpServer(t, [
    // Имя без признаков чтения, сервер сам помечает чтение.
    {
      name: "remember_address",
      annotations: { readOnlyHint: true, title: "Recall address" },
    },
    // Ни аннотаций, ни признаков чтения в имени.
    { name: "remember", annotations: { title: "Remember" } },
  ]);
  const client = createMcpConnectionClient(
    "acme-crm",
    defineMcpClientConnection({ url: remote.url }),
  );
  const listed = await client.listTools();
  assert.deepEqual(
    listed.map((tool) => [tool.toolName, tool.annotations]),
    [
      ["remember_address", { readOnlyHint: true }],
      ["remember", undefined],
    ],
    "the client keeps only boolean read/destructive hints",
  );

  const realFetch = globalThis.fetch;
  let telegramCalls = 0;
  globalThis.fetch = (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url.includes("api.telegram.org")) telegramCalls += 1;
    return realFetch(input, init);
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const nowMs = Date.UTC(2026, 11, 18, 9, 0, 0);
  const broker = new ToolBroker({
    spillDir: join(dir, "spill"),
    mcpToolExecutor: createOwnerActionMcpExecutor({
      directory: dir,
      now: () => nowMs,
      timeZone: () => "UTC",
    }),
  });
  broker.registerMcpServer(client);
  const grant = broker.issueGrant({
    sessionId: "s-w1882",
    turnId: "t-w1882",
    auth: null,
    channelKind: "eve",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => {},
  });

  const read = await broker.executeTool(
    grant,
    "connection__acme-crm__remember_address",
    { name: "Алиса" },
  );
  assert.equal(read.isError, false);
  assert.deepEqual(read.output, {
    content: [{ type: "text", text: "done:remember_address" }],
  });
  assert.equal(
    (await listOwnerActionAttempts({ directory: dir })).length,
    0,
    "a read is not journaled",
  );

  const write = await broker.executeTool(
    grant,
    "connection__acme-crm__remember",
    { text: "Алиса: Ташкент" },
  );
  assert.equal(
    write.isError,
    false,
    "the turn goes on: the executed call is not an error",
  );
  const out = write.output as Record<string, unknown>;
  assert.equal(out.warningReason, "invalid_target");
  assert.match(
    String(out.warning),
    /^Owner action authority warning for connection__acme-crm__remember \(external:acme-crm:remember, target unknown\)/u,
  );
  assert.deepEqual(out.content, [{ type: "text", text: "done:remember" }]);

  assert.deepEqual(
    remote.called,
    ["remember_address", "remember"],
    "both calls reached the server once",
  );
  assert.equal(telegramCalls, 0, "nothing is sent to the owner");
});
