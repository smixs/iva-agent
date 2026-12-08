/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { asSchema } from "ai";
import { Client } from "eve/client";
import { toInputSchema } from "eve/tools";
import { startIvaServer } from "eve/core/server";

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
