/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// Хранилище строк пробуждения (ADR-0040) без Gate: его грузит мост. Вычистка без Gate режет
// значения ключей установки и токены ботов; формы ключей добавляет `agent-wake.ts` с Gate.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { parseTelegramUpdate } from "eve/channels/telegram";
import {
  agentWakeUpdateId,
  drainAgentWakes,
  isAgentWakeTurn,
  listAgentWakes,
  redactInstallationSecrets,
  wakeAgent as writeWake,
  type AgentWakeRow,
} from "./agent-wake-store.ts";
import { wakeAgent } from "./agent-wake.ts";
import { buildAuth } from "./telegram-inbound.ts";

const root = mkdtempSync(join(tmpdir(), "iva-agent-wake-store-"));
after(() => rmSync(root, { recursive: true, force: true }));

const KEY_VALUE = `sk-or-${"q".repeat(32)}`;
const BOT_TOKEN = `1234567890:${"B".repeat(35)}`;
const SHAPED_KEY = `api_key=${"z".repeat(24)}`;
const env = {
  OPENROUTER_API_KEY: KEY_VALUE,
  TELEGRAM_BOT_TOKEN: BOT_TOKEN,
  HOME: "/home/user",
};

function only(dir: string): AgentWakeRow {
  const rows = listAgentWakes(dir);
  assert.equal(rows.length, 1);
  return rows[0];
}

test("the store alone cuts installation key values and bot tokens, keeps the rest for the agent", () => {
  const dir = join(root, "store");
  const id = writeWake(
    {
      key: "bridge:test",
      source: "bridge",
      where: "Bridge, getUpdates",
      reason: `provider said ${KEY_VALUE}; bot ${BOT_TOKEN} refused; see /home/user/iva/logs`,
    },
    { dir, env, now: 1_000 },
  );
  assert.ok(id);
  const row = only(dir);
  assert.equal(row.reason.includes(KEY_VALUE), false);
  assert.equal(row.reason.includes(BOT_TOKEN), false);
  assert.match(row.reason, /\[REDACTED\]/u);
  // Путь агенту нужен для разбора — его не режут.
  assert.match(row.reason, /\/home\/user\/iva\/logs/u);
  assert.equal(
    redactInstallationSecrets(`x ${KEY_VALUE} y`, env),
    "x [REDACTED] y",
  );
});

test("agent-wake.ts with the gate also cuts key shapes that are not installation values", () => {
  const dir = join(root, "gated");
  assert.ok(
    wakeAgent(
      {
        key: "turn:1",
        source: "turn",
        where: "Chat 1",
        reason: `Incorrect API key provided: ${SHAPED_KEY} and ${KEY_VALUE}`,
      },
      { dir, env, now: 2_000 },
    ),
  );
  const row = only(dir);
  assert.equal(JSON.stringify(row).includes("zzzz"), false);
  assert.equal(row.reason.includes(KEY_VALUE), false);
  assert.match(row.reason, /Incorrect API key provided/u);
});

test("notBefore holds the wake until then; the drain admits it once it is due", async () => {
  const dir = join(root, "later");
  const now = 10_000;
  writeWake(
    {
      key: "turn:2",
      source: "turn",
      where: "Chat 2",
      reason: "5-hour usage limit reached",
      notBefore: now + 60_000,
    },
    { dir, env, now },
  );
  assert.equal(only(dir).nextAttemptAt, now + 60_000);
  const admitted: string[] = [];
  const admit = (row: AgentWakeRow) => {
    admitted.push(row.key);
    return Promise.resolve("owned" as const);
  };
  const tr = (english: string) => english;
  const early = await drainAgentWakes({
    admit,
    tr,
    dir,
    now: () => now + 59_000,
    log: () => {},
  });
  assert.equal(early.admitted, 0);
  assert.deepEqual(admitted, []);
  const due = await drainAgentWakes({
    admit,
    tr,
    dir,
    now: () => now + 60_000,
    log: () => {},
  });
  assert.equal(due.admitted, 1);
  assert.deepEqual(admitted, ["turn:2"]);
  assert.deepEqual(listAgentWakes(dir), []);

  // notBefore в прошлом не будит раньше записи.
  writeWake(
    {
      key: "turn:3",
      source: "turn",
      where: "Chat 3",
      reason: "x",
      notBefore: 5,
    },
    { dir, env, now },
  );
  assert.equal(only(dir).nextAttemptAt, now);
});

test("W1897: ход-пробуждение узнаётся по сообщению моста, обычное сообщение и служебные ходы — нет", () => {
  // Так мост кладёт строку пробуждения в чат владельца (scripts/poller/main.ts, admitOwnerSystemMessage).
  const authOf = (messageId: number) => {
    const update = parseTelegramUpdate({
      update_id: messageId,
      message: {
        message_id: messageId,
        date: 1,
        from: { id: 42, is_bot: false, first_name: "Owner" },
        chat: { id: 42, type: "private" },
        text: "[System event: an error, not a message from the owner.]",
      },
    });
    assert.ok(update?.kind === "message");
    const auth = buildAuth(update.message);
    return { session: { auth: { initiator: auth, current: auth } } };
  };
  assert.equal(isAgentWakeTurn(authOf(agentWakeUpdateId("00000000000001-abcdef12"))), true);
  assert.equal(isAgentWakeTurn(authOf(agentWakeUpdateId("99999999999999-ffffffff"))), true);
  assert.equal(isAgentWakeTurn(authOf(1771)), false, "сообщение владельца");
  assert.equal(isAgentWakeTurn(authOf(2 ** 52 + 5)), false, "исход помощника");
  assert.equal(isAgentWakeTurn(authOf(2 ** 52 + 2 ** 32 + 5)), false, "отложенная команда");
  const service = {
    authenticator: "iva-bearer",
    principalId: "iva-internal-client",
    attributes: { iva_turn: "brief", message_id: String(agentWakeUpdateId("x")) },
  };
  assert.equal(isAgentWakeTurn({ session: { auth: { current: service } } }), false);
  assert.equal(isAgentWakeTurn({}), false);
  assert.equal(isAgentWakeTurn(null), false);
});
