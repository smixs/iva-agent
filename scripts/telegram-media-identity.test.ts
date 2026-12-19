/* eslint-disable @typescript-eslint/no-floating-promises, @typescript-eslint/require-await -- Node's test runner owns registrations and async doubles preserve production boundaries. */
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { ChannelSource, RouteHandlerArgs, Session } from "eve/channels";
import type { TelegramChannelState } from "eve/channels/telegram";
import { addTelegramQueueReceipt } from "../agent/lib/telegram-acceptance.ts";

const root = mkdtempSync(join(tmpdir(), "iva-media-identity-test-"));
const dataDir = join(root, "data");
const vaultDir = join(root, "vault");
const WEBHOOK_SECRET = "media-identity-secret";
process.env.ASSISTANT_DATA_DIR = dataDir;
process.env.ASSISTANT_VAULT_DIR = vaultDir;
process.env.TELEGRAM_ALLOWED_USER_IDS = "9";
process.env.TELEGRAM_BOT_TOKEN = "999:media-test-token";
process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN = WEBHOOK_SECRET;
process.env.TELEGRAM_BOT_USERNAME = "my_bot";
process.env.AGENT_LANGUAGE = "en";
process.env.MODEL_PROVIDER = "openrouter";
process.env.OPENROUTER_API_KEY = "test-provider-key";
process.env.DEEPGRAM_API_KEY = "dg-test";

const counts = {
  getFile: 0,
  getFileWithSignal: 0,
  download: 0,
  vision: 0,
  transcript: 0,
  turns: 0,
};
let visionText = "derived once";
let visionStatus = 200;
let transcriptText = "transcribed once";
let transcriptStatus = 200;
const sentMessages: string[] = [];
let getFileMode: "ok" | "stall" = "ok";
let downloadStallAttempts = 0;
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const signal =
    init?.signal ?? (input instanceof Request ? input.signal : undefined);
  if (url.endsWith("/getFile")) {
    counts.getFile++;
    if (signal) counts.getFileWithSignal++;
    if (getFileMode === "stall") {
      return await new Promise<Response>((_resolve, reject) => {
        if (!signal) {
          setTimeout(() => reject(new Error("getFile had no AbortSignal")), 50);
          return;
        }
        if (signal.aborted) {
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new Error("aborted"),
          );
          return;
        }
        signal.addEventListener(
          "abort",
          () =>
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error("aborted"),
            ),
          { once: true },
        );
      });
    }
    return Response.json({
      ok: true,
      result: { file_path: "photos/test.jpg" },
    });
  }
  if (url.includes("/file/bot")) {
    counts.download++;
    if (downloadStallAttempts > 0) {
      downloadStallAttempts--;
      return await new Promise<Response>((_resolve, reject) => {
        if (!signal) {
          setTimeout(
            () => reject(new Error("download had no AbortSignal")),
            50,
          );
          return;
        }
        if (signal.aborted) {
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new Error("aborted"),
          );
          return;
        }
        signal.addEventListener(
          "abort",
          () =>
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error("aborted"),
            ),
          { once: true },
        );
      });
    }
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  }
  if (url.endsWith("/sendMessage")) {
    const requestBody =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as { text?: string })
        : {};
    if (typeof requestBody.text === "string") {
      sentMessages.push(requestBody.text);
    }
    return Response.json({ ok: true, result: { message_id: 1000 } });
  }
  if (url.endsWith("/chat/completions")) {
    const requestBody =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    if (JSON.stringify(requestBody).includes("What colour is this image?")) {
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: { content: "blue", role: "assistant" },
          },
        ],
        usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
      });
    }
    counts.vision++;
    if (visionStatus !== 200)
      return new Response("provider unavailable", { status: visionStatus });
    return Response.json({ choices: [{ message: { content: visionText } }] });
  }
  if (url.startsWith("https://api.deepgram.com/v1/listen")) {
    counts.transcript++;
    if (transcriptStatus !== 200)
      return new Response("provider unavailable", { status: transcriptStatus });
    return Response.json({
      results: {
        channels: [{ alternatives: [{ transcript: transcriptText }] }],
      },
    });
  }
  return Response.json({ ok: true, result: { message_id: 1000 } });
};

const telegramTestModule = "../agent/channels/telegram.ts?media-identity-test";
const channel = (
  (await import(
    telegramTestModule
  )) as typeof import("../agent/channels/telegram.ts")
).default;
const route = (() => {
  const candidate = channel.routes.find(
    (current) => current.path === "/eve/v1/telegram/accepted",
  );
  if (!candidate || candidate.transport === "websocket") {
    throw new Error("Telegram channel did not expose its accepted route");
  }
  return candidate;
})();

after(() => rmSync(root, { recursive: true, force: true }));

function mediaUpdate(updateId: number, fileUniqueId: string) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1,
      chat: { id: 7, type: "private" },
      from: { id: 9, is_bot: false, first_name: "Owner" },
      photo: [{ file_id: `file-${updateId}`, file_unique_id: fileUniqueId }],
    },
  };
}

function voiceUpdate(updateId: number, fileUniqueId: string) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1,
      chat: { id: 7, type: "private" },
      from: { id: 9, is_bot: false, first_name: "Owner" },
      voice: {
        file_id: `voice-${updateId}`,
        file_unique_id: fileUniqueId,
        duration: 1,
        mime_type: "audio/ogg",
        file_size: 3,
      },
    },
  };
}

type TestUpdate =
  | ReturnType<typeof mediaUpdate>
  | ReturnType<typeof voiceUpdate>
  | { readonly update_id: number; readonly message: Record<string, unknown> };
type MediaCache = Record<string, { transcript?: string; vision?: string }>;

const unusedRouteOperation = () => {
  throw new Error("not used by the Telegram media path");
};

function fakeSession(id: string): Session {
  return {
    id,
    send: unusedRouteOperation,
    respond: unusedRouteOperation,
    cancel: unusedRouteOperation,
    compact: unusedRouteOperation,
    clear: unusedRouteOperation,
    reset: unusedRouteOperation,
    getEventStream: unusedRouteOperation,
    getStreamTailIndex: unusedRouteOperation,
  };
}

async function deliver(update: TestUpdate) {
  const session = fakeSession(`session-${update.update_id}`);
  const source: ChannelSource<TelegramChannelState> = {
    send: async (message, options) => {
      void message;
      void options;
      counts.turns++;
      return session;
    },
    respond: async (inputResponses, options) => {
      void inputResponses;
      void options;
      counts.turns++;
      return session;
    },
    cancel: unusedRouteOperation,
    compact: unusedRouteOperation,
    clear: unusedRouteOperation,
    reset: unusedRouteOperation,
  };
  const routeArgs: RouteHandlerArgs<TelegramChannelState> = {
    attachSession: () => session,
    from: (address) => {
      void address;
      return source;
    },
    resolveSession: async () => session,
    to: unusedRouteOperation,
    params: {},
    waitUntil: () => {},
    requestIp: "127.0.0.1",
  };
  const response = await route.handler(
    new Request("http://iva.test/eve/v1/telegram/accepted", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
      },
      body: JSON.stringify(addTelegramQueueReceipt(update)),
    }),
    routeArgs,
  );
  assert.equal(response.status, 204);
  return response.headers.get("x-iva-telegram-acceptance");
}

function dailyEntries() {
  const dailyDir = join(vaultDir, "daily");
  if (!existsSync(dailyDir)) return 0;
  return (
    readdirSync(dailyDir)
      .map((name) => readFileSync(join(dailyDir, name), "utf8"))
      .join("\n")
      .match(/## .* \[photo\]/gu)?.length ?? 0
  );
}

test("three deliveries create one media derivation, while a new update reuses the file", async () => {
  const before = { ...counts, daily: dailyEntries() };
  assert.equal(await deliver(mediaUpdate(701, "stable-photo")), "turn");
  assert.equal(await deliver(mediaUpdate(701, "stable-photo")), "handled");
  assert.equal(await deliver(mediaUpdate(701, "stable-photo")), "handled");
  assert.equal(counts.download - before.download, 1);
  assert.equal(counts.vision - before.vision, 1);
  assert.equal(counts.turns - before.turns, 1);
  assert.equal(dailyEntries() - before.daily, 1);

  assert.equal(await deliver(mediaUpdate(702, "stable-photo")), "turn");
  assert.equal(counts.download - before.download, 1);
  assert.equal(counts.vision - before.vision, 1);
  assert.equal(counts.turns - before.turns, 2);
  assert.equal(dailyEntries() - before.daily, 2);
});

test("an empty vision result is cached and does not trigger another provider call", async () => {
  const before = { ...counts, daily: dailyEntries() };
  visionText = "";
  assert.equal(await deliver(mediaUpdate(703, "empty-vision-photo")), "turn");
  assert.equal(await deliver(mediaUpdate(704, "empty-vision-photo")), "turn");
  assert.equal(counts.download - before.download, 1);
  assert.equal(counts.vision - before.vision, 1);
  assert.equal(counts.turns - before.turns, 2);
  assert.equal(dailyEntries() - before.daily, 2);

  const cache = JSON.parse(
    readFileSync(join(dataDir, "media-cache.json"), "utf8"),
  ) as MediaCache;
  assert.equal(cache["empty-vision-photo"].vision, "");
});

test("a failed vision result is not cached and the next delivery retries the provider", async () => {
  const before = { ...counts, daily: dailyEntries() };
  visionStatus = 503;
  assert.equal(await deliver(mediaUpdate(705, "failed-vision-photo")), "turn");

  let cache = JSON.parse(
    readFileSync(join(dataDir, "media-cache.json"), "utf8"),
  ) as MediaCache;
  assert.equal(cache["failed-vision-photo"].vision, undefined);

  visionStatus = 200;
  visionText = "derived after retry";
  assert.equal(await deliver(mediaUpdate(706, "failed-vision-photo")), "turn");
  assert.equal(counts.download - before.download, 1);
  assert.equal(counts.vision - before.vision, 2);
  assert.equal(counts.turns - before.turns, 2);
  assert.equal(dailyEntries() - before.daily, 2);

  cache = JSON.parse(
    readFileSync(join(dataDir, "media-cache.json"), "utf8"),
  ) as MediaCache;
  assert.equal(cache["failed-vision-photo"].vision, "derived after retry");
});

test("an empty transcript result is cached and does not trigger another provider call", async () => {
  const before = { ...counts, daily: dailyEntries() };
  transcriptText = "";
  assert.equal(
    await deliver(voiceUpdate(707, "empty-transcript-voice")),
    "turn",
  );
  assert.equal(
    await deliver(voiceUpdate(708, "empty-transcript-voice")),
    "turn",
  );
  assert.equal(counts.download - before.download, 1);
  assert.equal(counts.transcript - before.transcript, 1);
  assert.equal(counts.turns - before.turns, 2);

  const cache = JSON.parse(
    readFileSync(join(dataDir, "media-cache.json"), "utf8"),
  ) as MediaCache;
  assert.equal(cache["empty-transcript-voice"].transcript, "");
});

test("a failed transcript result reuses the blob and retries the provider", async () => {
  const before = { ...counts, daily: dailyEntries() };
  transcriptStatus = 503;
  assert.equal(
    await deliver(voiceUpdate(709, "failed-transcript-voice")),
    "turn",
  );

  let cache = JSON.parse(
    readFileSync(join(dataDir, "media-cache.json"), "utf8"),
  ) as MediaCache;
  assert.equal(cache["failed-transcript-voice"].transcript, undefined);

  transcriptStatus = 200;
  transcriptText = "transcribed after retry";
  assert.equal(
    await deliver(voiceUpdate(710, "failed-transcript-voice")),
    "turn",
  );
  assert.equal(counts.download - before.download, 1);
  assert.equal(counts.transcript - before.transcript, 2);
  assert.equal(counts.turns - before.turns, 2);

  cache = JSON.parse(
    readFileSync(join(dataDir, "media-cache.json"), "utf8"),
  ) as MediaCache;
  assert.equal(
    cache["failed-transcript-voice"].transcript,
    "transcribed after retry",
  );
});

function readMediaFailedEvents() {
  const traceDir = join(dataDir, "trace");
  if (!existsSync(traceDir)) return [];
  const events: Array<{ turn: string; data: Record<string, unknown> }> = [];
  for (const name of readdirSync(traceDir)) {
    for (const line of readFileSync(join(traceDir, name), "utf8")
      .split("\n")
      .filter(Boolean)) {
      const parsed = JSON.parse(line) as {
        turn: string;
        kind: string;
        name: string;
        data: Record<string, unknown>;
      };
      if (parsed.kind === "inbound" && parsed.name === "media.failed") {
        events.push({ turn: parsed.turn, data: parsed.data });
      }
    }
  }
  return events;
}

test("stalled Telegram download recovers on retry inside one acceptance POST", async (t) => {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const deadlines: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    deadlines.push(ms);
    return realTimeout(20);
  });
  const before = { ...counts, sent: sentMessages.length };
  downloadStallAttempts = 1;
  t.after(() => {
    downloadStallAttempts = 0;
  });

  const acceptance = await deliver(mediaUpdate(711, "transient-stall-photo"));

  assert.equal(acceptance, "turn");
  assert.equal(counts.turns - before.turns, 1);
  assert.equal(counts.download - before.download, 2);
  assert.equal(counts.getFileWithSignal - before.getFileWithSignal, 2);
  assert.equal(sentMessages.length - before.sent, 0);
  assert.ok(
    deadlines.filter((ms) => ms === 20_000).length >= 2,
    `expected 20s download deadlines, got ${JSON.stringify(deadlines)}`,
  );
  assert.ok(
    !deadlines.includes(300_000),
    `legacy 300s download timeout must not be used: ${JSON.stringify(deadlines)}`,
  );
});

// ADR-0023, ADR-0035: сбой медиа — строка контекста хода, а не системное сообщение владельцу.
test("stalled Telegram getFile and batch download fit acceptance window, reach the model as a turn without a system message, and write inbound/media.failed trace", async (t) => {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const deadlines: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    deadlines.push(ms);
    return realTimeout(20);
  });
  const before = {
    ...counts,
    sent: sentMessages.length,
    trace: readMediaFailedEvents().length,
  };
  getFileMode = "stall";
  t.after(() => {
    getFileMode = "ok";
  });

  // 1) Single stalled getFile: 3×20s inside 90s acceptance window, the failure starts a turn,
  // no system message to the owner, trace recorded.
  const singleResult = await deliver(mediaUpdate(712, "stalled-getfile-photo"));
  assert.equal(singleResult, "turn");
  assert.equal(counts.turns - before.turns, 1);
  assert.equal(counts.getFile - before.getFile, 3);
  assert.equal(counts.getFileWithSignal - before.getFileWithSignal, 3);
  assert.equal(sentMessages.length - before.sent, 0);
  const singleTrace = readMediaFailedEvents().slice(before.trace);
  assert.equal(singleTrace.length, 1);
  assert.equal(singleTrace[0].turn, "tg:7:712");
  assert.equal(singleTrace[0].data.stage, "getFile");
  assert.equal(singleTrace[0].data.attempts, 3);
  assert.equal(singleTrace[0].data.timedOut, true);
  assert.equal(
    deadlines.reduce((sum, ms) => sum + (ms === 20_000 ? ms : 0), 0),
    60_000,
  );

  // 2) Multi-photo batch (iva_parts): shares the same 60s budget across parts, no system message.
  const batchDeadlinesStart = deadlines.length;
  const batchBefore = {
    ...counts,
    sent: sentMessages.length,
    trace: readMediaFailedEvents().length,
  };
  const batchUpdate = {
    update_id: 713,
    message: {
      message_id: 713,
      date: 1,
      chat: { id: 7, type: "private" },
      from: { id: 9, is_bot: false, first_name: "Owner" },
      text: "album",
      iva_parts: [
        {
          message_id: 713,
          chat: { id: 7, type: "private" },
          from: { id: 9, is_bot: false },
          photo: [{ file_id: "batch-1", file_unique_id: "batch-u1" }],
        },
        {
          message_id: 714,
          chat: { id: 7, type: "private" },
          from: { id: 9, is_bot: false },
          photo: [{ file_id: "batch-2", file_unique_id: "batch-u2" }],
        },
      ],
    },
  };
  const batchResult = await deliver(batchUpdate);
  assert.equal(batchResult, "turn");
  assert.equal(counts.getFile - batchBefore.getFile, 3);
  assert.equal(sentMessages.length - batchBefore.sent, 0);
  const batchMediaDeadlines = deadlines
    .slice(batchDeadlinesStart)
    .filter((ms) => ms === 20_000);
  assert.deepEqual(batchMediaDeadlines, [20_000, 20_000, 20_000]);
  const batchTrace = readMediaFailedEvents().slice(batchBefore.trace);
  assert.equal(batchTrace.length, 2);
  assert.equal(batchTrace[0].data.stage, "getFile");
  assert.equal(batchTrace[1].data.stage, "budget");

  // 3) rich_message with two stalled photos also shares the 60s budget, no system message.
  const richBefore = {
    ...counts,
    sent: sentMessages.length,
    trace: readMediaFailedEvents().length,
  };
  const richUpdate = {
    update_id: 715,
    message: {
      message_id: 715,
      date: 1,
      chat: { id: 7, type: "private" },
      from: { id: 9, is_bot: false, first_name: "Owner" },
      rich_message: {
        blocks: [
          { type: "paragraph", text: "article" },
          {
            type: "photo",
            photo: [{ file_id: "rich-1", file_unique_id: "rich-u1" }],
          },
          {
            type: "photo",
            photo: [{ file_id: "rich-2", file_unique_id: "rich-u2" }],
          },
        ],
      },
    },
  };
  const richResult = await deliver(richUpdate);
  assert.equal(richResult, "turn");
  assert.equal(counts.getFile - richBefore.getFile, 3);
  assert.equal(sentMessages.length - richBefore.sent, 0);
  const richTrace = readMediaFailedEvents().slice(richBefore.trace);
  assert.equal(richTrace.length, 2);
  assert.equal(richTrace[0].turn, "tg:7:715");
  assert.equal(richTrace[1].turn, "tg:7:715");
  assert.equal(richTrace[1].data.stage, "budget");
});
