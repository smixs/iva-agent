/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startIvaServer } from "../packages/iva-core/src/server.ts";
import type { TurnBrokerGrant } from "../packages/iva-core/src/tool-broker.ts";

type BrokerServer = Awaited<ReturnType<typeof startIvaServer>>;

type TodoItem = {
  readonly id: string;
  readonly text: string;
  readonly status: string;
};

type BrokerCallBody = {
  readonly output?: {
    readonly items?: readonly TodoItem[];
  };
  readonly isError?: boolean;
};

async function withBrokerServer(
  run: (ctx: { readonly base: string; readonly srv: BrokerServer }) => Promise<void>,
): Promise<void> {
  const appDir = mkdtempSync(join(tmpdir(), "iva-broker-grant-test-"));
  mkdirSync(join(appDir, "agent"), { recursive: true });
  writeFileSync(join(appDir, "agent", "agent.ts"), "export default { model: null };\n", "utf8");
  const srv = await startIvaServer({ rootDir: appDir, host: "127.0.0.1", port: 0 });
  try {
    await run({ base: `http://127.0.0.1:${srv.port}`, srv });
  } finally {
    await srv.close();
    rmSync(appDir, { recursive: true, force: true });
  }
}

function issueTurnGrant(srv: BrokerServer, turnId: string): TurnBrokerGrant {
  return srv.broker.issueGrant({
    sessionId: "session-broker-grant",
    turnId,
    auth: null,
    channelKind: "channel:telegram",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => {},
  });
}

async function callBrokerTool(
  base: string,
  grant: TurnBrokerGrant,
  args: Record<string, unknown>,
): Promise<Response> {
  return fetch(`${base}/iva/v1/broker/tools/call`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${grant.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: "todo", arguments: args }),
  });
}

test("LiveCallServed: the ACP broker answers a live turn after 30 minutes", async (t) => {
  await withBrokerServer(async ({ base, srv }) => {
    const grant = issueTurnGrant(srv, "turn_live");
    const atStart = await callBrokerTool(base, grant, { action: "list" });
    assert.equal(atStart.status, 200);

    const realNow = Date.now;
    t.after(() => {
      Date.now = realNow;
    });
    Date.now = () => realNow() + 31 * 60_000;
    const after31Minutes = await callBrokerTool(base, grant, { action: "list" });
    assert.equal(after31Minutes.status, 200);
    Date.now = realNow;

    srv.broker.revokeGrant(grant.token);
    const afterEnd = await callBrokerTool(base, grant, { action: "list" });
    assert.equal(afterEnd.status, 401);
  });
});

test("TodoKept: the ACP broker carries the session checklist into the next turn", async () => {
  await withBrokerServer(async ({ base, srv }) => {
    const first = issueTurnGrant(srv, "turn_1");
    const added = await callBrokerTool(base, first, {
      action: "add",
      text: "send the report",
    });
    assert.equal(added.status, 200);
    srv.broker.revokeGrant(first.token);

    const second = issueTurnGrant(srv, "turn_2");
    const listed = await callBrokerTool(base, second, { action: "list" });
    assert.equal(listed.status, 200);
    const body = (await listed.json()) as BrokerCallBody;
    assert.deepEqual(body.output?.items, [
      { id: "1", text: "send the report", status: "pending" },
    ]);
  });
});
