/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { defineTool } from "eve/tools";
import { defineMcpClientConnection } from "eve/connections";
import {
  createMcpConnectionClient,
  type ConnectedMcpServer,
} from "eve/core/mcp-client";
import { ToolBroker } from "eve/core/tool-broker";
import { formatTurnMeter } from "eve/core/tool-loop";
import { isAuthoredPath } from "./lib/authored-paths.ts";
import {
  formatPreflightFailureForPrompt,
  parsePreflightStdout,
  runReminderPreflight,
} from "./lib/reminder-preflight.ts";
import { reminderPrompt } from "./lib/reminder-turn.ts";
import reminderProgressTool from "../agent/tools/reminder_progress.ts";
import { readReminderProgress } from "../agent/lib/reminder-progress.ts";
import {
  readReminderPreflights,
  reminderPreflight,
  writeReminderPreflight,
} from "../agent/lib/reminder-store.ts";

function makeGrant(broker: ToolBroker, skills = new Map()) {
  return broker.issueGrant({
    sessionId: "sess-adr35",
    turnId: "turn-adr35",
    auth: {
      initiator: {
        authenticator: "iva-bearer",
        principalId: "owner",
        attributes: { iva_turn: "reminder" },
      },
      current: {
        authenticator: "iva-bearer",
        principalId: "owner",
        attributes: { iva_turn: "reminder" },
      },
    },
    channelKind: "http",
    abortController: new AbortController(),
    skills,
    emit: () => {},
  });
}

test("ADR-0035: lazy MCP keeps tool list tiny and KV-cache stable without touching server.listTools on listTools()", async (t) => {
  const spillDir = mkdtempSync(join(tmpdir(), "iva-adr35-lazy-"));
  t.after(() => rmSync(spillDir, { recursive: true, force: true }));

  let listCalls = 0;
  const magnific329: ConnectedMcpServer = {
    name: "mcp-magnific--magnific",
    definition: defineMcpClientConnection({ url: "http://127.0.0.1:8730/mcp" }),
    listTools: () => {
      listCalls += 1;
      return Promise.resolve(
        Array.from({ length: 329 }, (_, idx) => ({
          connectionName: "mcp-magnific--magnific",
          toolName: `model_${idx}`,
          qualifiedName: `connection__mcp-magnific--magnific__model_${idx}`,
          description: `Magnific model ${idx} with long schema`,
          inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
        })),
      );
    },
    callTool: (toolName, args) => Promise.resolve({ ok: true, toolName, args }),
  };

  const broker = new ToolBroker({ spillDir });
  broker.registerMcpServer(magnific329);

  // Both compact:false and compact:true keep 329 tools deferred and make ZERO server.listTools calls.
  const fullSpecs = await broker.listTools({ compact: false });
  const compactSpecs = await broker.listTools({ compact: true });
  assert.equal(listCalls, 0, "listTools() must not invoke server.listTools() for lazy MCP servers");
  assert.equal(fullSpecs.some((s) => s.name.includes("magnific")), false);
  assert.equal(compactSpecs.some((s) => s.name.includes("magnific")), false);

  const searchSpec = compactSpecs.find((s) => s.name === "connection_search")!;
  assert.match(searchSpec.description, /mcp-magnific--magnific/u);
  // Must NOT embed volatile tool counts that break KV-cache when remote server adds tool #330.
  assert.doesNotMatch(searchSpec.description, /\(329\)/u);
  assert.ok(compactSpecs.some((s) => s.name === "connection_call"));
  assert.ok(compactSpecs.some((s) => s.name === "codemode"));

  // Searching triggers lazy discovery on demand.
  const grant = makeGrant(broker);
  const found = await broker.executeTool(grant, "connection_search", { query: "model_42" });
  assert.equal(found.isError, false);
  assert.equal(listCalls, 1);
  const matches = (found.output as { matches: Array<{ name: string }> }).matches;
  assert.ok(matches.some((m) => m.name === "connection__mcp-magnific--magnific__model_42"));
});

test("ADR-0035: directTools array opt-in exposes only named tools while keeping remainder lazy", async (t) => {
  const spillDir = mkdtempSync(join(tmpdir(), "iva-adr35-direct-"));
  t.after(() => rmSync(spillDir, { recursive: true, force: true }));

  const broker = new ToolBroker({ spillDir });
  broker.registerMcpServer({
    name: "crm",
    definition: defineMcpClientConnection({
      url: "http://127.0.0.1:0/mcp",
      directTools: ["ping"],
    }),
    listTools: () =>
      Promise.resolve([
        {
          connectionName: "crm",
          toolName: "ping",
          qualifiedName: "connection__crm__ping",
          description: "Ping CRM",
          inputSchema: { type: "object", properties: {} },
        },
        {
          connectionName: "crm",
          toolName: "bulk_export",
          qualifiedName: "connection__crm__bulk_export",
          description: "Heavy export",
          inputSchema: { type: "object", properties: {} },
        },
      ]),
    callTool: (toolName, args) => Promise.resolve({ ok: true, toolName, args }),
  });

  const specs = await broker.listTools({ compact: true });
  const names = new Set(specs.map((s) => s.name));
  assert.ok(names.has("connection__crm__ping"));
  assert.equal(names.has("connection__crm__bulk_export"), false);
  assert.ok(names.has("connection_call"));
});

test("ADR-0035: MCP disk metadata cache serves connection_search when server goes offline", async (t: TestContext) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "iva-adr35-mcp-cache-"));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));

  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method?: string };
      if (body.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (body.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
          }),
        );
        return;
      }
      if (body.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [{ name: "get_status", description: "Status check", inputSchema: { type: "object", properties: {} } }],
            },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/mcp`;

  // Cold start populates disk cache
  const client1 = createMcpConnectionClient("demo", defineMcpClientConnection({ url }), { cacheDir });
  const onlineTools = await client1.listTools();
  assert.equal(onlineTools.length, 1);
  assert.equal(onlineTools[0].toolName, "get_status");

  // Shut down server, create a fresh client simulating process restart
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  const client2 = createMcpConnectionClient("demo", defineMcpClientConnection({ url }), { cacheDir });
  const offlineTools = await client2.listTools();
  assert.equal(offlineTools.length, 1);
  assert.equal(offlineTools[0].qualifiedName, "connection__demo__get_status");
});

test("ADR-0035: codemode chains tools + MCP in isolated Worker without env/process/recursion and obeys AbortSignal", async (t) => {
  const spillDir = mkdtempSync(join(tmpdir(), "iva-adr35-codemode-"));
  t.after(() => rmSync(spillDir, { recursive: true, force: true }));

  const broker = new ToolBroker({ spillDir });
  broker.registerTool(
    "fetch_items",
    defineTool({
      description: "Return noisy items",
      inputSchema: z.object({ page: z.number() }),
      execute: ({ page }) =>
        Promise.resolve({
          page,
          items: Array.from({ length: 50 }, (_, i) => ({
            id: page * 100 + i,
            important: i === 7,
            noise: "x".repeat(200),
          })),
        }),
    }),
  );
  broker.registerMcpServer({
    name: "demo",
    definition: defineMcpClientConnection({ url: "http://127.0.0.1:0/mcp" }),
    listTools: () =>
      Promise.resolve([
        {
          connectionName: "demo",
          toolName: "tag",
          qualifiedName: "connection__demo__tag",
          description: "Tag an item",
          inputSchema: { type: "object", properties: { id: { type: "number" } } },
        },
      ]),
    callTool: (toolName, args) => Promise.resolve({ tagged: true, toolName, args }),
  });

  const grant = makeGrant(broker);

  // 1. Multi-step chain + filtering inside sandbox returns only compact summary.
  const chain = await broker.executeTool(grant, "codemode", {
    code: `
      const p1 = await tools.fetch_items({ page: 1 });
      const p2 = await tools.fetch_items({ page: 2 });
      const hits = [...p1.items, ...p2.items].filter((x) => x.important).map((x) => x.id);
      const found = await mcp.search("tag");
      const tagged = await mcp.call(found.matches[0].name, { id: hits[0] });
      text("filtered " + hits.length + " hits");
      return { hits, tagged, hasProcess: typeof process, hasRequire: typeof require, hasFetch: typeof fetch };
    `,
  });
  assert.equal(chain.isError, false);
  const out = chain.output as {
    ok: boolean;
    result: { hits: number[]; tagged: { tagged: boolean }; hasProcess: string; hasRequire: string; hasFetch: string };
    output: string;
    toolCalls: number;
  };
  assert.equal(out.ok, true);
  assert.deepEqual(out.result.hits, [107, 207]);
  assert.equal(out.result.tagged.tagged, true);
  assert.equal(out.result.hasProcess, "undefined");
  assert.equal(out.result.hasRequire, "undefined");
  assert.equal(out.result.hasFetch, "undefined");
  assert.equal(out.output, "filtered 2 hits");
  assert.equal(out.toolCalls, 4);

  // 2. Recursive codemode call is rejected.
  const recursive = await broker.executeTool(grant, "codemode", {
    code: `return await tools.codemode({ code: "return 1" });`,
  });
  const recOut = recursive.output as { ok: boolean; error?: string };
  assert.equal(recOut.ok, false);
  assert.match(recOut.error ?? "", /Recursive codemode/u);

  // 3. Infinite loop is killed promptly by timeoutMs.
  const spin = await broker.executeTool(grant, "codemode", {
    code: `while (true) {}`,
    timeoutMs: 1_000,
  });
  const spinOut = spin.output as { ok: boolean; error?: string };
  assert.equal(spinOut.ok, false);
  assert.match(spinOut.error ?? "", /timed out|Script execution timed out/iu);
});

test("ADR-0035: batch load_skill and batch reminder_progress collapse multi-step loops into 1 call", async (t) => {
  const tmpData = mkdtempSync(join(tmpdir(), "iva-adr35-batch-"));
  const prevData = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = tmpData;
  t.after(() => {
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    rmSync(tmpData, { recursive: true, force: true });
  });

  const broker = new ToolBroker({ spillDir: join(tmpData, "spill") });
  broker.registerTool("reminder_progress", reminderProgressTool);
  const skills = new Map([
    ["alpha", { name: "alpha", description: "Alpha skill", content: "Do alpha" }],
    ["beta", { name: "beta", description: "Beta skill", content: "Do beta" }],
  ]);
  const grant = makeGrant(broker, skills);

  // Batch load_skill
  const batchSkills = await broker.executeTool(grant, "load_skill", {
    names: ["alpha", "beta", "missing-one"],
  });
  assert.equal(batchSkills.isError, false);
  const loaded = batchSkills.output as { skills: Array<{ name: string }>; missing: string[] };
  assert.deepEqual(
    loaded.skills.map((s) => s.name),
    ["alpha", "beta"],
  );
  assert.deepEqual(loaded.missing, ["missing-one"]);

  // Batch reminder_progress
  const batchProg = await broker.executeTool(grant, "reminder_progress", {
    action: "batch",
    reminderId: "r-batch1",
    updates: [
      { kind: "source", source: "tg:main", status: "done", cursor: "msg-10", note: "ok" },
      { kind: "source", source: "mail:inbox", status: "done", cursor: "2026-12-16T01:00Z" },
      { kind: "effect", key: "task:update:42", note: "closed" },
    ],
  });
  assert.equal(batchProg.isError, false);
  assert.deepEqual(batchProg.output, {
    ok: true,
    applied: 3,
    sourcesApplied: 2,
    effectsApplied: 1,
  });
  const saved = await readReminderProgress("r-batch1");
  assert.equal(saved?.sources["tg:main"]?.cursor, "msg-10");
  assert.equal(saved?.sources["mail:inbox"]?.status, "done");
  assert.ok(saved?.effects["task:update:42"]);
});

test("ADR-0035: FreeHand meter format, backup instruction guard, and preflight skip/delta/self-healing failure loop", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "iva-adr35-preflight-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Meter format
  const meter = formatTurnMeter({
    stepNumber: 4,
    hardSteps: 40,
    contextTokens: 24_400,
    contextWindowTokens: 272_000,
    lastInputTokens: 20_000,
    lastCacheReadTokens: 18_200,
    elapsedMs: 12_400,
  });
  assert.equal(meter, "[iva-meter: step 4/40 · ctx 24k/272k · cache 91% · 12s]");

  // Authored-paths backup guard
  assert.equal(isAuthoredPath("agent/instructions/rules.md.bak-20261213-before-factory"), false);
  assert.equal(isAuthoredPath("agent/instructions/rules.md~"), false);
  assert.equal(isAuthoredPath("agent/instructions/rules.md"), true);
  assert.equal(isAuthoredPath("agent/instructions/30-owner-rules.ts"), true);

  // Sidecar store roundtrip
  await writeReminderPreflight("r-test1", { command: process.execPath, args: ["script.mjs"], timeoutMs: 15_000 }, dir);
  assert.equal(reminderPreflight({ id: "r-test1" }, dir)?.timeoutMs, 15_000);
  assert.ok(readReminderPreflights(dir)["r-test1"]);
  await writeReminderPreflight("r-test1", null, dir);
  assert.equal(reminderPreflight({ id: "r-test1" }, dir), null);

  // Preflight runner: skip, delta, failure -> Trace + recovery prompt
  const events: Array<{ kind: string; name: string }> = [];
  const fakeTrace = (ev: { kind: string; name: string }): boolean => {
    events.push({ kind: ev.kind, name: ev.name });
    return true;
  };
  const row = { id: "r-pre1", firedAt: 1700000000000, nextRunAtMs: 1700000000000 };

  const skipRes = await runReminderPreflight(
    row,
    { command: process.execPath, args: ["-e", 'console.log(JSON.stringify({ skip: true, note: "0 new messages" }))'] },
    { trace: fakeTrace },
  );
  assert.equal(skipRes.kind, "skip");
  assert.equal(skipRes.note, "0 new messages");

  const deltaRes = await runReminderPreflight(
    row,
    { command: process.execPath, args: ["-e", 'console.log(JSON.stringify({ skip: false, context: "1 new email from Alice" }))'] },
    { trace: fakeTrace },
  );
  assert.equal(deltaRes.kind, "context");
  assert.equal(deltaRes.context, "1 new email from Alice");

  const failRes = await runReminderPreflight(
    row,
    { command: process.execPath, args: ["-e", 'console.error("spark timeout"); process.exit(2)'] },
    { trace: fakeTrace },
  );
  assert.equal(failRes.kind, "failed");
  assert.equal(failRes.exitCode, 2);
  assert.match(failRes.stderr, /spark timeout/u);

  const recovery = formatPreflightFailureForPrompt(failRes);
  assert.match(recovery, /Recovery protocol/u);
  const promptWithFailure = reminderPrompt(
    { id: row.id, text: "Check promises", preflightFailure: recovery },
    (en) => en,
  );
  assert.match(promptWithFailure, /Preflight failure/u);
  assert.match(promptWithFailure, /spark timeout/u);

  assert.deepEqual(
    events.map((e) => `${e.kind}:${e.name}`),
    ["reminder:preflight_skipped", "reminder:preflight_delta", "reminder:preflight_failed"],
  );

  // parsePreflightStdout rejects missing skip boolean
  assert.equal(parsePreflightStdout('{"note":"hi"}').ok, false);
  mkdirSync(join(dir, "ok"), { recursive: true });
  writeFileSync(join(dir, "ok", "x.txt"), "1");
  assert.equal(readFileSync(join(dir, "ok", "x.txt"), "utf8"), "1");
});
