import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defineMcpClientConnection } from "eve/connections";
import { createMcpConnectionClient } from "eve/core/mcp-client";
import {
  createActionResultEvent,
  ToolBroker,
  type BrokerProgressEvent,
  type TurnBrokerGrant,
} from "eve/core/tool-broker";
import { defineTool } from "eve/tools";

type EmittedEvent = Parameters<TurnBrokerGrant["emit"]>[0];

function makeBroker(t: test.TestContext) {
  const spillDir = mkdtempSync(join(tmpdir(), "iva-tool-error-status-"));
  t.after(() => rmSync(spillDir, { recursive: true, force: true }));
  return new ToolBroker({ spillDir });
}

function makeGrant(broker: ToolBroker) {
  const events: EmittedEvent[] = [];
  const progress: BrokerProgressEvent[] = [];
  const grant = broker.issueGrant({
    sessionId: "sess-1",
    turnId: "turn-1",
    auth: null,
    channelKind: "test",
    abortController: new AbortController(),
    skills: new Map(),
    emit: (ev) => events.push(ev),
    onProgress: (ev) => progress.push(ev),
  });
  return { grant, events, progress };
}

function lastActionResult(events: readonly EmittedEvent[]) {
  const ev = [...events].reverse().find((e) => e.type === "action.result");
  assert.ok(ev && ev.type === "action.result", "expected action.result event");
  return ev.data;
}

void test("I-73: tool returning { isError: true } without throw emits failed action.result with isError: true", async (t) => {
  const broker = makeBroker(t);
  broker.registerTool(
    "mcp_like_fail",
    defineTool({
      description: "returns object with isError: true",
      inputSchema: { type: "object", properties: {} },
      execute: () => ({
        content: [{ type: "text", text: "permission denied" }],
        isError: true,
      }),
    }),
  );
  const { grant, events, progress } = makeGrant(broker);

  const res = await broker.executeTool(
    grant,
    "mcp_like_fail",
    {},
    "call-err-1",
  );

  assert.equal(res.isError, true);
  const data = lastActionResult(events);
  assert.equal(data.status, "failed");
  assert.equal(data.isError, true);
  assert.equal(data.result.isError, true);
  assert.equal(data.result.status, "failed");
  assert.ok(
    typeof data.error === "object" &&
      data.error !== null &&
      data.error.code === "ACTION_RESULT_FAILED",
  );
  assert.deepEqual(progress.at(-1), {
    toolName: "mcp_like_fail",
    callId: "call-err-1",
    phase: "failed",
    isError: true,
  });
});

void test("I-73: connected MCP server returning tools/call { isError: true } emits failed action.result", async (t) => {
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: number;
        method?: string;
      };
      res.setHeader("content-type", "application/json");
      if (msg.method === "initialize") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-06-18", capabilities: {} },
          }),
        );
        return;
      }
      if (msg.method === "notifications/initialized") {
        res.statusCode = 202;
        res.end();
        return;
      }
      if (msg.method === "tools/call") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [{ type: "text", text: "quota exceeded" }],
              isError: true,
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const url = `http://127.0.0.1:${String((srv.address() as AddressInfo).port)}/mcp`;

  const broker = makeBroker(t);
  broker.registerMcpServer(
    createMcpConnectionClient("demo-mcp", defineMcpClientConnection({ url })),
  );
  const { grant, events, progress } = makeGrant(broker);

  const res = await broker.executeTool(
    grant,
    "connection__demo-mcp__quota_check",
    {},
    "call-mcp-1",
  );

  assert.equal(res.isError, true);
  assert.deepEqual(res.output, {
    content: [{ type: "text", text: "quota exceeded" }],
    isError: true,
  });
  const data = lastActionResult(events);
  assert.equal(data.status, "failed");
  assert.equal(data.isError, true);
  assert.equal(data.result.isError, true);
  assert.deepEqual(progress.at(-1), {
    toolName: "connection__demo-mcp__quota_check",
    callId: "call-mcp-1",
    phase: "failed",
    isError: true,
  });
});

void test("I-73: tool returning { code, message } (object or JSON string) without throw emits failed action.result", async (t) => {
  const broker = makeBroker(t);
  broker.registerTool(
    "structured_err",
    defineTool({
      description: "returns { code, message }",
      inputSchema: { type: "object", properties: {} },
      execute: () => ({ code: "E_NOT_FOUND", message: "Card missing" }),
    }),
  );
  broker.registerTool(
    "json_str_err",
    defineTool({
      description: "returns JSON string { code, message }",
      inputSchema: { type: "object", properties: {} },
      execute: () =>
        JSON.stringify({ code: "E_BAD_JSON", message: "Bad payload" }),
    }),
  );
  const { grant, events, progress } = makeGrant(broker);

  const resObj = await broker.executeTool(
    grant,
    "structured_err",
    {},
    "call-cm-1",
  );
  assert.equal(resObj.isError, true);
  const dataObj = lastActionResult(events);
  assert.equal(dataObj.status, "failed");
  assert.equal(dataObj.isError, true);
  assert.equal(dataObj.result.isError, true);
  assert.deepEqual(dataObj.error, {
    code: "E_NOT_FOUND",
    message: "Card missing",
  });
  assert.deepEqual(progress.at(-1), {
    toolName: "structured_err",
    callId: "call-cm-1",
    phase: "failed",
    isError: true,
  });

  const resStr = await broker.executeTool(
    grant,
    "json_str_err",
    {},
    "call-cm-2",
  );
  assert.equal(resStr.isError, true);
  const dataStr = lastActionResult(events);
  assert.equal(dataStr.status, "failed");
  assert.equal(dataStr.isError, true);
  assert.equal(dataStr.result.isError, true);
  assert.deepEqual(dataStr.error, {
    code: "E_BAD_JSON",
    message: "Bad payload",
  });
});

void test("I-73: oversized error output spilled to disk still reports failed and isError: true", async (t) => {
  const broker = makeBroker(t);
  broker.registerTool(
    "huge_err",
    defineTool({
      description: "returns huge { code, message }",
      inputSchema: { type: "object", properties: {} },
      execute: () => ({ code: "E_BIG", message: "x".repeat(30_000) }),
    }),
  );
  const { grant, events, progress } = makeGrant(broker);

  const res = await broker.executeTool(grant, "huge_err", {}, "call-big-1");
  assert.equal(res.isError, true);
  const data = lastActionResult(events);
  assert.equal(data.status, "failed");
  assert.equal(data.isError, true);
  assert.equal(data.result.isError, true);
  assert.ok(
    typeof data.error === "object" &&
      data.error !== null &&
      data.error.code === "E_BIG",
  );
  assert.deepEqual(progress.at(-1), {
    toolName: "huge_err",
    callId: "call-big-1",
    phase: "failed",
    isError: true,
  });
});

void test("I-73: thrown error still emits failed and isError: true; normal successes stay completed", async (t) => {
  const broker = makeBroker(t);
  broker.registerTool(
    "throws",
    defineTool({
      description: "throws error",
      inputSchema: { type: "object", properties: {} },
      execute: () => {
        throw new Error("boom");
      },
    }),
  );
  broker.registerTool(
    "ok_tool",
    defineTool({
      description: "returns success payload",
      inputSchema: { type: "object", properties: {} },
      execute: (args) => (args as { payload: unknown }).payload,
    }),
  );
  const { grant, events, progress } = makeGrant(broker);

  const thrown = await broker.executeTool(grant, "throws", {}, "call-throw-1");
  assert.equal(thrown.isError, true);
  const thrownData = lastActionResult(events);
  assert.equal(thrownData.status, "failed");
  assert.equal(thrownData.isError, true);
  assert.equal(thrownData.result.isError, true);
  assert.deepEqual(progress.at(-1), {
    toolName: "throws",
    callId: "call-throw-1",
    phase: "failed",
    isError: true,
  });

  const okPayloads: unknown[] = [
    { ok: true, count: 3 },
    { content: [{ type: "text", text: "all good" }], isError: false },
    "3 карточки",
    { code: "ONLY_CODE" },
    { code: "", message: "empty code" },
    { code: "E_EMPTY", message: "" },
  ];
  for (const [idx, payload] of okPayloads.entries()) {
    const callId = `call-ok-${String(idx)}`;
    const ok = await broker.executeTool(grant, "ok_tool", { payload }, callId);
    assert.equal(ok.isError, false, `case ${String(idx)}`);
    const okData = lastActionResult(events);
    assert.equal(okData.status, "completed", `case ${String(idx)}`);
    assert.notEqual(okData.isError, true, `case ${String(idx)}`);
    assert.notEqual(okData.result.isError, true, `case ${String(idx)}`);
    assert.equal(okData.error, undefined, `case ${String(idx)}`);
    assert.deepEqual(progress.at(-1), {
      toolName: "ok_tool",
      callId,
      phase: "completed",
      isError: false,
    });
  }
});

void test("I-73: createActionResultEvent classifies output.isError === true as failed", () => {
  const ev = createActionResultEvent({
    result: {
      callId: "c1",
      toolName: "mcp_tool",
      output: { content: [{ type: "text", text: "nope" }], isError: true },
    },
    sequence: 1,
    stepIndex: 0,
    turnId: "t1",
  });
  assert.equal(ev.data.status, "failed");
  assert.equal(ev.data.isError, true);
  assert.equal(ev.data.error?.code, "ACTION_RESULT_FAILED");
});
