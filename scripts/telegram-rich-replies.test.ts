// TELEGRAM_RICH_REPLIES: auto (прежнее поведение) | never (ответы в текущем чате
// всегда HTML/plain). Здесь оба пути и отказ старта на кривом значении.
/* eslint-disable @typescript-eslint/require-await -- двойник хендла повторяет асинхронную границу eve. */
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  TelegramSendRejected,
  type TelegramApiResponse,
  type TelegramHandle,
} from "eve/channels/telegram";
import { freePort } from "./lib/eve-app.ts";
import { listAgentWakes } from "../agent/lib/agent-wake.ts";
import { sendThroughOutbox } from "../agent/lib/outbox.ts";
import { richRepliesMode } from "../agent/lib/telegram-rich-replies.ts";

const vault = mkdtempSync(join(tmpdir(), "iva-rich-replies-"));
const dataDir = mkdtempSync(join(tmpdir(), "iva-rich-replies-data-"));
process.env.ASSISTANT_DATA_DIR = dataDir;
process.env.ASSISTANT_VAULT_DIR = vault;
process.env.TELEGRAM_ALLOWED_USER_IDS = "9";
process.env.TELEGRAM_BOT_TOKEN = `bot-${randomUUID()}`;
process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN = `webhook-${randomUUID()}`;
process.env.TELEGRAM_BOT_USERNAME = "my_bot";
process.env.AGENT_LANGUAGE = "en";
// Проводка канала проверяется в режиме auto: так литерал вместо константы на вызове
// виден сразу, а сам режим живёт в одном месте файла.
process.env.TELEGRAM_RICH_REPLIES = "auto";

after(() => {
  rmSync(vault, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

// Разметка rich-конструкции: таблица уходит rich-сообщением, когда шов её видит.
const TABLE = "| a | b |\n|---|---|\n| 1 | 2 |";

type SentBody = {
  readonly disable_notification?: boolean;
  readonly parse_mode?: string;
  readonly text?: string;
};
type ApiCall =
  | {
      readonly kind: "request";
      readonly method: string;
      readonly body: unknown;
    }
  | { readonly kind: "post"; readonly body: SentBody };

// Спецификатор в переменной — как в scripts/telegram-reply-context.test.ts. Канал один
// на файл: константа режима вычисляется при импорте, и вторая копия с другим query
// получила бы то же значение.
const telegramModule = "../agent/channels/telegram.ts?rich-replies-test";
const loadChannel = () =>
  import(telegramModule) as Promise<
    typeof import("../agent/channels/telegram.ts")
  >;

// Хендл eve, каким его видит канал: ответ модели приходит событием message.completed,
// и только этот путь проверяет, что режим доехал до транспорта вместе с констант
// (agent/channels/telegram.ts).
type WiringAdapter = {
  state: Record<string, unknown>;
  createAdapterContext: (base: {
    ctx: unknown;
    session: unknown;
    state: Record<string, unknown>;
  }) => unknown;
  "message.completed": (
    data: Record<string, unknown>,
    context: unknown,
  ) => Promise<void>;
};

type WiringCall = { readonly method: string; readonly body: unknown };

// Двойник Bot API: записываем все попытки, даже если соединение не установлено.
function installBotApiDouble(
  calls: WiringCall[],
  failure: () => "reset" | "refused" | undefined,
): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- preserve the original mock's exact String coercion.
    const requestUrl = String(url);
    const method = new URL(requestUrl).pathname.split("/").at(-1) ?? "";
    calls.push({
      method,
      body: init.body
        ? JSON.parse(
            // eslint-disable-next-line @typescript-eslint/no-base-to-string -- preserve the original mock's exact String coercion.
            String(init.body),
          )
        : undefined,
    });
    const fault = failure();
    if (fault === "refused") return original(`http://127.0.0.1:${await freePort()}/`);
    if (fault === "reset") throw new TypeError("fetch failed", {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    return Response.json({
      ok: true,
      result: { message_id: 1, chat: { id: 1, type: "private" } },
    });
  };
  return () => {
    globalThis.fetch = original;
  };
}

// Двойник хендла eve: помнит вызовы Bot API, отвечает успехом.
function telegramDouble() {
  const calls: ApiCall[] = [];
  const tg: Pick<
    TelegramHandle,
    "chatId" | "messageThreadId" | "request" | "post"
  > = {
    chatId: "1",
    messageThreadId: undefined,
    request: async (method, body): Promise<TelegramApiResponse> => {
      calls.push({ kind: "request", method, body });
      return { ok: true, status: 200, body: {} };
    },
    post: async (body) => {
      calls.push({
        kind: "post",
        body: typeof body === "string" ? { text: body } : { ...body },
      });
      return { id: "1", raw: {} };
    },
  };
  return { calls, tg };
}

const callLine = (call: ApiCall) =>
  call.kind === "request"
    ? `request:${call.method}`
    : `post:${String(call.body.parse_mode ?? "")}`;

void test("richRepliesMode: auto по умолчанию, never по значению, мусор — ошибка с именем переменной", () => {
  assert.equal(richRepliesMode(undefined), "auto");
  assert.equal(richRepliesMode("auto"), "auto");
  assert.equal(richRepliesMode("never"), "never");

  for (const raw of ["", " ", "Never", "NEVER", "always", "false", "0"]) {
    assert.throws(
      () => richRepliesMode(raw),
      (error: Error) =>
        error.message.includes("TELEGRAM_RICH_REPLIES") &&
        error.message.includes(JSON.stringify(raw)),
      `richRepliesMode(${JSON.stringify(raw)}) обязан отказывать`,
    );
  }
});

void test("кривое TELEGRAM_RICH_REPLIES валит старт", () => {
  const run = (value: string) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "./scripts/lib/ts-esm-hooks.ts",
        "--input-type=module",
        "--eval",
        'import("./agent/lib/telegram-rich-replies.ts")',
      ],
      {
        cwd: join(import.meta.dirname, ".."),
        encoding: "utf8",
        env: { ...process.env, TELEGRAM_RICH_REPLIES: value },
      },
    );

  const broken = run("always");
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /TELEGRAM_RICH_REPLIES/);

  // Контроль: значение из списка импортируется молча — иначе тест держит ноль.
  const allowed = run("never");
  assert.equal(allowed.status, 0, allowed.stderr);
});

void test("never: таблица уходит HTML, auto: rich", async () => {
  const { outboxTransport } = await loadChannel();

  const off = telegramDouble();
  const plainPath = outboxTransport(off.tg, "never");
  const offResult = await sendThroughOutbox(TABLE, plainPath);
  assert.equal(offResult.ok, true);
  assert.equal(offResult.delivered, 1);
  assert.equal(
    off.calls.filter((call) => call.kind === "request").length,
    0,
    "never не должен звать sendRichMessage",
  );
  assert.equal(
    off.calls.filter((call) => call.kind === "post").length,
    1,
    "never шлёт ровно один post",
  );
  assert.deepEqual(off.calls.map(callLine), ["post:HTML"]);

  // Кнопка живёт только в rich-сообщении (ADR-0015): при never ответ с <tg-button>
  // всё равно уходит sendRichMessage, иначе тег доехал бы текстом.
  const buttons = telegramDouble();
  const buttonResult = await sendThroughOutbox(
    'Поставил.\n\n<tg-button type="callback_data" data="Отмени">Отменить</tg-button> — сниму напоминание.',
    outboxTransport(buttons.tg, "never"),
  );
  assert.equal(buttonResult.ok, true);
  assert.equal(
    buttons.calls.filter((call) => call.kind === "post").length,
    0,
    "кнопка при never не должна идти HTML-путём",
  );

  const on = telegramDouble();
  const richPath = outboxTransport(on.tg, "auto");
  const onResult = await sendThroughOutbox(TABLE, richPath);
  assert.equal(onResult.ok, true);
  assert.equal(onResult.delivered, 1);
  assert.equal(
    on.calls.filter((call) => call.kind === "post").length,
    0,
    "auto не должен идти HTML-путём",
  );
  assert.equal(
    on.calls.filter((call) => call.kind === "request").length,
    1,
    "auto шлёт ровно один sendRichMessage",
  );
  assert.deepEqual(on.calls.map(callLine), ["request:sendRichMessage"]);
});

void test("тихий режим сохраняется на rich, HTML и plain-фолбэке", async () => {
  const { outboxTransport } = await loadChannel();
  const rich = telegramDouble();
  await sendThroughOutbox(TABLE, outboxTransport(rich.tg, "auto", true));
  assert.equal(rich.calls[0].kind, "request");
  assert.equal(
    (rich.calls[0].body as { disable_notification?: boolean })
      .disable_notification,
    true,
  );

  const html = telegramDouble();
  await sendThroughOutbox(
    "обычный ответ",
    outboxTransport(html.tg, "never", true),
  );
  assert.equal(html.calls[0].kind, "post");
  assert.equal(html.calls[0].body.disable_notification, true);

  const fallback = telegramDouble();
  let first = true;
  const tg = {
    ...fallback.tg,
    post: async (body: Parameters<typeof fallback.tg.post>[0]) => {
      const result = await fallback.tg.post(body);
      if (first) {
        first = false;
        throw new TelegramSendRejected(400, { description: "Bad Request: can't parse entities" });
      }
      return result;
    },
  };
  const delivered = await sendThroughOutbox(
    "обычный ответ",
    outboxTransport(tg, "never", true),
  );
  assert.equal(delivered.ok, true);
  assert.deepEqual(
    fallback.calls.map((call) =>
      call.kind === "post" ? call.body.disable_notification : undefined,
    ),
    [true, true],
  );
});

async function replyContext(chatId: string, sessionId: string) {
  const channel = (await loadChannel()).default;
  const adapter = (channel as unknown as { adapter: WiringAdapter }).adapter;
  const [{ ContextContainer, contextStorage }, { SessionKey }] =
    await Promise.all([
      import("eve/core/context"),
      import("eve/core/context"),
    ]);

  const ctx = new ContextContainer();
  ctx.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId,
    turn: { id: "turn_0", sequence: 0 },
  });
  const context = adapter.createAdapterContext({
    ctx,
    session: {
      id: sessionId,
      auth: { current: null, initiator: null },
      continuation: { token: `telegram:${chatId}::`, rekey() {} },
    },
    state: {
      ...adapter.state,
      chatId,
      chatType: "private",
      messageThreadId: null,
    },
  });

  return { adapter, contextStorage, ctx, context };
}

void test("канал: rich в режиме auto, а неизвестная доставка будит агента без сообщения в чат", async (t) => {
  const calls: WiringCall[] = [];
  let loseResponse = false;
  t.after(installBotApiDouble(calls, () => loseResponse ? "reset" : undefined));
  const { adapter, contextStorage, ctx, context } = await replyContext("77", "rich-replies-wiring");

  // Таблица — та же разметка, что в тестах шва: режим решает только проводка.
  await contextStorage.run(ctx, () =>
    adapter["message.completed"](
      {
        finishReason: "stop",
        message: TABLE,
        sequence: 1,
        stepIndex: 0,
        turnId: "turn_rich",
      },
      context,
    ),
  );

  const rendered = JSON.stringify(calls);
  assert.equal(
    calls.filter((call) => call.method === "sendRichMessage").length,
    1,
    `auto должен отдать таблицу одним sendRichMessage: ${rendered}`,
  );
  assert.equal(
    calls.filter((call) => call.method === "sendMessage").length,
    0,
    `auto не должен идти HTML-путём: ${rendered}`,
  );
  assert.equal(
    (calls[0].body as { disable_notification?: boolean }).disable_notification,
    undefined,
  );

  const beforeQuiet = calls.length;
  await contextStorage.run(ctx, () =>
    adapter["message.completed"](
      {
        finishReason: "stop",
        message: "Проверяю.\n<!-- iva:none -->\nДля журнала",
        sequence: 2,
        stepIndex: 0,
        turnId: "turn_none",
      },
      context,
    ),
  );
  assert.equal(calls.length, beforeQuiet);

  for (const [message, method] of [
    [`Проверяю.\n<!-- iva:silent -->\n${TABLE}`, "sendRichMessage"],
    [`<!-- iva:silent -->\n${TABLE}`, "sendRichMessage"],
    ["<!-- iva:silent -->\nОбычный ответ", "sendMessage"],
  ]) {
    const beforeSilent = calls.length;
    await contextStorage.run(ctx, () =>
      adapter["message.completed"](
        {
          finishReason: "stop",
          message,
          sequence: 2,
          stepIndex: 0,
          turnId: "turn_silent",
        },
        context,
      ),
    );
    assert.equal(calls.length, beforeSilent + 1);
    const sent = calls.at(-1);
    assert.equal(sent?.method, method);
    assert.equal(
      (sent?.body as { disable_notification?: boolean }).disable_notification,
      true,
    );
    assert.doesNotMatch(JSON.stringify(sent?.body), /iva:silent|Проверяю/u);
  }

  const beforeReset = calls.length;
  loseResponse = true;
  t.mock.method(console, "error", () => {});
  await contextStorage.run(ctx, () =>
    adapter["message.completed"](
      { finishReason: "stop", message: TABLE, sequence: 3, stepIndex: 0, turnId: "turn_reset" },
      context,
    ),
  );
  assert.deepEqual(calls.slice(beforeReset).map((call) => call.method), ["sendRichMessage"]);
  const wakes = listAgentWakes(dataDir).filter((row) => row.source === "outbox");
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].where, /rich-replies-wiring, turn turn_reset/u);
  assert.match(wakes[0].reason, /delivery outcome unknown:.*ECONNRESET/u);
  assert.match(wakes[0].done ?? "", /Do not resend/u);
});

void test("канал: ECONNREFUSED для rich, HTML и plain будит агента один раз без ошибки в чат", async (t) => {
  const calls: WiringCall[] = [];
  t.after(installBotApiDouble(calls, () => "refused"));
  t.mock.method(console, "error", () => {});
  const { adapter, contextStorage, ctx, context } = await replyContext("78", "all-refused");
  const message = 'до <tg-emoji emoji-id="123">💡</tg-emoji> после';
  const before = listAgentWakes(dataDir).length;

  await contextStorage.run(ctx, () =>
    adapter["message.completed"](
      { finishReason: "stop", message, sequence: 1, stepIndex: 0, turnId: "turn_refused" },
      context,
    ),
  );

  assert.deepEqual(calls.map(({ method }) => method), [
    "sendRichMessage", "sendMessage", "sendMessage",
  ]);
  assert.equal((calls[0].body as { rich_message: { markdown: string } }).rich_message.markdown, message);
  assert.deepEqual(calls.slice(1).map(({ body }) => {
    const { parse_mode, text } = body as SentBody;
    return [parse_mode, text];
  }), [["HTML", "до 💡 после"], [undefined, "до 💡 после"]]);
  const wakes = listAgentWakes(dataDir);
  assert.equal(wakes.length, before + 1);
  const wake = wakes.find((row) => row.where.includes("all-refused, turn turn_refused"));
  assert.ok(wake);
  assert.equal(wake.source, "outbox");
  assert.match(wake.reason, /plain.*ECONNREFUSED/u);
  assert.match(wake.done ?? "", /not delivered/u);
});

void test("канал: частичный отказ доставки будит агента один раз без ошибки в чат", async (t) => {
  const calls: WiringCall[] = [];
  t.after(
    installBotApiDouble(calls, () => (calls.length > 1 ? "refused" : undefined)),
  );
  t.mock.method(console, "error", () => {});
  const { adapter, contextStorage, ctx, context } = await replyContext(
    "79",
    "partially-refused",
  );
  const first = "Первая часть. ".repeat(200).trimEnd();
  const second = "Вторая часть. ".repeat(200).trimEnd();
  const before = listAgentWakes(dataDir).length;

  await contextStorage.run(ctx, () =>
    adapter["message.completed"](
      {
        finishReason: "stop",
        message: `${first}\n\n${second}`,
        sequence: 1,
        stepIndex: 0,
        turnId: "turn_partial",
      },
      context,
    ),
  );

  assert.deepEqual(
    calls.map(({ method, body }) => {
      const { parse_mode, text } = body as SentBody;
      return [method, parse_mode, text];
    }),
    [
      ["sendMessage", "HTML", first],
      ["sendMessage", "HTML", second],
      ["sendMessage", undefined, second],
    ],
  );
  const wakes = listAgentWakes(dataDir);
  assert.equal(
    wakes.length,
    before + 1,
    "частичный отказ должен разбудить агента ровно один раз",
  );
  const wake = wakes.find((row) =>
    row.where.includes("partially-refused, turn turn_partial"),
  );
  assert.ok(wake);
  assert.equal(wake.source, "outbox");
  assert.match(wake.reason, /plain.*ECONNREFUSED/u);
  assert.doesNotMatch(wake.reason, /delivery outcome unknown/u);
  assert.match(wake.done ?? "", /1 message\(s\) confirmed.*only partially delivered/u);
});

// Telegram на проводе: callback_data длиннее 64 байт UTF-8 роняет всё rich-сообщение
// ответом 400 BUTTON_DATA_INVALID (c1, 06.10.2026).
function installStrictBotApi(calls: WiringCall[]): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- preserve the original mock's exact String coercion.
    const method = new URL(String(url)).pathname.split("/").at(-1) ?? "";
    const body: unknown = init.body
      ? JSON.parse(
          // eslint-disable-next-line @typescript-eslint/no-base-to-string -- preserve the original mock's exact String coercion.
          String(init.body),
        )
      : undefined;
    calls.push({ method, body });
    const markdown =
      (body as { rich_message?: { markdown?: string } } | undefined)
        ?.rich_message?.markdown ?? "";
    const tooLong = [...markdown.matchAll(/\sdata="([^"]*)"/gu)].some(
      (match) => Buffer.byteLength(match[1]) > 64,
    );
    return tooLong
      ? Response.json(
          {
            ok: false,
            error_code: 400,
            description: "Bad Request: BUTTON_DATA_INVALID",
          },
          { status: 400 },
        )
      : Response.json({
          ok: true,
          result: { message_id: 1, chat: { id: 1, type: "private" } },
        });
  };
  return () => {
    globalThis.fetch = original;
  };
}

const LONG_DATA = "Задачи: закрыть тесты, привычки без срока";

void test("провод: кнопка с data в 75 байт уходит одним sendRichMessage, data укорочен до 64", async (t) => {
  t.mock.method(console, "error", () => {});
  const calls: WiringCall[] = [];
  t.after(installStrictBotApi(calls));
  const { outboxTransport } = await loadChannel();
  const tg: Pick<
    TelegramHandle,
    "chatId" | "messageThreadId" | "request" | "post"
  > = {
    chatId: "77",
    messageThreadId: undefined,
    request: async (method, body) => {
      const response = await fetch(`https://api.telegram.org/botX/${method}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return {
        ok: response.ok,
        status: response.status,
        body: await response.json(),
      };
    },
    post: async (body) => {
      await fetch("https://api.telegram.org/botX/sendMessage", {
        method: "POST",
        body: JSON.stringify(typeof body === "string" ? { text: body } : body),
      });
      return { id: "1", raw: {} };
    },
  };

  const result = await sendThroughOutbox(
    `Готово.\n\n<tg-button type="callback_data" data="${LONG_DATA}">Закрыть</tg-button> — закрою оба.`,
    outboxTransport(tg, "auto"),
  );

  assert.equal(result.ok, true);
  assert.equal(result.fellBack, false);
  assert.equal(result.error, "");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["sendRichMessage"],
  );
  const markdown = (calls[0].body as { rich_message: { markdown: string } })
    .rich_message.markdown;
  const data = /\sdata="([^"]*)"/u.exec(markdown)?.[1] ?? "";
  assert.ok(Buffer.byteLength(data) <= 64, data);
  assert.ok(LONG_DATA.startsWith(data));
  assert.match(markdown, />Закрыть<\/tg-button> — закрою оба\./u);
});

void test("отказ Telegram по кнопкам: причина и fellBack доходят до результата шва", async (t) => {
  t.mock.method(console, "error", () => {});
  const { outboxTransport } = await loadChannel();
  const refused = telegramDouble();
  const tg = {
    ...refused.tg,
    request: async (
      ...call: Parameters<typeof refused.tg.request>
    ): Promise<TelegramApiResponse> => {
      await refused.tg.request(...call);
      return {
        ok: false,
        status: 400,
        body: { ok: false, description: "Bad Request: BUTTON_URL_INVALID" },
      };
    },
  };

  const result = await sendThroughOutbox(
    'Ссылка: <tg-button type="url" url="javascript:x">Открыть</tg-button>',
    outboxTransport(tg, "auto"),
  );

  assert.equal(result.ok, true);
  assert.equal(result.fellBack, true);
  assert.equal(
    result.error,
    "buttons dropped: sendRichMessage 400: Bad Request: BUTTON_URL_INVALID",
  );
  assert.deepEqual(refused.calls.map(callLine), [
    "request:sendRichMessage",
    "post:HTML",
  ]);
});
