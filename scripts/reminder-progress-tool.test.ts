import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { StandardSchemaV1 } from "@standard-schema/spec";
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

void test("reminder_progress wire schema is a flat object and still rejects every invalid call per action", async () => {
  const { serializeInputSchema } = await import("eve/tools");
  const schema = tool.inputSchema as StandardSchemaV1;
  const wire = serializeInputSchema(schema);
  assert.equal(wire.type, "object");
  assert.equal(typeof wire.properties, "object");
  for (const key of ["oneOf", "anyOf", "allOf", "not", "$ref"])
    assert.ok(!(key in wire), key);

  const source = {
    action: "source",
    reminderId: "r1",
    source: "mail",
    status: "done",
  };
  const effect = { action: "effect", reminderId: "r1", key: "write:1" };
  const valid: unknown[] = [
    { action: "read", reminderId: "r1" },
    source,
    { ...source, status: "pending", cursor: "mail-1", note: "n" },
    effect,
    { ...effect, note: "n" },
  ];
  for (const value of valid) {
    const result = await schema["~standard"].validate(value);
    assert.equal(result.issues, undefined, JSON.stringify(value));
    assert.deepEqual(result.value, value);
  }

  const without = (value: Record<string, unknown>, key: string) =>
    Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));
  const invalid: [unknown, string, RegExp][] = [
    [{ action: "read" }, "reminderId", /required for action=read/u],
    [{ action: "read", reminderId: "" }, "reminderId", /./u],
    [{ action: "read", reminderId: "x".repeat(501) }, "reminderId", /./u],
    [
      without(source, "reminderId"),
      "reminderId",
      /required for action=source/u,
    ],
    [without(source, "source"), "source", /required for action=source/u],
    [without(source, "status"), "status", /required for action=source/u],
    [{ ...source, status: "maybe" }, "status", /./u],
    [{ ...source, cursor: "" }, "cursor", /./u],
    [
      without(effect, "reminderId"),
      "reminderId",
      /required for action=effect/u,
    ],
    [without(effect, "key"), "key", /required for action=effect/u],
    [{ ...effect, note: "" }, "note", /./u],
    [{ action: "read", reminderId: "r1", extra: 1 }, "", /Unrecognized key/u],
    [{ ...source, extra: 1 }, "", /Unrecognized key/u],
    [{ ...effect, extra: 1 }, "", /Unrecognized key/u],
    [
      { action: "read", reminderId: "r1", key: "k" },
      "key",
      /not allowed for action=read/u,
    ],
    [
      { action: "read", reminderId: "r1", note: "n" },
      "note",
      /not allowed for action=read/u,
    ],
    [{ ...source, key: "k" }, "key", /not allowed for action=source/u],
    [{ ...effect, status: "done" }, "status", /not allowed for action=effect/u],
    [{ ...effect, cursor: "c" }, "cursor", /not allowed for action=effect/u],
    [{ action: "write", reminderId: "r1" }, "action", /./u],
    [{ reminderId: "r1" }, "action", /./u],
  ];
  for (const [value, path, message] of invalid) {
    const result = await schema["~standard"].validate(value);
    assert.ok(
      result.issues && result.issues.length > 0,
      `accepted: ${JSON.stringify(value)}`,
    );
    const hit = result.issues.find(
      (i) =>
        (i.path ?? [])
          .map((p) => String(typeof p === "object" ? p.key : p))
          .join(".") === path,
    );
    assert.ok(hit, `${JSON.stringify(value)}: no issue at "${path}"`);
    assert.match(hit.message, message, JSON.stringify(value));
  }
});
