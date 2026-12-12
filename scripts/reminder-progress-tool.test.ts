import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ToolContext } from "eve/tools";
import tool from "../agent/tools/reminder_progress.ts";

const root = mkdtempSync(join(tmpdir(), "iva-reminder-progress-tool-"));
process.env.ASSISTANT_DATA_DIR = root;
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

function ctx(authenticator: string, turn: string): ToolContext {
  const auth = {
    authenticator,
    principalId: "test",
    attributes: { iva_turn: turn },
  };
  return {
    abortSignal: new AbortController().signal,
    session: {
      id: "s",
      turn: { id: "t" },
      auth: { initiator: auth, current: auth },
    },
  };
}

void test("reminder_progress writes only for bearer reminder turns", async () => {
  const denied = await tool.execute(
    { action: "read", reminderId: "trap" },
    ctx("telegram-webhook", "reminder"),
  );
  assert.equal((denied as { ok?: boolean }).ok, false);

  const saved = await tool.execute(
    {
      action: "source",
      reminderId: "trap",
      source: "mail",
      status: "done",
      cursor: "mail-1",
    },
    ctx("iva-bearer", "reminder"),
  );
  assert.equal((saved as { ok?: boolean }).ok, true);
  const read = await tool.execute(
    { action: "read", reminderId: "trap" },
    ctx("iva-bearer", "signal"),
  );
  const progress = (
    read as { progress?: { sources?: Record<string, { cursor?: string }> } }
  ).progress;
  assert.equal(progress?.sources?.mail?.cursor, "mail-1");
});
