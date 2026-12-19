/* eslint-disable @typescript-eslint/no-floating-promises, @typescript-eslint/require-await -- Node's test runner owns registrations; the fetch double keeps the async boundary. */
// Шов /compact: команда моста зовёт роут канала POST /eve/v1/telegram/compact, роут
// разрешает сессию и запускает немедленную свёртку в iva-core штатным POST
// /eve/v1/session/:id/compact под общим токеном. Ответ — одна живая строка Ивы
// («было → стало» в токенах контекста, «сжимать нечего» или честная ошибка), без
// служебных статусов.
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import fc from "fast-check";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import type { Session } from "eve/channels";

const dataDir = mkdtempSync(join(tmpdir(), "iva-compact-route-"));
process.env.ASSISTANT_DATA_DIR = dataDir;
process.env.AGENT_LANGUAGE = "en";
process.env.TELEGRAM_BOT_TOKEN = "12345:compact-test-token";
process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN = "compact-test-secret";
process.env.TELEGRAM_BOT_USERNAME = "my_bot";
process.env.ASSISTANT_BEARER = "compact-test-bearer";
delete process.env.ASSISTANT_HOST;
delete process.env.IVA_PORT;
after(() => rmSync(dataDir, { recursive: true, force: true }));

// Сессия eve, которую роут разрешит по адресу чата.
let resolvedSessionId: string | null = "session-1";
// Что отвечает iva-core на POST compact.
let compactStatus:
  | "compacted"
  | "nothing_to_compact"
  | "no_active_session"
  | "failed"
  | "refused"
  | "broken" = "compacted";
const compactCalls: { sessionId: string; auth: string | null }[] = [];

const COMPACT_URL =
  /^http:\/\/127\.0\.0\.1:8723\/eve\/v1\/session\/([^/]+)\/compact$/u;
globalThis.fetch = async (url, init = {}) => {
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- the double reads whatever the caller passes.
  const href = String(url);
  const compact = COMPACT_URL.exec(href);
  if (compact) {
    compactCalls.push({
      sessionId: decodeURIComponent(compact[1] ?? ""),
      auth: new Headers(init.headers).get("authorization"),
    });
    if (compactStatus === "refused")
      return new Response("unauthorized", { status: 401 });
    if (compactStatus === "broken")
      return new Response("dispatcher failed", { status: 500 });
    if (compactStatus === "compacted")
      return Response.json({
        status: "compacted",
        sessionId: compact[1],
        beforeTokens: 48_200,
        afterTokens: 9_100,
      });
    if (compactStatus === "nothing_to_compact")
      return Response.json({
        status: "nothing_to_compact",
        sessionId: compact[1],
        beforeTokens: 180,
      });
    if (compactStatus === "failed")
      return Response.json({
        status: "failed",
        sessionId: compact[1],
        error: "provider down",
      });
    return Response.json({ ok: true, status: "no_active_session" });
  }
  return Response.json({
    ok: true,
    result: { message_id: 1, chat: { id: 1 } },
  });
};

const channelModule = "../agent/channels/telegram.ts?compact-test";
const [{ default: channel }, compactRouteMod, runStatus] = await Promise.all([
  import(channelModule) as Promise<
    typeof import("../agent/channels/telegram.ts")
  >,
  import("../agent/lib/telegram-compact-route.ts"),
  import("../agent/lib/run-status.ts"),
]);
const { TELEGRAM_COMPACT_ROUTE, formatCompactReply } = compactRouteMod;
const route = (path: string) => {
  const found = channel.routes.find((candidate) => candidate.path === path);
  if (!found || found.transport === "websocket")
    throw new Error(`Telegram channel did not expose ${path}`);
  return found;
};
const compactRoute = route(TELEGRAM_COMPACT_ROUTE);
const unused = () => {
  throw new Error("not used by this path");
};

const SECRET = process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN;
const compactRequest = (body: unknown, secret = SECRET) =>
  compactRoute.handler(
    new Request(`http://127.0.0.1:8723${TELEGRAM_COMPACT_ROUTE}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(secret ? { "x-telegram-bot-api-secret-token": secret } : {}),
      },
      body: JSON.stringify(body),
    }),
    {
      attachSession: (id) => ({ id }) as Session,
      resolveSession: async () =>
        resolvedSessionId ? ({ id: resolvedSessionId } as Session) : undefined,
      from: unused,
      to: unused,
      params: {},
      waitUntil: unused,
      requestIp: "127.0.0.1",
    },
  );

const SYSTEM_STATUS_RE =
  /(?:^\[|Status:|Статус:|ERROR|OK\b|✅|⚠️|⚙️|⏳|before the next answer|перед следующим ответом)/iu;

const target = { address: { chatId: "977" } };

beforeEach(() => {
  compactCalls.length = 0;
  resolvedSessionId = "session-1";
  compactStatus = "compacted";
});

test("/compact сжимает сразу POST-ом к iva-core и отвечает одной строкой было → стало без системного статуса", async () => {
  const response = await compactRequest({ chatKey: "977:", target });
  const body = (await response.json()) as { text: string };
  assert.deepEqual(compactCalls, [
    { sessionId: "session-1", auth: "Bearer compact-test-bearer" },
  ]);
  assert.equal(body.text.includes("\n"), false, "reply must be one line");
  assert.match(body.text, /48 200\s*→\s*9 100/u);
  assert.doesNotMatch(body.text, SYSTEM_STATUS_RE);
});

test("formatCompactReply: одна строка без служебного статуса на русском и английском", () => {
  const ruCompacted = formatCompactReply(
    { status: "compacted", beforeTokens: 48_200, afterTokens: 9_100 },
    "ru",
  );
  assert.equal(ruCompacted.includes("\n"), false);
  assert.match(ruCompacted, /было 48 200\s*→\s*стало 9 100/u);
  assert.doesNotMatch(ruCompacted, SYSTEM_STATUS_RE);

  const ruNothing = formatCompactReply({ status: "nothing_to_compact" }, "ru");
  assert.equal(ruNothing.includes("\n"), false);
  assert.match(ruNothing, /нечего/iu);
  assert.doesNotMatch(ruNothing, SYSTEM_STATUS_RE);

  const ruFailed = formatCompactReply(
    { status: "failed", error: "boom" },
    "ru",
  );
  assert.equal(ruFailed.includes("\n"), false);
  assert.equal(
    ruFailed,
    "Оставила разговор как есть. Занялась этим — отвечу в чате.",
  );
  assert.doesNotMatch(ruFailed, /boom|Не получилось/iu);
  assert.doesNotMatch(ruFailed, SYSTEM_STATUS_RE);

  const enCompacted = formatCompactReply(
    { status: "compacted", beforeTokens: 12_000, afterTokens: 2_500 },
    "en",
  );
  assert.equal(enCompacted.includes("\n"), false);
  assert.match(enCompacted, /12 000\s*→\s*2 500/u);
  assert.doesNotMatch(enCompacted, SYSTEM_STATUS_RE);
});

test("/compact без секрета и с неверным телом отвергается до разрешения сессии", async () => {
  assert.equal(
    (await compactRequest({ chatKey: "977:", target }, "wrong-secret")).status,
    401,
  );
  assert.equal(compactCalls.length, 0);
  assert.equal((await compactRequest({ chatKey: "not-a-key" })).status, 400);
  assert.equal(compactCalls.length, 0);
});

test("property: произвольный неверный ключ отвергается до POST к eve", () => {
  fc.assert(
    fc.asyncProperty(
      fc.string().filter((key) => !/^-?\d+:\d*$/u.test(key)),
      async (key) => {
        const response = await compactRequest({ chatKey: key, target });
        assert.equal(response.status, 400);
      },
    ),
  );
});

test("/compact после /new (отметка resetAt в записи чата): пометки нет, честная одна строка", async () => {
  runStatus.setChatStatus("977:", { resetAt: Date.now() });
  const response = await compactRequest({ chatKey: "977:", target });
  const body = (await response.json()) as { text: string };
  assert.equal(compactCalls.length, 0);
  assert.equal(body.text.includes("\n"), false);
  assert.match(body.text, /nothing to compress/i);
  assert.doesNotMatch(body.text, SYSTEM_STATUS_RE);
  runStatus.setChatStatus("977:", { resetAt: null });
});

test("/compact без живой сессии: пометки нет, честная одна строка", async () => {
  resolvedSessionId = null;
  const response = await compactRequest({ chatKey: "977:", target });
  const body = (await response.json()) as { text: string };
  assert.equal(compactCalls.length, 0);
  assert.equal(body.text.includes("\n"), false);
  assert.match(body.text, /nothing to compress/i);
  assert.doesNotMatch(body.text, SYSTEM_STATUS_RE);
});

test("/compact когда сжимать нечего (короткая история): честная одна строка", async () => {
  compactStatus = "nothing_to_compact";
  const response = await compactRequest({ chatKey: "977:", target });
  const body = (await response.json()) as { text: string };
  assert.equal(body.text.includes("\n"), false);
  assert.match(body.text, /nothing to compress/i);
  assert.doesNotMatch(body.text, SYSTEM_STATUS_RE);
});

test("/compact когда сессия уже исчезла в ядре: честная одна строка про пустую историю", async () => {
  compactStatus = "no_active_session";
  const response = await compactRequest({ chatKey: "977:", target });
  const body = (await response.json()) as { text: string };
  assert.equal(body.text.includes("\n"), false);
  assert.match(body.text, /nothing to compress/i);
  assert.doesNotMatch(body.text, SYSTEM_STATUS_RE);
});

test("/compact при сбое сжатия (failed / 4xx / 5xx): одна строка-обещание без текста сбоя и статуса", async () => {
  for (const status of ["failed", "refused", "broken"] as const) {
    compactStatus = status;
    const response = await compactRequest({ chatKey: "977:", target });
    const body = (await response.json()) as { text: string };
    assert.equal(body.text.includes("\n"), false, status);
    assert.match(body.text, /I'm on it — I'll answer in the chat/u, status);
    assert.doesNotMatch(body.text, /couldn't/iu, status);
    assert.doesNotMatch(body.text, SYSTEM_STATUS_RE, status);
  }
});
