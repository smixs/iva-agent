/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const dataDir = mkdtempSync(join(tmpdir(), "iva-telegram-failures-"));
process.env.ASSISTANT_DATA_DIR = dataDir;
process.env.AGENT_LANGUAGE = "en";
process.env.TELEGRAM_ALLOWED_USER_IDS = "9";
process.env.TELEGRAM_BOT_TOKEN = "failure-test-token";
process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN = "failure-test-secret";
process.env.IVA_PORT = "8723";
delete process.env.ASSISTANT_HOST; // адрес самовызова cancel-роута должен быть предсказуем

type ApiBody = Record<string, unknown> & {
  chat_id?: unknown;
  message_id?: unknown;
  text?: unknown;
};
type ApiCall = { method: string | undefined; body: ApiBody | undefined };
type HeldSend = {
  chatId: string;
  release: Promise<void>;
  startedResolve: () => void;
};
type EventOptions = {
  chatId: string;
  sessionId: string;
  chatType?: string;
};
type ChannelEventHandler = (
  data: Record<string, unknown>,
  context: unknown,
) => void | Promise<void>;
type FailureAdapter = {
  state?: Record<string, unknown>;
  createAdapterContext: (base: {
    ctx: unknown;
    session: {
      id: string;
      auth: { current: null; initiator: null };
      continuation: { token: string; rekey: (token: string) => void };
    };
    state: Record<string, unknown>;
  }) => unknown;
  "turn.failed": (
    data: Record<string, unknown>,
    context: unknown,
  ) => void | Promise<void>;
  "session.failed": (
    data: Record<string, unknown>,
    context: unknown,
  ) => void | Promise<void>;
  "session.waiting": (
    data: Record<string, unknown>,
    context: unknown,
  ) => void | Promise<void>;
  "turn.started": ChannelEventHandler;
  "input.resolved": ChannelEventHandler;
  "actions.requested": ChannelEventHandler;
  "action.partial": ChannelEventHandler;
  "action.result": ChannelEventHandler;
  "message.appended": ChannelEventHandler;
  "message.completed": ChannelEventHandler;
};

const apiCalls: ApiCall[] = [];
let heldSend: HeldSend | undefined;
// Ответ cancel-роута для следующего теста: обычно ход действительно отменяется.
const cancelRouteStatus: "accepted" | "no_active_turn" = "accepted";
globalThis.fetch = async (url, init = {}) => {
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- preserve the original mock's exact String coercion.
  const requestUrl = String(url);
  const method = new URL(requestUrl).pathname.split("/").at(-1);
  const body: ApiBody | undefined = init.body
    ? (JSON.parse(
        // eslint-disable-next-line @typescript-eslint/no-base-to-string -- preserve the original mock's exact String coercion.
        String(init.body),
      ) as ApiBody)
    : undefined;
  apiCalls.push({ method, body });
  // Самовызов cancel-роута каналом (кнопка ⏹ Стоп в webhook-режиме) — не Bot API.
  if (requestUrl.endsWith("/eve/v1/telegram/cancel")) {
    const status = cancelRouteStatus;
    return Response.json({ ok: true, status });
  }
  const hold = heldSend;
  if (method === "sendMessage" && hold?.chatId === String(body?.chat_id)) {
    hold.startedResolve();
    await hold.release;
    if (heldSend === hold) heldSend = undefined;
  }
  return Response.json({
    ok: true,
    result: {
      message_id: 1000 + apiCalls.length,
      chat: { id: body?.chat_id ?? 7, type: "private" },
    },
  });
};

const telegramTestModule = "../agent/channels/telegram.ts?failure-events-test";
const [
  { default: channel, rememberAccepted },
  { chatKeyOf, getChatStatus, setChatStatus },
  { ContextContainer, contextStorage },
  { SessionKey },
] = await Promise.all([
  import(telegramTestModule) as Promise<
    typeof import("../agent/channels/telegram.ts")
  >,
  import("#lib/run-status.ts"),
  import("eve/core/context"),
  import("eve/core/context"),
]);

const adapter = (channel as unknown as { adapter: FailureAdapter }).adapter;
const { listAgentWakes } = await import("#lib/agent-wake.ts");

// Журнал хода (ADR-0010): «Стоп» пишет свой исход из ЕДИНОЙ политики остановки, поэтому
// одинаково виден и в webhook-режиме, и через мост.

after(() => rmSync(dataDir, { recursive: true, force: true }));

function eventContext({
  chatId,
  sessionId,
  chatType = "private",
}: EventOptions) {
  const ctx = new ContextContainer();
  ctx.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId,
    turn: { id: "turn_0", sequence: 0 },
  });
  const session = {
    id: sessionId,
    auth: { current: null, initiator: null } as const,
    continuation: {
      token: `telegram:${chatId}::`,
      rekey() {},
    },
  };
  const state = {
    ...adapter.state,
    chatId: String(chatId),
    chatType,
    messageThreadId: null,
  };
  return {
    ctx,
    value: adapter.createAdapterContext({ ctx, session, state }),
  };
}

async function emitTurnFailed(
  data: Record<string, unknown>,
  options: EventOptions,
) {
  const context = eventContext(options);
  await contextStorage.run(context.ctx, () =>
    adapter["turn.failed"](data, context.value),
  );
}

async function emitSessionFailed(
  data: Record<string, unknown>,
  options: EventOptions,
) {
  const context = eventContext(options);
  await adapter["session.failed"](data, context.value);
}

async function emitSessionWaiting(options: EventOptions) {
  const context = eventContext(options);
  await contextStorage.run(context.ctx, () =>
    adapter["session.waiting"]({}, context.value),
  );
}

function callsSince(index: number, method: string) {
  return apiCalls.slice(index).filter((call) => call.method === method);
}

function holdSend(chatId: string) {
  let startedResolve!: () => void;
  let releaseResolve!: () => void;
  const started = new Promise<void>((resolve) => {
    startedResolve = resolve;
  });
  const release = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  heldSend = {
    chatId: String(chatId),
    release,
    startedResolve,
  };
  return { release: releaseResolve, started };
}

// ADR-0040: сбой хода в чате никому ничего не пишет — ни Bot API, ни rich-сообщения. Канал
// кладёт строку пробуждения агента в data/agent-wakes/, разбирает сбой сама Ива.
function wakesOf(chatId: string) {
  return listAgentWakes().filter((row) => row.key === `turn:${chatId}`);
}

function userMessagesSince(index: number) {
  return [
    ...callsSince(index, "sendMessage"),
    ...callsSince(index, "sendRichMessage"),
  ];
}

test("turn.failed on a provider limit wakes the agent after the reset, promises once in the chat, even when finishStatus CAS misses", async () => {
  const chatId = "701";
  const sessionId = "failed-session-cas-miss";
  const key = chatKeyOf(chatId);
  setChatStatus(key, {
    status: "running",
    sessionId: "newer-session",
    turnId: "turn_newer",
  });
  const before = apiCalls.length;
  const turnData = {
    code: "MODEL_CALL_FAILED",
    details: {
      errorId: "err-limit-701",
      statusCode: 429,
      upstreamMessage: "5-hour usage limit reached. Resets in 3hr 59min.",
    },
    message: "Request rejected",
    sequence: 0,
    turnId: "turn_0",
  };
  const startedAt = Date.now();

  await emitTurnFailed(turnData, { chatId, sessionId });

  // Лимит модели: одно обещание без текста ошибки (ADR-0040, W1900), причина — агенту.
  const promise = [
    {
      method: "sendMessage",
      body: {
        chat_id: chatId,
        text: "I'll be back when the model limit resets.",
      },
    },
  ];
  assert.deepEqual(
    userMessagesSince(before).map(({ method, body }) => ({ method, body })),
    promise,
  );
  assert.equal(getChatStatus(key)!.sessionId, "newer-session");
  const wakes = wakesOf(chatId);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].source, "turn");
  assert.match(wakes[0].where, /session failed-session-cas-miss, turn turn_0/u);
  assert.match(wakes[0].reason, /usage limit reached/u);
  assert.equal(wakes[0].reason.includes("err-limit-701"), false);
  // Будить после сброса лимита (3 ч 59 мин + минута запаса), а не сразу.
  const wait = wakes[0].nextAttemptAt - startedAt;
  assert.ok(wait >= (3 * 60 + 59 + 1) * 60_000 - 1_000, `wait ${wait}`);
  assert.ok(wait <= (3 * 60 + 59 + 1) * 60_000 + 60_000, `wait ${wait}`);

  await emitSessionFailed(
    {
      code: turnData.code,
      details: turnData.details,
      message: turnData.message,
      sessionId,
    },
    { chatId, sessionId },
  );

  assert.deepEqual(
    userMessagesSince(before).map(({ method, body }) => ({ method, body })),
    promise,
  );
  assert.equal(wakesOf(chatId).length, 1);
});

test("session.failed clears its run-status, wakes the agent once and deduplicates repeated delivery", async () => {
  const chatId = "702";
  const sessionId = "terminal-session-cleanup";
  const key = chatKeyOf(chatId);
  setChatStatus(key, {
    status: "running",
    sessionId,
    turnId: "turn_0",
    draftId: 55,
  });
  const before = apiCalls.length;
  const data = {
    code: "MODEL_CALL_FAILED",
    details: { errorId: "err-billing-702", statusCode: 402 },
    message: "Request rejected",
    sessionId,
  };
  const startedAt = Date.now();

  await emitSessionFailed(data, { chatId, sessionId });

  const status = getChatStatus(key);
  assert.equal(status!.status, "idle");
  assert.equal(status!.sessionId, undefined);
  assert.equal(status!.turnId, undefined);
  assert.equal(callsSince(before, "deleteMessage").length, 0);
  assert.deepEqual(userMessagesSince(before), []);
  const wakes = wakesOf(chatId);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].reason, /Request rejected/u);
  assert.match(wakes[0].reason, /402/u);
  // Не лимит — будить сразу.
  assert.ok(wakes[0].nextAttemptAt - startedAt < 60_000);

  await emitSessionFailed(data, { chatId, sessionId });
  assert.deepEqual(userMessagesSince(before), []);
  assert.equal(wakesOf(chatId).length, 1);
});

// session.waiting — страховка при потерянном terminal-событии (краш хода): парковка
// сессии обязана не только снять busy-флаг, но и удалить осиротевший «Работаю…/Стоп»,
// иначе индикатор висит в чате до ручной уборки.
test("session.waiting after a lost terminal event deletes the orphan working indicator", async () => {
  const chatId = "704";
  const sessionId = "parked-session-lost-terminal";
  const key = chatKeyOf(chatId);
  setChatStatus(key, {
    status: "running",
    sessionId,
    turnId: "turn_0",
    draftId: 66,
    ingressId: "ingress-704",
  });
  const before = apiCalls.length;

  await emitSessionWaiting({ chatId, sessionId });

  const status = getChatStatus(key);
  assert.equal(status!.status, "idle");
  assert.equal(status!.sessionId, undefined);
  assert.equal(status!.turnId, undefined);
  assert.equal(status!.draftId, undefined);
  assert.equal(status!.ingressId, undefined);
  const deletes = callsSince(before, "deleteMessage");
  assert.equal(deletes.length, 0);
});

test("session.waiting after normal cleanup or for a stale session is a no-op", async () => {
  const chatId = "705";
  const key = chatKeyOf(chatId);
  // Обычный финал: turn.completed уже прибрал статус — парковка ничего не трогает.
  setChatStatus(key, {
    status: "idle",
    sessionId: null,
    draftId: null,
  });
  const before = apiCalls.length;
  await emitSessionWaiting({ chatId, sessionId: "already-cleaned" });
  assert.equal(callsSince(before, "deleteMessage").length, 0);
  assert.equal(getChatStatus(key)!.status, "idle");

  // Запоздавший session.waiting старой сессии не должен убить бегущий новый ход.
  setChatStatus(key, {
    status: "running",
    sessionId: "newer-session",
    turnId: "turn_1",
    draftId: 90,
  });
  await emitSessionWaiting({ chatId, sessionId: "stale-session" });
  const status = getChatStatus(key);
  assert.equal(status!.status, "running");
  assert.equal(status!.sessionId, "newer-session");
  assert.equal(status!.draftId, 90);
  assert.equal(callsSince(before, "deleteMessage").length, 0);
});

test("turn.failed claims the failure before an overlapping session.failed: one wake, nothing to the chat", async () => {
  const chatId = "703";
  const sessionId = "terminal-session-overlap";
  const key = chatKeyOf(chatId);
  setChatStatus(key, {
    status: "running",
    sessionId,
    turnId: "turn_0",
  });
  const before = apiCalls.length;
  const details = { errorId: "err-upstream-703" };
  await Promise.all([
    emitTurnFailed(
      {
        code: "MODEL_CALL_FAILED",
        details,
        message: "Upstream request failed",
        sequence: 0,
        turnId: "turn_0",
      },
      { chatId, sessionId },
    ),
    emitSessionFailed(
      {
        code: "MODEL_CALL_FAILED",
        details,
        message: "Upstream request failed",
        sessionId,
      },
      { chatId, sessionId },
    ),
  ]);

  assert.deepEqual(userMessagesSince(before), []);
  assert.equal(wakesOf(chatId).length, 1);
});

test("two failed turns of one session within a minute both wake the agent", async () => {
  const chatId = "7071";
  const sessionId = "two-turns-session";
  setChatStatus(chatKeyOf(chatId), {
    status: "running",
    sessionId,
    turnId: "turn_0",
  });
  const before = apiCalls.length;

  await emitTurnFailed(
    {
      code: "MODEL_CALL_FAILED",
      details: { errorId: "err-1" },
      message: "Upstream request failed",
      sequence: 0,
      turnId: "turn_0",
    },
    { chatId, sessionId },
  );
  await emitTurnFailed(
    {
      code: "MODEL_CALL_FAILED",
      details: { errorId: "err-2" },
      message: "Upstream request failed",
      sequence: 1,
      turnId: "turn_1",
    },
    { chatId, sessionId },
  );

  assert.deepEqual(userMessagesSince(before), []);
  assert.deepEqual(
    wakesOf(chatId).map((row) => /turn (turn_\d)/u.exec(row.where)?.[1]),
    ["turn_0", "turn_1"],
  );
});

// Строка пробуждения собирается из runtime-контента (текст провайдера, errorId) и ложится на
// диск и в Trace: секреты режутся до записи. Планты — под generic_key и под формат
// телеграм-токена; проверяем то, что реально легло в строку.
const PLANTED_KEY = `api_key=${"z".repeat(24)}`;
const PLANTED_BOT_TOKEN = `1234567890:${"A".repeat(35)}`;

function mutedConsole() {
  const original = console.error;
  console.error = () => {};
  return () => {
    console.error = original;
  };
}

test("turn.failed redacts a provider key before the wake row is written", async () => {
  const chatId = "706";
  const restore = mutedConsole();
  const before = apiCalls.length;
  try {
    await emitTurnFailed(
      {
        code: "MODEL_CALL_FAILED",
        details: { errorId: "err-key-706" },
        message: `Incorrect API key provided: ${PLANTED_KEY}`,
        sequence: 0,
        turnId: "turn_0",
      },
      { chatId, sessionId: "failed-session-key" },
    );
  } finally {
    restore();
  }

  assert.deepEqual(userMessagesSince(before), []);
  const [row] = wakesOf(chatId);
  assert.ok(row);
  assert.match(row.reason, /Incorrect API key provided/u);
  assert.equal(JSON.stringify(row).includes("zzzz"), false);
  assert.equal(JSON.stringify(row).includes("err-key-706"), false);
});

// errorId в строку пробуждения не идёт вовсе: ключ в нём не доезжает ни до диска, ни до чата.
test("turn.failed keeps a secret carried by errorId out of the wake row", async () => {
  const chatId = "7072";
  const restore = mutedConsole();
  const before = apiCalls.length;
  try {
    await emitTurnFailed(
      {
        code: "MODEL_CALL_FAILED",
        details: { errorId: PLANTED_KEY },
        message: "Provider returned a strange response",
        sequence: 0,
        turnId: "turn_0",
      },
      { chatId, sessionId: "failed-session-error-id" },
    );
  } finally {
    restore();
  }

  assert.deepEqual(userMessagesSince(before), []);
  const [row] = wakesOf(chatId);
  assert.ok(row);
  assert.equal(JSON.stringify(row).includes("zzzz"), false);
});

// Худший вход разом: пусто в message, многострочный стек и оба секрета в одной ошибке.
test("session.failed survives an empty error and redacts a multi-line one", async () => {
  const restore = mutedConsole();
  const emptyBefore = apiCalls.length;
  try {
    await emitSessionFailed(
      { code: "MODEL_CALL_FAILED", message: "", sessionId: "failed-empty" },
      { chatId: "708", sessionId: "failed-empty" },
    );
    assert.deepEqual(userMessagesSince(emptyBefore), []);
    const [empty] = wakesOf("708");
    assert.ok(empty);
    assert.equal(empty.reason, "the turn failed without a message");

    const before = apiCalls.length;
    await emitSessionFailed(
      {
        code: "MODEL_CALL_FAILED",
        details: { errorId: "err-hostile-709" },
        message: `bot ${PLANTED_BOT_TOKEN} rejected the call: ${PLANTED_KEY}\nat stack ${PLANTED_KEY}`,
        sessionId: "failed-hostile",
      },
      { chatId: "709", sessionId: "failed-hostile" },
    );
    assert.deepEqual(userMessagesSince(before), []);
    const [row] = wakesOf("709");
    assert.ok(row);
    const text = JSON.stringify(row);
    assert.match(row.reason, /rejected the call/u);
    assert.equal(text.includes("zzzz"), false);
    assert.equal(text.includes("AAAA"), false);
    assert.equal(text.includes("err-hostile-709"), false);
  } finally {
    restore();
  }
});

// Обрыв посреди ответа (c1, 07.10.2026): eve закрыла ход, не повторяя его. Раньше владелец
// получал вопрос и кнопку «Повторить»; теперь (ADR-0040) в чат не уходит ничего, а агент
// получает обрыв и вопрос, на который отвечал, и сам решает, ответить ли заново.
async function midAnswerWake(
  chatId: string,
  question: { text: string; media: boolean } | null,
  chatType = "private",
) {
  if (question !== null) {
    const { rememberTurnQuestion } = await import("#lib/turn-question.ts");
    rememberTurnQuestion(chatKeyOf(chatId), question);
  }
  const before = apiCalls.length;
  await emitTurnFailed(
    {
      code: "MODEL_CALL_FAILED",
      details: { errorId: `err-${chatId}`, attempts: 1, answerStarted: true },
      message: "terminated",
      sequence: 0,
      turnId: "turn_0",
    },
    { chatId, sessionId: `mid-answer-${chatId}`, chatType },
  );
  assert.deepEqual(userMessagesSince(before), []);
  const rows = wakesOf(chatId);
  assert.equal(rows.length, 1);
  return rows[0];
}

test("a stream broken mid-answer posts no Try again button and wakes the agent", async () => {
  const row = await midAnswerWake("720", null);
  assert.equal(row.reason, "terminated");
  assert.equal(row.step, null);
  assert.equal(JSON.stringify(row).includes("err-720"), false);
});

test("a mid-answer break hands the agent the last accepted message of the chat", async () => {
  const row = await midAnswerWake("721", {
    text: "Сколько <b>стоит</b>   *ремонт*?",
    media: false,
  });
  assert.equal(
    row.step,
    "answering the message: «Сколько <b>стоит</b> *ремонт*?»",
  );
});

test("in a group the wake names «a message in that group» and never copies it", async () => {
  const row = await midAnswerWake(
    "-1001722",
    { text: "личное про зарплату", media: false },
    "supergroup",
  );
  assert.match(row.where, /^Group chat -1001722/u);
  assert.equal(row.step, "answering a message in that group");
  assert.doesNotMatch(JSON.stringify(row), /зарплат/u);
});

test("a message with an attachment is named as such in the wake", async () => {
  const row = await midAnswerWake("723", { text: "", media: true });
  assert.equal(row.step, "answering a message with an attachment");
});

// Провод канала, а не только модуль вопроса: принятое голосовое или фото без подписи
// стирает прежний вопрос и метит вложение — агент не получает чужой старый вопрос.
test("a voice or a photo without a caption, then a mid-answer break: the wake names the attachment, not the old question", async () => {
  const { rememberTurnQuestion } = await import("#lib/turn-question.ts");
  for (const [chatId, raw] of [
    ["724", { voice: { file_id: "voice-1", duration: 3 } }],
    ["725", { photo: [{ file_id: "photo-1", width: 1, height: 1 }] }],
  ] as const) {
    rememberTurnQuestion(chatKeyOf(chatId), {
      text: "прежний вопрос",
      media: false,
    });
    await rememberAccepted(
      chatKeyOf(chatId),
      {
        attachments: [],
        caption: "",
        chat: { id: chatId, type: "private" },
        messageId: "1",
        raw,
        text: "",
      },
      Promise.resolve({ auth: null }),
    );
    const before = apiCalls.length;
    await emitTurnFailed(
      {
        code: "MODEL_CALL_FAILED",
        details: { errorId: `err-${chatId}`, attempts: 3, answerStarted: true },
        message: "terminated",
        sequence: 0,
        turnId: "turn_0",
      },
      { chatId, sessionId: `media-${chatId}` },
    );
    assert.deepEqual(userMessagesSince(before), []);
    const [row] = wakesOf(chatId);
    assert.ok(row);
    assert.equal(row.step, "answering a message with an attachment");
    assert.doesNotMatch(JSON.stringify(row), /прежний вопрос/u);
  }
});

// --- Проводка пульса живого хода ---
//
// Пульс держится на ЧЕТЫРЁХ обработчиках событий канала (agent/channels/telegram.ts).
// Сама функция markTelegramTurnAlive проверена в agent/lib/telegram-turn-start.test.ts,
// но её вызов из обработчика — отдельный провод: убрать его, и жнец снова начнёт снимать
// живой молчаливый ход, а все юнит-тесты останутся зелёными. Здесь дёргается настоящий
// адаптер канала, а результат читается из настоящего run-status.
const HEARTBEAT_EVENTS = [
  ["actions.requested", { actions: [], sequence: 0, turnId: "turn_0" }],
  [
    "action.partial",
    { result: {}, sequence: 1, stepIndex: 0, turnId: "turn_0" },
  ],
  [
    "action.result",
    { result: {}, sequence: 2, stepIndex: 0, turnId: "turn_0" },
  ],
  ["message.appended", { message: {}, sequence: 3 }],
] as const;

async function emitChannelEvent(
  name: (typeof HEARTBEAT_EVENTS)[number][0],
  data: Record<string, unknown>,
  options: EventOptions,
) {
  const context = eventContext(options);
  await contextStorage.run(context.ctx, () =>
    adapter[name](data, context.value),
  );
}

test("every live-turn event refreshes run-status, and actions.requested keeps Eve's typing default", async () => {
  let chatIdSeed = 710;
  for (const [name, data] of HEARTBEAT_EVENTS) {
    // Свой чат на событие: пульс дросселирован одной записью в минуту на чат.
    const chatId = String(chatIdSeed++);
    const sessionId = `alive-${name}`;
    const key = chatKeyOf(chatId);
    // firstOutputAt проставлен заранее: иначе отметка первого вывода в message.appended
    // сама сделала бы запись и замаскировала отсутствие пульса.
    setChatStatus(key, {
      status: "running",
      sessionId,
      turnId: "turn_0",
      firstOutputAt: 1,
    });
    const { telegramDraftTurn } = await import("#lib/telegram-draft.ts");
    telegramDraftTurn(
      { chatId, request: () => Promise.resolve({ ok: true, body: {} }) },
      sessionId,
      "turn_0",
      false,
    );
    const before = getChatStatus(key)!;
    const apiBefore = apiCalls.length;
    await new Promise((resolve) => setTimeout(resolve, 5)); // Date.now() ходит по миллисекундам

    await emitChannelEvent(name, { ...data }, { chatId, sessionId });

    const after = getChatStatus(key)!;
    assert.equal(
      after.generation,
      (before.generation as number) + 1,
      `${name}: пульс не дошёл до run-status`,
    );
    assert.ok(
      (after.updatedAt as number) > (before.updatedAt as number),
      `${name}: updatedAt не двинулся, жнец снимет живой ход`,
    );
    assert.equal(after.status, "running", `${name}: пульс сменил статус`);
    assert.equal(after.sessionId, sessionId, `${name}: пульс сменил сессию`);

    // Дефолт eve на actions.requested — обновить «печатает…». Переопределяя событие,
    // канал обязан сохранить это сам.
    assert.equal(
      callsSince(apiBefore, "sendChatAction").length,
      0,
      `${name}: индикатор набора`,
    );
  }
});

test("a heartbeat from a finished or foreign turn is refused by the same wiring", async () => {
  const chatId = "719";
  const key = chatKeyOf(chatId);
  setChatStatus(key, {
    status: "running",
    sessionId: "live-session",
    turnId: "turn_0",
    firstOutputAt: 1,
  });
  const before = getChatStatus(key)!;

  // Опоздавшее событие уже сброшенного хода: CAS по sessionId не совпал.
  await emitChannelEvent(
    "action.result",
    { result: {}, sequence: 9, stepIndex: 0, turnId: "turn_old" },
    { chatId, sessionId: "old-session" },
  );

  const after = getChatStatus(key)!;
  assert.equal(after.generation, before.generation);
  assert.equal(after.updatedAt, before.updatedAt);
  assert.equal(after.sessionId, "live-session");
});

// Знак очереди под сообщением, которое ждёт своего хода (agent/lib/telegram-turn-start.ts).
const queuedSign = (sessionId: string, messageId: number) => ({
  queuedIngressId: `ingress-${messageId}`,
  queuedIngressAt: 1_000,
  queuedSessionId: sessionId,
});
const signCleared = {
  queuedIngressId: null,
  queuedIngressAt: null,
  queuedSessionId: null,
};

test("session.failed deletes only the queued sign of its own session", async () => {
  const chatId = "760";
  const key = chatKeyOf(chatId);
  const data = { code: "X", message: "dead", sessionId: "s-dead" };

  // Знак сообщения, вставшего за ходом чужой (живой) сессии, упавшая сессия не трогает.
  setChatStatus(key, { status: "idle", ...queuedSign("s-live", 961) });
  let before = apiCalls.length;
  await emitSessionFailed(data, { chatId, sessionId: "s-dead" });
  assert.equal(getChatStatus(key)?.queuedIngressId, "ingress-961");
  assert.equal(
    callsSince(before, "deleteMessage").some(
      (call) => call.body?.message_id === 961,
    ),
    false,
  );

  // Свой знак уходит: буфер входа умершей сессии хода уже не начнёт.
  setChatStatus(key, { ...signCleared, ...queuedSign("s-dead", 962) });
  before = apiCalls.length;
  await emitSessionFailed(
    { ...data, message: "dead again" },
    { chatId, sessionId: "s-dead" },
  );
  assert.equal(getChatStatus(key)?.queuedIngressId, undefined);
  assert.deepEqual(
    callsSince(before, "deleteMessage").map((call) => call.body?.message_id),
    [],
  );
});

test("a turn resumed by an answer to a question takes the sign without the queued message's ingressAt", async () => {
  const chatId = "761";
  const sessionId = "s-hitl";
  const key = chatKeyOf(chatId);
  setChatStatus(key, { status: "idle", ...queuedSign(sessionId, 963) });
  const context = eventContext({ chatId, sessionId });

  // eve шлёт input.resolved до turn.started хода, который продолжит ответ на вопрос.
  await contextStorage.run(context.ctx, async () => {
    await adapter["input.resolved"](
      {
        resolutions: [
          { kind: "question", outcome: "answered", requestId: "req-1" },
        ],
      },
      context.value,
    );
    await adapter["turn.started"]({ turnId: "turn_hitl" }, context.value);
  });

  const status = getChatStatus(key);
  assert.equal(typeof status?.draftId, "number");
  assert.equal(status?.ingressAt, undefined);
  assert.equal(status?.statusAt, undefined);
  assert.equal(status?.queuedIngressId, undefined);
});

test("REPAIR1: real Telegram failure returns while its same-chat auth reply is in flight", async (t) => {
  const { dispatchModelAuth } = await import("#lib/model-auth-dispatch.ts");
  const beforeProvider = process.env.MODEL_PROVIDER;
  process.env.MODEL_PROVIDER = "claude";
  t.after(() => {
    if (beforeProvider === undefined) delete process.env.MODEL_PROVIDER;
    else process.env.MODEL_PROVIDER = beforeProvider;
  });
  const chatId = "9";
  const before = apiCalls.length;
  const hold = holdSend(chatId);
  const turn = emitTurnFailed(
    { message: "OAuth session expired", turnId: "repair-auth" },
    { chatId, sessionId: "repair-auth" },
  );
  try {
    const result = await Promise.race([
      turn.then(() => "returned"),
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 100)),
    ]);
    assert.equal(result, "returned");
    await hold.started;
    const replies = callsSince(before, "sendMessage");
    assert.equal(replies.length, 1);
    assert.equal(String(replies[0].body?.chat_id), chatId);
    assert.match(
      String(replies[0].body?.text),
      /sign in to Claude again|Нужно снова войти в Claude/u,
    );
  } finally {
    hold.release();
    await turn;
    await dispatchModelAuth();
  }
});
