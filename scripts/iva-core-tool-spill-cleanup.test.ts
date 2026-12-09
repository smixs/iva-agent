import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ToolBroker, type TurnBrokerGrant } from "eve/core/tool-broker";
import { defineTool } from "eve/tools";

type EmittedEvent = Parameters<TurnBrokerGrant["emit"]>[0];

const DAY_MS = 24 * 60 * 60 * 1000;

void test("I-74: stale tool-output spills are removed while the fresh spill remains readable after the turn", async (t) => {
  const spillDir = mkdtempSync(join(tmpdir(), "iva-tool-spill-cleanup-"));
  t.after(() => rmSync(spillDir, { recursive: true, force: true }));

  const broker = new ToolBroker({ spillDir });
  const staleFile = join(spillDir, "bash-stale-spill.txt");
  writeFileSync(staleFile, "stale raw output", "utf8");
  const staleTime = new Date(Date.now() - 8 * DAY_MS);
  utimesSync(staleFile, staleTime, staleTime);
  const freshFile = join(spillDir, "bash-fresh-spill.txt");
  writeFileSync(freshFile, "fresh raw output", "utf8");

  const huge = "LINE_DATA_1234567890\n".repeat(3000);
  broker.registerTool(
    "huge_output",
    defineTool({
      description: "returns oversized output",
      inputSchema: { type: "object", properties: {} },
      execute: () => huge,
    }),
  );
  const events: EmittedEvent[] = [];
  const grant = broker.issueGrant({
    sessionId: "sess-1",
    turnId: "turn-1",
    auth: null,
    channelKind: "test",
    abortController: new AbortController(),
    skills: new Map(),
    emit: (event) => events.push(event),
  });

  const result = await broker.executeTool(grant, "huge_output", {}, "call-spill-1");

  assert.equal(result.isError, false);
  const output = result.output as { fullOutputFile?: unknown; truncated?: unknown };
  assert.equal(output.truncated, true);
  assert.equal(typeof output.fullOutputFile, "string");
  assert.equal(existsSync(staleFile), false, "stale spill file must be removed");
  assert.equal(existsSync(freshFile), true, "fresh spill file must be kept");
  assert.equal(readFileSync(output.fullOutputFile as string, "utf8"), huge);

  broker.revokeGrant(grant.token);
  assert.equal(
    readFileSync(output.fullOutputFile as string, "utf8"),
    huge,
    "the spill referenced by the finished turn must remain readable",
  );
  assert.ok(events.some((event) => event.type === "action.result"));
});
