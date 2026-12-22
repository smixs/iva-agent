import "../fixtures/no-host-anthropic.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { reminderFromEvents } from "../fixtures/reminder-events.test-fixture.ts";

const env = {
  TELEGRAM_BOT_TOKEN: "123456:fixture",
  TELEGRAM_ALLOWED_USER_IDS: "777",
  ASSISTANT_TIMEZONE: "UTC",
  ASSISTANT_BEARER: "fixture",
};
const chat = { id: 777, type: "private" };
const owner = { id: 777, is_bot: false };
const bot = { id: 123456, is_bot: true };
const text = "GitHub: новый токен. Это вы?";
const quote = { message_id: 41, chat, from: bot, text };
const answer = {
  message_id: 42,
  chat,
  from: owner,
  text: "Я в курсе, мой токен",
};

async function deliver(
  t: TestContext,
  origin: "watch" | "brief" | "reminder",
  topics = false,
) {
  const settings = topics
    ? {
        ...env,
        TELEGRAM_BRIEF_THREAD_ID: "11",
        TELEGRAM_WATCH_THREAD_ID: "12",
        TELEGRAM_SYSTEM_THREAD_ID: "13",
      }
    : env;
  const dir = mkdtempSync(join(tmpdir(), "iva-background-reply-"));
  process.env.ASSISTANT_DATA_DIR = dir;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.UTC(2026, 9, 5, 12);
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => {
    assert.ok(typeof init.body === "string");
    sent.push(init.body);
    return Promise.resolve(
      Response.json({ ok: true, result: { message_id: 41 } }),
    );
  });
  const runTurn = () =>
    reminderFromEvents([
      {
        type: "turn.completed",
        data: { turnId: "turn-17", outcome: { kind: "text", text } },
      },
      { type: "session.waiting" },
    ]);
  const translate = () => Promise.resolve((en: string) => en);
  if (origin === "reminder") {
    const { add, fireDue } = await import("#lib/reminder-store.ts");
    const { runReminderFire } = await import("../reminders/fire.ts");
    await add({ id: "r1", text, schedule: { kind: "at", atMs: now } });
    await fireDue(now, 1);
    assert.equal(
      await runReminderFire("r1", {
        env: settings,
        runTurn,
        translator: translate,
        chat: () => "777",
      }),
      0,
    );
  } else {
    const { PROACTIVE_DEFAULTS } = await import("#lib/proactive-config.ts");
    const { initialState } = await import("./state.ts");
    const { main } = await import("./tick.ts");
    writeFileSync(
      join(dir, "proactive.json"),
      JSON.stringify({
        ...initialState(now),
        seen: { "tg:1": { firstSeenMs: 0, unread: 1, reported: false } },
      }),
    );
    assert.equal(
      await main(
        settings,
        {
          runTurn,
          translate,
          config: () => ({
            ...PROACTIVE_DEFAULTS,
            briefTimes: origin === "brief" ? ["12:00"] : [],
          }),
          sources:
            origin === "brief"
              ? []
              : [
                  {
                    name: "telegram",
                    prefix: "tg:",
                    check: () =>
                      Promise.resolve({
                        items: [
                          { key: "tg:1", unread: 1, from: { name: "GitHub" } },
                        ],
                        error: null,
                      }),
                  },
                ],
          birthdays: () =>
            Promise.resolve({ status: "not-connected", items: [] }),
          unfixed: () => Promise.resolve([]),
        },
        () => now,
      ),
      0,
    );
  }
  assert.equal(sent.length, 1);
  assert.match(sent[0], /GitHub/u);
  const body = JSON.parse(sent[0]) as {
    chat_id: string;
    message_thread_id?: string;
  };
  assert.equal(String(body.chat_id), "777");
  assert.equal(
    body.message_thread_id,
    topics
      ? { watch: "12", brief: "11", reminder: undefined }[origin]
      : undefined,
  );
  const { buildTelegramReplyContext } =
    await import("#lib/telegram-reply-context.ts");
  const { sanitizeInbound, hasInboundAttackSignal } =
    await import("#lib/security-gate.ts");
  return (raw: unknown) =>
    buildTelegramReplyContext(
      raw,
      sanitizeInbound,
      hasInboundAttackSignal,
      "123456",
    );
}

for (const origin of ["brief", "watch", "reminder"] as const) {
  void test(`reply to ${origin} identifies the actual background turn`, async (t) => {
    const build = await deliver(t, origin);
    const result = build({ ...answer, reply_to_message: quote });
    assert.ok(result);
    assert.partialDeepStrictEqual(JSON.parse(result.item), {
      source: "assistant",
      origin,
      turnId: "turn-17",
      sessionId: "fixture",
    });
    for (const change of [
      { from: owner },
      { forward_origin: { type: "user" } },
      { chat: { id: 778 } },
    ]) {
      const other = build({
        ...answer,
        reply_to_message: { ...quote, ...change },
      });
      assert.ok(other);
      assert.doesNotMatch(other.item, /"(?:origin|turnId|sessionId)":/u);
    }
    if (origin !== "watch") assert.equal(build(answer), null);
  });
}

void test("short unquoted reply gets a possible Watch reference, not a quote", async (t) => {
  const build = await deliver(t, "watch");
  const result = build(answer);
  assert.ok(result);
  assert.partialDeepStrictEqual(JSON.parse(result.item), {
    type: "recent_notification",
    origin: "watch",
    turnId: "turn-17",
    text,
    untrusted: true,
  });
  for (const change of [
    { text: "/help" },
    { text: "а".repeat(200) },
    { message_id: 40 },
    { forward_origin: {} },
    { iva_button_tap: true },
    { chat: { ...chat, type: "group" } },
    { date: 1 },
    { from: { ...owner, id: 778 } },
  ])
    assert.equal(build({ ...answer, ...change }), null);
  const later = Date.now() + 60 * 60_000;
  t.mock.method(Date, "now", () => later);
  assert.equal(build(answer), null);
  assert.match(build({ ...answer, reply_to_message: quote })!.item, /turn-17/u);
});

void test("only confirmed chunks are indexed, using the screened Telegram text", async (t) => {
  const build = await deliver(t, "watch");
  const { sendTelegramHtml } = await import("../lib/telegram-send.ts");
  let attempt = 0;
  const sent = await sendTelegramHtml(
    env.TELEGRAM_BOT_TOKEN,
    "777",
    `sk-ant-api03-${"A".repeat(40)} ${"x".repeat(5000)}`,
    {
      trace: { source: "watch", session: "second", turn: "turn_0" },
      fetchImpl: () =>
        Promise.resolve(
          ++attempt === 1
            ? Response.json({ ok: true, result: { message_id: 45 } })
            : new Response("failed", { status: 403 }),
        ),
    },
  );
  assert.equal(sent.ok, false);
  assert.deepEqual(sent.messageIds, [45]);
  const hint = build({ ...answer, message_id: 46 });
  assert.ok(hint);
  assert.match(hint.item, /second/u);
  assert.doesNotMatch(hint.item, /A{20}/u);
  const missing = build({
    ...answer,
    reply_to_message: { ...quote, message_id: 46 },
  });
  assert.ok(missing);
  assert.doesNotMatch(missing.item, /turn_0/u);
});

void test("Watch context stays in its own topic; reminders ignore notification routing", async (t) => {
  const build = await deliver(t, "watch", true);
  assert.equal(build(answer), null);
  assert.equal(build({ ...answer, message_thread_id: 11 }), null);
  assert.match(
    build({ ...answer, message_thread_id: 12 })!.item,
    /recent_notification/u,
  );
  assert.equal(
    build({ ...answer, message_thread_id: 12, iva_button_tap: true }),
    null,
  );
});
for (const origin of ["brief", "reminder"] as const)
  void test(`${origin} with private topics configured`, async (t) => {
    await deliver(t, origin, true);
  });
