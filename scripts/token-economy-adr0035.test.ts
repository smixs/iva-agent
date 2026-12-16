/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import { defineTool } from "eve/tools";
import { defineMcpClientConnection } from "eve/connections";
import { runCodemode } from "eve/core/codemode";
import {
  createMcpConnectionClient,
  rankConnectionTools,
  type ConnectedMcpServer,
  type McpToolMetadata,
} from "eve/core/mcp-client";
import { compactSchemaNode, ToolBroker } from "eve/core/tool-broker";
import { formatTurnMeter } from "eve/core/tool-loop";
import { isAuthoredPath } from "./lib/authored-paths.ts";
import {
  formatPreflightFailureForPrompt,
  parsePreflightStdout,
  runReminderPreflight,
} from "./lib/reminder-preflight.ts";
import { reminderPrompt } from "./lib/reminder-turn.ts";
import { listTurnFailures } from "./lib/turn-failures.ts";
import { runReminderFire } from "./reminders/fire.ts";
import { outcomeForDouble } from "./fixtures/turn-outcome.test-fixture.ts";
import { classifyExternalMcpTool } from "../agent/lib/owner-action-auth.ts";
import { normalizeGrepRegex } from "../agent/tools/grep.ts";
import reminderProgressTool from "../agent/tools/reminder_progress.ts";
import {
  readReminderProgress,
  recordReminderEffect,
  saveReminderSourceProgress,
} from "../agent/lib/reminder-progress.ts";
import {
  add as addReminder,
  closeAbandoned,
  fireDue,
  list as listReminders,
  readReminderPreflights,
  reminderPreflight,
  remove as removeReminder,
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

test("ADR-0035 regressions: lossless compactSchemaNode preserves property names and rankConnectionTools handles exact + Russian queries", () => {
  const compacted = compactSchemaNode({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    description: "Top-level description should be stripped",
    additionalProperties: false,
    required: ["pattern", "format", "objects"],
    properties: {
      pattern: { type: "string", description: "Regex pattern", minLength: 1 },
      format: { type: "string", format: "enum", description: "Output format" },
      description: { type: "string", description: "Card description" },
      objects: {
        type: "object",
        properties: {
          facade: {
            type: "object",
            required: ["pattern"],
            properties: {
              pattern: { type: "string", description: "Nested facade pattern" },
            },
          },
        },
      },
    },
  }) as {
    description?: unknown;
    properties: {
      pattern?: { type: string; description?: unknown };
      format?: { type: string; format?: unknown };
      description?: { type: string };
      objects: { properties: { facade: { properties: { pattern?: { type: string } } } } };
    };
  };

  assert.equal(compacted.description, undefined);
  assert.equal(compacted.properties.pattern?.type, "string");
  assert.equal(compacted.properties.pattern?.description, undefined);
  assert.equal(compacted.properties.format?.type, "string");
  assert.equal(compacted.properties.format?.format, undefined);
  assert.equal(compacted.properties.description?.type, "string");
  assert.equal(compacted.properties.objects.properties.facade.properties.pattern?.type, "string");

  const catalog: McpToolMetadata[] = [
    {
      connectionName: "mcp-magnific--magnific",
      toolName: "video_speak_models_list",
      qualifiedName: "connection__mcp-magnific--magnific__video_speak_models_list",
      description: "List available models for video speak synthesis",
      inputSchema: { type: "object", properties: {} },
    },
    {
      connectionName: "mcp-magnific--magnific",
      toolName: "video_speak",
      qualifiedName: "connection__mcp-magnific--magnific__video_speak",
      description: "Make a character in video speak audio",
      inputSchema: { type: "object", properties: {} },
    },
    {
      connectionName: "mcp-magnific--magnific",
      toolName: "images_generate",
      qualifiedName: "connection__mcp-magnific--magnific__images_generate",
      description: "Generate a new image from a text prompt",
      inputSchema: { type: "object", properties: {} },
    },
    {
      connectionName: "mcp-magnific--magnific",
      toolName: "account_balance",
      qualifiedName: "connection__mcp-magnific--magnific__account_balance",
      description: "Get remaining account balance and credits",
      inputSchema: { type: "object", properties: {} },
    },
  ];

  assert.equal(rankConnectionTools(catalog, "video_speak", 5)[0]?.toolName, "video_speak");
  assert.equal(rankConnectionTools(catalog, "создать картинку", 5)[0]?.toolName, "images_generate");
  assert.equal(rankConnectionTools(catalog, "баланс", 5)[0]?.toolName, "account_balance");
});

test("ADR-0035 regressions: large load_skill is not truncated at 12KB, reminder_progress batch is atomic, codemode aborts in-flight calls on timeout", async (t) => {
  const tmpData = mkdtempSync(join(tmpdir(), "iva-adr35-reg-"));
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
    ["big-one", { name: "big-one", description: "20KB skill", content: "A".repeat(20_000) }],
    ["big-two", { name: "big-two", description: "140KB skill", content: "B".repeat(140_000) }],
  ]);
  const grant = makeGrant(broker, skills);

  // 1. Single 20KB skill and 160KB batch load_skill are returned intact without 12KB spill.
  const single = await broker.executeTool(grant, "load_skill", { name: "big-one" });
  assert.equal(single.isError, false);
  const singleOut = single.output as { truncated?: boolean; content?: string };
  assert.equal(singleOut.truncated, undefined);
  assert.equal(singleOut.content?.length, 20_000);

  const batch = await broker.executeTool(grant, "load_skill", { names: ["big-one", "big-two"] });
  assert.equal(batch.isError, false);
  const batchOut = batch.output as { truncated?: boolean; skills?: Array<{ content: string }> };
  assert.equal(batchOut.truncated, undefined);
  assert.equal(batchOut.skills?.length, 2);
  assert.equal(batchOut.skills?.[1]?.content.length, 140_000);

  // 2. Atomic reminder_progress batch: invalid 2nd item leaves 0 items persisted on disk.
  const badBatch = await broker.executeTool(grant, "reminder_progress", {
    action: "batch",
    reminderId: "r-atomic-1",
    updates: [
      { kind: "source", source: "one", status: "done", cursor: "c1" },
      { kind: "source", source: "two", status: "done" },
      { kind: "source", source: "three", status: "done", cursor: "c3" },
    ],
  });
  assert.equal(badBatch.isError, true);
  assert.equal(await readReminderProgress("r-atomic-1"), null);

  // 3. Codemode timeout aborts the signal passed to in-flight host executeTool.
  let abortedInHost = false;
  let completedAfterAbort = false;
  const timedOut = await runCodemode(
    { code: "return await tools.slow({})", timeoutMs: 1_000 },
    {
      signal: new AbortController().signal,
      executeTool: async (_name, _args, signal) => {
        try {
          await delay(3_000, undefined, { signal });
          completedAfterAbort = true;
          return { output: { ok: true }, isError: false };
        } catch (err) {
          abortedInHost = signal.aborted;
          return { output: { error: String(err) }, isError: true };
        }
      },
    },
  );
  await delay(100);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.inFlightAtAbort, 1);
  assert.equal(abortedInHost, true);
  assert.equal(completedAfterAbort, false);
});

test("ADR-0035 regressions: preflight skip is blocked on abandoned/unfinished progress, preflight_failed reaches Insight, and oversized context spills to disk", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "iva-adr35-fire-"));
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const prevVault = process.env.ASSISTANT_VAULT_DIR;
  process.env.ASSISTANT_DATA_DIR = dir;
  process.env.ASSISTANT_VAULT_DIR = join(dir, "vault");
  mkdirSync(join(dir, "vault"), { recursive: true });
  t.after(() => {
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    if (prevVault === undefined) delete process.env.ASSISTANT_VAULT_DIR;
    else process.env.ASSISTANT_VAULT_DIR = prevVault;
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. Abandoned reminder with failed source MUST wake LLM even when preflight returns skip: true.
  const now = Date.now() - 32 * 60_000;
  await addReminder({ id: "r-unfin", text: "Check sources", schedule: { kind: "at", atMs: now } });
  await fireDue(now, 10);
  await closeAbandoned(now + 31 * 60_000);
  await saveReminderSourceProgress("r-unfin", { source: "mail", status: "done", cursor: "42" });
  await saveReminderSourceProgress("r-unfin", { source: "chat", status: "failed", cursor: "7" });
  await recordReminderEffect("r-unfin", { key: "effect:42" });
  await writeReminderPreflight(
    "r-unfin",
    {
      command: process.execPath,
      args: ["-e", 'console.log(JSON.stringify({ skip: true, note: "no new messages" }))'],
    },
    dir,
  );

  const prompts: string[] = [];
  const exit = await runReminderFire(
    "r-unfin",
    {
      env: {
        TELEGRAM_BOT_TOKEN: "fake",
        TELEGRAM_DIGEST_CHAT_ID: "555",
        ASSISTANT_BEARER: "fake",
        ASSISTANT_DATA_DIR: dir,
      },
      chat: () => "555",
      translator: () => Promise.resolve((en: string) => en),
      now: () => now + 31 * 60_000,
      log: () => {},
      send: () => Promise.resolve({ ok: true, fellBack: false, error: "" }),
      runTurn: (prompt) => {
        prompts.push(prompt);
        const message = "<!-- iva:none -->\nResumed failed chat";
        return Promise.resolve({
          outcome: outcomeForDouble("completed", message),
          status: "completed" as const,
          message,
          feedback: () => Promise.resolve(),
        });
      },
    },
    "abandoned",
  );
  assert.equal(exit, 0);
  assert.equal(prompts.length, 1, "preflight skip must be blocked on unfinished progress / abandoned retry");
  assert.match(prompts[0] ?? "", /skip was blocked/u);
  assert.match(prompts[0] ?? "", /chat=failed/u);

  // 2. Repeated preflight_failed Trace events surface in listTurnFailures (daily Insight).
  const [row] = await listReminders();
  assert.ok(row);
  for (let i = 0; i < 3; i += 1) {
    await runReminderPreflight(row, {
      command: process.execPath,
      args: ["-e", 'console.error("collector down"); process.exit(2)'],
    });
  }
  const failures = listTurnFailures(dir, Date.now());
  const pfCause = failures.causes.find((c) => c.where === "preflight r-unfin");
  assert.ok(pfCause, "preflight_failed must appear in listTurnFailures for Insight");
  assert.equal(pfCause.kind, "failed");
  assert.equal(pfCause.count, 3);

  // 3. Oversized preflight context > 20k chars spills full text to disk and cites the file path.
  const huge = "ITEM_END_MARKER";
  const bigRes = parsePreflightStdout(
    JSON.stringify({ skip: false, context: `${"x".repeat(25_000)}${huge}` }),
    { spillDir: join(dir, "tool-spills"), reminderId: "r-big" },
  );
  assert.equal(bigRes.ok, true);
  if (bigRes.ok && !bigRes.skip) {
    assert.ok(bigRes.fullContextFile, "expected fullContextFile spill path");
    assert.match(bigRes.context, /WARNING: full preflight bundle saved to/u);
    assert.ok(readFileSync(bigRes.fullContextFile, "utf8").endsWith(huge));
  }
});

test("ADR-0035 regressions: third-party MCP read tools (domain_verb like account_balance, images_upscale_modes_list) classify as read while writes remain fail-closed", () => {
  assert.equal(classifyExternalMcpTool("mcp-magnific--magnific", "account_balance", {}).kind, "read");
  assert.equal(classifyExternalMcpTool("mcp-magnific--magnific", "creations_list", {}).kind, "read");
  assert.equal(classifyExternalMcpTool("mcp-magnific--magnific", "creation_status", {}).kind, "read");
  assert.equal(classifyExternalMcpTool("mcp-magnific--magnific", "folders_get", {}).kind, "read");
  assert.equal(classifyExternalMcpTool("mcp-magnific--magnific", "images_upscale_modes_list", {}).kind, "read");
  assert.equal(classifyExternalMcpTool("mcp-magnific--magnific", "video_upscale_models_list", {}).kind, "read");
  assert.equal(classifyExternalMcpTool("mcp-magnific--magnific", "video_speak_models_list", {}).kind, "read");
  assert.equal(classifyExternalMcpTool("mcp-magnific--magnific", "spaces_run_status", {}).kind, "read");
  assert.equal(classifyExternalMcpTool("mcp-magnific--magnific", "images_upscale", {}).kind, "write");
  assert.equal(classifyExternalMcpTool("mcp-magnific--magnific", "images_generate", {}).kind, "write");
  assert.equal(classifyExternalMcpTool("mcp-magnific--magnific", "spaces_create", {}).kind, "write");
  assert.equal(classifyExternalMcpTool("mcp-magnific--magnific", "models3d_convert", {}).kind, "write");
  assert.equal(classifyExternalMcpTool("mcp-magnific--magnific", "mystery_mutate", {}).kind, "write");
  // telegram-userbot strict table remains untouched
  assert.equal(classifyExternalMcpTool("telegram-userbot", "mystery_balance", {}).kind, "write");
  assert.equal(classifyExternalMcpTool("telegram-userbot", "mystery_list", {}).kind, "write");
});

test("ADR-0035 polish: normalizeGrepRegex handles (?i) and CLI/None flags, and removing a reminder sweeps its preflight sidecar", async (t) => {
  assert.deepEqual(normalizeGrepRegex("(?i)u-plast|андрей", undefined), {
    pattern: "u-plast|андрей",
    flags: "i",
  });
  assert.deepEqual(normalizeGrepRegex("foo", "None"), { pattern: "foo", flags: "" });
  assert.deepEqual(normalizeGrepRegex("foo", "-o"), { pattern: "foo", flags: "" });
  assert.deepEqual(normalizeGrepRegex("(?m)^foo", "-i"), { pattern: "^foo", flags: "im" });

  const dir = mkdtempSync(join(tmpdir(), "iva-adr35-sweep-"));
  const prevData = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = dir;
  t.after(() => {
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    rmSync(dir, { recursive: true, force: true });
  });

  await addReminder({ id: "r-keep", text: "keep", schedule: { kind: "at", atMs: Date.now() + 60_000 } });
  await addReminder({ id: "r-drop", text: "drop", schedule: { kind: "at", atMs: Date.now() + 60_000 } });
  await writeReminderPreflight("r-keep", { command: "/bin/true" }, dir);
  await writeReminderPreflight("r-drop", { command: "/bin/true" }, dir);
  assert.ok(reminderPreflight({ id: "r-drop" }, dir));

  await removeReminder("r-drop");
  assert.equal(reminderPreflight({ id: "r-drop" }, dir), null);
  assert.ok(reminderPreflight({ id: "r-keep" }, dir));
});
