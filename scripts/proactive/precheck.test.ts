/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// Проверка перед ходом Watch: источники Telegram (прокси юзербота по MCP) и почта (gws).
// На проводе — настоящий MCP-клиент против фикстуры MCP-сервера по streamable-http с bearer:
// какие аргументы уходят в `list_chats` и как разбирается ответ той формы, что отдаёт
// telegram-mcp f1a2d8e. Почта — подменённый запуск gws: коды выхода и формы ответа из пробы.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import fc from "fast-check";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import {
  MAIL_QUERY,
  MAIL_UPDATES_QUERY,
  mailSource,
  parseChats,
  proxyCallTool,
  senderOf,
  telegramSource,
  type GwsRun,
} from "./precheck.ts";

const SEED = Number(process.env.FC_SEED ?? Date.now() % 2 ** 31);
const DATA = mkdtempSync(join(tmpdir(), "iva-precheck-"));
after(() => rmSync(DATA, { recursive: true, force: true }));

type Proxy = {
  readonly url: string;
  readonly calls: Array<Record<string, unknown>>;
  readonly close: () => Promise<void>;
};

/** Фикстура прокси юзербота: MCP по streamable-http, bearer обязателен. */
async function startProxy(
  token: string,
  answer: (args: Record<string, unknown>) => string,
  messageTools?: (name: string, args: Record<string, unknown>) => string,
): Promise<Proxy> {
  const calls: Array<Record<string, unknown>> = [];
  const server: Server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end("unauthorized");
      return;
    }
    const mcp = new McpServer({ name: "telegram-fixture", version: "1" });
    mcp.registerTool(
      "list_chats",
      {
        inputSchema: {
          chat_type: z.string().optional(),
          limit: z.number().optional(),
          unread_only: z.boolean().optional(),
          unmuted_only: z.boolean().optional(),
          archived: z.boolean().optional(),
        },
      },
      (args) => {
        calls.push(args);
        return { content: [{ type: "text" as const, text: answer(args) }] };
      },
    );
    if (messageTools) {
      for (const name of ["list_messages", "get_message_link"]) {
        mcp.registerTool(
          name,
          {
            inputSchema: {
              chat_id: z.number(),
              limit: z.number().optional(),
              message_id: z.number().optional(),
            },
          },
          (args) => ({
            content: [
              { type: "text" as const, text: messageTools(name, args) },
            ],
          }),
        );
      }
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    void mcp.connect(transport).then(() => transport.handleRequest(req, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const results = (rows: unknown[]) => JSON.stringify({ results: rows });

test("on the wire: list_chats gets the documented arguments and a bearer; the answer becomes items", async (t) => {
  const proxy = await startProxy("tok", (args) =>
    args.chat_type === "user"
      ? results([
          {
            chat_id: 11,
            name: "Иван",
            type: "User",
            username: "ivan",
            unread: 2,
            muted: false,
            archived: false,
          },
          {
            chat_id: 12,
            name: "Отметка",
            type: "User",
            unread: 0,
            unread_mark: true,
          },
          { chat_id: 123456, name: "Iva bot", type: "User", unread: 4 },
          // Бот — не человек, который ждёт ответа (случай c1: herdrmebot, 24 непрочитанных).
          {
            chat_id: 13,
            name: "herdrme",
            type: "User",
            username: "herdrmeBot",
            unread: 24,
          },
        ])
      : results([
          {
            chat_id: -1001,
            title: "Команда",
            type: "Supergroup",
            unread: 40,
            unread_mentions: 1,
          },
          { chat_id: -1002, title: "Шумная", type: "Group", unread: 99 },
        ]),
  );
  t.after(() => proxy.close());
  const source = telegramSource(
    { TELEGRAM_BOT_TOKEN: "123456:secret" },
    DATA,
    proxyCallTool(proxy.url, "tok"),
  );
  const result = await source.check();
  assert.deepEqual(proxy.calls, [
    {
      chat_type: "user",
      unread_only: true,
      unmuted_only: true,
      archived: false,
      limit: 500,
    },
    {
      chat_type: "group",
      unread_only: true,
      unmuted_only: true,
      archived: false,
      limit: 200,
    },
  ]);
  assert.equal(result.error, null);
  assert.deepEqual(result.items, [
    { key: "tg:11", unread: 2, from: { username: "ivan", name: "Иван" } },
    { key: "tg:12", unread: 1, from: { username: undefined, name: "Отметка" } },
    {
      key: "tg:-1001",
      unread: 1,
      from: { username: undefined, name: "Команда" },
      // Метаданных группы фикстура не отдала: чат в Watch остался, подробностей нет — это видно.
      metadataIncomplete: true,
    },
  ]);
});

test("on the wire: a wrong bearer (401), a stopped proxy and a non-JSON answer are a source error", async (t) => {
  const proxy = await startProxy("tok", (args) =>
    args.chat_type === "user"
      ? "An error occurred (code: CHAT-ERR-123). Check mcp_errors.log for details."
      : results([]),
  );
  t.after(() => proxy.close());
  const wrong = await telegramSource(
    {},
    DATA,
    proxyCallTool(proxy.url, "nope"),
  ).check();
  assert.deepEqual(wrong.items, []);
  assert.notEqual(wrong.error, null);
  const text = await telegramSource(
    {},
    DATA,
    proxyCallTool(proxy.url, "tok"),
  ).check();
  assert.match(
    text.error ?? "",
    /list_chats answered not \{"results":\[…\]\}: An error occurred/u,
  );
  const stopped = await telegramSource(
    {},
    DATA,
    proxyCallTool("http://127.0.0.1:9/mcp", "tok"),
  ).check();
  assert.deepEqual(stopped.items, []);
  assert.notEqual(stopped.error, null);
});

test("a proxy that does not answer within the deadline is a source error", async (t) => {
  const hung = createServer(() => undefined);
  await new Promise<void>((resolve) => hung.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    hung.closeAllConnections();
    hung.close();
  });
  const { port } = hung.address() as { port: number };
  const started = Date.now();
  const result = await telegramSource(
    {},
    DATA,
    proxyCallTool(`http://127.0.0.1:${port}/mcp`, "tok", 300),
  ).check();
  assert.deepEqual(result.items, []);
  assert.match(result.error ?? "", /timed out/iu);
  assert.ok(Date.now() - started < 5_000);
});

test("no proxy token anywhere: Telegram is not connected — empty, no error", async () => {
  const dir = mkdtempSync(join(DATA, "no-token-"));
  assert.deepEqual(await telegramSource({}, dir).check(), {
    items: [],
    error: null,
  });
});

test("TELEGRAM_WATCH_URL points Watch at the owner's own proxy with its own token", async (t) => {
  // Случай c1: прокси владельца живёт не на 127.0.0.1:8724, и токена Ивы у него нет.
  const proxy = await startProxy(
    "watch-tok",
    () => "No chats found matching the criteria.",
  );
  t.after(() => proxy.close());
  const dir = mkdtempSync(join(DATA, "watch-url-"));
  const env = {
    TELEGRAM_WATCH_URL: proxy.url,
    TELEGRAM_WATCH_TOKEN: "watch-tok",
  };
  assert.deepEqual(await telegramSource(env, dir).check(), {
    items: [],
    error: null,
  });
  assert.equal(proxy.calls.length, 2);
  // Адрес без своего токена — не подключён: токен Ивы чужому прокси не уходит.
  writeFileSync(join(dir, "telegram-userbot.token"), "iva-own\n");
  assert.deepEqual(
    await telegramSource({ TELEGRAM_WATCH_URL: proxy.url }, dir).check(),
    { items: [], error: null },
  );
  assert.equal(proxy.calls.length, 2);
});

test("the token comes from TELEGRAM_MCP_TOKEN, then data/telegram-userbot.token", async (t) => {
  const proxy = await startProxy(
    "from-file",
    () => "No chats found matching the criteria.",
  );
  t.after(() => proxy.close());
  const dir = mkdtempSync(join(DATA, "token-"));
  writeFileSync(join(dir, "telegram-userbot.token"), "from-file\n");
  const port = new URL(proxy.url).port;
  assert.deepEqual(
    await telegramSource({ TELEGRAM_MCP_PORT: port }, dir).check(),
    {
      items: [],
      error: null,
    },
  );
  assert.equal(proxy.calls.length, 2);
  const wrongEnv = await telegramSource(
    { TELEGRAM_MCP_PORT: port, TELEGRAM_MCP_TOKEN: "env" },
    dir,
  ).check();
  assert.notEqual(wrongEnv.error, null, "the env token wins over the file");
});

test("an answer exactly at the limit is logged", async () => {
  const logs: string[] = [];
  const rows = Array.from({ length: 500 }, (_, i) => ({
    chat_id: i + 1,
    type: "User",
    unread: 1,
  }));
  const source = telegramSource(
    {},
    DATA,
    (_name, args) =>
      Promise.resolve(args.chat_type === "user" ? results(rows) : results([])),
    (line) => logs.push(line),
  );
  const { items } = await source.check();
  assert.equal(items.length, 500);
  assert.deepEqual(logs, ["proactive: telegram user chats hit the limit 500"]);
});

test(`parseChats never throws anything but an Error and keeps only objects (seed ${SEED})`, () => {
  fc.assert(
    fc.property(fc.oneof(fc.string(), fc.json()), (text) => {
      try {
        const rows = parseChats(text);
        assert.ok(rows.every((row) => typeof row === "object" && row !== null));
      } catch (error) {
        assert.ok(error instanceof Error);
      }
    }),
    { seed: SEED, numRuns: 500 },
  );
});

test(`a group's unread growing without new mentions changes nothing (seed ${SEED})`, async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 5 }),
      fc.array(fc.integer({ min: 0, max: 10_000 }), {
        minLength: 2,
        maxLength: 6,
      }),
      async (mentions, unreads) => {
        const seen = new Set<string>();
        for (const unread of unreads) {
          const source = telegramSource({}, DATA, (_n, args) =>
            Promise.resolve(
              args.chat_type === "group"
                ? results([
                    {
                      chat_id: -5,
                      title: "Группа",
                      type: "Supergroup",
                      unread,
                      unread_mentions: mentions,
                    },
                  ])
                : results([]),
            ),
          );
          const { items } = await source.check();
          seen.add(JSON.stringify(items));
        }
        assert.equal(seen.size, 1);
      },
    ),
    { seed: SEED, numRuns: 100 },
  );
});

// ── Почта ────────────────────────────────────────────────────────────────────────────────

function gws(answers: Record<string, Awaited<ReturnType<GwsRun>>>) {
  const calls: Array<readonly string[]> = [];
  const run: GwsRun = (args) => {
    calls.push(args);
    const params = JSON.parse(args[5] ?? "{}") as { id?: string; q?: string };
    // Два списка: основной — ключ `list`, Updates — `updates` (без него — пустой список).
    const listKey = params.q === MAIL_UPDATES_QUERY ? "updates" : "list";
    const answer = answers[params.id ?? listKey];
    return Promise.resolve(
      answer ??
        (listKey === "updates" && params.id === undefined
          ? { code: 0, stdout: "{}" }
          : { code: 1, stdout: "" }),
    );
  };
  return { run, calls };
}

const metadata = (headers: Record<string, string>) => ({
  code: 0,
  stdout: JSON.stringify({
    id: "x",
    payload: {
      mimeType: "text/plain",
      headers: Object.entries(headers).map(([name, value]) => ({
        name,
        value,
      })),
    },
  }),
});

test("mail: unread inbox without categories, a newsletter (List-Unsubscribe) is not an item", async () => {
  const { run, calls } = gws({
    list: {
      code: 0,
      stdout: JSON.stringify({
        messages: [
          { id: "a1", threadId: "t" },
          { id: "b2", threadId: "t" },
        ],
        resultSizeEstimate: 2,
      }),
    },
    a1: metadata({ From: '"Анна Петрова" <anna@example.com>' }),
    b2: metadata({
      From: "news@shop.example",
      "List-Unsubscribe": "<mailto:u@shop.example>",
    }),
  });
  const result = await mailSource(run).check();
  assert.deepEqual(result, {
    items: [
      {
        key: "mail:a1",
        unread: 1,
        from: { email: "anna@example.com", name: "Анна Петрова" },
      },
    ],
    error: null,
  });
  assert.deepEqual(calls[0], [
    "gmail",
    "users",
    "messages",
    "list",
    "--params",
    JSON.stringify({ userId: "me", q: MAIL_QUERY, maxResults: 20 }),
  ]);
  assert.deepEqual(calls[1], [
    "gmail",
    "users",
    "messages",
    "list",
    "--params",
    JSON.stringify({ userId: "me", q: MAIL_UPDATES_QUERY, maxResults: 10 }),
  ]);
  assert.equal(
    MAIL_UPDATES_QUERY,
    "is:unread in:inbox category:updates newer_than:1d",
  );
  assert.match(
    String(calls[2]?.[5]),
    /"format":"metadata","metadataHeaders":\["From","Subject","List-Unsubscribe"\]/u,
  );
});

const ids = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}${i}` }));
const listOf = (messages: object[], extra: object = {}) => ({
  code: 0,
  stdout: JSON.stringify({ messages, ...extra }),
});

test("mail: an Updates letter with List-Unsubscribe is an item with its subject; a Primary one is dropped and the log names the rule", async () => {
  const { run } = gws({
    list: listOf([{ id: "p1" }]),
    updates: listOf([{ id: "u1" }]),
    p1: metadata({
      From: "news@shop.example",
      "List-Unsubscribe": "<mailto:x>",
    }),
    u1: metadata({
      From: "Air <noreply@air.example>",
      Subject: "Online check-in is open",
      "List-Unsubscribe": "<mailto:x>",
    }),
  });
  const logs: string[] = [];
  const result = await mailSource(run, (l) => logs.push(l)).check();
  assert.deepEqual(result.items, [
    {
      key: "mail:u1",
      unread: 1,
      from: { email: "noreply@air.example", name: "Air" },
      subject: "Online check-in is open",
    },
  ]);
  assert.deepEqual(logs, ["proactive: mail p1 dropped: List-Unsubscribe"]);
});

test("mail: 20 Primary and 10 Updates coexist; a letter in both lists appears once; a full list is logged", async () => {
  const primary = ids("p", 20);
  const updates = [...ids("u", 9), { id: "p0" }];
  const answers: Record<string, Awaited<ReturnType<GwsRun>>> = {
    list: listOf([...primary, { id: "p-extra" }], { nextPageToken: "t" }),
    updates: listOf(updates, { nextPageToken: "t2" }),
  };
  for (const { id } of [...primary, ...updates])
    answers[id] = metadata({ From: "a@b.c", Subject: `s ${id}` });
  const { run } = gws(answers);
  const logs: string[] = [];
  const result = await mailSource(run, (l) => logs.push(l)).check();
  assert.equal(result.items.length, 29);
  assert.equal(new Set(result.items.map((i) => i.key)).size, 29);
  assert.equal(result.items.filter((i) => i.subject !== undefined).length, 10);
  assert.deepEqual(logs, [
    "proactive: mail inbox list has more letters than the limit 20",
    "proactive: mail updates list has more letters than the limit 10",
  ]);
});

test("mail: no messages key means empty", async () => {
  const { run } = gws({
    list: { code: 0, stdout: '{"resultSizeEstimate":0}' },
  });
  assert.deepEqual(await mailSource(run).check(), { items: [], error: null });
});

test("mail: gws missing or not authorised (code 2) is not connected — empty, no error", async () => {
  for (const code of ["missing", 2] as const) {
    const { run } = gws({ list: { code, stdout: "" } });
    assert.deepEqual(await mailSource(run).check(), { items: [], error: null });
  }
});

test("mail: a non-zero code, a timeout or garbage is a source error", async () => {
  for (const [answer, reason] of [
    [{ code: 1, stdout: '{"error":{"code":400}}' }, /gws list exited 1/u],
    [{ code: "timeout", stdout: "" }, /gws timed out after 20000 ms/u],
    [
      { code: 0, stdout: "Using keyring backend" },
      /gws list answered not a JSON object/u,
    ],
    [{ code: 0, stdout: "[]" }, /gws list answered not a JSON object/u],
  ] as const) {
    const { run } = gws({ list: answer });
    const result = await mailSource(run).check();
    assert.deepEqual(result.items, []);
    assert.match(result.error ?? "", reason);
  }
  const { run } = gws({
    list: { code: 0, stdout: JSON.stringify({ messages: [{ id: "a1" }] }) },
    a1: { code: 1, stdout: "" },
  });
  assert.match(
    (await mailSource(run).check()).error ?? "",
    /gws get exited 1/u,
  );
});

test("mail: at most 20 letters per run, ids that are not Gmail ids are dropped", async () => {
  const ids = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}` }));
  const answers: Record<string, Awaited<ReturnType<GwsRun>>> = {
    list: {
      code: 0,
      stdout: JSON.stringify({ messages: [{ id: "../x" }, ...ids] }),
    },
  };
  for (const { id } of ids) answers[id] = metadata({ From: "a@b.c" });
  const { run, calls } = gws(answers);
  const result = await mailSource(run).check();
  assert.equal(result.items.length, 20);
  assert.equal(calls.length, 22);
});

test("senderOf: the address in angle brackets, or a bare address", () => {
  assert.deepEqual(senderOf("Boss <boss@example.com>"), {
    email: "boss@example.com",
    name: "Boss",
  });
  assert.deepEqual(senderOf("boss@example.com"), {
    email: "boss@example.com",
    name: undefined,
  });
  assert.deepEqual(senderOf(""), { email: undefined, name: undefined });
});

test(`PBT senderOf: never throws, never invents an address or a name (seed ${SEED})`, () => {
  const local = fc.stringMatching(/^[a-z0-9._+-]{1,12}$/u);
  const domain = fc.stringMatching(/^[a-z0-9-]{1,10}\.[a-z]{2,4}$/u);
  const address = fc.tuple(local, domain).map(([l, d]) => `${l}@${d}`);
  const display = fc
    .string({ maxLength: 30 })
    .filter((n) => !/[<>"@]/u.test(n));
  const from = fc.oneof(
    fc.string({ maxLength: 80 }),
    fc.string({ unit: "grapheme", maxLength: 40 }),
    address,
    fc.tuple(display, address).map(([n, a]) => `${n} <${a}>`),
    fc.tuple(display, address).map(([n, a]) => `"${n}" <${a}>`),
  );
  fc.assert(
    fc.property(from, (value) => {
      const sender = senderOf(value);
      if (sender.email !== undefined) {
        assert.ok(
          value.includes(sender.email),
          "the address is from the input",
        );
        assert.match(sender.email, /^[^\s<>]+@[^\s<>]+$/u);
      }
      if (sender.name !== undefined) {
        assert.notEqual(sender.name.trim(), "");
        const plain = value.replace(/<[^<>]*>/u, "").replace(/"/gu, "");
        assert.ok(plain.includes(sender.name), "the name is from the input");
        assert.notEqual(sender.name, sender.email);
      }
    }),
    { seed: SEED, numRuns: 1000 },
  );
  fc.assert(
    fc.property(display, address, (name, addr) => {
      const sender = senderOf(`${name} <${addr}>`);
      assert.equal(sender.email, addr);
      assert.equal(sender.name, name.trim() === "" ? undefined : name.trim());
    }),
    { seed: SEED, numRuns: 500 },
  );
});

test("Telegram group items carry the latest message and forum topic to Watch", async () => {
  for (const [username, link, topic] of [
    [undefined, "https://t.me/c/4398169447/40", undefined],
    [undefined, "https://t.me/c/4398169447/12/40", 12],
    ["public_team", "https://t.me/public_team/40", undefined],
    ["public_team", "https://t.me/public_team/12/40", 12],
    [undefined, "https://t.me/c/4398169447/40?thread=12", 12],
    [undefined, "https://t.me/c/111/12/40", undefined],
    [undefined, "https://t.me/c/4398169447/12/41", undefined],
    [undefined, "https://t.me/c/4398169447/0/40", undefined],
  ] as const) {
    const calls: string[] = [];
    const source = telegramSource({}, DATA, (name, args) =>
      Promise.resolve().then(() => {
        calls.push(name);
        if (name === "list_chats")
          return results(
            args.chat_type === "group"
              ? [
                  {
                    chat_id: -1004398169447,
                    type: "Supergroup",
                    title: "Team",
                    username,
                    unread_mentions: 1,
                  },
                ]
              : [],
          );
        if (name === "list_messages") {
          assert.deepEqual(args, { chat_id: -1004398169447, limit: 1 });
          return results([{ id: 40, reply_to: 7 }]);
        }
        assert.equal(name, "get_message_link");
        assert.deepEqual(args, { chat_id: -1004398169447, message_id: 40 });
        return `Link: ${link}\nHTML: ignored`;
      }),
    );
    const checked = await source.check();
    assert.equal(checked.error, null);
    assert.equal(checked.items[0]?.message_id, 40);
    assert.equal(checked.items[0]?.topic_id, topic);
    assert.equal(checked.items[0]?.from.username, username);
    assert.deepEqual(calls, [
      "list_chats",
      "list_chats",
      "list_messages",
      "get_message_link",
    ]);
  }
});

test("missing Telegram message metadata keeps the item without a fabricated id", async () => {
  for (const answer of [
    "No messages found matching the criteria.",
    results([{ id: -1 }]),
    results([{ id: "40" }]),
    "failure",
  ]) {
    const source = telegramSource({}, DATA, (name, args) =>
      Promise.resolve().then(() => {
        if (name === "list_chats")
          return results(
            args.chat_type === "group"
              ? [
                  {
                    chat_id: -1004398169447,
                    type: "Supergroup",
                    unread_mentions: 1,
                  },
                ]
              : [],
          );
        if (answer === "failure") throw new Error("offline");
        return answer;
      }),
    );
    const checked = await source.check();
    assert.equal(checked.items.length, 1);
    assert.equal(checked.items[0]?.message_id, undefined);
    assert.equal(checked.items[0]?.topic_id, undefined);
  }
});

test("a refused message link preserves the known message id", async () => {
  const source = telegramSource(
    {},
    DATA,
    (name, args) =>
      Promise.resolve().then(() => {
        if (name === "list_chats")
          return results(
            args.chat_type === "group"
              ? [
                  {
                    chat_id: -1004398169447,
                    type: "Supergroup",
                    unread_mentions: 1,
                  },
                ]
              : [],
          );
        if (name === "list_messages") return results([{ id: 40 }]);
        throw new Error("export unavailable");
      }),
    () => undefined,
  );
  assert.deepEqual((await source.check()).items[0], {
    key: "tg:-1004398169447",
    unread: 1,
    from: { name: undefined, username: undefined },
    message_id: 40,
  });
});

test("on the wire: group metadata uses read tools with the same chat and message", async (t) => {
  const seen: Array<{ name: string; args: Record<string, unknown> }> = [];
  const proxy = await startProxy(
    "tok",
    (args) =>
      results(
        args.chat_type === "group"
          ? [
              {
                chat_id: -1004398169447,
                type: "Supergroup",
                unread_mentions: 1,
              },
            ]
          : [],
      ),
    (name, args) => {
      seen.push({ name, args });
      return name === "list_messages"
        ? results([{ id: 40 }])
        : "Link: https://t.me/c/4398169447/12/40";
    },
  );
  t.after(() => proxy.close());
  const checked = await telegramSource(
    {},
    DATA,
    proxyCallTool(proxy.url, "tok"),
  ).check();
  assert.equal(checked.items[0]?.message_id, 40);
  assert.equal(checked.items[0]?.topic_id, 12);
  assert.deepEqual(seen, [
    { name: "list_messages", args: { chat_id: -1004398169447, limit: 1 } },
    {
      name: "get_message_link",
      args: { chat_id: -1004398169447, message_id: 40 },
    },
  ]);
});

test(`PBT exported topic belongs to the selected chat and latest message (seed=${SEED})`, async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1000000, max: 9999999999 }),
      fc.integer({ min: 1, max: 2147483647 }),
      fc.integer({ min: 1, max: 2147483647 }),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      async (peer, message, topic, publicChat, query, mismatch) => {
        const chat_id = Number(`-100${peer}`);
        const source = telegramSource({}, DATA, (name, args) =>
          Promise.resolve().then(() => {
            if (name === "list_chats")
              return results(
                args.chat_type === "group"
                  ? [
                      {
                        chat_id,
                        type: "Supergroup",
                        username: publicChat ? "public_team" : undefined,
                        unread_mentions: 1,
                      },
                    ]
                  : [],
              );
            if (name === "list_messages") return results([{ id: message }]);
            const target = publicChat ? "public_team" : `c/${peer}`;
            return `Link: https://t.me/${target}/${query ? `${message + Number(mismatch)}?thread=${topic}` : `${topic}/${message + Number(mismatch)}`}`;
          }),
        );
        const item = (await source.check()).items[0];
        assert.equal(item?.message_id, message);
        assert.equal(item?.topic_id, mismatch ? undefined : topic);
      },
    ),
    { seed: SEED, numRuns: 80 },
  );
});

/* eslint-disable @typescript-eslint/require-await -- Async transport fixtures return deterministic acknowledgements. */
test("live-dialog read recognizes out=true, dates and owner direction", async () => {
  const { readDialog } = await import("./precheck.ts");
  const now = Date.UTC(2026, 10, 3, 10);
  const calls: unknown[] = [];
  const dialog = await readDialog(
    async (name, args) => {
      calls.push([name, args]);
      return results([
        { date: new Date(now - 60_000).toISOString(), text: "peer" },
        {
          date: new Date(now - 300_000).toISOString(),
          out: true,
          text: "owner",
        },
      ]);
    },
    "tg:123",
    now,
  );
  assert.deepEqual(dialog, {
    lastPeerMs: now - 60_000,
    lastOwnerMs: now - 300_000,
  });
  assert.deepEqual(calls, [["get_history", { chat_id: 123, limit: 100 }]]);
  await assert.rejects(
    readDialog(
      async (_name, args) => {
        if (args.limit !== 100)
          throw new Error("offline during history expansion");
        return results(
          Array.from({ length: 100 }, () => ({
            date: new Date(now).toISOString(),
          })),
        );
      },
      "tg:123",
      now,
    ),
    /offline during history expansion/,
  );
  await assert.rejects(
    readDialog(async () => results([{ out: true }]), "tg:123", now),
    /valid date/,
  );
});

test("group reads are bounded and preserve list order across partial failures", async () => {
  const groups = Array.from({ length: 11 }, (_, i) => ({
    chat_id: -1002000 - i,
    type: "Supergroup",
    unread_mentions: 1,
  }));
  let active = 0,
    peak = 0,
    calls = 0;
  const warnings: string[] = [];
  const source = telegramSource(
    {},
    DATA,
    async (name, args) => {
      calls++;
      if (name === "list_chats")
        return results(args.chat_type === "group" ? groups : []);
      active++;
      peak = Math.max(peak, active);
      const id = -Number(args.chat_id) - 1002000;
      await new Promise<void>((resolve) =>
        setTimeout(resolve, id === 0 ? 10 : 1),
      );
      active--;
      if (
        (id === 1 && name === "list_messages") ||
        (id === 2 && name === "get_message_link")
      )
        throw new Error("ECONNRESET");
      return name === "list_messages" ? results([{ id: id + 1 }]) : "no link";
    },
    (line) => warnings.push(line),
  );
  const checked = await source.check();
  assert.equal(checked.error, null);
  assert.equal(peak, 2);
  assert.equal(active, 0);
  assert.equal(calls, 2 + groups.length * 2 - 1);
  assert.equal(warnings.length, 2);
  assert.deepEqual(
    checked.items.map((i) => i.key),
    groups.map((g) => "tg:" + g.chat_id),
  );
  assert.deepEqual(
    checked.items.map((i) => i.message_id),
    groups.map((_, i) => (i === 1 ? undefined : i + 1)),
  );
  // Чат без прочитанных метаданных помечен; известный id сообщения — нет (тема неизвестна).
  assert.deepEqual(
    checked.items.map((i) => i.metadataIncomplete),
    groups.map((_, i) => (i === 1 ? true : undefined)),
  );
});

test("on the wire: concurrent group reads keep distinct message ids", async (t) => {
  const groups = [-100201, -100202, -100203, -100204, -100205].map(
    (chat_id) => ({ chat_id, type: "Supergroup", unread_mentions: 1 }),
  );
  const proxy = await startProxy(
    "tok",
    (args) => results(args.chat_type === "group" ? groups : []),
    (name, args) =>
      name === "list_messages"
        ? results([{ id: -Number(args.chat_id) }])
        : "no link",
  );
  t.after(proxy.close);
  const checked = await telegramSource(
    {},
    DATA,
    proxyCallTool(proxy.url, "tok"),
  ).check();
  assert.equal(checked.error, null);
  assert.deepEqual(
    checked.items.map((i) => i.message_id),
    groups.map((g) => -g.chat_id),
  );
});

/** Прокси с квотой: больше двух одновременных чтений метаданных — 429, как у строгого лимита. */
test("two concurrent reads fit a strict quota of two and keep every group's metadata", async () => {
  const groups = Array.from({ length: 12 }, (_, i) => ({
    chat_id: -1002000 - i,
    type: "Supergroup",
    unread_mentions: 1,
  }));
  let active = 0,
    peak = 0,
    limited = 0;
  const warnings: string[] = [];
  const checked = await telegramSource(
    {},
    DATA,
    async (name, args) => {
      if (name === "list_chats")
        return results(args.chat_type === "group" ? groups : []);
      const load = ++active;
      peak = Math.max(peak, active);
      const i = -Number(args.chat_id) - 1002000;
      await new Promise<void>((resolve) => setTimeout(resolve, 3));
      active--;
      if (load > 2) {
        limited++;
        throw new Error("429 Retry-After: 5");
      }
      return name === "list_messages"
        ? results([{ id: i + 1 }])
        : `Link: https://t.me/c/${2000 + i}/77/${i + 1}`;
    },
    (line) => warnings.push(line),
  ).check();
  assert.equal(checked.error, null);
  assert.equal(peak, 2);
  assert.equal(active, 0);
  assert.equal(limited, 0);
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    checked.items.map((i) => i.message_id),
    groups.map((_, i) => i + 1),
  );
  assert.deepEqual(
    checked.items.map((i) => i.topic_id),
    groups.map(() => 77),
  );
  assert.deepEqual(
    checked.items.map((i) => i.metadataIncomplete),
    groups.map(() => undefined),
  );
});

/** Перегрузка с короткой паузой: новые вызовы ждут Retry-After, остальные группы дочитываются. */
test("after a 429 new reads wait for Retry-After instead of piling on", async () => {
  const groups = Array.from({ length: 4 }, (_, i) => ({
    chat_id: -1002000 - i,
    type: "Supergroup",
    unread_mentions: 1,
  }));
  const started: Array<{ readonly i: number; readonly at: number }> = [];
  const warnings: string[] = [];
  const begin = Date.now();
  const checked = await telegramSource(
    {},
    DATA,
    async (name, args) => {
      if (name === "list_chats")
        return results(args.chat_type === "group" ? groups : []);
      const i = -Number(args.chat_id) - 1002000;
      if (name === "list_messages") {
        started.push({ i, at: Date.now() - begin });
        if (i === 0) throw new Error("429 Retry-After: 1");
      }
      return name === "list_messages" ? results([{ id: i + 1 }]) : "no link";
    },
    (line) => warnings.push(line),
  ).check();
  const elapsed = Date.now() - begin;
  assert.equal(checked.error, null);
  assert.ok(elapsed >= 900, `waited ${elapsed} ms`);
  // Первая группа осталась без метаданных и помечена, остальные прочитаны после паузы.
  assert.deepEqual(
    checked.items.map((i) => i.message_id),
    [undefined, 2, 3, 4],
  );
  assert.deepEqual(
    checked.items.map((i) => i.metadataIncomplete),
    [true, undefined, undefined, undefined],
  );
  assert.equal(warnings.length, 1);
  // Ни один вызов не повторился вслепую: по одному чтению на группу.
  assert.deepEqual(started.map((call) => call.i).sort(), [0, 1, 2, 3]);
  // Группы после паузы начаты не раньше запрошенной секунды.
  for (const call of started.filter((one) => one.i >= 2))
    assert.ok(call.at >= 900, `group ${call.i} started at ${call.at} ms`);
});

/** Пауза длиннее запаса: метаданные оставшихся групп не читаем, чаты остаются с отметкой. */
test("a Retry-After longer than the wait budget keeps chats without metadata and stops calling", async () => {
  const groups = Array.from({ length: 6 }, (_, i) => ({
    chat_id: -1002000 - i,
    type: "Supergroup",
    unread_mentions: 1,
  }));
  let calls = 0;
  const warnings: string[] = [];
  const begin = Date.now();
  const checked = await telegramSource(
    {},
    DATA,
    async (name, args) => {
      calls++;
      if (name === "list_chats")
        return results(args.chat_type === "group" ? groups : []);
      throw new Error("429 Retry-After: 5");
    },
    (line) => warnings.push(line),
  ).check();
  assert.equal(checked.error, null);
  assert.ok(Date.now() - begin < 2_000, "did not wait out the long pause");
  assert.deepEqual(
    checked.items.map((i) => i.key),
    groups.map((g) => "tg:" + g.chat_id),
  );
  assert.deepEqual(
    checked.items.map((i) => i.metadataIncomplete),
    groups.map(() => true),
  );
  // Два вызова уже были в полёте и получили 429, остальные четыре не отправлялись вовсе.
  assert.equal(calls, 2 + 2);
  assert.equal(warnings.length, 3);
  assert.match(
    warnings.at(-1) ?? "",
    /rate limited, 4 groups without metadata/u,
  );
});

/** Фикстура прокси, который отвечает 429 на чтение метаданных: кодом HTTP или отказом MCP. */
async function startLimitedProxy(
  groups: readonly unknown[],
  mode: "http" | "tool" | "chats",
): Promise<{
  readonly url: string;
  readonly calls: string[];
  readonly close: () => Promise<void>;
}> {
  const calls: string[] = [];
  const server: Server = createServer((req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const request = JSON.parse(body) as {
        readonly id?: unknown;
        readonly method?: string;
        readonly params?: {
          readonly protocolVersion?: string;
          readonly name?: string;
          readonly arguments?: Record<string, unknown>;
        };
      };
      if (request.id === undefined || request.id === null) {
        res.writeHead(202).end();
        return;
      }
      if (request.method !== "tools/call") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: {
              protocolVersion: request.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "limited", version: "1" },
            },
          }),
        );
        return;
      }
      const name = request.params?.name ?? "";
      calls.push(name);
      const answer = (text: string, isError = false) => {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: { content: [{ type: "text", text }], isError },
          }),
        );
      };
      if (name === "list_chats") {
        if (mode === "chats") {
          res.writeHead(429, { "Retry-After": "5" }).end("Too Many Requests");
          return;
        }
        answer(
          results(
            request.params?.arguments?.chat_type === "group" ? [...groups] : [],
          ),
        );
        return;
      }
      if (mode === "http") {
        res.writeHead(429, { "Retry-After": "5" }).end("Too Many Requests");
        return;
      }
      answer("429 Retry-After: 5", true);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test("on the wire: HTTP 429 and an MCP tool error keep the chats and mark them incomplete", async (t) => {
  for (const mode of ["http", "tool"] as const) {
    const groups = [-100201, -100202, -100203, -100204, -100205, -100206].map(
      (chat_id) => ({ chat_id, type: "Supergroup", unread_mentions: 1 }),
    );
    const proxy = await startLimitedProxy(groups, mode);
    t.after(proxy.close);
    const warnings: string[] = [];
    const begin = Date.now();
    const checked = await telegramSource(
      {},
      DATA,
      proxyCallTool(proxy.url, "tok", 220),
      (line) => warnings.push(line),
    ).check();
    assert.equal(checked.error, null, mode);
    assert.ok(Date.now() - begin < 2_000, `${mode} waited 5 s of Retry-After`);
    assert.deepEqual(
      checked.items.map((i) => i.key),
      groups.map((g) => "tg:" + g.chat_id),
      mode,
    );
    assert.deepEqual(
      checked.items.map((i) => i.metadataIncomplete),
      groups.map(() => true),
      mode,
    );
    assert.deepEqual(
      checked.items.map((i) => i.message_id),
      groups.map(() => undefined),
      mode,
    );
    // isError молча не глотается: два вызова в полёте дали предупреждения, как и HTTP 429.
    assert.equal(warnings.length, 3, mode);
    assert.equal(
      proxy.calls.filter((name) => name === "list_messages").length,
      2,
      mode,
    );
  }
});

test("on the wire: 429 on list_chats is a source error", async (t) => {
  const proxy = await startLimitedProxy([], "chats");
  t.after(proxy.close);
  const checked = await telegramSource(
    {},
    DATA,
    proxyCallTool(proxy.url, "tok", 220),
  ).check();
  assert.deepEqual(checked.items, []);
  assert.notEqual(checked.error, null);
});
