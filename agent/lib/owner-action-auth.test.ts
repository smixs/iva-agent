/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import {
  authorityPhase,
  canonicalTarget,
  classifyExternalMcpTool,
  evaluateOwnerAction,
  executeExternalMcpTool,
  formatOwnerActionAuthorityForPrompt,
  issueOwnerActionGrant,
  listOwnerActionGrants,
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
            ...(kind === "helper" ? { iva_helper: "h-1234ab" } : {}),
          },
        },
        current: {
          authenticator: "iva-bearer",
          principalId: "iva-internal-client",
          principalType: "service",
          attributes: {
            iva_turn: kind,
            ...(kind === "helper" ? { iva_helper: "h-1234ab" } : {}),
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
  const unknown = classifyExternalMcpTool("telegram-userbot", "mystery_mutate", {
    chat_id: "@alice",
  });
  assert.equal(unknown.kind, "write");
  if (unknown.kind === "write") {
    assert.equal(unknown.action, "telegram:unknown");
  }
});

test("corrupt data/owner-action-auth.json fails closed and blocks external writes", async (t) => {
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

  assert.equal(invoked, 0);
  assert.equal(result.ok, false);
  assert.equal(result.isError, true);
  assert.equal(result.code, "OWNER_ACTION_STORE_CORRUPT");

  const promptBlock = await formatOwnerActionAuthorityForPrompt({ directory: dir });
  assert.match(promptBlock, /all external writes are blocked/u);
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
