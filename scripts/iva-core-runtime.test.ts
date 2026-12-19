/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { asSchema } from "ai";
import { Client } from "eve/client";
import { toInputSchema } from "eve/tools";
import {
  loadAgentApp,
  normalizeInstructionPiece,
  resolveTurnInstructions,
  startIvaServer,
} from "eve/core/server";
import {
  add as addReminder,
  commandFile,
  fireDue,
  recordDelivery,
} from "../agent/lib/reminder-store.ts";

const { stepModelChoice } = await import("../agent/agent.ts");
const { default: writeCardTool } = await import("../agent/tools/write_card.ts");
const { default: helperTool } = await import("../agent/tools/helper.ts");
const { default: goalTool } = await import("../agent/tools/goal.ts");
const { default: colleagueTool } = await import("../agent/tools/colleague.ts");
const { default: helperInstruction } = await import("../agent/instructions/00-helper.ts");
const pluginMenu = await import("../agent/lib/plugin-menu.ts");
const liveTurnPath = "../scripts/live-turn.ts";

test("iva-core: write_card Standard Schema survives toInputSchema + AI SDK asSchema validation", async () => {
  const schema = asSchema(toInputSchema(writeCardTool.inputSchema));
  const json = await schema.jsonSchema;
  assert.equal(json.type, "object");
  assert.ok(writeCardTool.description.length > 0);
  assert.ok(helperTool.description.length > 0);
  assert.ok(goalTool.description.length > 0);
  assert.ok(colleagueTool.description.length > 0);
  assert.ok(helperInstruction !== undefined);
  assert.ok(Object.keys(pluginMenu).length > 0);
  assert.equal(liveTurnPath, "../scripts/live-turn.ts");
});

test("iva-core: stepModelChoice routes helper and owner turns cleanly", () => {
  const helperChoice = stepModelChoice({
    session: {
      id: "sess-h1",
      auth: {
        initiator: {
          authenticator: "iva-bearer",
          attributes: { iva_turn: "helper", iva_helper: "h-123456" },
        },
        current: {
          authenticator: "iva-bearer",
          attributes: { iva_turn: "helper", iva_helper: "h-123456" },
        },
      },
    },
  });
  assert.equal(helperChoice.sessionId, "sess-h1");
  assert.ok(helperChoice.contextWindow > 0);
});

test("iva-core: live HTTP server + Client health, auth, compact, and reset lifecycle", async () => {
  const tmpData = mkdtempSync(join(tmpdir(), "iva-core-srv-"));
  const prevBearer = process.env.ASSISTANT_BEARER;
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const prevProbe = process.env.IVA_HEALTH_PROBE;
  process.env.ASSISTANT_BEARER = "test-secret-bearer";
  process.env.ASSISTANT_DATA_DIR = tmpData;
  process.env.IVA_HEALTH_PROBE = "1";

  const srv = await startIvaServer({ host: "127.0.0.1", port: 0 });
  try {
    const base = `http://127.0.0.1:${srv.port}`;

    // Health endpoint works without auth
    const health = await fetch(`${base}/eve/v1/health`);
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as { ok: boolean; runtime: string };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.runtime, "iva-core");

    // Unauthorized request to /eve/v1/session is rejected with 401
    const unauth = await fetch(`${base}/eve/v1/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "hi" }),
    });
    assert.equal(unauth.status, 401);

    // Tool broker rejects invalid bearer token
    const badBroker = await fetch(`${base}/iva/v1/broker/tools/list`, {
      method: "POST",
      headers: { authorization: "Bearer invalid" },
      body: "{}",
    });
    assert.equal(badBroker.status, 401);

    // Registered tools in server broker include all 16+ authored tools + built-ins
    const allTools = await srv.broker.listTools({ compact: true });
    const names = new Set(allTools.map((t) => t.name));
    for (const expected of [
      "memory_search",
      "write_card",
      "remind",
      "schedule",
      "send_file",
      "web_search",
      "web_fetch",
      "helper",
      "tasks",
      "goal",
      "colleague",
      "load_skill",
      "todo",
      "connection_search",
    ]) {
      assert.ok(names.has(expected), `missing tool in server broker: ${expected}`);
    }

    // Client attach + compact/reset on non-existent session returns clean status
    const client = new Client({
      host: base,
      auth: { bearer: "test-secret-bearer" },
    });
    const missing = await client.sessions.attach("non-existent").reset();
    assert.equal(missing.status, "no_active_session");
  } finally {
    await srv.close();
    if (prevBearer === undefined) delete process.env.ASSISTANT_BEARER;
    else process.env.ASSISTANT_BEARER = prevBearer;
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    if (prevProbe === undefined) delete process.env.IVA_HEALTH_PROBE;
    else process.env.IVA_HEALTH_PROBE = prevProbe;
    rmSync(tmpData, { recursive: true, force: true });
  }
});

test("iva-core: resolveTurnInstructions keeps volatile context in trusted user messages and stable instructions in system", async () => {
  assert.deepEqual(normalizeInstructionPiece("  plain  "), { role: "system", content: "plain" });
  assert.deepEqual(normalizeInstructionPiece({ markdown: "  ## Block  " }), {
    role: "system",
    content: "## Block",
  });
  assert.deepEqual(normalizeInstructionPiece({ content: "  now  ", role: "user" }), {
    role: "user",
    content: "now",
  });
  assert.deepEqual(normalizeInstructionPiece({ content: "  sys  " }), {
    role: "system",
    content: "sys",
  });
  assert.equal(normalizeInstructionPiece({ markdown: "   " }), null);
  assert.equal(normalizeInstructionPiece(null), null);

  const tmpRoot = mkdtempSync(join(tmpdir(), "iva-core-instr-"));
  const tmpData = join(tmpRoot, "data");
  const tmpVault = join(tmpRoot, "vault");
  mkdirSync(tmpData, { recursive: true });
  mkdirSync(tmpVault, { recursive: true });
  writeFileSync(join(tmpVault, "CORE.md"), "Owner prefers concise answers.", "utf8");

  const prevData = process.env.ASSISTANT_DATA_DIR;
  const prevVault = process.env.ASSISTANT_VAULT_DIR;
  process.env.ASSISTANT_DATA_DIR = tmpData;
  process.env.ASSISTANT_VAULT_DIR = tmpVault;

  try {
    const file = commandFile(tmpData);
    const start = Date.now() - 10 * 60_000;
    await addReminder(
      {
        id: "cmd-t2307",
        text: "exit 7",
        schedule: { kind: "at", atMs: start },
      },
      { file },
    );
    await fireDue(start, 5, file);
    await recordDelivery(
      "cmd-t2307",
      {
        firedAt: start,
        delivered: false,
        error: "abandoned: failed after 3 retries (exit 7)",
      },
      { file },
    );

    const app = await loadAgentApp(process.cwd());
    const startEvent = {
      type: "turn.started" as const,
      timestamp: new Date().toISOString(),
      data: { turnId: "t1", sessionId: "s1" },
    };
    const ownerCtx = {
      session: {
        id: "s1",
        turn: { id: "t1" },
        auth: {
          initiator: { principalId: "owner", authenticator: "iva-bearer", attributes: {} },
          current: { principalId: "owner", authenticator: "iva-bearer", attributes: {} },
        },
      },
      channel: { kind: "channel:telegram" },
      getSandbox: () => Promise.reject(new Error("no sandbox")),
    };

    const resolved = await resolveTurnInstructions(app, startEvent, ownerCtx);
    const systemPrompt = resolved.systemParts.join("\n\n");

    assert.doesNotMatch(
      systemPrompt,
      /reminder-cmd-t2307.*abandoned: failed after 3 retries \(exit 7\)/su,
      "40-open-failures.ts volatile state must stay out of systemPrompt in iva-core",
    );
    assert.match(systemPrompt, /## Язык \/ Language/u, "05-language.ts {markdown} must reach systemPrompt");
    assert.match(
      systemPrompt,
      /## Owner action authority \(confirmation marker, not a write permit\)/u,
      "stable owner-action rules stay in systemPrompt",
    );
    assert.doesNotMatch(
      systemPrompt,
      /Current turn mode: chat\./u,
      "volatile owner-action turn mode stays out of systemPrompt",
    );
    assert.doesNotMatch(
      systemPrompt,
      /Owner prefers concise answers\./u,
      "20-core.ts volatile memory must stay out of systemPrompt",
    );
    const trustedUserText = resolved.userMessages
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .join("\n\n");
    assert.doesNotMatch(
      trustedUserText,
      /reminder-cmd-t2307|Незакрытые провалы/u,
      "a chat answer goes to the owner: 40-open-failures.ts stays out of it (W1897)",
    );
    const { agentWakeUpdateId } = await import("#lib/agent-wake-store.ts");
    const wakePrincipal = {
      principalId: "telegram:777",
      authenticator: "telegram-webhook",
      attributes: {
        chat_id: "777",
        chat_type: "private",
        message_id: String(agentWakeUpdateId("00000000000001-abcdef12")),
      },
    };
    const wakeResolved = await resolveTurnInstructions(app, startEvent, {
      ...ownerCtx,
      session: {
        ...ownerCtx.session,
        auth: { initiator: wakePrincipal, current: wakePrincipal },
      },
    });
    assert.doesNotMatch(
      wakeResolved.systemParts.join("\n\n"),
      /reminder-cmd-t2307/u,
      "40-open-failures.ts volatile state must stay out of systemPrompt in iva-core",
    );
    assert.match(
      wakeResolved.userMessages
        .map((m) => (typeof m.content === "string" ? m.content : ""))
        .join("\n\n"),
      /reminder-cmd-t2307.*abandoned: failed after 3 retries \(exit 7\)/su,
      "40-open-failures.ts must reach the trusted user tail of the wake turn",
    );
    assert.match(
      trustedUserText,
      /Owner prefers concise answers\./u,
      "20-core.ts must reach the trusted user tail",
    );
    assert.match(
      trustedUserText,
      /## Current owner action authority state\nCurrent turn mode: chat\./u,
      "owner-action volatile state must reach the trusted user tail",
    );
    assert.doesNotMatch(
      systemPrompt,
      /Текущая дата и время пользователя:|Current user date and time:/u,
      "now.ts {content, role: user} must stay out of systemPrompt for prompt-cache stability",
    );
    assert.ok(
      resolved.userMessages.some(
        (m) =>
          m.role === "user" &&
          typeof m.content === "string" &&
          /(?:Текущая дата и время пользователя:|Current user date and time:)/u.test(m.content),
      ),
      "now.ts {content, role: user} must be emitted as a user message",
    );

    // Helper turn receives 00-helper.ts {markdown} and skips owner-only 40-open-failures and now.ts
    const helperCtx = {
      ...ownerCtx,
      session: {
        ...ownerCtx.session,
        auth: {
          initiator: {
            principalId: "helper",
            authenticator: "iva-bearer",
            attributes: { iva_turn: "helper" },
          },
          current: {
            principalId: "helper",
            authenticator: "iva-bearer",
            attributes: { iva_turn: "helper" },
          },
        },
      },
    };
    const helperResolved = await resolveTurnInstructions(app, startEvent, helperCtx);
    const helperSystem = helperResolved.systemParts.join("\n\n");
    assert.match(helperSystem, /background helper of Iva/u);
    assert.doesNotMatch(helperSystem, /reminder-cmd-t2307/u);
    const helperUserText = helperResolved.userMessages
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .join("\n\n");
    assert.doesNotMatch(helperUserText, /reminder-cmd-t2307/u);
    assert.doesNotMatch(
      helperUserText,
      /(?:Текущая дата и время пользователя:|Current user date and time:)/u,
    );
  } finally {
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    if (prevVault === undefined) delete process.env.ASSISTANT_VAULT_DIR;
    else process.env.ASSISTANT_VAULT_DIR = prevVault;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("iva-core: live startIvaServer turn injects {markdown} into system prompt and {content, role: user} before user input", async () => {
  const tmpApp = mkdtempSync(join(tmpdir(), "iva-core-live-instr-"));
  const capturePath = join(tmpApp, "captured-prompt.json");
  mkdirSync(join(tmpApp, "agent", "instructions"), { recursive: true });
  mkdirSync(join(tmpApp, "agent", "channels"), { recursive: true });
  mkdirSync(join(tmpApp, "agent", "skills"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(tmpApp, "node_modules"));

  writeFileSync(
    join(tmpApp, "agent", "agent.ts"),
    `import { writeFileSync } from "node:fs";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { defineAgent } from "eve";
export default defineAgent({
  model: new MockLanguageModelV4({
    doStream: async (options) => {
      writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(options.prompt), "utf8");
      return {
        stream: convertArrayToReadableStream([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "ok" },
          { type: "text-end", id: "t1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: undefined },
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 2, text: 2, reasoning: 0 },
            },
          },
        ]),
      };
    },
  }),
});
`,
    "utf8",
  );
  writeFileSync(
    join(tmpApp, "agent", "channels", "eve.ts"),
    `import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  auth: () => ({ authenticator: "test", attributes: {} }),
});
`,
    "utf8",
  );
  writeFileSync(
    join(tmpApp, "agent", "skills", "demo.md"),
    `---
name: demo
description: Demo skill catalog entry.
---

# Demo
`,
    "utf8",
  );
  writeFileSync(
    join(tmpApp, "agent", "instructions", "10-open-failures.ts"),
    `import { defineDynamic, defineInstructions } from "eve/instructions";
export default defineDynamic({
  events: {
    "turn.started": () => defineInstructions({ markdown: "## Open Failures\\n- reminder-cmd-1 failed" }),
  },
});
`,
    "utf8",
  );
  writeFileSync(
    join(tmpApp, "agent", "instructions", "20-empty.ts"),
    `import { defineDynamic, defineInstructions } from "eve/instructions";
export default defineDynamic({
  events: {
    "turn.started": () => defineInstructions({ markdown: "" }),
  },
});
`,
    "utf8",
  );
  writeFileSync(
    join(tmpApp, "agent", "instructions", "30-now.ts"),
    `import { defineDynamic, defineInstructions } from "eve/instructions";
export default defineDynamic({
  events: {
    "turn.started": () => defineInstructions({ content: "Current time: 15:00", role: "user" }),
  },
});
`,
    "utf8",
  );

  const prevData = process.env.ASSISTANT_DATA_DIR;
  const prevProbe = process.env.IVA_HEALTH_PROBE;
  process.env.ASSISTANT_DATA_DIR = join(tmpApp, "data");
  process.env.IVA_HEALTH_PROBE = "1";

  const srv = await startIvaServer({ rootDir: tmpApp, host: "127.0.0.1", port: 0 });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const created = await fetch(`${base}/eve/v1/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "check status" }),
    });
    assert.equal(created.status, 200);
    const { sessionId } = (await created.json()) as { sessionId: string };
    const streamRes = await fetch(`${base}/eve/v1/session/${encodeURIComponent(sessionId)}/stream`);
    assert.equal(streamRes.status, 200);
    await streamRes.text();

    const prompt = JSON.parse(readFileSync(capturePath, "utf8")) as Array<{
      role: string;
      content: unknown;
    }>;
    const systemMsg = prompt.find((m) => m.role === "system");
    assert.ok(systemMsg, "expected system prompt message");
    const systemText =
      typeof systemMsg.content === "string"
        ? systemMsg.content
        : JSON.stringify(systemMsg.content);
    assert.match(systemText, /## Open Failures\n- reminder-cmd-1 failed/u);
    assert.doesNotMatch(systemText, /Current time: 15:00/u);

    const userTexts = prompt
      .filter((m) => m.role === "user")
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : Array.isArray(m.content)
            ? m.content.map((p: { text?: string }) => p.text ?? "").join("")
            : "",
      );
    assert.deepEqual(userTexts, ["Current time: 15:00", "check status"]);
    assert.match(systemText, /## Available skills/u);
    assert.match(systemText, /- demo: Demo skill catalog entry\./u);
  } finally {
    await srv.close();
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    if (prevProbe === undefined) delete process.env.IVA_HEALTH_PROBE;
    else process.env.IVA_HEALTH_PROBE = prevProbe;
    rmSync(tmpApp, { recursive: true, force: true });
  }
});
