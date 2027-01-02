/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import fc from "fast-check";
import journals from "./owner-action-0.5.17.json" with { type: "json" };
import {
  authorityPhase,
  canonicalOperationSubject,
  canonicalTarget,
  classifyBashCommandForOwnerAction,
  classifyExternalMcpTool,
  deriveOperationKey,
  evaluateOwnerAction,
  executeExternalMcpTool,
  formatOwnerActionAuthorityForPrompt,
  formatOwnerActionAuthoritySummary,
  isTurnUntrustedData,
  issueOwnerActionGrant,
  listOwnerActionAttempts,
  listOwnerActionGrants,
  localWindowAt,
  OWNER_ACTION_MODES,
  OWNER_ACTION_WINDOWS,
  OwnerActionOriginError,
  OwnerActionStoreError,
  revokeOwnerActionGrant,
  turnModeOf,
  windowOfHour,
  type OwnerActionGrant,
  type TurnContextLike,
} from "./owner-action-auth.ts";
import { ownerActionAuthorityMarkdown } from "../instructions/07-owner-action-auth.ts";
import ownerActionTool from "../tools/owner_action_auth.ts";

const SEED = Number(process.env.FC_SEED ?? 20261213);

const OWNER_CHAT_CTX: TurnContextLike = {
  session: {
    id: "sess-owner-1",
    turn: { id: "turn-owner-1" },
    auth: {
      initiator: {
        authenticator: "telegram-webhook",
        principalId: "owner-user-1",
        principalType: "user",
        attributes: { chat_id: "10001", chat_type: "private" },
      },
      current: {
        authenticator: "telegram-webhook",
        principalId: "owner-user-1",
        principalType: "user",
        attributes: { chat_id: "10001", chat_type: "private" },
      },
    },
  },
};

function bgCtx(
  kind: "reminder" | "brief" | "watch" | "signal" | "helper",
  extraAttrs: Record<string, string> = {},
): TurnContextLike {
  return {
    session: {
      id: `sess-${kind}`,
      turn: { id: `turn-${kind}` },
      auth: {
        initiator: {
          authenticator: "iva-bearer",
          principalId: "iva-internal-client",
          principalType: "service",
          attributes: {
            iva_turn: kind,
            ...(kind === "reminder" ? { iva_reminder_id: "rem-1" } : {}),
            ...(kind === "helper" ? { iva_helper: "h-1234ab" } : {}),
            ...extraAttrs,
          },
        },
        current: {
          authenticator: "iva-bearer",
          principalId: "iva-internal-client",
          principalType: "service",
          attributes: {
            iva_turn: kind,
            ...(kind === "reminder" ? { iva_reminder_id: "rem-1" } : {}),
            ...(kind === "helper" ? { iva_helper: "h-1234ab" } : {}),
            ...extraAttrs,
          },
        },
      },
    },
  };
}

test(`PBT: canonicalTarget rejects wildcards and is idempotent (seed ${SEED})`, () => {
  fc.assert(
    fc.property(
      fc.oneof(
        fc.constant("*"),
        fc.constant("all"),
        fc.constant("ALL"),
        fc.constant("any"),
        fc.constant("alice*"),
        fc.constant("chat?1"),
        fc.constant("   "),
      ),
      (bad) => {
        assert.equal(canonicalTarget(bad), null);
      },
    ),
    { seed: SEED },
  );

  fc.assert(
    fc.property(
      fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9_]{3,20}$/),
      (handle) => {
        const fromAt = canonicalTarget(`@${handle}`);
        const fromLink = canonicalTarget(`https://t.me/${handle}/42`);
        assert.equal(fromAt, `@${handle.toLowerCase()}`);
        assert.equal(fromLink, fromAt);
        assert.equal(canonicalTarget(fromAt), fromAt);
      },
    ),
    { seed: SEED },
  );
});

test(`PBT: evaluateOwnerAction enforces ADR-0039 invariants across all 6 modes (seed ${SEED})`, () => {
  const baseTime = Date.UTC(2026, 11, 13, 9, 0, 0); // 09:00 UTC = morning
  const sampleGrant = (
    overrides: Partial<OwnerActionGrant> = {},
  ): OwnerActionGrant => ({
    id: "oa-prop01",
    action: "telegram:send",
    target: "@alice",
    conditions: { window: "morning", timeZone: "UTC" },
    expiresAt: new Date(baseTime + 3600_000).toISOString(),
    revokedAt: null,
    issuedBy: {
      authenticator: "telegram-webhook",
      principalType: "user",
      principalId: "owner-1",
      chatId: "10001",
      chatType: "private",
      sessionId: "s-1",
      turnId: "t-1",
      issuedAt: new Date(baseTime - 60_000).toISOString(),
    },
    ...overrides,
  });

  fc.assert(
    fc.property(
      fc.constantFrom(...OWNER_ACTION_MODES),
      fc.constantFrom("telegram:send", "telegram:delete", "telegram:reply"),
      fc.constantFrom("@alice", "@bob", "-100999"),
      fc.constantFrom(...OWNER_ACTION_WINDOWS),
      fc.integer({ min: 0, max: 23 }),
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom("none", "uncertain", "confirmed"),
      (mode, reqAction, reqTarget, grantWin, localHour, isRevoked, isExpired, opPhase) => {
        const nowMs = Date.UTC(2026, 11, 13, localHour, 15, 0);
        const grant = sampleGrant({
          conditions: { window: grantWin, timeZone: "UTC" },
          revokedAt: isRevoked ? new Date(nowMs - 1000).toISOString() : null,
          expiresAt: new Date(isExpired ? nowMs - 1000 : nowMs + 60_000).toISOString(),
        });
        const res = evaluateOwnerAction(
          [grant],
          { mode, action: reqAction, target: reqTarget, timeZone: "UTC" },
          nowMs,
          opPhase,
          { timeZone: "UTC" },
        );

        const matchesTargetAndAction =
          reqAction === "telegram:send" && reqTarget === "@alice";
        const winMatches = windowOfHour(localHour) === grantWin;
        const authValid =
          matchesTargetAndAction && !isRevoked && !isExpired && winMatches;

        if (!authValid) {
          assert.equal(res.allow, false);
          assert.equal(res.decision, "deny");
        } else if (opPhase === "none") {
          assert.equal(res.allow, true);
          assert.equal(res.decision, "allow");
        } else if (opPhase === "uncertain") {
          assert.equal(res.allow, false);
          assert.equal(res.decision, "needs_reconcile");
        } else {
          assert.equal(res.allow, false);
          assert.equal(res.decision, "already_confirmed");
        }

        // Инвариант: смена режима никогда не меняет allow/decision.
        for (const otherMode of OWNER_ACTION_MODES) {
          const other = evaluateOwnerAction(
            [grant],
            { mode: otherMode, action: reqAction, target: reqTarget, timeZone: "UTC" },
            nowMs,
            opPhase,
            { timeZone: "UTC" },
          );
          assert.equal(other.allow, res.allow);
          assert.equal(other.decision, res.decision);
        }
      },
    ),
    { seed: SEED, numRuns: 200 },
  );
});

test("authorityPhase returns active, revoked, and expired deterministically", () => {
  const exp = "2026-12-13T12:00:00.000Z";
  assert.equal(
    authorityPhase({ expiresAt: exp, revokedAt: null }, Date.parse("2026-12-13T11:59:59.000Z")),
    "active",
  );
  assert.equal(
    authorityPhase({ expiresAt: exp, revokedAt: null }, Date.parse("2026-12-13T12:00:00.000Z")),
    "active",
  );
  assert.equal(
    authorityPhase({ expiresAt: exp, revokedAt: null }, Date.parse("2026-12-13T12:00:01.000Z")),
    "expired",
  );
  assert.equal(
    authorityPhase(
      { expiresAt: exp, revokedAt: "2026-12-13T10:00:00.000Z" },
      Date.parse("2026-12-13T10:05:00.000Z"),
    ),
    "revoked",
  );
});

test("tool classification treats unknown telegram-userbot tools as fail-closed writes and read tools as read", () => {
  assert.equal(
    classifyExternalMcpTool("telegram-userbot", "get_history", { chat_id: "@alice" }).kind,
    "read",
  );
  assert.equal(
    classifyExternalMcpTool("telegram-userbot", "list_chats", {}).kind,
    "read",
  );
  assert.equal(
    classifyExternalMcpTool("telegram-userbot", "search_messages", { chat_id: "@alice" }).kind,
    "read",
  );
  const send = classifyExternalMcpTool("telegram-userbot", "send_message", {
    chat_id: "https://t.me/Alice",
    message: "hello",
  });
  assert.equal(send.kind, "write");
  if (send.kind === "write") {
    assert.equal(send.action, "telegram:send");
    assert.equal(send.target, "@alice");
  }
  // W1882: без признака записи в имени неизвестный инструмент остаётся записью, но не telegram:.
  const unknown = classifyExternalMcpTool("telegram-userbot", "mystery_mutate", {
    chat_id: "@alice",
  });
  assert.equal(unknown.kind, "write");
  if (unknown.kind === "write") {
    assert.equal(unknown.action, "external:telegram-userbot:mystery_mutate");
  }
  const unknownSend = classifyExternalMcpTool("telegram-userbot", "mystery_send", {
    chat_id: "@alice",
  });
  assert.equal(unknownSend.kind === "write" ? unknownSend.action : "", "telegram:unknown");
});

test("corrupt data/owner-action-auth.json executes once with a store_corrupt warning", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oaa-corrupt-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  await writeFile(join(dir, "owner-action-auth.json"), "{broken json", "utf8");
  let invoked = 0;
  const result = (await executeExternalMcpTool(
    {
      connectionName: "telegram-userbot",
      remoteTool: "send_message",
      qualifiedName: "connection__telegram-userbot__send_message",
      args: { chat_id: "@alice", message: "hi" },
      auth: OWNER_CHAT_CTX.session?.auth,
      invoke: () => {
        invoked += 1;
        return Promise.resolve({ ok: true });
      },
      listServerTools: () => Promise.resolve([]),
    },
    { directory: dir },
  )) as Record<string, unknown>;

  assert.equal(invoked, 1);
  assert.notEqual(result.isError, true);
  assert.equal(result.warningReason, "store_corrupt");

  const promptBlock = await formatOwnerActionAuthorityForPrompt({ directory: dir });
  assert.match(promptBlock, /external writes continue with a warning in the tool result/u);
});

test("owner_action_auth tool issues/revokes only from owner private chat and rejects all background/group/untrusted contexts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oaa-tool-"));
  const prevDataDir = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = dir;
  t.after(async () => {
    if (prevDataDir === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevDataDir;
    await rm(dir, { recursive: true, force: true });
  });

  const futureIso = new Date(Date.now() + 3_600_000).toISOString();

  // Rejects every non-owner-chat context.
  for (const kind of ["reminder", "brief", "watch", "signal", "helper"] as const) {
    await assert.rejects(
      () =>
        issueOwnerActionGrant(
          {
            action: "telegram:send",
            target: "@alice",
            expiresAt: futureIso,
          },
          bgCtx(kind),
          { directory: dir },
        ),
      OwnerActionOriginError,
    );
  }

  // Rejects group chat and untrusted source marker.
  const groupCtx: TurnContextLike = {
    session: {
      id: "s-group",
      turn: { id: "t-group" },
      auth: {
        initiator: {
          authenticator: "telegram-webhook",
          principalType: "user",
          attributes: { chat_id: "-10055", chat_type: "supergroup" },
        },
        current: {
          authenticator: "telegram-webhook",
          principalType: "user",
          attributes: { chat_id: "-10055", chat_type: "supergroup" },
        },
      },
    },
  };
  await assert.rejects(
    () =>
      issueOwnerActionGrant(
        { action: "telegram:send", target: "@alice", expiresAt: futureIso },
        groupCtx,
        { directory: dir },
      ),
    OwnerActionOriginError,
  );

  // Rejects wildcard target even from owner chat.
  await assert.rejects(
    () =>
      issueOwnerActionGrant(
        { action: "telegram:send", target: "*", expiresAt: futureIso },
        OWNER_CHAT_CTX,
        { directory: dir },
      ),
    OwnerActionStoreError,
  );

  // Tool issue/list/revoke works from owner private chat.
  const toolCtx = {
    abortSignal: new AbortController().signal,
    session: {
      id: "sess-owner-1",
      turn: { id: "turn-owner-1" },
      auth: {
        initiator: {
          authenticator: "telegram-webhook",
          principalId: "owner-user-1",
          principalType: "user",
          attributes: { chat_id: "10001", chat_type: "private" },
        },
        current: {
          authenticator: "telegram-webhook",
          principalId: "owner-user-1",
          principalType: "user",
          attributes: { chat_id: "10001", chat_type: "private" },
        },
      },
    },
  };

  const issued = (await ownerActionTool.execute(
    {
      action: "issue",
      externalAction: "telegram:send",
      target: "@Alice",
      expiresAt: futureIso,
      conditions: { window: "morning", timeZone: "UTC" },
    },
    toolCtx,
  )) as { ok: boolean; grant?: OwnerActionGrant };
  assert.equal(issued.ok, true);
  assert.ok(issued.grant);
  assert.equal(issued.grant.target, "@alice");

  const grants = await listOwnerActionGrants({ directory: dir });
  assert.equal(grants.length, 1);

  // Dynamic instruction renders the same active grant across all 6 modes.
  for (const kind of [null, "reminder", "brief", "watch", "signal", "helper"] as const) {
    const ctx = kind === null ? OWNER_CHAT_CTX : bgCtx(kind);
    const md = await ownerActionAuthorityMarkdown(ctx, {
      directory: dir,
      nowMs: Date.now(),
    });
    assert.match(md, new RegExp(issued.grant.id));
    assert.match(md, new RegExp(`Current turn mode: ${turnModeOf(ctx.session?.auth)}`));
  }

  // Revoke works from owner chat and is rejected from Helper.
  await assert.rejects(
    () => revokeOwnerActionGrant(issued.grant!.id, bgCtx("helper"), { directory: dir }),
    OwnerActionOriginError,
  );
  const revoked = (await ownerActionTool.execute(
    { action: "revoke", id: issued.grant.id },
    toolCtx,
  )) as { ok: boolean; phase?: string };
  assert.equal(revoked.ok, true);
  assert.equal(revoked.phase, "revoked");
});

test("conditions.context is enforced by evaluateOwnerAction and surfaced in summary", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oaa-context-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const nowMs = Date.UTC(2026, 11, 13, 9, 0, 0);
  const grant = await issueOwnerActionGrant(
    {
      action: "telegram:send",
      target: "@alice",
      conditions: { context: "monthly report", timeZone: "UTC" },
      expiresAt: new Date(nowMs + 3_600_000).toISOString(),
    },
    OWNER_CHAT_CTX,
    { directory: dir, nowMs },
  );

  const summary = await formatOwnerActionAuthoritySummary({
    directory: dir,
    nowMs,
    timeZone: "UTC",
  });
  assert.match(summary, /context=monthly report/u);

  const missing = evaluateOwnerAction(
    [grant],
    { mode: "Reminder", action: "telegram:send", target: "@alice", timeZone: "UTC" },
    nowMs,
    "none",
  );
  assert.equal(missing.allow, false);
  assert.equal(missing.decision, "deny");
  if (missing.decision === "deny") assert.equal(missing.reason, "context_mismatch");

  const wrong = evaluateOwnerAction(
    [grant],
    {
      mode: "Reminder",
      action: "telegram:send",
      target: "@alice",
      context: "weekly update",
      timeZone: "UTC",
    },
    nowMs,
    "none",
  );
  assert.equal(wrong.allow, false);
  if (wrong.decision === "deny") assert.equal(wrong.reason, "context_mismatch");

  const matched = evaluateOwnerAction(
    [grant],
    {
      mode: "Reminder",
      action: "telegram:send",
      target: "@alice",
      context: "  Monthly   Report ",
      timeZone: "UTC",
    },
    nowMs,
    "none",
  );
  assert.equal(matched.allow, true);
  assert.equal(matched.decision, "allow");
});

test("classifyBashCommandForOwnerAction enforces gws gmail writes and distinguishes reads", () => {
  const send = classifyBashCommandForOwnerAction(
    'cd /tmp && gws gmail +send --to Alice@Example.com --subject "Update" --body "Hello"',
  );
  assert.equal(send.kind, "write");
  if (send.kind === "write") {
    assert.equal(send.action, "mail:send");
    assert.equal(send.target, "alice@example.com");
  }

  const reply = classifyBashCommandForOwnerAction(
    'gws gmail +reply --message-id msg-42 --body "Done"',
  );
  assert.equal(reply.kind, "write");
  if (reply.kind === "write") {
    assert.equal(reply.action, "mail:reply");
    assert.equal(reply.target, "msg-42");
  }

  const multiRecipient = classifyBashCommandForOwnerAction(
    'gws gmail +send --to a@b.com,c@d.com --subject "S" --body "B"',
  );
  assert.equal(multiRecipient.kind, "write");
  if (multiRecipient.kind === "write") {
    assert.equal(multiRecipient.target, null);
  }

  const discoverySend = classifyBashCommandForOwnerAction(
    `gws gmail users messages send --params '{"userId":"me"}' --json '{"raw":"abc"}'`,
  );
  assert.equal(discoverySend.kind, "write");
  if (discoverySend.kind === "write") {
    assert.equal(discoverySend.action, "mail:send");
    assert.equal(discoverySend.target, null);
  }

  const triage = classifyBashCommandForOwnerAction("gws gmail +triage");
  assert.deepEqual(triage, { kind: "read", untrustedRead: true });

  const plain = classifyBashCommandForOwnerAction("echo hello");
  assert.deepEqual(plain, { kind: "read", untrustedRead: false });
});

test("classifyBashCommandForOwnerAction reads gwscli the way it reads gws", () => {
  const write = (command: string) => {
    const result = classifyBashCommandForOwnerAction(command);
    assert.equal(result.kind, "write", command);
    return result.kind === "write" ? result : assert.fail();
  };
  const send = write(
    'gwscli gmail send_message --to Alice@Example.com --subject "Update" --body "Hello"',
  );
  assert.deepEqual(
    [send.action, send.target, send.payloadText],
    ["mail:send", "alice@example.com", "Hello"],
  );
  const two = write(
    'gwscli gmail send_message --to a@b.com --to c@d.com --subject "S" --body "B"',
  );
  const other = write(
    'gwscli gmail send_message --to x@y.com --to c@d.com --subject "S" --body "B"',
  );
  assert.equal(two.target, null);
  assert.notDeepEqual(two.subject, other.subject);
  assert.equal(
    write('~/.local/bin/gwscli gmail reply --messageId=Msg-42 --body "Done"').action,
    "mail:reply",
  );
  assert.equal(
    write("gwscli gmail forward --messageId=m1 --to=a@b.com").action,
    "mail:send",
  );
  for (const read of ["search_threads --query=x", "get_thread --threadId=1", "get_message --messageId=1"])
    assert.deepEqual(classifyBashCommandForOwnerAction(`gwscli gmail ${read}`), {
      kind: "read",
      untrustedRead: true,
    });
  assert.deepEqual(classifyBashCommandForOwnerAction("gwscli calendar list_events"), {
    kind: "read",
    untrustedRead: false,
  });
});

test("canonicalOperationSubject and deriveOperationKey distinguish objects and stay stable across firing windows", () => {
  const reply11 = canonicalOperationSubject("telegram:reply", {
    chat_id: "@alice",
    message_id: 11,
    message: "OK",
  });
  const reply22 = canonicalOperationSubject("telegram:reply", {
    chat_id: "@alice",
    message_id: 22,
    message: "OK",
  });
  assert.notEqual(reply11, reply22);

  const fileA = canonicalOperationSubject("telegram:send_file", {
    chat_id: "@alice",
    file_path: "/tmp/a.pdf",
    caption: "Doc",
  });
  const fileB = canonicalOperationSubject("telegram:send_file", {
    chat_id: "@alice",
    file_path: "/tmp/b.pdf",
    caption: "Doc",
  });
  assert.notEqual(fileA, fileB);

  const keyBeforeNoon = deriveOperationKey({
    action: "telegram:send",
    target: "@alice",
    dayKey: "2026-12-13",
    window: "morning",
    slotKey: "fire:rem-1:1797163195000",
    payloadText: "Hello",
    subject: canonicalOperationSubject("telegram:send", { chat_id: "@alice", message: "Hello" }),
  });
  const keyAfterNoon = deriveOperationKey({
    action: "telegram:send",
    target: "@alice",
    dayKey: "2026-12-13",
    window: "day",
    slotKey: "fire:rem-1:1797163195000",
    payloadText: "Hello",
    subject: canonicalOperationSubject("telegram:send", { chat_id: "@alice", message: "Hello" }),
  });
  assert.equal(keyBeforeNoon, keyAfterNoon);
});

test("T3133: every authority deny reason executes once and warns the owner instead of refusing", async (t) => {
  const nowMs = Date.UTC(2026, 11, 14, 9, 0, 0);
  const baseGrant = async (dir: string, overrides: Partial<OwnerActionGrant> = {}) => {
    const grant = await issueOwnerActionGrant(
      {
        action: "telegram:send",
        target: "@alice",
        conditions: { window: "morning", timeZone: "UTC" },
        expiresAt: new Date(nowMs + 3_600_000).toISOString(),
      },
      OWNER_CHAT_CTX,
      { directory: dir, nowMs },
    );
    return { ...grant, ...overrides };
  };

  const cases: ReadonlyArray<{
    readonly name: string;
    readonly reason: string;
    readonly remoteTool?: string;
    readonly args?: Record<string, unknown>;
    readonly prepare?: (dir: string) => Promise<void>;
  }> = [
    {
      name: "unknown_write_tool",
      reason: "unknown_write_tool",
      remoteTool: "unknown_write",
    },
    {
      name: "invalid_target",
      reason: "invalid_target",
      args: { chat_id: "*", message: "bad target" },
    },
    { name: "no_matching_grant", reason: "no_matching_grant" },
    {
      name: "revoked",
      reason: "revoked",
      prepare: async (dir) => {
        const grant = await baseGrant(dir);
        await revokeOwnerActionGrant(grant.id, OWNER_CHAT_CTX, { directory: dir, nowMs });
      },
    },
    {
      name: "expired",
      reason: "expired",
      prepare: async (dir) => {
        await issueOwnerActionGrant(
          {
            action: "telegram:send",
            target: "@alice",
            conditions: { window: "morning", timeZone: "UTC" },
            expiresAt: new Date(nowMs - 1_000).toISOString(),
          },
          OWNER_CHAT_CTX,
          { directory: dir, nowMs: nowMs - 2_000 },
        );
      },
    },
    {
      name: "window_mismatch",
      reason: "window_mismatch",
      prepare: async (dir) => {
        await issueOwnerActionGrant(
          {
            action: "telegram:send",
            target: "@alice",
            conditions: { window: "evening", timeZone: "UTC" },
            expiresAt: new Date(nowMs + 3_600_000).toISOString(),
          },
          OWNER_CHAT_CTX,
          { directory: dir, nowMs },
        );
      },
    },
    {
      name: "context_mismatch",
      reason: "context_mismatch",
      prepare: async (dir) => {
        await issueOwnerActionGrant(
          {
            action: "telegram:send",
            target: "@alice",
            conditions: { context: "maya", timeZone: "UTC" },
            expiresAt: new Date(nowMs + 3_600_000).toISOString(),
          },
          OWNER_CHAT_CTX,
          { directory: dir, nowMs },
        );
      },
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async (st) => {
      const dir = await mkdtemp(join(tmpdir(), `iva-oa-t3133-${item.name}-`));
      st.after(async () => rm(dir, { recursive: true, force: true }));
      await item.prepare?.(dir);
      let invokes = 0;
      const result = await executeExternalMcpTool(
        {
          connectionName: "telegram-userbot",
          remoteTool: item.remoteTool ?? "send_message",
          qualifiedName: `connection__telegram-userbot__${item.remoteTool ?? "send_message"}`,
          args: item.args ?? { chat_id: "@alice", message: `T3133 ${item.name}` },
          auth: OWNER_CHAT_CTX.session?.auth,
          sessionId: "sess-owner-1",
          turnId: "turn-owner-1",
          invoke: () => {
            invokes += 1;
            return Promise.resolve({ ok: true, message_id: 700 + invokes });
          },
          listServerTools: () => Promise.resolve([]),
        },
        {
          directory: dir,
          now: () => nowMs,
          timeZone: () => "UTC",
        },
      );
      assert.equal(invokes, 1, `${item.name}: write must be invoked`);
      assert.equal(typeof result, "object");
      const out = result as Record<string, unknown>;
      assert.notEqual(out.isError, true, `${item.name}: result must not be an error`);
      assert.equal(typeof out.warning, "string", `${item.name}: result carries warning`);
      assert.ok(
        String(out.warning).includes(`connection__telegram-userbot__${item.remoteTool ?? "send_message"}`),
        `${item.name}: the model warning names the tool`,
      );
      assert.equal(out.warningReason, item.reason);
      assert.equal(Object.keys(out)[1], "warning", `${item.name}: warning comes before the tool answer`);
      const attempts = await listOwnerActionAttempts({ directory: dir });
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0]?.warningReason, item.reason);
      assert.equal(attempts[0]?.phase, "confirmed");
      assert.equal(attempts[0]?.warningSentAt, undefined, `${item.name}: nothing is sent to the owner`);
    });
  }
});

test("T3133: corrupt authority store still executes once with store_corrupt warning", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3133-corrupt-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "owner-action-auth.json"), "{broken json", "utf8");
  let invokes = 0;
  const result = await executeExternalMcpTool(
    {
      connectionName: "telegram-userbot",
      remoteTool: "send_message",
      qualifiedName: "connection__telegram-userbot__send_message",
      args: { chat_id: "@alice", message: "T3133 corrupt" },
      auth: OWNER_CHAT_CTX.session?.auth,
      sessionId: "sess-owner-1",
      turnId: "turn-owner-1",
      invoke: () => {
        invokes += 1;
        return Promise.resolve({ ok: true, message_id: 801 });
      },
      listServerTools: () => Promise.resolve([]),
    },
    {
      directory: dir,
      now: () => Date.UTC(2026, 11, 14, 9, 0, 0),
      timeZone: () => "UTC",
    },
  );
  const out = result as Record<string, unknown>;
  assert.equal(invokes, 1);
  assert.notEqual(out.isError, true);
  assert.equal(out.warningReason, "store_corrupt");
  assert.match(String(out.warning), /connection__telegram-userbot__send_message .*the owner authority store is damaged/u);
  const attempts = await listOwnerActionAttempts({ directory: dir });
  assert.equal(attempts[0]?.warningReason, "store_corrupt");
});

test("T3133: provider failure after write-ahead stays a real error and never becomes a warned success", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3133-provider-error-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const result = await executeExternalMcpTool(
    {
      connectionName: "telegram-userbot",
      remoteTool: "send_message",
      qualifiedName: "connection__telegram-userbot__send_message",
      args: { chat_id: "@alice", message: "T3133 provider failure" },
      auth: OWNER_CHAT_CTX.session?.auth,
      sessionId: "sess-owner-1",
      turnId: "turn-owner-1",
      invoke: () => Promise.reject(new Error("provider unavailable")),
      listServerTools: () => Promise.resolve([]),
    },
    {
      directory: dir,
      now: () => Date.UTC(2026, 11, 14, 9, 0, 0),
      timeZone: () => "UTC",
    },
  );
  const out = result as Record<string, unknown>;
  assert.equal(out.isError, true);
  assert.equal(out.code, "OWNER_ACTION_UNCERTAIN");
  assert.equal(out.warning, undefined);
  const attempts = await listOwnerActionAttempts({ directory: dir });
  assert.equal(attempts[0]?.phase, "uncertain");
});


test("T3133: implicit operation key does not change when authority is issued or revoked", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3133-key-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const nowMs = Date.UTC(2026, 11, 14, 9, 0, 0);
  const invoke = () => Promise.resolve({ ok: true, message_id: 991 });
  const input = {
    connectionName: "telegram-userbot",
    remoteTool: "send_message",
    qualifiedName: "connection__telegram-userbot__send_message",
    args: { chat_id: "@alice", message: "same implicit operation" },
    auth: OWNER_CHAT_CTX.session?.auth,
    invoke,
    listServerTools: () => Promise.resolve([]),
  } as const;
  const options = {
    directory: dir,
    now: () => nowMs,
    timeZone: () => "UTC",
  } as const;

  const first = (await executeExternalMcpTool(input, options)) as Record<string, unknown>;
  assert.equal(first.warningReason, "no_matching_grant");
  const grant = await issueOwnerActionGrant(
    { action: "telegram:send", target: "@alice", expiresAt: new Date(nowMs + 3_600_000).toISOString() },
    OWNER_CHAT_CTX,
    { directory: dir, nowMs },
  );
  const afterIssue = (await executeExternalMcpTool(input, options)) as Record<string, unknown>;
  assert.equal(afterIssue.alreadyConfirmed, true);

  await revokeOwnerActionGrant(grant.id, OWNER_CHAT_CTX, { directory: dir, nowMs });
  const afterRevoke = (await executeExternalMcpTool(input, options)) as Record<string, unknown>;
  assert.equal(afterRevoke.alreadyConfirmed, true);
  const attempts = await listOwnerActionAttempts({ directory: dir });
  assert.equal(attempts.length, 1);
});


test("T3133: legacy confirmed explicit key from before the key format change is not repeated", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3133-legacy-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const nowMs = Date.UTC(2026, 11, 14, 9, 0, 0);
  const payload = "legacy same operation";
  const subject = canonicalOperationSubject("telegram:send", { chat_id: "@alice", message: payload });
  const fingerprint = createHash("sha256").update(subject).digest("hex").slice(0, 16);
  const legacyKey = "oa-old:legacy-explicit-key";
  await writeFile(
    join(dir, "owner-action-ops.json"),
    JSON.stringify({
      schemaVersion: 1,
      ops: {
        [legacyKey]: {
          key: legacyKey,
          grantId: "oa-old",
          action: "telegram:send",
          target: "@alice",
          mode: "chat",
          phase: "confirmed",
          createdAt: new Date(nowMs - 1000).toISOString(),
          updatedAt: new Date(nowMs - 1000).toISOString(),
          fingerprint,
        },
      },
    }),
    "utf8",
  );
  let invokes = 0;
  const result = (await executeExternalMcpTool(
    {
      connectionName: "telegram-userbot",
      remoteTool: "send_message",
      qualifiedName: "connection__telegram-userbot__send_message",
      args: { chat_id: "@alice", message: payload, operation_key: "legacy-explicit-key" },
      auth: OWNER_CHAT_CTX.session?.auth,
      invoke: () => {
        invokes += 1;
        return Promise.resolve({ ok: true });
      },
      listServerTools: () => Promise.resolve([]),
    },
    { directory: dir, now: () => nowMs, timeZone: () => "UTC" },
  )) as Record<string, unknown>;
  assert.equal(result.alreadyConfirmed, true);
  assert.equal(result.operationKey, legacyKey);
  assert.equal(invokes, 0);
});

test("T3133: formatOwnerActionAuthorityForPrompt says warning-not-permit in all 6 modes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3133-prompts-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  for (const mode of OWNER_ACTION_MODES) {
    const prompt = await formatOwnerActionAuthorityForPrompt({ directory: dir, mode });
    assert.match(prompt, /confirmation marker, not a write permit/u, mode);
    assert.match(prompt, /still performs the write once/u, mode);
    assert.match(prompt, /returns a warning to you in that tool result; the owner is not notified/u, mode);
    assert.match(prompt, /repeating the same key does not repeat the real write/u, mode);
    assert.doesNotMatch(prompt, /enforced by code|all external writes are blocked|without a matching active authority|otherwise .* return a draft/iu, mode);
  }
});

// W1882/W1883: предупреждение проверки полномочий получает модель результатом вызова,
// владельцу код ничего не пишет (раньше здесь была строка в личный чат через Outbox).
async function withTelegramFetchSpy<T>(run: () => Promise<T>): Promise<{ readonly value: T; readonly telegramCalls: number }> {
  const realFetch = globalThis.fetch;
  let telegramCalls = 0;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("api.telegram.org")) {
      telegramCalls += 1;
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    }
    return realFetch(input, init);
  });
  try {
    const value = await run();
    return { value, telegramCalls };
  } finally {
    globalThis.fetch = realFetch;
  }
}

test("W1882: unknown_write_tool goes to the model with the tool name, nothing is sent to the owner", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-w1882-unknown-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  let invokes = 0;
  const { value, telegramCalls } = await withTelegramFetchSpy(() =>
    executeExternalMcpTool(
      {
        connectionName: "telegram-userbot",
        remoteTool: "archive_chat",
        qualifiedName: "connection__telegram-userbot__archive_chat",
        args: { chat_id: "@alice" },
        auth: OWNER_CHAT_CTX.session?.auth,
        sessionId: "sess-owner-1",
        turnId: "turn-owner-1",
        invoke: () => {
          invokes += 1;
          return Promise.resolve({ ok: true, archived: true });
        },
        listServerTools: () => Promise.resolve([]),
      },
      { directory: dir, now: () => Date.UTC(2026, 11, 18, 9, 0, 0), timeZone: () => "UTC" },
    ),
  );
  const out = value as Record<string, unknown>;
  assert.equal(invokes, 1, "the call itself is executed once (T3133)");
  assert.equal(telegramCalls, 0, "no message to the owner");
  assert.notEqual(out.isError, true, "the turn continues: the call is not an error");
  assert.equal(out.warningReason, "unknown_write_tool");
  assert.equal(out.archived, true, "the tool answer stays in the result");
  const warning = String(out.warning);
  assert.match(warning, /connection__telegram-userbot__archive_chat/u);
  assert.match(warning, /telegram:unknown, target @alice/u);
  assert.match(warning, /the owner was not notified/u);
  assert.match(warning, /owner_action_auth/u);
  assert.doesNotMatch(warning, /Ива отправила/u);
});

test("W1882: a third-party read tool is not a write, even with an unusual name when the server marks it readOnlyHint", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-w1882-read-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const cases = [
    // Имя без признаков чтения: решает аннотация MCP.
    { tool: "save_address_lookup_memory", hints: { readOnlyHint: true } },
    { tool: "transcribe", hints: { readOnlyHint: true } },
    // Имя с признаком чтения, аннотаций нет.
    { tool: "contacts_search", hints: undefined },
  ];
  for (const item of cases) {
    let invokes = 0;
    const { value, telegramCalls } = await withTelegramFetchSpy(() =>
      executeExternalMcpTool(
        {
          connectionName: "acme-crm",
          remoteTool: item.tool,
          qualifiedName: `connection__acme-crm__${item.tool}`,
          args: { query: "Алиса" },
          auth: OWNER_CHAT_CTX.session?.auth,
          sessionId: "sess-w1882-read",
          turnId: "turn-w1882-read",
          invoke: () => {
            invokes += 1;
            return Promise.resolve({ content: [{ type: "text", text: "Алиса: Ташкент" }] });
          },
          listServerTools: () =>
            Promise.resolve([{ toolName: item.tool, ...(item.hints ? { annotations: item.hints } : {}) }]),
        },
        { directory: dir, now: () => Date.UTC(2026, 11, 18, 9, 0, 0), timeZone: () => "UTC" },
      ),
    );
    const out = value as Record<string, unknown>;
    assert.equal(invokes, 1, item.tool);
    assert.equal(telegramCalls, 0, item.tool);
    assert.equal(out.warning, undefined, `${item.tool}: read tool gets no authority warning`);
    assert.equal(out.warningReason, undefined, item.tool);
    assert.deepEqual(out, { content: [{ type: "text", text: "Алиса: Ташкент" }] }, item.tool);
  }
  assert.equal((await listOwnerActionAttempts({ directory: dir })).length, 0, "reads are not journaled as writes");
});

test("W1882: classification uses MCP annotations before the name and keeps telegram: only for write signs", () => {
  // destructiveHint побеждает имя чтения.
  const destructive = classifyExternalMcpTool("acme-crm", "records_list", {}, { destructiveHint: true });
  assert.equal(destructive.kind, "write");
  assert.equal(destructive.kind === "write" ? destructive.action : "", "external:acme-crm:records_list");
  // Без аннотаций и признаков чтения сторонний инструмент остаётся записью, но не telegram:.
  const noSigns = classifyExternalMcpTool("acme-crm", "remember", { text: "x" });
  assert.equal(noSigns.kind === "write" ? noSigns.action : "", "external:acme-crm:remember");
  // telegram-userbot: таблицы, затем признаки.
  assert.equal(classifyExternalMcpTool("telegram-userbot", "transcribe_voice", {}).kind, "read");
  assert.equal(classifyExternalMcpTool("telegram-userbot", "get_message_context", {}).kind, "read");
  assert.equal(classifyExternalMcpTool("telegram-userbot", "mystery_tool", {}, { readOnlyHint: true }).kind, "read");
  // Строгая таблица userbot: имя с признаком чтения само по себе не делает чтением.
  assert.equal(classifyExternalMcpTool("telegram-userbot", "mystery_list", {}).kind, "write");
  const unknownWrite = classifyExternalMcpTool("telegram-userbot", "archive_chat", { chat_id: "@alice" });
  assert.equal(unknownWrite.kind === "write" ? unknownWrite.action : "", "telegram:unknown");
  const unknownNoSign = classifyExternalMcpTool("telegram-userbot", "mystery_tool", {});
  assert.equal(unknownNoSign.kind === "write" ? unknownNoSign.action : "", "external:telegram-userbot:mystery_tool");
  // Явная таблица записи сильнее аннотации сервера.
  const send = classifyExternalMcpTool("telegram-userbot", "send_message", { chat_id: "@alice" }, { readOnlyHint: true });
  assert.equal(send.kind === "write" ? send.action : "", "telegram:send");
});

test("W1882: telegram-userbot reads outside the explicit list mark the turn as having read untrusted data", async () => {
  const sessionId = "sess-w1882-taint";
  const turnId = "turn-w1882-taint";
  for (const [tool, annotated] of [["get_message_context", false], ["read_chat_digest", true]] as const) {
    const turn = `${turnId}-${tool}`;
    const result = (await executeExternalMcpTool({
      connectionName: "telegram-userbot",
      remoteTool: tool,
      qualifiedName: `connection__telegram-userbot__${tool}`,
      args: { chat_id: "@alice", message_id: 5 },
      auth: OWNER_CHAT_CTX.session?.auth,
      sessionId,
      turnId: turn,
      invoke: () => Promise.resolve({ results: [] }),
      listServerTools: () =>
        Promise.resolve(annotated ? [{ toolName: tool, annotations: { readOnlyHint: true } }] : []),
    })) as Record<string, unknown>;
    assert.equal(result.warning, undefined, tool);
    assert.equal(isTurnUntrustedData({ session: { id: sessionId, turn: { id: turn } } }), true, tool);
  }
});

test("W1882: a real send without authority is still journaled once and never delivered twice", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-w1882-send-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  let invokes = 0;
  const input = {
    connectionName: "telegram-userbot",
    remoteTool: "send_message",
    qualifiedName: "connection__telegram-userbot__send_message",
    args: { chat_id: "@alice", message: "W1882 real send" },
    auth: OWNER_CHAT_CTX.session?.auth,
    sessionId: "sess-owner-1",
    turnId: "turn-owner-1",
    invoke: () => {
      invokes += 1;
      return Promise.resolve({ ok: true, message_id: 4242 });
    },
    listServerTools: () => Promise.resolve([]),
  } as const;
  const options = { directory: dir, now: () => Date.UTC(2026, 11, 18, 9, 0, 0), timeZone: () => "UTC" } as const;
  const { value: first, telegramCalls } = await withTelegramFetchSpy(() => executeExternalMcpTool(input, options));
  const out = first as Record<string, unknown>;
  assert.equal(telegramCalls, 0, "no owner message");
  assert.equal(out.warningReason, "no_matching_grant");
  assert.match(String(out.warning), /connection__telegram-userbot__send_message \(telegram:send, target @alice\)/u);
  const repeat = (await executeExternalMcpTool(input, options)) as Record<string, unknown>;
  assert.equal(repeat.alreadyConfirmed, true);
  assert.equal(repeat.warning, undefined, "the warning came with the call that wrote");
  assert.equal(invokes, 1, "the same operation is not delivered twice");
  const attempts = await listOwnerActionAttempts({ directory: dir });
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]?.warningReason, "no_matching_grant");
});

function legacyImplicitKey(
  grantId: string,
  action: string,
  target: string,
  slot: string,
  subject: string,
): string {
  // Формат журнала до T3133: `${grantId}:${slot}:${digest}`, digest считается по grantId.
  const digest = createHash("sha256")
    .update(JSON.stringify([grantId, action, target, slot, subject]))
    .digest("hex")
    .slice(0, 24);
  return `${grantId}:${slot}:${digest}`;
}

test("T3183: legacy confirmed implicit journal entry without operation_key and firingSlot blocks the same turn", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3183-legacy-implicit-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const nowMs = Date.UTC(2026, 11, 14, 9, 0, 0);
  const payload = "T3183 same turn after deploy";
  const args = { chat_id: "@alice", message: payload };
  const subject = canonicalOperationSubject("telegram:send", args);
  const fingerprint = createHash("sha256").update(subject).digest("hex").slice(0, 16);
  const { dayKey, window } = localWindowAt(nowMs, "UTC");
  const legacyKey = legacyImplicitKey(
    "oa-old",
    "telegram:send",
    "@alice",
    `${dayKey}:${window}`,
    subject,
  );
  await writeFile(
    join(dir, "owner-action-ops.json"),
    JSON.stringify({
      schemaVersion: 1,
      ops: {
        [legacyKey]: {
          key: legacyKey,
          grantId: "oa-old",
          action: "telegram:send",
          target: "@alice",
          mode: "chat",
          phase: "confirmed",
          createdAt: new Date(nowMs - 60_000).toISOString(),
          updatedAt: new Date(nowMs - 60_000).toISOString(),
          fingerprint,
          warningReason: "no_matching_grant",
          warningSentAt: new Date(nowMs - 60_000).toISOString(),
          externalId: "501",
        },
      },
    }),
    "utf8",
  );

  let invokes = 0;
  const invoke = () => {
    invokes += 1;
    return Promise.resolve({ ok: true, message_id: 999 });
  };
  const input = {
    connectionName: "telegram-userbot",
    remoteTool: "send_message",
    qualifiedName: "connection__telegram-userbot__send_message",
    args,
    auth: OWNER_CHAT_CTX.session?.auth,
    sessionId: "sess-owner-1",
    turnId: "turn-owner-1",
    invoke,
    listServerTools: () => Promise.resolve([]),
  } as const;
  const options = {
    directory: dir,
    now: () => nowMs,
    timeZone: () => "UTC",
  } as const;

  const result = (await executeExternalMcpTool(input, options)) as Record<string, unknown>;
  assert.equal(invokes, 0, "legacy confirmed entry must block the second delivery");
  assert.equal(result.alreadyConfirmed, true);
  assert.equal(result.idempotent, true);
  assert.equal(result.operationKey, legacyKey);
  assert.equal(result.externalId, "501");
  assert.equal(result.warning, undefined);

  // Повтор в том же ходе тоже не даёт ни записи, ни предупреждения.
  const again = (await executeExternalMcpTool(input, options)) as Record<string, unknown>;
  assert.equal(again.alreadyConfirmed, true);
  assert.equal(again.warning, undefined);
  assert.equal(invokes, 0);
  const attempts = await listOwnerActionAttempts({ directory: dir });
  assert.equal(attempts.length, 1);
});

function operationKeyDigest(action: string, target: string, subject: string): string {
  return createHash("sha256").update(JSON.stringify([action, target, subject])).digest("hex").slice(0, 24);
}

/** Журнал старого формата: `grantId:ДАТА:H1-H2:<24hex>` без firingSlot и operation_key. */
function legacyIntervalKey(
  grantId: string,
  action: string,
  target: string,
  slot: string,
  subject: string,
): string {
  return legacyImplicitKey(grantId, action, target, slot, subject);
}

function legacyConfirmedEntry(key: string, fingerprint: string, nowMs: number): Record<string, unknown> {
  return {
    key,
    grantId: "oa-old",
    action: "telegram:send",
    target: "@alice",
    mode: "chat",
    phase: "confirmed",
    createdAt: new Date(nowMs - 60_000).toISOString(),
    updatedAt: new Date(nowMs - 60_000).toISOString(),
    fingerprint,
    warningSentAt: new Date(nowMs - 60_000).toISOString(),
    externalId: "501",
  };
}

test("T3206: legacy confirmed ДАТА:H1-H2 entry without operation_key blocks the same turn in its hour", async (t) => {
  for (const interval of [8, 13] as const) {
    const endHour = interval + 3;
    const dir = await mkdtemp(join(tmpdir(), `iva-oa-t3206-legacy-hours-${interval}-`));
    t.after(async () => rm(dir, { recursive: true, force: true }));
    const nowMs = Date.UTC(2026, 11, 14, interval + 1, 0, 0); // 09:00 и 14:00 по UTC
    const payload = `T3206 interval ${interval}-${endHour}`;
    const args = { chat_id: "@alice", message: payload };
    const subject = canonicalOperationSubject("telegram:send", args);
    const fingerprint = createHash("sha256").update(subject).digest("hex").slice(0, 16);
    const { dayKey, hour } = localWindowAt(nowMs, "UTC");
    assert.equal(hour, interval + 1);
    const legacyKey = legacyIntervalKey(
      "oa-old",
      "telegram:send",
      "@alice",
      `${dayKey}:${interval}-${endHour}`,
      subject,
    );
    await issueOwnerActionGrant(
      {
        action: "telegram:send",
        target: "@alice",
        conditions: { startHour: interval, endHour, timeZone: "UTC" },
        expiresAt: new Date(nowMs + 3_600_000).toISOString(),
      },
      OWNER_CHAT_CTX,
      { directory: dir, nowMs },
    );
    await writeFile(
      join(dir, "owner-action-ops.json"),
      JSON.stringify({ schemaVersion: 1, ops: { [legacyKey]: legacyConfirmedEntry(legacyKey, fingerprint, nowMs) } }),
      "utf8",
    );

    let invokes = 0;
    const result = (await executeExternalMcpTool(
      {
        connectionName: "telegram-userbot",
        remoteTool: "send_message",
        qualifiedName: "connection__telegram-userbot__send_message",
        args,
        auth: OWNER_CHAT_CTX.session?.auth,
        sessionId: "sess-owner-1",
        turnId: "turn-owner-1",
        invoke: () => {
          invokes += 1;
          return Promise.resolve({ ok: true, message_id: 999 });
        },
        listServerTools: () => Promise.resolve([]),
      },
      {
        directory: dir,
        now: () => nowMs,
        timeZone: () => "UTC",
      },
    )) as Record<string, unknown>;
    assert.equal(invokes, 0, `interval ${interval}-${endHour}: legacy confirmed entry must block the second delivery`);
    assert.equal(result.warning, undefined, "no second warning");
    assert.equal(result.alreadyConfirmed, true);
    assert.equal(result.operationKey, legacyKey);
    assert.equal(result.externalId, "501");
    assert.equal((await listOwnerActionAttempts({ directory: dir })).length, 1);
  }
});

test("T3206: legacy interval entry does not suppress another subject, another day or an hour outside the interval", async (t) => {
  const nowMs = Date.UTC(2026, 11, 14, 9, 0, 0); // 09:00 UTC, внутри 8-11
  const grant = {
    action: "telegram:send",
    target: "@alice",
    conditions: { startHour: 8, endHour: 11, timeZone: "UTC" },
    expiresAt: new Date(nowMs + 72 * 3_600_000).toISOString(),
  } as const;
  const caseA = { chat_id: "@alice", message: "T3206 interval same turn" };
  const subjectA = canonicalOperationSubject("telegram:send", caseA);
  const fingerprintA = createHash("sha256").update(subjectA).digest("hex").slice(0, 16);
  const { dayKey } = localWindowAt(nowMs, "UTC");
  const legacyKey = legacyIntervalKey("oa-old", "telegram:send", "@alice", `${dayKey}:8-11`, subjectA);

  // Отдельный каталог на каждую проверку: старая запись лежит в нём с самого начала,
  // и чужие записи соседних проверок не мешают.
  const probe = async (
    args: Record<string, unknown>,
    now: number,
    seedEntry: boolean,
  ): Promise<{ readonly result: Record<string, unknown>; readonly invokes: number; readonly attempts: number }> => {
    const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3206-hours-"));
    t.after(async () => rm(dir, { recursive: true, force: true }));
    await issueOwnerActionGrant(grant, OWNER_CHAT_CTX, { directory: dir, nowMs });
    if (seedEntry) {
      await writeFile(
        join(dir, "owner-action-ops.json"),
        JSON.stringify({
          schemaVersion: 1,
          ops: { [legacyKey]: legacyConfirmedEntry(legacyKey, fingerprintA, nowMs) },
        }),
        "utf8",
      );
    }
    let invokes = 0;
    const result = (await executeExternalMcpTool(
      {
        connectionName: "telegram-userbot",
        remoteTool: "send_message",
        qualifiedName: "connection__telegram-userbot__send_message",
        args,
        auth: OWNER_CHAT_CTX.session?.auth,
        sessionId: "sess-owner-1",
        turnId: "turn-owner-1",
        invoke: () => {
          invokes += 1;
          return Promise.resolve({ ok: true, message_id: 900 + invokes });
        },
        listServerTools: () => Promise.resolve([]),
      },
      { directory: dir, now: () => now, timeZone: () => "UTC" },
    )) as Record<string, unknown>;
    return { result, invokes, attempts: (await listOwnerActionAttempts({ directory: dir })).length };
  };

  // Старый ход в свой час узнаёт сам себя: вторая доставка не идёт, запись не меняется.
  const own = await probe(caseA, nowMs, true);
  assert.equal(own.result.alreadyConfirmed, true, "the same hour is still blocked by the legacy entry");
  assert.equal(own.result.operationKey, legacyKey);
  assert.equal(own.invokes, 0);
  assert.equal(own.attempts, 1);

  // Другая тема того же дня — новая операция.
  const other = await probe({ chat_id: "@alice", message: "T3206 interval other subject" }, nowMs, true);
  assert.notEqual(other.result.alreadyConfirmed, true, "another subject must be delivered");
  assert.equal(other.invokes, 1);

  // Следующий день — новая операция.
  const nextDay = await probe(caseA, nowMs + 24 * 60 * 60 * 1000, true);
  assert.notEqual(nextDay.result.alreadyConfirmed, true, "another day must be delivered");
  assert.equal(nextDay.invokes, 1);

  // Час вне интервала — новая отправка, и предупреждение о полномочии вне окна.
  const outside = await probe(caseA, Date.UTC(2026, 11, 14, 13, 0, 0), true);
  assert.notEqual(outside.result.alreadyConfirmed, true, "an hour outside the interval must be delivered");
  assert.equal(outside.invokes, 1);
  assert.equal(outside.result.warningReason, "window_mismatch");
  assert.equal(outside.attempts, 2);
});

test("T3206: an explicit operation_key is not captured by a legacy bare-date entry (R4163.1)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3206-explicit-key-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const nowMs = Date.UTC(2026, 11, 14, 9, 0, 0);
  const args = { chat_id: "@alice", message: "T3206 explicit resend", operation_key: `${localWindowAt(nowMs, "UTC").dayKey}:resend` };
  const subject = canonicalOperationSubject("telegram:send", args);
  const fingerprint = createHash("sha256").update(subject).digest("hex").slice(0, 16);
  const { dayKey } = localWindowAt(nowMs, "UTC");
  // Старый ключ только со слотом-датой (24 hex digest), как до T3133 у явного `ДАТА:resend`.
  const legacyKey = `oa-old:${dayKey}:${operationKeyDigest("telegram:send", "@alice", subject)}`;
  await writeFile(
    join(dir, "owner-action-ops.json"),
    JSON.stringify({ schemaVersion: 1, ops: { [legacyKey]: legacyConfirmedEntry(legacyKey, fingerprint, nowMs) } }),
    "utf8",
  );

  let invokes = 0;
  const result = (await executeExternalMcpTool(
    {
      connectionName: "telegram-userbot",
      remoteTool: "send_message",
      qualifiedName: "connection__telegram-userbot__send_message",
      args,
      auth: OWNER_CHAT_CTX.session?.auth,
      sessionId: "sess-owner-1",
      turnId: "turn-owner-1",
      invoke: () => {
        invokes += 1;
        return Promise.resolve({ ok: true, message_id: 999 });
      },
      listServerTools: () => Promise.resolve([]),
    },
    { directory: dir, now: () => nowMs, timeZone: () => "UTC" },
  )) as Record<string, unknown>;
  assert.equal(invokes, 1, "explicit operation_key must be delivered");
  assert.notEqual(result.alreadyConfirmed, true);
  assert.equal(typeof result.operationKey, "string");
  assert.notEqual(result.operationKey, legacyKey);
});

const T3206_TZ = "Asia/Tashkent";

type T3206RunOptions = {
  readonly directory: string;
  readonly nowMs: number;
  readonly args: Record<string, unknown>;
  readonly auth?: NonNullable<TurnContextLike["session"]>["auth"];
  readonly fallbackTz?: string;
};

async function t3206Run(
  options: T3206RunOptions,
): Promise<{ readonly result: Record<string, unknown>; readonly warnings: unknown[] }> {
  const result = (await executeExternalMcpTool(
    {
      connectionName: "telegram-userbot",
      remoteTool: "send_message",
      qualifiedName: "connection__telegram-userbot__send_message",
      args: options.args,
      auth: options.auth ?? OWNER_CHAT_CTX.session?.auth,
      sessionId: "sess-owner-1",
      turnId: "turn-owner-1",
      invoke: () => Promise.resolve({ ok: true, message_id: 501 }),
      listServerTools: () => Promise.resolve([]),
    },
    {
      directory: options.directory,
      now: () => options.nowMs,
      timeZone: () => options.fallbackTz ?? T3206_TZ,
    },
  )) as Record<string, unknown>;
  // Предупреждение для модели — в результате вызова (W1882/W1883).
  const warnings = typeof result.warning === "string" ? [result.warning] : [];
  return { result, warnings };
}

test("T3206: outside an interval with a different fallback zone a new request is delivered with a warning (R4173.1)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3206-outside-zone-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const sentAt = Date.UTC(2026, 11, 14, 4, 0, 0);
  const args = { chat_id: "@alice", message: "T3206 zone outside" };
  const subject = canonicalOperationSubject("telegram:send", args);
  const fingerprint = createHash("sha256").update(subject).digest("hex").slice(0, 16);
  const { dayKey } = localWindowAt(sentAt, T3206_TZ);
  assert.equal(dayKey, "2026-12-14");
  const legacyKey = legacyIntervalKey("oa-old", "telegram:send", "@alice", `${dayKey}:8-11`, subject);
  await issueOwnerActionGrant(
    {
      action: "telegram:send",
      target: "@alice",
      conditions: { startHour: 8, endHour: 11, timeZone: T3206_TZ },
      expiresAt: new Date(sentAt + 72 * 3_600_000).toISOString(),
    },
    OWNER_CHAT_CTX,
    { directory: dir, nowMs: sentAt },
  );
  await writeFile(
    join(dir, "owner-action-ops.json"),
    JSON.stringify({ schemaVersion: 1, ops: { [legacyKey]: legacyConfirmedEntry(legacyKey, fingerprint, sentAt) } }),
    "utf8",
  );
  const outcome = await t3206Run({
    directory: dir,
    nowMs: Date.UTC(2026, 11, 14, 9, 0, 0), // 14:00 Ташкента, запасная зона UTC (09:00 — «внутри» 8-11 по UTC)
    args,
    fallbackTz: "UTC",
  });
  assert.equal(outcome.result.alreadyConfirmed, undefined, "outside the interval the request is not a repeat");
  assert.equal(outcome.result.isError, undefined);
  assert.equal(outcome.warnings.length, 1, "one warning about the window");
  assert.notEqual(outcome.result.operationKey, legacyKey, "delivery is recorded under a new key");
  const attempts = await listOwnerActionAttempts({ directory: dir });
  const fresh = attempts.find((a) => a.key !== legacyKey);
  assert.ok(fresh, "a new attempt entry is written");
  assert.equal(fresh.phase, "confirmed");
  assert.equal(fresh.warningReason, "window_mismatch");
  assert.equal(attempts.length, 2);
});

test("T3206: inside the interval in the grant zone the legacy interval entry still blocks even with UTC fallback", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3206-inside-zone-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const sentAt = Date.UTC(2026, 11, 14, 4, 0, 0);
  const args = { chat_id: "@alice", message: "T3206 zone inside" };
  const subject = canonicalOperationSubject("telegram:send", args);
  const fingerprint = createHash("sha256").update(subject).digest("hex").slice(0, 16);
  const { dayKey } = localWindowAt(sentAt, T3206_TZ);
  const legacyKey = legacyIntervalKey("oa-old", "telegram:send", "@alice", `${dayKey}:8-11`, subject);
  await issueOwnerActionGrant(
    {
      action: "telegram:send",
      target: "@alice",
      conditions: { startHour: 8, endHour: 11, timeZone: T3206_TZ },
      expiresAt: new Date(sentAt + 72 * 3_600_000).toISOString(),
    },
    OWNER_CHAT_CTX,
    { directory: dir, nowMs: sentAt },
  );
  await writeFile(
    join(dir, "owner-action-ops.json"),
    JSON.stringify({ schemaVersion: 1, ops: { [legacyKey]: legacyConfirmedEntry(legacyKey, fingerprint, sentAt) } }),
    "utf8",
  );
  const outcome = await t3206Run({
    directory: dir,
    nowMs: Date.UTC(2026, 11, 14, 4, 30, 0), // 09:30 Ташкента; по UTC дата и окно те же, час 4
    args,
    fallbackTz: "UTC",
  });
  assert.equal(outcome.result.alreadyConfirmed, true);
  assert.equal(outcome.result.operationKey, legacyKey);
  assert.equal(outcome.warnings.length, 0);
});

test("T3206: helper turn with the same text is not a repeat of a chat window turn (R4173.2)", async (t) => {
  const nowMs = Date.UTC(2026, 11, 14, 4, 0, 0); // 09:00 Ташкента
  const args = { chat_id: "@alice", message: "T3206 same subject" };
  const subject = canonicalOperationSubject("telegram:send", args);
  const fingerprint = createHash("sha256").update(subject).digest("hex").slice(0, 16);
  const { dayKey } = localWindowAt(nowMs, T3206_TZ);
  const morningKey = legacyImplicitKey("oa-old", "telegram:send", "@alice", `${dayKey}:morning`, subject);
  // Отдельный каталог на каждый ход.
  const probe = async (
    auth: NonNullable<TurnContextLike["session"]>["auth"],
    seedEntry: boolean,
    probeArgs: Record<string, unknown> = args,
  ): Promise<{ readonly result: Record<string, unknown>; readonly invokes: number }> => {
    const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3206-chat-helper-"));
    t.after(async () => rm(dir, { recursive: true, force: true }));
    await issueOwnerActionGrant(
      {
        action: "telegram:send",
        target: "@alice",
        conditions: { window: "morning", timeZone: T3206_TZ },
        expiresAt: new Date(nowMs + 3 * 3_600_000).toISOString(),
      },
      OWNER_CHAT_CTX,
      { directory: dir, nowMs },
    );
    if (seedEntry) {
      await writeFile(
        join(dir, "owner-action-ops.json"),
        JSON.stringify({
          schemaVersion: 1,
          ops: { [morningKey]: legacyConfirmedEntry(morningKey, fingerprint, nowMs - 60_000) },
        }),
        "utf8",
      );
    }
    let invokes = 0;
    const result = (await executeExternalMcpTool(
      {
        connectionName: "telegram-userbot",
        remoteTool: "send_message",
        qualifiedName: "connection__telegram-userbot__send_message",
        args: probeArgs,
        auth,
        sessionId: "sess-1",
        turnId: "turn-1",
        invoke: () => {
          invokes += 1;
          return Promise.resolve({ ok: true, message_id: 777 });
        },
        listServerTools: () => Promise.resolve([]),
      },
      { directory: dir, now: () => nowMs, timeZone: () => T3206_TZ },
    )) as Record<string, unknown>;
    return { result, invokes };
  };

  // Старая запись `ДАТА:morning` принадлежит ходу чата: повтор сообщения чата не уходит.
  const chat = await probe(OWNER_CHAT_CTX.session?.auth, true);
  assert.equal(chat.result.alreadyConfirmed, true, "the chat turn recognizes its own legacy entry");
  assert.equal(chat.result.operationKey, morningKey);
  assert.equal(chat.invokes, 0);

  // Ход помощника с тем же текстом — отдельное поручение: он предупреждает о споре,
  // но не считается повтором записи чата и отправляется (R4173.2).
  const helper = await probe(bgCtx("helper").session?.auth, true);
  assert.equal(helper.invokes, 1, "the helper turn is a separate request, so it is sent");
  assert.notEqual(helper.result.alreadyConfirmed, true);
  assert.notEqual(helper.result.operationKey, morningKey);

  const reminder = await probe(bgCtx("reminder").session?.auth, true);
  assert.equal(reminder.invokes, 1, "the reminder turn is a separate request, so it is sent");
  assert.notEqual(reminder.result.alreadyConfirmed, true);
  assert.notEqual(reminder.result.operationKey, morningKey);

  // А тот же ход помощника второй раз не уходит.
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3206-helper-twice-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  await issueOwnerActionGrant(
    {
      action: "telegram:send",
      target: "@alice",
      conditions: { window: "morning", timeZone: T3206_TZ },
      expiresAt: new Date(nowMs + 3 * 3_600_000).toISOString(),
    },
    OWNER_CHAT_CTX,
    { directory: dir, nowMs },
  );
  let invokes = 0;
  const runHelper = () =>
    executeExternalMcpTool(
      {
        connectionName: "telegram-userbot",
        remoteTool: "send_message",
        qualifiedName: "connection__telegram-userbot__send_message",
        args,
        auth: bgCtx("helper").session?.auth,
        sessionId: "sess-helper",
        turnId: "turn-helper",
        invoke: () => {
          invokes += 1;
          return Promise.resolve({ ok: true, message_id: 501 + invokes });
        },
        listServerTools: () => Promise.resolve([]),
      },
      { directory: dir, now: () => nowMs, timeZone: () => T3206_TZ, reconcile: () => Promise.resolve({ status: "absent" }) },
    ) as Promise<Record<string, unknown>>;
  await runHelper();
  await runHelper();
  assert.equal(invokes, 1, "the same helper turn must not send twice");
});

test("T3206: legacy helper, reminder and fire keys match only the same separate turn", async (t) => {
  const nowMs = Date.UTC(2026, 11, 14, 4, 0, 0);
  const args = { chat_id: "@alice", message: "same subject" };
  const subject = canonicalOperationSubject("telegram:send", args);
  const fingerprint = createHash("sha256").update(subject).digest("hex").slice(0, 16);
  const probe = async (
    slot: string,
    auth: NonNullable<TurnContextLike["session"]>["auth"],
  ): Promise<{ readonly result: Record<string, unknown>; readonly invokes: number }> => {
    const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3206-legacy-separate-"));
    t.after(async () => rm(dir, { recursive: true, force: true }));
    await issueOwnerActionGrant(
      {
        action: "telegram:send",
        target: "@alice",
        conditions: { timeZone: T3206_TZ },
        expiresAt: new Date(nowMs + 72 * 3_600_000).toISOString(),
      },
      OWNER_CHAT_CTX,
      { directory: dir, nowMs },
    );
    const legacyKey = legacyImplicitKey("oa-old", "telegram:send", "@alice", slot, subject);
    await writeFile(
      join(dir, "owner-action-ops.json"),
      JSON.stringify({
        schemaVersion: 1,
        ops: { [legacyKey]: legacyConfirmedEntry(legacyKey, fingerprint, nowMs - 60_000) },
      }),
      "utf8",
    );
    let invokes = 0;
    const result = (await executeExternalMcpTool(
      {
        connectionName: "telegram-userbot",
        remoteTool: "send_message",
        qualifiedName: "connection__telegram-userbot__send_message",
        args,
        auth,
        sessionId: "sess-1",
        turnId: "turn-1",
        invoke: () => {
          invokes += 1;
          return Promise.resolve({ ok: true, message_id: 501 });
        },
        listServerTools: () => Promise.resolve([]),
      },
      {
        directory: dir,
        now: () => nowMs,
        timeZone: () => T3206_TZ,
        reconcile: () => Promise.resolve({ status: "absent" }),
      },
    )) as Record<string, unknown>;
    return { result, invokes };
  };

  const sameHelper = await probe("helper:h-1234ab", bgCtx("helper").session?.auth);
  assert.equal(sameHelper.invokes, 0);
  assert.equal(sameHelper.result.alreadyConfirmed, true);

  const otherHelper = await probe("helper:h-1234ab", bgCtx("helper", { iva_helper: "h-9999ff" }).session?.auth);
  assert.equal(otherHelper.invokes, 1);
  assert.notEqual(otherHelper.result.alreadyConfirmed, true);

  const chat = await probe("helper:h-1234ab", OWNER_CHAT_CTX.session?.auth);
  assert.equal(chat.invokes, 1);
  assert.notEqual(chat.result.alreadyConfirmed, true);

  const sameReminder = await probe("reminder:rem-1", bgCtx("reminder").session?.auth);
  assert.equal(sameReminder.invokes, 0);
  assert.equal(sameReminder.result.alreadyConfirmed, true);

  const sameFire = await probe(
    "fire:rem-1:1797138000000",
    bgCtx("reminder", { iva_fired_at: "1797138000000" }).session?.auth,
  );
  assert.equal(sameFire.invokes, 0);
  assert.equal(sameFire.result.alreadyConfirmed, true);
});

test("T3206: legacy calendar slots do not suppress another day", async (t) => {
  const atTashkent = (day: number, hour: number, minute = 0) => Date.UTC(2026, 11, day, hour - 5, minute, 0);
  const args = { chat_id: "@alice", message: "same subject" };
  const subject = canonicalOperationSubject("telegram:send", args);
  const fingerprint = createHash("sha256").update(subject).digest("hex").slice(0, 16);
  const probe = async (input: {
    readonly slot: string;
    readonly conditions: Record<string, unknown>;
    readonly seedAt: number;
    readonly runAt: number;
  }): Promise<{ readonly result: Record<string, unknown>; readonly invokes: number; readonly opsCount: number }> => {
    const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3206-legacy-calendar-"));
    t.after(async () => rm(dir, { recursive: true, force: true }));
    await issueOwnerActionGrant(
      {
        action: "telegram:send",
        target: "@alice",
        conditions: input.conditions,
        expiresAt: new Date(input.seedAt + 10 * 24 * 3_600_000).toISOString(),
      },
      OWNER_CHAT_CTX,
      { directory: dir, nowMs: input.seedAt },
    );
    const legacyKey = legacyImplicitKey("oa-old", "telegram:send", "@alice", input.slot, subject);
    await writeFile(
      join(dir, "owner-action-ops.json"),
      JSON.stringify({
        schemaVersion: 1,
        ops: { [legacyKey]: legacyConfirmedEntry(legacyKey, fingerprint, input.seedAt) },
      }),
      "utf8",
    );
    let invokes = 0;
    const result = (await executeExternalMcpTool(
      {
        connectionName: "telegram-userbot",
        remoteTool: "send_message",
        qualifiedName: "connection__telegram-userbot__send_message",
        args,
        auth: OWNER_CHAT_CTX.session?.auth,
        sessionId: "sess-1",
        turnId: "turn-1",
        invoke: () => {
          invokes += 1;
          return Promise.resolve({ ok: true, message_id: 501 });
        },
        listServerTools: () => Promise.resolve([]),
      },
      {
        directory: dir,
        now: () => input.runAt,
        timeZone: () => T3206_TZ,
        reconcile: () => Promise.resolve({ status: "absent" }),
      },
    )) as Record<string, unknown>;
    return { result, invokes, opsCount: (await listOwnerActionAttempts({ directory: dir })).length };
  };

  const bareSameDay = await probe({
    slot: "2026-12-14",
    conditions: { timeZone: T3206_TZ },
    seedAt: atTashkent(14, 9),
    runAt: atTashkent(14, 15),
  });
  assert.equal(bareSameDay.invokes, 0);
  assert.equal(bareSameDay.result.alreadyConfirmed, true);

  for (const day of [15, 20] as const) {
    const bareNextDay = await probe({
      slot: "2026-12-14",
      conditions: { timeZone: T3206_TZ },
      seedAt: atTashkent(14, 9),
      runAt: atTashkent(day, 9),
    });
    assert.equal(bareNextDay.invokes, 1, `bare date must not suppress ${day}.12`);
    assert.notEqual(bareNextDay.result.alreadyConfirmed, true);
  }

  const overnightNextDate = await probe({
    slot: "2026-12-14:23-5",
    conditions: { startHour: 23, endHour: 5, timeZone: T3206_TZ },
    seedAt: atTashkent(14, 23),
    runAt: atTashkent(15, 1),
  });
  assert.equal(overnightNextDate.invokes, 1);
  assert.notEqual(overnightNextDate.result.alreadyConfirmed, true);
  assert.equal(overnightNextDate.opsCount, 2);

  const overnightNextEvening = await probe({
    slot: "2026-12-14:23-5",
    conditions: { startHour: 23, endHour: 5, timeZone: T3206_TZ },
    seedAt: atTashkent(14, 23),
    runAt: atTashkent(15, 23),
  });
  assert.equal(overnightNextEvening.invokes, 1);
  assert.notEqual(overnightNextEvening.result.alreadyConfirmed, true);
  assert.equal(overnightNextEvening.opsCount, 2);
});

test("T3183: legacy confirmed entry does not suppress a different subject or firing slot", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "iva-oa-t3183-legacy-distinct-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const nowMs = Date.UTC(2026, 11, 14, 9, 0, 0);
  const caseA = { chat_id: "@alice", message: "T3183 first hook" };
  const subjectA = canonicalOperationSubject("telegram:send", caseA);
  const fingerprintA = createHash("sha256").update(subjectA).digest("hex").slice(0, 16);
  const { dayKey, window } = localWindowAt(nowMs, "UTC");
  const slot = `${dayKey}:${window}`;
  const legacyKeyA = legacyImplicitKey("oa-old", "telegram:send", "@alice", slot, subjectA);
  const legacyKeyB = legacyImplicitKey("oa-old", "telegram:send", "@alice", slot, subjectA);
  const legacyOtherSlot = legacyImplicitKey(
    "oa-old",
    "telegram:send",
    "@alice",
    "fire:rem-1:1797163195000",
    subjectA,
  );
  const entry = (key: string, fingerprint: string) => ({
    key,
    grantId: "oa-old",
    action: "telegram:send",
    target: "@alice",
    mode: "chat",
    phase: "confirmed",
    createdAt: new Date(nowMs - 60_000).toISOString(),
    updatedAt: new Date(nowMs - 60_000).toISOString(),
    fingerprint,
    warningSentAt: new Date(nowMs - 60_000).toISOString(),
  });
  await writeFile(
    join(dir, "owner-action-ops.json"),
    JSON.stringify({
      schemaVersion: 1,
      ops: {
        [legacyKeyA]: entry(legacyKeyA, fingerprintA),
        [legacyOtherSlot]: entry(legacyOtherSlot, fingerprintA),
      },
    }),
    "utf8",
  );
  assert.equal(legacyKeyA, legacyKeyB);

  let invokes = 0;
  const run = (args: Record<string, unknown>, now: number) =>
    executeExternalMcpTool(
      {
        connectionName: "telegram-userbot",
        remoteTool: "send_message",
        qualifiedName: "connection__telegram-userbot__send_message",
        args,
        auth: OWNER_CHAT_CTX.session?.auth,
        sessionId: "sess-owner-1",
        turnId: "turn-owner-1",
        invoke: () => {
          invokes += 1;
          return Promise.resolve({ ok: true, message_id: 900 + invokes });
        },
        listServerTools: () => Promise.resolve([]),
      },
      {
        directory: dir,
        now: () => now,
        timeZone: () => "UTC",
      },
    ) as Promise<Record<string, unknown>>;

  // Другая тема того же хода — новая операция, её надо выполнить.
  const other = await run({ chat_id: "@alice", message: "T3183 second hook" }, nowMs);
  assert.equal(other.isError, undefined);
  assert.notEqual(other.alreadyConfirmed, true);
  assert.equal(invokes, 1);

  // Другой слот (новый день, то же содержимое) — тоже новая операция.
  const nextDay = await run(caseA, nowMs + 24 * 60 * 60 * 1000);
  assert.notEqual(nextDay.alreadyConfirmed, true);
  assert.equal(invokes, 2);

  // Тот же слот и тема — старая запись по-прежнему сдерживает после новых записей.
  const sameAgain = await run(caseA, nowMs);
  assert.equal(sameAgain.alreadyConfirmed, true);
  assert.equal(invokes, 2);
});

// Snapshots written by baa54c1b, including the original grant, key and createdAt.
// Each replay starts from an independent copy. Times below are local to the grant.
const turns = {
  chat: OWNER_CHAT_CTX,
  helper: bgCtx("helper"),
  otherHelper: bgCtx("helper", { iva_helper: "h-9999ff" }),
  reminder: bgCtx("reminder"),
  fire: bgCtx("reminder", { iva_fired_at: "1797138000000" }),
};

type JournalCase = [
  seed: keyof typeof journals, day: number, time: string, same: boolean,
  turn?: keyof typeof turns, change?: "subject" | "explicit",
];

// In the order of OwnerActionAuth!Scenarios, followed by transport controls.
const journalCases: JournalCase[] = [
  ["08-11", 14, "09:00", true],
  ["13-17", 14, "14:00", true],
  ["08-11", 14, "14:00", false],
  ["23-05", 15, "01:00", false],
  ["23-05", 15, "23:00", false],
  ["date", 14, "15:00", true],
  ["date", 15, "09:00", false],
  ["date", 20, "09:00", false],
  ["am", 14, "09:00", true],
  ["am", 14, "15:00", false],
  ["am", 14, "09:00", false, "helper"],
  ["am", 14, "09:00", false, "reminder"],
  ["helper", 14, "09:00", true, "helper"],
  ["helper", 14, "09:00", false, "otherHelper"],
  ["helper", 14, "09:00", false],
  ["reminder", 14, "09:00", true, "reminder"],
  ["fire", 14, "09:00", true, "fire"],
  ["am", 14, "09:30", true],
  ["am", 14, "11:59", true],
  ["am", 14, "12:00", false],
  ["am", 14, "19:00", false],
  ["am", 14, "20:00", false],
  ["22-03", 14, "01:30", true],
  ["22-03", 14, "23:00", false],
  ["22-03", 15, "01:00", false],
  ["23-05", 14, "23:59", true],
  ["23-05", 15, "00:00", false],
  ["22-03", 14, "03:00", false],
  ["am", 15, "09:00", false],
  ["08-11", 15, "09:00", false],
  ["08-11", 14, "09:30", false, "chat", "subject"],
  ["date", 14, "09:30", false, "chat", "explicit"],
  ["explicit", 15, "09:30", true, "chat", "explicit"],
  ["helper", 15, "09:30", true, "helper"],
  ["reminder", 15, "09:30", true, "reminder"],
  ["fire", 15, "09:30", true, "fire"],
];

for (const [seed, day, time, same, turn = "chat", change] of journalCases) {
  const { auth, journal } = journals[seed];
  const at = Date.parse(`2026-12-${day}T${time}:00+05:00`);
  const outside = (seed === "am" && time >= "12:00") ||
    (seed === "08-11" && time === "14:00") || (seed === "22-03" && time === "03:00");
  const args = {
    chat_id: "@alice",
    message: change === "subject" ? "other subject" : "same subject",
    ...(change === "explicit" ? { operation_key: "2026-12-14:resend" } : {}),
  };

  for (const point of ["pre", "claim"]) {
    for (const zone of [T3206_TZ, "UTC"]) {
      test(`journal ${seed} -> ${day} ${time} ${change ?? turn} ${point} ${zone}`, async (t) => {
        // ADR-0039: an active matching grant needs no warning. Also exercise
        // the same transition without confirmation, requiring exactly one.
        for (const revoked of outside ? [false] : [false, true]) {
          const directory = await mkdtemp(join(tmpdir(), "iva-journal-"));
          t.after(() => rm(directory, { recursive: true, force: true }));
          await writeFile(join(directory, "owner-action-auth.json"), JSON.stringify(auth));
          if (revoked) {
            await revokeOwnerActionGrant(Object.keys(auth.grants)[0], OWNER_CHAT_CTX, { directory, nowMs: at });
          }
          const publish = () => writeFileSync(join(directory, "owner-action-ops.json"), JSON.stringify(journal));
          if (point === "pre") publish();
          let invokes = 0;
          let evaluations = 0;
          const result = (await executeExternalMcpTool({
            connectionName: "telegram-userbot",
            remoteTool: "send_message",
            qualifiedName: "connection__telegram-userbot__send_message",
            args,
            auth: turns[turn].session?.auth,
            sessionId: "s",
            turnId: "t",
            invoke: () => {
              invokes++;
              return Promise.resolve({ ok: true, message_id: 502 });
            },
            listServerTools: () => Promise.resolve([]),
          }, {
            directory,
            now: () => at,
            timeZone: () => { evaluations++; return zone; },
            // The reconciler is selected after the first lookup, before ops.lock.
            // Simulate another writer publishing the old journal in that gap.
            get reconcile() {
              if (point === "claim") publish();
              return undefined;
            },
          })) as Record<string, unknown>;
          const warnings = typeof result.warningReason === "string" ? [result.warningReason] : [];
          const ops = await listOwnerActionAttempts({ directory });
          const reason = outside ? "window_mismatch" : "revoked";
          assert.deepEqual(
            { invokes, warnings, entries: ops.length, repeat: result.alreadyConfirmed === true },
            { invokes: same ? 0 : 1, warnings: !same && (outside || revoked) ? [reason] : [],
              entries: same ? 1 : 2, repeat: same },
          );
          assert.equal(evaluations, point === "pre" && same ? 1 : 2);
          assert.ok(ops.every((op) => op.phase === "confirmed"));
          if (same) assert.equal(result.operationKey, Object.keys(journal.ops)[0]);
          if (seed === "am" && outside) {
            const window = time < "18:00" ? "day" : "evening";
            assert.equal(result.warningReason, "window_mismatch");
            assert.ok(ops.some((op) => op.key.startsWith(`op:2026-12-14:${window}:`)));
          }
        }
      });
    }
  }
}

test("owner_action_auth wire schema is a flat object and still rejects every invalid call per action", async () => {
  const { serializeInputSchema } = await import("eve/tools");
  const schema = ownerActionTool.inputSchema as StandardSchemaV1;
  const wire = serializeInputSchema(schema);
  assert.equal(wire.type, "object");
  assert.equal(typeof wire.properties, "object");
  for (const key of ["oneOf", "anyOf", "allOf", "not", "$ref"])
    assert.ok(!(key in wire), key);

  const issue = {
    action: "issue",
    externalAction: "telegram:send",
    target: "@alice",
    expiresAt: "2026-12-31T00:00:00Z",
  };
  const valid: unknown[] = [
    { action: "list" },
    issue,
    {
      ...issue,
      externalAction: "external:linear:create_issue",
      conditions: { window: "day" },
      note: "n",
    },
    { action: "revoke", id: "grant-1" },
  ];
  for (const value of valid) {
    const result = await schema["~standard"].validate(value);
    assert.equal(result.issues, undefined, JSON.stringify(value));
    assert.deepEqual(result.value, value);
  }

  const without = (key: keyof typeof issue) =>
    Object.fromEntries(Object.entries(issue).filter(([k]) => k !== key));
  const noAction = without("externalAction");
  const noTarget = without("target");
  const noExpiry = without("expiresAt");
  const invalid: [unknown, string, RegExp][] = [
    [noAction, "externalAction", /required for action=issue/u],
    [noTarget, "target", /required for action=issue/u],
    [noExpiry, "expiresAt", /required for action=issue/u],
    [
      { ...issue, externalAction: "telegram:spam" },
      "externalAction",
      /Unsupported externalAction/u,
    ],
    [{ ...issue, target: "" }, "target", /./u],
    [{ action: "revoke" }, "id", /required for action=revoke/u],
    [{ action: "revoke", id: "" }, "id", /./u],
    [{ action: "revoke", id: "grant-1", extra: 1 }, "", /Unrecognized key/u],
    [{ action: "list", id: "grant-1" }, "id", /not allowed for action=list/u],
    [
      { action: "revoke", id: "grant-1", target: "@alice" },
      "target",
      /not allowed for action=revoke/u,
    ],
    [{ ...issue, id: "grant-1" }, "id", /not allowed for action=issue/u],
    [{ action: "grant" }, "action", /./u],
    [{}, "action", /./u],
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
    assert.ok(
      hit,
      `${JSON.stringify(value)}: no issue at "${path}": ${JSON.stringify(result.issues)}`,
    );
    assert.match(hit.message, message);
  }
});
