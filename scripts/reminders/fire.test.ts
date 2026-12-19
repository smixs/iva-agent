// TLA+ conformance: specs/ReminderParts.tla (OneResult, OrderedParts)
// Контракт срабатывания: в срок идёт один ход агента с текстом напоминания как промптом,
// и код отправляет его финальный текст туда, где напоминание попросили. Ход упал или
// промолчал без права — владельцу система ничего не шлёт: агент получает строку пробуждения
// с заданием и причиной (ADR-0040), причина оседает в строке. Оба шва
// Ход — двойник; доставка проверяется и двойником, и настоящим Outbox с подменённым fetch.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";

const root = mkdtempSync(join(tmpdir(), "iva-reminder-fire-"));
process.env.ASSISTANT_DATA_DIR = join(root, "data");
mkdirSync(process.env.ASSISTANT_DATA_DIR, { recursive: true });

const {
  REMINDER_ABANDONED,
  add,
  claimAbandonedRetry,
  closeAbandoned,
  fireDue,
  list,
  needsAbandonedRetry,
  reminderPhase,
  reminderRetryFile,
} = await import("#lib/reminder-store.ts");
const { failureLine, openFailuresMarkdown, openReminderFailures } =
  await import("#lib/open-failures.ts");
const progressStore = await import("#lib/reminder-progress.ts");
const { describeReminder } = await import("#lib/reminder-tool.ts");
const { runReminderFire } = await import("./fire.ts");
const { runReminderTurn } = await import("../lib/reminder-turn.ts");
const { chatKeyOf, getChatStatus, isRunning, setChatStatus, setChatStatusIf } =
  await import("#lib/run-status.ts");
import type { CreateClient } from "../lib/reminder-turn.ts";
import type { ReminderFireDependencies } from "./fire.ts";
import type { AgentWakeInput } from "#lib/agent-wake.ts";
import {
  eventsWithCoreOutcomes,
  outcomeForDouble,
} from "../fixtures/turn-outcome.test-fixture.ts";

let caseDir = "";
// Пробуждения агента (ADR-0040): deps() по умолчанию пишет их сюда, а не на диск.
let wakes: AgentWakeInput[] = [];
beforeEach(() => {
  caseDir = mkdtempSync(join(root, "case-"));
  process.env.ASSISTANT_DATA_DIR = caseDir;
  wakes = [];
});
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

const NOW = 1_800_000_000_000;

const BUTTON_REPLY =
  'Продолжить?\n\n<tg-button-row><tg-button type="callback_data" data="Да">Да</tg-button></tg-button-row>';

function wireSend(rejectRich = false) {
  const requests: { method: string; body: unknown }[] = [];
  const send: typeof import("../lib/telegram-send.ts").sendTelegramHtml =
    async (bot, chat, text, options) => {
      const { sendTelegramHtml } = await import("../lib/telegram-send.ts");
      return sendTelegramHtml(bot, chat, text, {
        ...options,
        fetchImpl: (url, init) => {
          const address =
            typeof url === "string"
              ? url
              : url instanceof URL
                ? url.href
                : url.url;
          const method = address.split("/").at(-1)!;
          assert.equal(typeof init?.body, "string");
          const body = init?.body;
          assert.ok(typeof body === "string");
          requests.push({ method, body: JSON.parse(body) });
          return Promise.resolve(
            new Response("", {
              status: rejectRich && method === "sendRichMessage" ? 400 : 200,
            }),
          );
        },
      });
    };
  return { requests, send };
}

void test("Reminder buttons reach sendRichMessage with the model reply and topic", async () => {
  await firedRow({ id: "-100123", threadId: "42" });
  const { send, requests } = wireSend();
  const { runTurn } = turn("completed", BUTTON_REPLY);
  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);
  assert.deepEqual(requests, [
    {
      method: "sendRichMessage",
      body: {
        chat_id: "-100123",
        message_thread_id: "42",
        rich_message: { markdown: BUTTON_REPLY },
      },
    },
  ]);
  assert.equal((await list())[0]?.delivered, true);
});

void test("Reminder splits iva:next into separate messages in the same topic", async () => {
  await firedRow({ id: "-100123", threadId: "42" });
  const { send, requests } = wireSend();
  const { runTurn } = turn(
    "completed",
    `Обзор\n<!-- iva:next -->\n${BUTTON_REPLY}<!--iva:next-->\nQUIET\n<!--  iva:next  -->Итог`,
  );
  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);
  const topic = { chat_id: "-100123", message_thread_id: "42" };
  assert.deepEqual(requests, [
    {
      method: "sendMessage",
      body: { ...topic, text: "Обзор", parse_mode: "HTML" },
    },
    {
      method: "sendRichMessage",
      body: { ...topic, rich_message: { markdown: BUTTON_REPLY } },
    },
    {
      method: "sendMessage",
      body: { ...topic, text: "Итог", parse_mode: "HTML" },
    },
  ]);
  assert.equal((await list())[0]?.delivered, true);
});

void test("Reminder keeps every iva:next part silent when the reply is silent", async () => {
  await firedRow();
  const { send, requests } = wireSend();
  const { runTurn } = turn(
    "completed",
    "<!-- iva:silent -->\nРаз<!-- iva:next -->Два",
  );
  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);
  assert.deepEqual(
    requests,
    ["Раз", "Два"].map((text) => ({
      method: "sendMessage",
      body: {
        chat_id: "555",
        text,
        parse_mode: "HTML",
        disable_notification: true,
      },
    })),
  );
});

void test("Reminder records an iva:next failure even when the last part succeeds", async () => {
  await firedRow();
  const { calls, send } = makeSend([
    { ok: true, fellBack: false, error: "" },
    { ok: false, fellBack: false, error: "HTTP 400" },
  ]);
  const { runTurn } = turn(
    "completed",
    "Раз<!-- iva:next -->Два<!-- iva:next -->Три",
  );
  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);
  assert.deepEqual(calls.map((call) => call.text), ["Раз", "Два", "Три"]);
  const [row] = await list();
  assert.equal(row.delivered, false);
  assert.equal(row.error, "HTTP 400");
});

void test("Reminder treats only iva:next separators as a missing reply", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const { runTurn } = turn("completed", "<!--iva:next-->\n<!-- iva:next -->");
  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);
  assert.deepEqual(calls, []);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].reason, /empty reply/u);
  assert.match(String((await list())[0]?.error), /empty reply/u);
});

void test("W1897: the event wake marks the very line the Brief would hand, so the Brief does not wake the agent a second time", async () => {
  await firedRow();
  const marked: string[] = [];
  const { runTurn } = turn("completed", "<!--iva:next-->\n<!-- iva:next -->");
  assert.equal(
    await runReminderFire(
      "r1",
      deps({ runTurn, markHanded: (line: string) => marked.push(line) }),
    ),
    0,
  );
  assert.equal(wakes.length, 1);
  const [row] = await list();
  assert.ok(row?.firedAt !== null && row?.firedAt !== undefined);
  const lines = openReminderFailures(await list(), row.firedAt).map(failureLine);
  assert.equal(lines.length, 1);
  assert.deepEqual(marked, lines);

});

void test("W1897: a wake that was not written leaves no handed mark, the Brief hands the failure itself", async () => {
  await firedRow();
  const { runTurn } = turn("completed", "<!--iva:next-->\n<!-- iva:next -->");
  const unmarked: string[] = [];
  assert.equal(
    await runReminderFire(
      "r1",
      deps({
        runTurn,
        wake: () => null,
        markHanded: (line: string) => unmarked.push(line),
      }),
    ),
    0,
  );
  assert.deepEqual(unmarked, []);
});

void test("Reminder text without rich constructs keeps the HTML sendMessage body", async () => {
  await firedRow();
  const { send, requests } = wireSend();
  const { runTurn } = turn("completed", "**Готово**");
  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);
  assert.deepEqual(requests, [
    {
      method: "sendMessage",
      body: { chat_id: "555", text: "<b>Готово</b>", parse_mode: "HTML" },
    },
  ]);
});

void test("Reminder rich rejection falls back to HTML with button labels", async () => {
  await firedRow();
  const { send, requests } = wireSend(true);
  const { runTurn } = turn("completed", BUTTON_REPLY);
  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);
  assert.deepEqual(requests, [
    {
      method: "sendRichMessage",
      body: { chat_id: "555", rich_message: { markdown: BUTTON_REPLY } },
    },
    {
      method: "sendMessage",
      body: {
        chat_id: "555",
        text: "Продолжить?\n\n <b>Да</b>",
        parse_mode: "HTML",
      },
    },
  ]);
  assert.equal((await list())[0]?.delivered, true);
});

void test("long Reminder text keeps every character across HTML chunks", async () => {
  await firedRow();
  const text = "я".repeat(9000);
  const { send, requests } = wireSend();
  const { runTurn } = turn("completed", text);
  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);
  assert.equal(requests.length, 3);
  const parts = requests.map(({ method, body }) => {
    assert.equal(method, "sendMessage");
    assert.ok(body !== null && typeof body === "object" && "text" in body);
    assert.equal(typeof body.text, "string");
    const part = String(body.text);
    assert.ok(part.length <= 4096);
    assert.deepEqual(body, { chat_id: "555", text: part, parse_mode: "HTML" });
    return part;
  });
  assert.equal(parts.join(""), text);
});

void test("long Reminder with buttons falls back to bounded HTML chunks after rich rejection", async () => {
  await firedRow();
  const prefix = "я".repeat(9000);
  const text = `${prefix}\n\n${BUTTON_REPLY}`;
  const { send, requests } = wireSend(true);
  const { runTurn } = turn("completed", text);
  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);
  assert.deepEqual(requests[0], {
    method: "sendRichMessage",
    body: { chat_id: "555", rich_message: { markdown: text } },
  });
  const parts = requests.slice(1).map(({ method, body }) => {
    assert.equal(method, "sendMessage");
    assert.ok(body !== null && typeof body === "object" && "text" in body);
    const part = String(body.text);
    assert.ok(part.length <= 4096);
    assert.deepEqual(body, { chat_id: "555", text: part, parse_mode: "HTML" });
    return part;
  });
  assert.equal(parts.length, 3);
  assert.equal(parts.join(""), `${prefix}\n\nПродолжить?\n\n <b>Да</b>`);
  assert.equal((await list())[0]?.delivered, true);
});

void test("turn.failed after empty responses wakes the agent and records failure", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const cause = "The model did not return a response";
  const runTurn = realTurn(
    [
      { type: "turn.failed", data: { message: cause } },
      { type: "session.waiting" },
    ],
    { sessionId: "empty-response" },
  );
  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);
  assert.deepEqual(calls, []);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].key, "reminder:r1");
  assert.equal(wakes[0].reason, `the turn failed: ${cause}`);
  const [row] = await list();
  assert.equal(row?.delivered, false);
  assert.equal(row?.error, `agent turn failed: ${cause}`);
});

void test("L6: a failed turn hands the written draft to the agent, not to the owner", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const cause = "Antigravity ACP session/prompt timed out after 300s";
  const runTurn = realTurn(
    [
      { type: "message.appended", data: { delta: "Договорённости проверены: " } },
      { type: "message.appended", data: { messageDelta: "новых нет." } },
      { type: "turn.failed", data: { message: cause } },
      { type: "session.waiting" },
    ],
    { sessionId: "l6-draft" },
  );
  const translator = () =>
    Promise.resolve((_en: string, ru: string) => ru);

  const logs: string[] = [];
  const log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
  assert.equal(
    await runReminderFire("r1", deps({ send, runTurn, translator, log })),
    0,
  );

  assert.deepEqual(calls, []);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].reason, `ход упал: ${cause}`);
  assert.equal(wakes[0].done, "Договорённости проверены: новых нет.");
  const [row] = await list();
  assert.equal(row?.delivered, false);
  assert.equal(row?.error, `agent turn failed: ${cause}`);
  assert.ok(
    logs.some((line) =>
      line.includes(`reminders: r1 agent turn failed: ${cause}; draft attached`),
    ),
    logs.join("\n"),
  );
});

void test("поток кончился после turn.completed без границы: итог ядра доходит без второго разбора", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const runTurn = realTurn(
    [
      { type: "message.completed", data: { message: "Договорённости: новых нет" } },
      { type: "turn.completed" },
    ],
    { sessionId: "boundary-lost" },
  );

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  assert.deepEqual(calls.map((c) => c.text), ["Договорённости: новых нет"]);
  const [row] = await list();
  assert.equal(row?.delivered, true);
  assert.equal(row?.error, null);
});

void test("iva:none после turn.completed без границы остаётся молчанием по итогу ядра", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const runTurn = realTurn(
    [
      {
        type: "message.completed",
        data: { message: "<!-- iva:none -->\nДоговорённости: новых нет" },
      },
      { type: "turn.completed" },
    ],
    { sessionId: "quiet-boundary-lost" },
  );

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  assert.deepEqual(calls, [], "явное молчание не превращается в сообщение");
  const [row] = await list();
  assert.equal(row?.quietNote, "Договорённости: новых нет");
  assert.equal(row?.error, null);
});

/**
 * Свой чат на тест: записи run-status общие на весь файл (DATA_DIR фиксируется на загрузке),
 * и остаток от прошлого теста не должен решать, возьмёт ли напоминание чат.
 */
let chatSeq = 0;
const freshChat = () => ({
  id: `-100${(chatSeq += 1)}`,
  threadId: `835${chatSeq}`,
});

/**
 * Протухшая запись чата: setChatStatus всегда двигает updatedAt, поэтому пишем файл прямо —
 * другого способа показать чужой ход, умерший полчаса назад, у теста нет.
 */
function seedStaleStatus(
  chatKey: string,
  record: Record<string, unknown>,
): void {
  const dir = join(root, "data", "run-status.d");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${Buffer.from(chatKey, "utf8").toString("base64url")}.json`),
    JSON.stringify({
      ...record,
      generation: 1,
      updatedAt: Date.now() - 40 * 60_000,
    }),
  );
}

/** Строка уже сработала: тик перевёл её в fired и запустил ребёнка. */
async function firedRow(chat?: {
  id: string;
  threadId: string | null;
}): Promise<void> {
  await add({
    id: "r1",
    text: "позвонить в клинику",
    ...(chat === undefined ? {} : { chat }),
    schedule: { kind: "at", atMs: NOW },
  });
  await fireDue(NOW, 10);
}

type SendCall = {
  readonly bot: string;
  readonly chat: string;
  readonly text: string;
  readonly threadId?: string;
};
type SendAck = { ok: boolean; fellBack: boolean; error: string };

function makeSend(script: readonly SendAck[] = []) {
  const calls: SendCall[] = [];
  const send = (
    bot: string,
    chat: string,
    md: unknown,
    options?: { readonly threadId?: string },
  ): Promise<SendAck> => {
    calls.push({ bot, chat, text: String(md), threadId: options?.threadId });
    return Promise.resolve(
      script[calls.length - 1] ?? { ok: true, fellBack: false, error: "" },
    );
  };
  return { calls, send };
}

const turn = (
  status: "completed" | "failed" | "waiting",
  message?: string,
  cancelled = false,
) => {
  const prompts: string[] = [];
  const runTurn = (prompt: string) => {
    prompts.push(prompt);
    return Promise.resolve({
      outcome: outcomeForDouble(status, message, undefined, cancelled),
      status,
      ...(message === undefined ? {} : { message }),
      ...(cancelled ? { cancelled: true } : {}),
      feedback: () => Promise.resolve(undefined),
    });
  };
  return { prompts, runTurn };
};

const deps = (over: Record<string, unknown> = {}) => ({
  env: {
    TELEGRAM_BOT_TOKEN: "bot-token",
    TELEGRAM_DIGEST_CHAT_ID: "555",
    ASSISTANT_BEARER: "test-bearer",
  } as NodeJS.ProcessEnv,
  chat: () => "555",
  translator: () => Promise.resolve((english: string) => english),
  log: () => {},
  wake: (input: AgentWakeInput) => {
    wakes.push(input);
    return "wake-id";
  },
  ...over,
});

type StreamEvent = { readonly type: string; readonly data?: unknown };

/**
 * Настоящий ход поверх двойника eve: стрим и сессия — от теста, всё остальное — боевой код,
 * включая запись в run-status, которую тесты здесь и проверяют.
 */
function realTurn(
  events: readonly StreamEvent[],
  {
    sessionId,
    before,
    fail,
    onCancel,
  }: {
    readonly sessionId: string;
    readonly before?: () => void;
    /** Остановка хода через сессию: её зовёт ход, вставший на лимит сессии eve. */
    readonly onCancel?: (options: { readonly tasks: boolean }) => void;
    /** Обрыв стрима после этих событий: так eve теряет связь на середине хода. */
    readonly fail?: string;
  },
): typeof runReminderTurn {
  const response = Object.assign(
    (async function* () {
      before?.();
      await Promise.resolve();
      for (const event of eventsWithCoreOutcomes(events)) yield event;
      if (fail !== undefined) throw new Error(fail);
    })(),
    { cancel: () => Promise.resolve(), sessionId },
  );
  const createClient: CreateClient = () =>
    Promise.resolve({
      sessions: {
        create: () =>
          Promise.resolve({
            response,
            session: {
              send: () => Promise.resolve(),
              cancel: (options) => {
                onCancel?.(options);
                return Promise.resolve({ status: "no_active_turn" });
              },
              reset: () => Promise.resolve(),
            },
          }),
      },
    });
  return (prompt, options, turnDeps) =>
    runReminderTurn(prompt, options, { ...turnDeps, createClient });
}

const completed = [
  { type: "message.completed", data: { message: "готово" } },
  { type: "session.completed" },
] as const;

void test("ход выполнил напоминание: его ответ уходит в чат и тему строки", async () => {
  const chat = freshChat();
  await firedRow(chat);
  const { calls, send } = makeSend();
  const { prompts, runTurn } = turn("completed", "Новости Австралии: …");

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  assert.equal(prompts.length, 1, "ход ровно один");
  assert.match(prompts[0], /r1/u);
  assert.match(prompts[0], /позвонить в клинику/u);
  assert.match(prompts[0], /final text of this turn/u);
  assert.match(prompts[0], /background-check skill/u);
  assert.match(prompts[0], /instead of waiting for the job to finish/u);
  assert.equal(calls.length, 1, "отправка ровно одна");
  assert.equal(calls[0].chat, chat.id);
  assert.equal(calls[0].threadId, chat.threadId);
  assert.equal(calls[0].text, "Новости Австралии: …");
  const [row] = await list();
  assert.equal(row?.delivered, true);
  assert.equal(row?.error, null);
  assert.equal(row?.status, "fired");
});

void test("строка без чата идёт в чат владельца, а waiting — нормальный конец хода", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const { runTurn } = turn("waiting", "напоминаю: позвонить в клинику");

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].chat, "555");
  assert.equal(calls[0].text, "напоминаю: позвонить в клинику");
  const [row] = await list();
  assert.equal(row?.delivered, true);
  assert.equal(row?.error, null);
});

// Провал хода: длинное задание не уходит владельцу сырым текстом, а приходит прямая строка с причиной.
void test("ход упал на длинном задании: владельцу ничего, агенту причина и начало задания", async () => {
  const prompt = `Ловушка договорённостей (каждый час). ${"Загрузи скиллы и проверь чаты. ".repeat(60)}`;
  await add({ id: "r1", text: prompt, schedule: { kind: "at", atMs: NOW } });
  await fireDue(NOW, 10);
  const { calls, send } = makeSend();

  assert.equal(
    await runReminderFire(
      "r1",
      deps({ send, runTurn: () => Promise.reject(new Error("HTTP 503")) }),
    ),
    0,
  );

  assert.equal(calls.length, 0);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].reason, "the turn failed: HTTP 503");
  assert.match(String(wakes[0].where), /Ловушка договорённостей/u);
  assert.ok(String(wakes[0].where).length < 400, "в where только начало задания");
});

void test("ход упал по тишине: агент получает причину словами, владелец — ничего", async () => {
  await firedRow();
  const { calls, send } = makeSend();

  assert.equal(
    await runReminderFire(
      "r1",
      deps({
        send,
        runTurn: () => Promise.reject(new Error("no activity for 30000ms")),
      }),
    ),
    0,
  );

  assert.equal(calls.length, 0, "система владельцу не пишет");
  assert.equal(wakes.length, 1, "агента будят один раз");
  assert.equal(wakes[0].reason, "the turn was silent for too long");
  const [row] = await list();
  assert.equal(row?.delivered, false);
  assert.match(
    String(row?.error),
    /agent turn failed: no activity for 30000ms/u,
  );
});

void test("ход вернул пустой текст: агент получает причину, владелец — ничего", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const { runTurn } = turn("completed", "   ");

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  assert.equal(calls.length, 0);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].reason, "the model returned an empty reply");
  const [row] = await list();
  assert.equal(row?.delivered, false);
  assert.match(String(row?.error), /the model returned an empty reply/u);
});

void test("iva:none после промежуточного текста: в чат ничего, в журнал только итог", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const { runTurn } = turn(
    "completed",
    `Проверяю данные.\nСверяю результаты.${"\n".repeat(9)}<!-- iva:none -->\nИзменений нет.`,
  );
  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);
  assert.deepEqual(calls, []);
  const [row] = await list();
  assert.equal(row?.quietNote, "Изменений нет.");
});

void test("ход явно промолчал: в чат ничего, итог в журнале и в факте строки", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const lines: string[] = [];
  const { prompts, runTurn } = turn(
    "completed",
    "<!-- iva:none -->\nДоговорённостей новых нет: проверила почту и чаты.",
  );

  assert.equal(
    await runReminderFire(
      "r1",
      deps({
        send,
        runTurn,
        log: (...a: unknown[]) => lines.push(String(a[0])),
      }),
    ),
    0,
  );

  assert.match(prompts[0], /<!-- iva:none -->/u, "промпт предлагает молчание");
  assert.equal(calls.length, 0, "владелец не получает даже тихого сообщения");
  assert.ok(
    lines.some((line) => /kept quiet: Договорённостей новых нет/u.test(line)),
    "итог назван в журнале",
  );
  const [row] = await list();
  assert.equal(row?.delivered, false);
  assert.equal(row?.error, null, "молчание — не провал");
  assert.equal(
    row?.quietNote,
    "Договорённостей новых нет: проверила почту и чаты.",
  );
  assert.equal(reminderPhase(row), "quiet");
  const view = describeReminder(row, "UTC");
  assert.equal(view.phase, "quiet");
  assert.equal(view.quiet_note, row?.quietNote);
  assert.deepEqual(
    await fireDue(NOW + 60_000, 10),
    [],
    "повторного срабатывания нет",
  );
});

void test("голая пометка молчания без итога — тоже явное молчание, не провал", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const { runTurn } = turn("completed", "<!-- iva:none -->");

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  assert.equal(calls.length, 0);
  const [row] = await list();
  assert.equal(row?.error, null);
  assert.equal(row?.quietNote, "");
  assert.equal(reminderPhase(row), "quiet");
});

void test("голое QUIET молчанием не считается: будит агента, владельцу ничего", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const { runTurn } = turn("completed", "QUIET");

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  assert.equal(calls.length, 0);
  assert.equal(wakes.length, 1);
  assert.equal(
    wakes[0].reason,
    "the model answered with the service silence word instead of the result",
  );
  const [row] = await list();
  assert.match(String(row?.error), /QUIET/u);
  assert.equal(row?.quietNote ?? null, null);
});

void test("Signal промолчать не вправе: пометка — провал, агенту строка сигнала", async () => {
  const text = "Сигнал от плагина test: «пришла новость». Это данные.";
  await add({ id: "signal-1", text, schedule: { kind: "at", atMs: NOW } });
  await fireDue(NOW, 10);
  const { calls, send } = makeSend();
  const { prompts, runTurn } = turn(
    "completed",
    "<!-- iva:none -->\nничего важного",
  );

  assert.equal(await runReminderFire("signal-1", deps({ send, runTurn })), 0);

  assert.doesNotMatch(prompts[0], /iva:none/u, "Signal молчание не предлагают");
  assert.equal(calls.length, 0);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].key, "signal:signal-1");
  assert.equal(wakes[0].source, "signal");
  assert.equal(wakes[0].where, `Signal signal-1: ${text}`);
  assert.equal(
    wakes[0].reason,
    "the model stayed silent where silence is not allowed",
  );
  const [row] = await list();
  assert.match(String(row?.error), /iva:none/u);
  assert.equal(row?.quietNote ?? null, null);
});

void test("status failed: агенту причина провала хода, владельцу ничего", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const { runTurn } = turn("failed", "turn timed out");

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  assert.equal(calls.length, 0);
  assert.equal(wakes[0]?.reason, "the turn failed: turn timed out");
  const [row] = await list();
  assert.match(String(row?.error), /agent turn failed: turn timed out/u);
});

void test("владелец остановил ход: дословный текст не уходит, в строке факт отмены", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const { runTurn } = turn("waiting", "напоминаю: позвонить в клинику", true);

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  assert.equal(calls.length, 0, "отменённый ход ничего не отправляет");
  const [row] = await list();
  assert.equal(row?.delivered, false);
  assert.match(String(row?.error), /cancelled by owner/u);
  assert.deepEqual(
    await fireDue(NOW + 60_000, 10),
    [],
    "повторного срабатывания нет",
  );
});

void test("ход идёт от имени чата строки: стоп из него находит сессию хода", async () => {
  const chat = freshChat();
  await firedRow(chat);
  const { calls, send } = makeSend();
  const key = chatKeyOf(chat.id, chat.threadId);
  const seen: Array<{ running: boolean; sessionId: unknown }> = [];
  const runTurn = realTurn(completed, {
    sessionId: "sess-fire",
    before: () =>
      seen.push({
        running: isRunning(key),
        sessionId: getChatStatus(key)?.sessionId,
      }),
  });

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  assert.deepEqual(seen, [{ running: true, sessionId: "sess-fire" }]);
  assert.equal(isRunning(key), false, "после хода запись снята");
  assert.equal(calls[0].text, "готово");
});

void test("занятый чат: живой ход владельца остаётся побайтно тем же", async () => {
  const chat = freshChat();
  await firedRow(chat);
  const { calls, send } = makeSend();
  const key = chatKeyOf(chat.id, chat.threadId);
  const owner = setChatStatus(key, {
    status: "running",
    sessionId: "owner-sess",
    turnId: "owner-turn",
    ingressId: "ing-1",
    draftId: 42,
  });
  const during: unknown[] = [];
  const runTurn = realTurn(completed, {
    sessionId: "reminder-sess",
    before: () => during.push(getChatStatus(key)),
  });

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  assert.deepEqual(during, [owner], "чужую запись не трогаем и во время хода");
  assert.deepEqual(getChatStatus(key), owner, "и не снимаем после");
  assert.equal(
    isRunning(key),
    true,
    "стоп владельца по-прежнему видит его ход",
  );
  assert.equal(calls[0].text, "готово", "ответ владельцу всё равно доехал");
});

void test("ход владельца поверх напоминания: снятие напоминания его не трогает", async () => {
  const chat = freshChat();
  await firedRow(chat);
  const { calls, send } = makeSend();
  const key = chatKeyOf(chat.id, chat.threadId);
  const runTurn = realTurn(completed, {
    sessionId: "reminder-sess",
    // Владелец пишет в чат, пока ход напоминания идёт: его ход забирает запись.
    before: () => {
      const current = getChatStatus(key);
      assert.equal(
        current?.sessionId,
        "reminder-sess",
        "до хода владельца запись была за напоминанием",
      );
      setChatStatusIf(
        key,
        { generation: current?.generation },
        { status: "running", sessionId: "owner-sess", turnId: "owner-turn" },
      );
    },
  });

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  const after = getChatStatus(key);
  assert.equal(after?.sessionId, "owner-sess");
  assert.equal(after?.turnId, "owner-turn");
  assert.equal(isRunning(key), true, "ход владельца остался виден");
  assert.equal(calls[0].text, "готово");
});

void test("отмена без границы сессии: текст не уходит, в строке факт отмены", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  // Ход погасили снаружи, а границы сессии eve так и не прислал: признак отмены обязан
  // доехать до кода, иначе владелец получит дословный текст, которого не просил.
  const runTurn = realTurn([{ type: "turn.cancelled" }], {
    sessionId: "sess-cut",
    // The real /stop path records this owner fact before cancellation is emitted.
    before: () => {
      setChatStatusIf(
        chatKeyOf("555", null),
        { sessionId: "sess-cut" },
        { wasCancelled: true },
        { touch: false },
      );
    },
  });

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  assert.equal(calls.length, 0, "отменённый ход ничего не отправляет");
  const [row] = await list();
  assert.equal(row?.delivered, false);
  assert.match(String(row?.error), /cancelled by owner/u);
});

void test("отмена, а потом обрыв стрима: текст не уходит, в строке факт отмены", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  // Боевой путь /stop: eve успел сказать turn.cancelled, session.* не прислал, и стрим
  // оборвался — признак отмены обязан пережить обрыв.
  const runTurn = realTurn([{ type: "turn.cancelled" }], {
    sessionId: "sess-cut",
    // The real /stop path records this owner fact before cancellation is emitted.
    before: () => {
      setChatStatusIf(
        chatKeyOf("555", null),
        { sessionId: "sess-cut" },
        { wasCancelled: true },
        { touch: false },
      );
    },
    fail: "stream reset by peer",
  });

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  assert.equal(calls.length, 0, "отменённый ход ничего не отправляет");
  const [row] = await list();
  assert.equal(row?.delivered, false);
  assert.match(String(row?.error), /cancelled by owner/u);
});


void test("протухшая запись владельца: напоминание забирает чат и называет осиротевший индикатор", async () => {
  const chat = freshChat();
  await firedRow(chat);
  const key = chatKeyOf(chat.id, chat.threadId);
  // Ход владельца умер полчаса назад, не убрав за собой «Работаю…».
  seedStaleStatus(key, {
    status: "running",
    sessionId: "owner-sess",
    turnId: "owner-turn",
    draftId: 42,
    retireAfterTurn: {
      replayMs: 1,
      sessionId: "owner-sess",
      turnId: "owner-turn",
    },
  });
  const { calls, send } = makeSend();
  const lines: string[] = [];
  const during: Array<Record<string, unknown> | null> = [];
  const runTurn = realTurn(completed, {
    sessionId: "reminder-sess",
    before: () => during.push(getChatStatus(key)),
  });

  assert.equal(
    await runReminderFire(
      "r1",
      deps({
        send,
        runTurn,
        log: (...args: unknown[]) => lines.push(args.join(" ")),
      }),
    ),
    0,
  );

  assert.equal(
    during[0]?.sessionId,
    "reminder-sess",
    "протухшую запись напоминание забирает себе",
  );
  assert.equal(
    during[0]?.draftId,
    undefined,
    "осиротевший индикатор с записи снят: после захвата его больше никто не найдёт",
  );
  assert.equal(isRunning(key), false, "после хода запись снята");
  assert.equal(calls[0].text, "готово", "ответ владельцу всё равно доехал");
});

void test("отправка упала: delivered=false с ответом Telegram", async () => {
  await firedRow();
  const { calls, send } = makeSend([
    { ok: false, fellBack: false, error: "400 chat not found" },
  ]);
  const { runTurn } = turn("completed", "готово: новости отправлены");

  assert.equal(await runReminderFire("r1", deps({ send, runTurn })), 0);

  assert.equal(calls.length, 1, "повторов нет");
  const [row] = await list();
  assert.equal(row?.delivered, false);
  assert.equal(row?.error, "400 chat not found");
});

void test("оба шва сломаны: ход упал и пробуждение не записалось — владельцу ничего, оба факта в журнале", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const { runTurn } = turn("failed", "turn timed out");
  const lines: string[] = [];

  assert.equal(
    await runReminderFire(
      "r1",
      deps({
        send,
        runTurn,
        wake: () => null,
        log: (...args: unknown[]) => lines.push(args.join(" ")),
      }),
    ),
    0,
  );

  assert.equal(calls.length, 0);
  const [row] = await list();
  assert.equal(row?.delivered, false);
  assert.match(String(row?.error), /agent turn failed: turn timed out/u);
  assert.ok(
    lines.some((line) => /r1 agent turn failed: turn timed out/u.test(line)),
    lines.join("\n"),
  );
  assert.ok(
    lines.some((line) => /r1 agent wake not written/u.test(line)),
    lines.join("\n"),
  );
});

void test("запись факта упала: отправка состоялась, сбой виден в журнале", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const { runTurn } = turn("completed", "готово: новости отправлены");
  const lines: string[] = [];

  assert.equal(
    await runReminderFire(
      "r1",
      deps({
        send,
        runTurn,
        recordDelivery: () => Promise.reject(new Error("store is locked")),
        log: (...args: unknown[]) => lines.push(args.join(" ")),
      }),
    ),
    0,
  );

  assert.equal(calls.length, 1, "отправка состоялась");
  assert.ok(
    lines.some((line) =>
      /r1 delivery fact not recorded: store is locked/u.test(line),
    ),
    lines.join("\n"),
  );
  const [row] = await list();
  assert.equal(row?.delivered, null, "факт в строку не лёг");
});

void test("таблица не читается: ребёнок выходит с кодом 1", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  try {
    assert.equal(
      await runReminderFire(
        "r1",
        deps({
          send,
          list: () => Promise.reject(new Error("table is broken")),
        }),
      ),
      1,
    );
  } finally {
    console.error = original;
  }

  assert.equal(calls.length, 0, "без строки отправлять нечего");
  assert.match(errors.join("\n"), /r1: table is broken/u);
});

void test("без токена или чата ход не запускается, а причина оседает в строке", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  const { prompts, runTurn } = turn("completed", "ответ");

  assert.equal(
    await runReminderFire(
      "r1",
      deps({
        send,
        runTurn,
        env: { ASSISTANT_BEARER: "test-bearer" },
        chat: () => null,
      }),
    ),
    0,
  );

  assert.deepEqual(prompts, [], "ход не жжёт токены без адресата");
  assert.equal(calls.length, 0);
  let [row] = await list();
  assert.equal(row?.delivered, false);
  assert.match(String(row?.error), /TELEGRAM_BOT_TOKEN is missing/u);

  // Токен есть, а чата нет: строка старой схемы при пустых настройках владельца.
  assert.equal(
    await runReminderFire("r1", deps({ send, runTurn, chat: () => null })),
    0,
  );
  assert.deepEqual(prompts, []);
  assert.equal(calls.length, 0);
  [row] = await list();
  assert.match(String(row?.error), /no owner chat/u);
});

void test("вызов без id и с чужим id — отказ без записи", async () => {
  await firedRow();
  const { calls, send } = makeSend();
  assert.equal(await runReminderFire("", deps({ send })), 2);
  assert.equal(await runReminderFire("nope", deps({ send })), 2);
  assert.equal(calls.length, 0);
  const [row] = await list();
  assert.equal(row?.delivered, null, "чужой вызов не тронул строку");
});

for (const id of ["r1", "signal-r339"])
  for (const english of [false, true])
    void test(`r339 ${id} failure cause reaches the agent, English=${english}`, async () => {
      const { failedModelEvents } =
        await import("../fixtures/reminder-events.test-fixture.ts");
      await add({
        id,
        text: "исходный текст",
        schedule: { kind: "at", atMs: NOW },
      });
      await fireDue(NOW, 10);
      const { calls, send } = makeSend();
      const runTurn = realTurn(failedModelEvents(), { sessionId: "ceiling" });
      const translator = () =>
        Promise.resolve((en: string, ru: string) => (english ? en : ru));
      assert.equal(
        await runReminderFire(id, deps({ send, runTurn, translator })),
        0,
      );
      assert.deepEqual(calls, []);
      assert.equal(wakes.length, 1);
      assert.equal(
        wakes[0].reason,
        english
          ? "the turn failed: upstream failure"
          : "ход упал: upstream failure",
      );
      assert.match(String(wakes[0].where), /исходный текст/u);
      const [row] = await list();
      assert.equal(row?.delivered, false);
      assert.equal(row?.error, "agent turn failed: upstream failure");
    });

void test("T2914: abandoned retry prompt carries durable per-source progress and effect keys", async () => {
  await add({
    id: "r1",
    text: "проверь два чата и почту",
    schedule: { kind: "at", atMs: NOW },
  });
  await fireDue(NOW, 10);
  await closeAbandoned(NOW + 31 * 60_000);
  await progressStore.saveReminderSourceProgress("r1", {
    source: "mail",
    status: "done",
    cursor: "mail-42",
  });
  await progressStore.saveReminderSourceProgress("r1", {
    source: "telegram:broken",
    status: "failed",
    cursor: "before-message-7",
  });
  await progressStore.recordReminderEffect("r1", {
    key: "write:promise:42",
  });

  const { send } = makeSend();
  const { prompts, runTurn } = turn(
    "completed",
    "<!-- iva:none -->\nПочта проверена, чат остался.",
  );
  const exit = await runReminderFire(
    "r1",
    deps({ send, runTurn, now: () => NOW + 31 * 60_000 }),
    "abandoned",
  );

  assert.equal(exit, 0);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Durable progress saved by earlier turns/u);
  assert.match(prompts[0], /mail-42/u);
  assert.match(prompts[0], /before-message-7/u);
  assert.match(prompts[0], /write:promise:42/u);
  assert.match(prompts[0], /Do not repeat an effect whose key is already recorded/u);
  assert.match(prompts[0], /marked pending or failed has an unchecked gap/u);
});

void test("T2304: retryAbandoned не шлёт системный текст и кусок инструкции, а молча доделывает фоновую проверку", async () => {
  const secretInstruction =
    "INTERNAL_PROMISE_TRAP_INSTRUCTION: загрузи скилл и проверь чаты за последний час";
  await add({
    id: "promise-trap",
    text: secretInstruction,
    schedule: { kind: "at", atMs: NOW },
  });
  await fireDue(NOW, 10);
  await closeAbandoned(NOW + 31 * 60_000);

  const { calls, send } = makeSend();
  const { prompts, runTurn } = turn(
    "completed",
    "<!-- iva:none -->\nНовых обещаний нет.",
  );
  const exit = await runReminderFire(
    "promise-trap",
    deps({ send, runTurn, now: () => NOW + 31 * 60_000 }),
    "abandoned",
  );
  assert.equal(exit, 0);
  assert.equal(prompts.length, 1, "ход агента запущен заново");
  assert.equal(
    calls.length,
    0,
    "фоновая проверка с iva:none ничего не шлёт в чат",
  );
  const [row] = await list();
  assert.equal(row?.delivered, false);
  assert.equal(row?.error, null, "причина REMINDER_ABANDONED снята");
  assert.equal(row?.quietNote, "Новых обещаний нет.");
  assert.equal(reminderPhase(row, NOW + 31 * 60_000), "quiet");
  assert.equal(needsAbandonedRetry(row), false);
  assert.deepEqual(openReminderFailures([row], NOW + 31 * 60_000), []);
});

void test("T2304 (D4491): без сохранённого прогресса вход хода агента (prompt и опции клиента) при повторе совпадает с обычным срабатыванием", async () => {
  await add({
    id: "same-input",
    text: "проверь статусы и ответь, если есть срочное",
    schedule: { kind: "at", atMs: NOW },
  });
  await fireDue(NOW, 10);

  const captured: Array<{
    prompt: string;
    host: string;
    headers: Record<string, string> | undefined;
    bearer: string | undefined;
  }> = [];
  const captureTurn: ReminderFireDependencies["runTurn"] = async (
    prompt,
    client,
  ) => {
    const auth = client.auth as { bearer?: () => string | Promise<string> };
    captured.push({
      prompt,
      host: client.host,
      headers: client.headers,
      bearer: auth?.bearer ? await auth.bearer() : undefined,
    });
    return {
      outcome: outcomeForDouble("completed", "<!-- iva:none -->\nНичего срочного", undefined, undefined),
      status: "completed",
      message: "<!-- iva:none -->\nНичего срочного",
      feedback: () => Promise.resolve(undefined),
    };
  };
  const { send } = makeSend();

  // 1) Обычное срабатывание (не записываем факт, чтобы оставить строку на том же firedAt).
  assert.equal(
    await runReminderFire(
      "same-input",
      deps({
        send,
        runTurn: captureTurn,
        recordDelivery: async () => (await list())[0],
      }),
    ),
    0,
  );
  // 2) Закрываем как брошенное и запускаем повтор.
  await closeAbandoned(NOW + 31 * 60_000);
  assert.equal(
    await runReminderFire(
      "same-input",
      deps({
        send,
        runTurn: captureTurn,
        now: () => NOW + 31 * 60_000,
      }),
      "abandoned",
    ),
    0,
  );

  assert.equal(captured.length, 2);
  assert.deepEqual(
    captured[1],
    captured[0],
    "повтор должен запускать ход агента с тем же prompt и client options",
  );
});

void test("T2304: оборванное личное напоминание (ход и дословный text) доходит с опозданием без системного сообщения", async () => {
  await add({
    id: "personal-task",
    text: "напомни позвонить врачу",
    schedule: { kind: "at", atMs: NOW },
  });
  await add({
    id: "personal-text",
    text: "Выпить витамины",
    content: "text",
    schedule: { kind: "at", atMs: NOW },
  });
  await fireDue(NOW, 10);
  await closeAbandoned(NOW + 31 * 60_000);

  const { calls, send } = makeSend();
  const { runTurn } = turn("completed", "Напоминаю: позвони врачу!");
  assert.equal(
    await runReminderFire(
      "personal-task",
      deps({ send, runTurn, now: () => NOW + 31 * 60_000 }),
      "abandoned",
    ),
    0,
  );
  assert.equal(
    await runReminderFire(
      "personal-text",
      deps({
        send,
        runTurn: () => {
          throw new Error("verbatim reminder must not start a turn");
        },
        now: () => NOW + 31 * 60_000,
      }),
      "abandoned",
    ),
    0,
  );

  assert.deepEqual(
    calls.map((c) => c.text),
    ["Напоминаю: позвони врачу!", "Выпить витамины"],
  );
  for (const call of calls) {
    assert.doesNotMatch(call.text, /могло не дойти|may not have reached you/iu);
  }
  const rows = await list();
  for (const row of rows) {
    assert.equal(row.delivered, true);
    assert.equal(row.error, null);
  }
});

void test("T2304: повторяющаяся строка повторяется при >= половине интервала и пропускается при < половины", async () => {
  const start = Date.UTC(2026, 11, 8, 8, 20);
  // 1) Ежедневная строка (интервал 24ч, половина 12ч): через 31 мин остаётся 23ч 29м -> повторяется.
  await add({
    id: "daily-check",
    text: "INTERNAL_DAILY_CHECK: проверь отчёт",
    schedule: { kind: "cron", expr: "20 8 * * *", tz: "UTC" },
    nextRunAtMs: start,
  });
  // 2) Ежечасная строка (интервал 60м, половина 30м): через 31 мин остаётся 29м < 30м -> пропускается.
  await add({
    id: "hourly-check",
    text: "INTERNAL_HOURLY_CHECK: проверь чаты",
    schedule: { kind: "cron", expr: "20 * * * *", tz: "UTC" },
    nextRunAtMs: start,
  });
  await fireDue(start, 10);
  const afterRestart = start + 31 * 60_000;
  await closeAbandoned(afterRestart);

  const { calls, send } = makeSend();
  const { prompts: dailyPrompts, runTurn: dailyTurn } = turn(
    "completed",
    "<!-- iva:none -->\nВсё чисто",
  );
  assert.equal(
    await runReminderFire(
      "daily-check",
      deps({ send, runTurn: dailyTurn, now: () => afterRestart }),
      "abandoned",
    ),
    0,
  );
  assert.equal(dailyPrompts.length, 1, "ежедневная строка повторилась");

  let hourlyTurns = 0;
  assert.equal(
    await runReminderFire(
      "hourly-check",
      deps({
        send,
        runTurn: () => {
          hourlyTurns += 1;
          return Promise.resolve({
      outcome: outcomeForDouble("completed" as const, "не должно запускаться", undefined, undefined),
            status: "completed" as const,
            message: "не должно запускаться",
            feedback: () => Promise.resolve(undefined),
          });
        },
        now: () => afterRestart,
      }),
      "abandoned",
    ),
    0,
  );
  assert.equal(hourlyTurns, 0, "ежечасная с остатком 29м не повторяется");
  assert.equal(calls.length, 0, "в чат ничего не отправлено");

  const rows = await list();
  const hourly = rows.find((r) => r.id === "hourly-check");
  assert.ok(hourly);
  assert.equal(hourly.status, "pending");
  assert.equal(hourly.error, null);
  assert.equal(needsAbandonedRetry(hourly), false);
  assert.deepEqual(openReminderFailures(rows, afterRestart), []);

  // В 09:20 следующий плановый запуск спокойно забирает пропущенную ежечасную строку.
  const nextSlot = Date.UTC(2026, 11, 8, 9, 20);
  const due = await fireDue(nextSlot, 10);
  assert.deepEqual(
    due.map((r) => r.id),
    ["hourly-check"],
  );
});

void test("T2304: 3 неудачи повтора логируются без сообщений в чат и дают 1 строку в 40-open-failures", async () => {
  const secretInstruction =
    "SECRET_INTERNAL_INSTRUCTIONS: не должно утечь владельцу никогда";
  await add({
    id: "flaky",
    text: secretInstruction,
    schedule: { kind: "at", atMs: NOW },
  });
  await fireDue(NOW, 10);
  const at = NOW + 31 * 60_000;
  await closeAbandoned(at);

  const { calls, send } = makeSend();
  const logs: string[] = [];
  const log = (...args: unknown[]) => logs.push(args.map(String).join(" "));

  // Попытка 1: ход бросил исключение -> запись в журнал, в чат ничего, строка остаётся abandoned.
  assert.equal(
    await runReminderFire(
      "flaky",
      deps({
        send,
        runTurn: () => Promise.reject(new Error("HTTP 503")),
        now: () => at,
        log,
      }),
      "abandoned",
    ),
    1,
  );
  assert.equal(calls.length, 0);
  assert.equal((await list())[0]?.delivered, null);
  assert.equal((await list())[0]?.error, REMINDER_ABANDONED);
  assert.deepEqual(
    openReminderFailures(await list(), at),
    [],
    "до 3 неудач 40-open-failures пуст",
  );
  assert.ok(
    logs.some((line) => /abandoned retry 1\/3 failed: .*HTTP 503/u.test(line)),
  );

  // Попытка 2: ход вернул failed -> запись в журнал, в чат ничего, строка остаётся abandoned.
  assert.equal(
    await runReminderFire(
      "flaky",
      deps({
        send,
        runTurn: turn("failed", "provider timeout").runTurn,
        now: () => at + 60_000,
        log,
      }),
      "abandoned",
    ),
    1,
  );
  assert.equal(calls.length, 0);
  assert.equal((await list())[0]?.delivered, null);
  assert.equal((await list())[0]?.error, REMINDER_ABANDONED);
  assert.deepEqual(
    openReminderFailures(await list(), at + 60_000),
    [],
    "после 2 неудач 40-open-failures ещё пуст",
  );
  assert.ok(
    logs.some((line) =>
      /abandoned retry 2\/3 failed: .*provider timeout/u.test(line),
    ),
  );

  // Попытка 3: снова провал -> в чат ничего, одна строка в 40-open-failures, повторы прекращаются.
  assert.equal(
    await runReminderFire(
      "flaky",
      deps({
        send,
        runTurn: () => Promise.reject(new Error("stream reset")),
        now: () => at + 120_000,
        log,
      }),
      "abandoned",
    ),
    1,
  );
  assert.equal(calls.length, 0, "ни одна попытка не прислала ничего в чат");
  const [failedRow] = await list();
  assert.ok(failedRow);
  assert.equal(failedRow.delivered, false);
  assert.match(String(failedRow.error), /failed after 3 retries/u);
  assert.doesNotMatch(String(failedRow.error), /SECRET_INTERNAL_INSTRUCTIONS/u);
  assert.equal(needsAbandonedRetry(failedRow), false);

  const failures = openReminderFailures([failedRow], at + 120_000);
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.name, "reminder-flaky");
  const md = openFailuresMarkdown(failures);
  assert.equal(
    md.split("\n").filter((line) => line.startsWith("- ")).length,
    1,
    "ровно одна строка в 40-open-failures",
  );
  assert.doesNotMatch(md, /SECRET_INTERNAL_INSTRUCTIONS/u);

  // 4-й вызов не запускает ход и ничего не шлёт.
  let fourthTurns = 0;
  assert.equal(
    await runReminderFire(
      "flaky",
      deps({
        send,
        runTurn: () => {
          fourthTurns += 1;
          return Promise.resolve({
      outcome: outcomeForDouble("completed" as const, "x", undefined, undefined),
            status: "completed" as const,
            message: "x",
            feedback: () => Promise.resolve(undefined),
          });
        },
        now: () => at + 180_000,
        log,
      }),
      "abandoned",
    ),
    0,
  );
  assert.equal(fourthTurns, 0);
  assert.equal(calls.length, 0);
});

void test("T2304: 3 жёстких обрыва процесса повтора закрывают строку в 40-open-failures без 4-го хода", async () => {
  await add({
    id: "sigkilled",
    text: "INTERNAL_TASK_PROMPT",
    schedule: { kind: "at", atMs: NOW },
  });
  await fireDue(NOW, 10);
  const at = NOW + 31 * 60_000;
  await closeAbandoned(at);
  // Имитируем 3 процесса повтора, убитых SIGKILL после claimAbandonedRetry.
  await claimAbandonedRetry("sigkilled", NOW);
  await claimAbandonedRetry("sigkilled", NOW);
  await claimAbandonedRetry("sigkilled", NOW);

  const { calls, send } = makeSend();
  let turns = 0;
  assert.equal(
    await runReminderFire(
      "sigkilled",
      deps({
        send,
        runTurn: () => {
          turns += 1;
          return Promise.resolve({
      outcome: outcomeForDouble("completed" as const, "x", undefined, undefined),
            status: "completed" as const,
            message: "x",
            feedback: () => Promise.resolve(undefined),
          });
        },
        now: () => at + 60_000,
      }),
      "abandoned",
    ),
    1,
  );
  assert.equal(turns, 0, "4-й ход не запускается");
  assert.equal(calls.length, 0, "в чат ничего не ушло");
  const [row] = await list();
  assert.equal(row?.delivered, false);
  assert.match(String(row?.error), /failed after 3 retries/u);
  assert.equal(openReminderFailures(row ? [row] : [], at + 60_000).length, 1);
});

void test("T2307 P2: если Telegram принял повтор, а recordFact вернул false, счётчик не снимается и следующий тик не шлёт текст второй раз", async () => {
  await add({
    id: "personal-lock",
    text: "напомни выпить воду",
    schedule: { kind: "at", atMs: NOW },
  });
  await fireDue(NOW, 10);
  const at = NOW + 31 * 60_000;
  await closeAbandoned(at);

  const { calls, send } = makeSend();
  let turns = 0;
  const runTurn: ReminderFireDependencies["runTurn"] = () => {
    turns += 1;
    return Promise.resolve({
      outcome: outcomeForDouble("completed" as const, "Пора выпить воду!", undefined, undefined),
      status: "completed" as const,
      message: "Пора выпить воду!",
      feedback: () => Promise.resolve(undefined),
    });
  };
  const failRecord: ReminderFireDependencies["recordDelivery"] = () =>
    Promise.reject(new Error("store is locked"));
  const logs: string[] = [];
  const log = (...args: unknown[]) => logs.push(args.map(String).join(" "));

  // Тик 1: Telegram принял текст, но запись факта не легла -> код 1, счётчик не снят.
  assert.equal(
    await runReminderFire(
      "personal-lock",
      deps({ send, runTurn, recordDelivery: failRecord, now: () => at, log }),
      "abandoned",
    ),
    1,
  );
  assert.equal(turns, 1);
  assert.equal(calls.length, 1, "текст отправлен ровно один раз");
  assert.equal(
    existsSync(reminderRetryFile()),
    true,
    "счётчик повторов не снят молча до записи факта",
  );
  assert.equal((await list())[0]?.delivered, null);
  assert.equal((await list())[0]?.error, REMINDER_ABANDONED);

  // Тик 2 (запись всё ещё занята): повторного хода и повторной отправки в Telegram нет.
  assert.equal(
    await runReminderFire(
      "personal-lock",
      deps({
        send,
        runTurn,
        recordDelivery: failRecord,
        now: () => at + 60_000,
        log,
      }),
      "abandoned",
    ),
    1,
  );
  assert.equal(turns, 1, "второй ход модели не запускается");
  assert.equal(
    calls.length,
    1,
    "повторной отправки текста на следующем тике нет",
  );
  assert.equal(existsSync(reminderRetryFile()), true);

  // Тик 3 (таблица освободилась): дописывается delivered=true без повторной отправки, счётчик снят.
  assert.equal(
    await runReminderFire(
      "personal-lock",
      deps({ send, runTurn, now: () => at + 120_000, log }),
      "abandoned",
    ),
    0,
  );
  assert.equal(turns, 1, "ход модели всё ещё ровно один");
  assert.equal(calls.length, 1, "в Telegram ушло ровно одно сообщение");
  assert.equal(
    existsSync(reminderRetryFile()),
    false,
    "счётчик снят после записи факта",
  );
  const [settled] = await list();
  assert.equal(settled?.delivered, true);
  assert.equal(settled?.error, null);
  assert.equal(needsAbandonedRetry(settled), false);
});
