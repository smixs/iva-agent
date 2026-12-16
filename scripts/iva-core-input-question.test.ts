/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// TLA+ conformance: specs/InputQuestion.tla, docs/state-machines/question-buttons/QuestionButtons.tla, docs/state-machines/input-question/InputQuestionChart.tla (view of InputQuestion)
// T2572 P1–P3: ask_question виден модели, вопрос паркует ход, кнопка/reply/обычный текст
// закрывают именно его и продолжение получает ответ как tool-result того же вызова.
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { startIvaServer } from "eve/core/server";
import { telegramContinuationToken } from "eve/channels/telegram";

function write(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function writeFixture(root: string): void {
  symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"));
  write(
    root,
    "agent/agent.ts",
    `const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 2, text: 2, reasoning: 0 },
};
let step = 0;
const model = {
  specificationVersion: "v3",
  provider: "test",
  modelId: "test-input-question",
  supportedUrls: {},
  async doGenerate() { throw new Error("not used"); },
  async doStream(options) {
    const call = step++;
    let parts;
    if (call === 0) {
      parts = [
        {
          type: "tool-call",
          toolCallId: "ask-call-1",
          toolName: "ask_question",
          input: JSON.stringify({
            prompt: "Выбери вариант",
            options: [
              { id: "yes", label: "Да" },
              { id: "no", label: "Нет" },
            ],
          }),
        },
        { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
      ];
    } else {
      if (call === 1 && (globalThis as Record<string, unknown>).__blockContinuation === true) {
        (globalThis as Record<string, unknown>).__blockContinuation = false;
        (globalThis as Record<string, unknown>).__continuationStarted = true;
        await new Promise(() => {});
      }
      const last = options.prompt[options.prompt.length - 1];
      const resultPart = Array.isArray(last?.content)
        ? last.content.find((part) => part?.type === "tool-result")
        : undefined;
      const value = resultPart?.output?.value ?? {};
      const answer = value.text ?? value.optionId ?? "missing";
      parts = [
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "continued:" + answer },
        { type: "text-end", id: "t1" },
        { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
      ];
    }
    return {
      stream: new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      }),
    };
  },
};
export default { model, limits: { maxStepsPerTurn: 4 } };
`,
  );
  write(
    root,
    "agent/channels/telegram.ts",
    `import {
  registerTelegramFreeformPrompt,
  renderTelegramInputRequest,
  telegramChannel,
} from "eve/channels/telegram";
const g = globalThis as Record<string, unknown>;
g.__tgCalls = [];
g.__turnAuth = [];
g.__inputRequestedCount = 0;
g.__blockContinuation = false;
g.__continuationStarted = false;
const fetchStub = (async (url: string | URL, init?: RequestInit) => {
  const method = String(url).split("/").pop() ?? "";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
  (g.__tgCalls as unknown[]).push({ method, body });
  const result = method === "sendMessage"
    ? { message_id: 100, chat: { id: 42, type: "private" } }
    : true;
  return new Response(JSON.stringify({ ok: true, result }), {
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;
export default telegramChannel({
  credentials: { webhookSecretToken: "s3cret", botToken: "1:x" },
  api: { fetch: fetchStub },
  events: {
    "turn.started": (_data, _channel, ctx) => {
      g.__turnAuth.push(ctx.session.auth);
    },
    "input.requested": async (data, channel) => {
      g.__inputRequestedCount = Number(g.__inputRequestedCount ?? 0) + 1;
      for (const request of data.requests) {
        const rendered = renderTelegramInputRequest(request, channel.state);
        const posted = await channel.telegram.sendMessage({
          text: rendered.text,
          reply_markup: rendered.replyMarkup,
        });
        if (rendered.freeformRequestId !== undefined || request.allowFreeform) {
          registerTelegramFreeformPrompt(channel.state, {
            messageId: posted.id,
            requestId: request.requestId,
          });
        }
      }
    },
    "input.resolved": async (_data, channel) => {
      await channel.telegram.editMessageReplyMarkup({
        messageId: "100",
        replyMarkup: { inline_keyboard: [] },
      });
    },
  },
});
`,
  );
}

type Server = Awaited<ReturnType<typeof startIvaServer>>;

async function startFixture(root: string): Promise<Server> {
  process.env.ASSISTANT_DATA_DIR = join(root, "data");
  return startIvaServer({ rootDir: root, port: 0, host: "127.0.0.1" });
}

async function postUpdate(port: number, update: object): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${String(port)}/eve/v1/telegram`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": "s3cret",
    },
    body: JSON.stringify(update),
  });
  assert.equal(res.status, 200);
}

const owner = { id: 7, is_bot: false, first_name: "Owner" };
const bot = { id: 1, is_bot: true, first_name: "Iva" };
const questionMessage = (chat: number, id: number) => ({
  message_id: id,
  date: 1,
  chat: { id: chat, type: "private" },
  from: bot,
  text: "Выбери вариант",
});
const textMessage = (id: number, text: string, replyTo?: object) => ({
  update_id: id,
  message: {
    message_id: id,
    date: id,
    chat: { id: 42, type: "private" },
    from: owner,
    text,
    ...(replyTo === undefined ? {} : { reply_to_message: replyTo }),
  },
});
const callbackUpdate = (id: number, chat: number, data: string) => ({
  update_id: id,
  callback_query: {
    id: `cb${String(id)}`,
    from: owner,
    data,
    chat_instance: "x",
    message: questionMessage(chat, 100),
  },
});

function tgCalls(): { method: string; body?: Record<string, unknown> }[] {
  return ((globalThis as Record<string, unknown>).__tgCalls ?? []) as {
    method: string;
    body?: Record<string, unknown>;
  }[];
}

function recordFor(srv: Server, chatId = "42") {
  return srv.sessions.resolveByToken(telegramContinuationToken({ chatId }));
}

async function startQuestion(srv: Server, port: number, from = owner) {
  const question = textMessage(1, "спроси меня");
  question.message.from = from;
  await postUpdate(port, question);
  await waitFor(() => {
    const rec = recordFor(srv);
    return rec?.events.some((ev) => ev.type === "input.requested") === true;
  }, "input.requested");
  const rec = recordFor(srv);
  assert.ok(rec);
  return rec;
}

const guest = { id: 8, is_bot: false, first_name: "Guest" };
for (const [starter, tapper] of [[guest, owner], [owner, guest]] as const) {
  test(`telegramChannel: HITL continuation uses ${tapper.first_name}'s tap, not the session starter or bot`, async () => {
    const root = mkdtempSync(join(tmpdir(), "iva-input-q-auth-"));
    writeFixture(root);
    const prevData = process.env.ASSISTANT_DATA_DIR;
    const srv = await startFixture(root);
    try {
      await startQuestion(srv, srv.port, starter);
      const update = callbackUpdate(2, 42, "eve:0");
      update.callback_query.from = tapper;
      await postUpdate(srv.port, update);
      const turns = (globalThis as Record<string, unknown>).__turnAuth as unknown[];
      await waitFor(() => turns.length === 2, "continuation turn.started");
      const principal = {
        authenticator: "telegram-webhook",
        principalType: "user",
        principalId: String(tapper.id),
        attributes: { chat_id: "42", chat_type: "private" },
      };
      assert.deepEqual(turns[1], { initiator: principal, current: principal });
    } finally {
      await srv.close();
      if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
      else process.env.ASSISTANT_DATA_DIR = prevData;
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("telegramChannel: HITL ignored or repeated tap does not overwrite session auth", async () => {
  const root = mkdtempSync(join(tmpdir(), "iva-input-q-ignored-auth-"));
  writeFixture(root);
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const srv = await startFixture(root);
  try {
    await startQuestion(srv, srv.port, guest);

    const stale = callbackUpdate(2, 42, "eve:99");
    stale.callback_query.from = owner;
    await postUpdate(srv.port, stale);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(recordFor(srv)?.auth?.current?.principalId, String(guest.id));
    assert.equal(
      recordFor(srv)?.events.filter((ev) => ev.type === "turn.started").length,
      1,
    );

    const valid = callbackUpdate(3, 42, "eve:0");
    valid.callback_query.from = owner;
    await postUpdate(srv.port, valid);
    await waitFor(() => {
      const current = recordFor(srv);
      return (
        current?.pendingInputs === undefined &&
        current?.events.some(
          (ev) =>
            ev.type === "message.completed" &&
            ev.data?.message === "continued:yes",
        ) === true
      );
    }, "continuation after owner tap");
    assert.equal(recordFor(srv)?.auth?.current?.principalId, String(owner.id));

    const repeated = callbackUpdate(4, 42, "eve:0");
    repeated.callback_query.from = guest;
    await postUpdate(srv.port, repeated);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const after = recordFor(srv);
    assert.equal(after?.auth?.current?.principalId, String(owner.id));
    assert.equal(after?.auth?.initiator?.principalId, String(owner.id));
    assert.equal(
      after?.events.filter((ev) => ev.type === "turn.started").length,
      2,
    );
  } finally {
    await srv.close();
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    rmSync(root, { recursive: true, force: true });
  }
});

test("telegramChannel: HITL continuation keeps the tapper's auth across a restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "iva-input-q-restart-auth-"));
  writeFixture(root);
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const first = await startFixture(root);
  let restarted: Server | undefined;
  try {
    await startQuestion(first, first.port, guest);
    const g = globalThis as Record<string, unknown>;
    g.__blockContinuation = true;
    const tap = callbackUpdate(2, 42, "eve:0");
    tap.callback_query.from = owner;
    await postUpdate(first.port, tap);
    await waitFor(
      () => g.__continuationStarted === true,
      "continuation model call before simulated crash",
    );
    assert.equal(recordFor(first)?.auth?.current?.principalId, String(owner.id));
    await first.close();

    g.__turnAuth = [];
    restarted = await startFixture(root);
    await waitFor(() => {
      const current = recordFor(restarted!);
      return (
        current?.events.some(
          (ev) =>
            ev.type === "message.completed" &&
            ev.data?.message === "continued:yes",
        ) === true
      );
    }, "continuation resumed after restart");
    const principal = {
      authenticator: "telegram-webhook",
      principalType: "user",
      principalId: String(owner.id),
      attributes: { chat_id: "42", chat_type: "private" },
    };
    const turns = g.__turnAuth as unknown[];
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0], { initiator: principal, current: principal });
  } finally {
    if (restarted) await restarted.close();
    else await first.close();
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Session.respond normalizes bare AuthPrincipal on accepted answer and leaves auth intact when ignored", async () => {
  const root = mkdtempSync(join(tmpdir(), "iva-input-q-session-respond-"));
  writeFixture(root);
  write(
    root,
    "agent/channels/direct.ts",
    `import { defineChannel } from "eve/channels";
const g = globalThis as Record<string, unknown>;
export default defineChannel({
  adapter: { createAdapterContext: ({ state, session }) => ({ state, session }) },
  routes: [
    {
      method: "POST",
      path: "/test/respond",
      async handler(req, args) {
        const body = await req.json();
        const active = await args.resolveSession(body.token);
        if (!active) return Response.json({ status: "no_active_session" });
        const result = await active.respond(body.responses, { auth: body.auth });
        return Response.json(result);
      },
    },
  ],
  events: {
    "turn.started": (_data, _channel, ctx) => {
      (g.__directTurnAuth as unknown[] | undefined)?.push(ctx.session.auth);
    },
  },
});
`,
  );
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const srv = await startFixture(root);
  try {
    const rec = await startQuestion(srv, srv.port, guest);
    const requestId = rec.pendingInputs?.[0]?.requestId;
    assert.ok(requestId);
    const token = telegramContinuationToken({ chatId: "42" });
    const ownerPrincipal = {
      authenticator: "telegram-webhook",
      principalType: "user",
      principalId: String(owner.id),
      attributes: { chat_id: "42", chat_type: "private" },
    };

    const ignoredRes = await fetch(
      `http://127.0.0.1:${String(srv.port)}/test/respond`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token,
          responses: [{ requestId: "stale-id", optionId: "yes" }],
          auth: ownerPrincipal,
        }),
      },
    );
    assert.deepEqual(await ignoredRes.json(), {
      status: "ignored",
      sessionId: rec.id,
    });
    assert.equal(recordFor(srv)?.auth?.current?.principalId, String(guest.id));

    const acceptedRes = await fetch(
      `http://127.0.0.1:${String(srv.port)}/test/respond`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token,
          responses: [{ requestId, optionId: "yes" }],
          auth: ownerPrincipal,
        }),
      },
    );
    assert.deepEqual(await acceptedRes.json(), {
      status: "accepted",
      sessionId: rec.id,
    });
    const turns = (globalThis as Record<string, unknown>).__turnAuth as unknown[];
    await waitFor(() => turns.length === 2, "continuation after Session.respond");
    assert.deepEqual(turns[1], {
      initiator: ownerPrincipal,
      current: ownerPrincipal,
    });
  } finally {
    await srv.close();
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    rmSync(root, { recursive: true, force: true });
  }
});

test("P1/P2: button answer resolves its question once and continuation sees the tool result", async () => {
  const root = mkdtempSync(join(tmpdir(), "iva-input-q-button-"));
  writeFixture(root);
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const srv = await startFixture(root);
  try {
    const rec = await startQuestion(srv, srv.port);
    assert.equal(rec.pendingInputs?.length, 1);
    assert.equal(rec.pendingInputs?.[0]?.callId, "ask-call-1");

    const questionPost = tgCalls().find(
      (call) => call.method === "sendMessage",
    );
    assert.ok(questionPost);
    assert.equal(questionPost.body?.text, "Выбери вариант");
    const markup = questionPost.body?.reply_markup as {
      inline_keyboard?: Array<Array<{ callback_data?: string; text?: string }>>;
    };
    assert.equal(markup.inline_keyboard?.[0]?.[0]?.text, "Да");
    assert.equal(markup.inline_keyboard?.[0]?.[0]?.callback_data, "eve:0");

    assert.equal(
      rec.events.some(
        (ev) =>
          ev.type === "message.completed" &&
          typeof ev.data?.message === "string" &&
          ev.data.message.startsWith("continued:"),
      ),
      false,
      "the turn must not finish with a guess before the owner's answer",
    );
    assert.ok(
      rec.events.some(
        (ev) =>
          ev.type === "turn.completed" &&
          ev.data?.finishReason === "input-required",
      ),
      "the asking turn is marked input-required rather than finally answered",
    );
    assert.ok(
      rec.events.some((ev) => ev.type === "session.waiting"),
      "the session enters the waiting state while the owner chooses",
    );

    await postUpdate(srv.port, callbackUpdate(2, 42, "eve:0"));
    await waitFor(() => {
      const current = recordFor(srv);
      return (
        current?.events.some(
          (ev) =>
            ev.type === "message.completed" &&
            ev.data?.message === "continued:yes",
        ) === true
      );
    }, "continuation after button");

    const after = recordFor(srv);
    assert.ok(after);
    assert.equal(after.pendingInputs, undefined);
    assert.deepEqual(after.channelState.hitlCallbacks, {});
    const toolResult = after.messages.find(
      (message) =>
        message.role === "tool" &&
        Array.isArray(message.content) &&
        message.content.some(
          (part) =>
            typeof part === "object" &&
            part !== null &&
            (part as { type?: unknown; toolCallId?: unknown }).type ===
              "tool-result" &&
            (part as { toolCallId?: unknown }).toolCallId === "ask-call-1",
        ),
    );
    assert.ok(toolResult);
    const toolPart = Array.isArray(toolResult.content)
      ? toolResult.content.find(
          (part) =>
            typeof part === "object" &&
            part !== null &&
            (part as { type?: unknown }).type === "tool-result",
        )
      : undefined;
    const output = (
      toolPart as { output?: { value?: Record<string, unknown> } } | undefined
    )?.output?.value;
    assert.equal(output?.status, "answered");
    assert.equal(output?.optionId, "yes");
    assert.equal(output?.optionLabel, "Да");
    const turnStarts = after.events.filter((ev) => ev.type === "turn.started");
    assert.equal(
      turnStarts.length,
      2,
      "the answer resumes work as a continuation turn",
    );
    const resolvedIndex = after.events.findIndex(
      (ev) => ev.type === "input.resolved",
    );
    const secondTurnIndex = after.events.findIndex(
      (ev, index) =>
        ev.type === "turn.started" && index > 0 && ev.data?.turnId === "turn_1",
    );
    assert.ok(resolvedIndex >= 0);
    assert.ok(
      secondTurnIndex > resolvedIndex,
      "input.resolved precedes the continuation turn",
    );
    assert.ok(
      tgCalls().some((call) => call.method === "answerCallbackQuery"),
      "the button tap is acknowledged",
    );
    assert.ok(
      tgCalls().some((call) => call.method === "editMessageReplyMarkup"),
      "the answered question's buttons are removed",
    );

    await postUpdate(srv.port, callbackUpdate(3, 42, "eve:0"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const afterSecondTap = recordFor(srv);
    assert.equal(
      afterSecondTap?.events.filter((ev) => ev.type === "turn.started").length,
      2,
      "a repeated tap must not continue the work twice",
    );
    assert.equal(
      afterSecondTap?.events.filter((ev) => ev.type === "input.resolved")
        .length,
      1,
    );

    await postUpdate(srv.port, callbackUpdate(4, 43, "eve:0"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(
      srv.sessions.resolveByToken(telegramContinuationToken({ chatId: "43" })),
      null,
      "a tap in a chat without a session must not create an empty session",
    );
  } finally {
    await srv.close();
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    rmSync(root, { recursive: true, force: true });
  }
});


test("P2: a reply to an already answered question falls back to a new turn", async () => {
  const root = mkdtempSync(join(tmpdir(), "iva-input-q-stale-reply-"));
  writeFixture(root);
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const srv = await startFixture(root);
  try {
    await startQuestion(srv, srv.port);
    await postUpdate(srv.port, callbackUpdate(2, 42, "eve:0"));
    await waitFor(() => {
      const current = recordFor(srv);
      return current?.pendingInputs === undefined &&
        current?.events.some(
          (ev) =>
            ev.type === "message.completed" &&
            ev.data?.message === "continued:yes",
        ) === true;
    }, "continuation after first answer");

    await postUpdate(
      srv.port,
      textMessage(3, "это уже новая просьба", questionMessage(42, 100)),
    );
    await waitFor(() => {
      const current = recordFor(srv);
      return (
        current?.events.filter((ev) => ev.type === "turn.started").length === 3
      );
    }, "stale reply starting a new turn");
    const after = recordFor(srv);
    assert.equal(
      after?.events.filter((ev) => ev.type === "input.resolved").length,
      1,
      "the old answer is not resolved a second time",
    );
  } finally {
    await srv.close();
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    rmSync(root, { recursive: true, force: true });
  }
});

test("P1: reply and ordinary text in the same chat are freeform answers, not new work", async (t) => {
  for (const mode of ["reply", "plain"] as const) {
    await t.test(mode, async () => {
      const root = mkdtempSync(join(tmpdir(), `iva-input-q-${mode}-`));
      writeFixture(root);
      const prevData = process.env.ASSISTANT_DATA_DIR;
      const srv = await startFixture(root);
      try {
        await startQuestion(srv, srv.port);
        await postUpdate(
          srv.port,
          mode === "reply"
            ? textMessage(2, "свободный ответ", questionMessage(42, 100))
            : textMessage(2, "свободный ответ"),
        );
        await waitFor(() => {
          const current = recordFor(srv);
          return (
            current?.events.some(
              (ev) =>
                ev.type === "message.completed" &&
                ev.data?.message === "continued:свободный ответ",
            ) === true
          );
        }, `continuation after ${mode} text`);
        const after = recordFor(srv);
        assert.equal(after?.pendingInputs, undefined);
        assert.equal(
          after?.events.filter((ev) => ev.type === "turn.started").length,
          2,
          "the text continues the asking work instead of becoming unrelated new work",
        );
      } finally {
        await srv.close();
        if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
        else process.env.ASSISTANT_DATA_DIR = prevData;
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

test("P3: an answered question restarts an interrupted continuation instead of losing it", async () => {
  const root = mkdtempSync(join(tmpdir(), "iva-input-q-crash-after-answer-"));
  writeFixture(root);
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const first = await startFixture(root);
  await startQuestion(first, first.port);
  (globalThis as Record<string, unknown>).__blockContinuation = true;
  await postUpdate(first.port, callbackUpdate(2, 42, "eve:0"));
  await waitFor(
    () =>
      (globalThis as Record<string, unknown>).__continuationStarted === true,
    "continuation model call before simulated crash",
  );
  const crashedRecord = recordFor(first);
  assert.equal(crashedRecord?.pendingInputs?.length, 1);
  assert.equal(crashedRecord?.pendingInputs?.[0]?.response?.optionId, "yes");
  await first.close();

  const restarted = await startFixture(root);
  try {
    await waitFor(() => {
      const current = recordFor(restarted);
      return (
        current?.events.some(
          (ev) =>
            ev.type === "message.completed" &&
            ev.data?.message === "continued:yes",
        ) === true
      );
    }, "continuation resumed after crash after the answer");
    const after = recordFor(restarted);
    assert.equal(after?.pendingInputs, undefined);
    assert.equal(
      after?.messages.filter(
        (message) =>
          message.role === "tool" &&
          Array.isArray(message.content) &&
          message.content.some(
            (part) =>
              typeof part === "object" &&
              part !== null &&
              (part as { type?: unknown; toolCallId?: unknown }).type ===
                "tool-result" &&
              (part as { toolCallId?: unknown }).toolCallId === "ask-call-1",
          ),
      ).length,
      1,
      "the recovered continuation does not duplicate the stored tool result",
    );
  } finally {
    await restarted.close();
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    rmSync(root, { recursive: true, force: true });
  }
});

test("P3: an unanswered question survives a server restart and answers afterwards", async () => {
  const root = mkdtempSync(join(tmpdir(), "iva-input-q-restart-"));
  writeFixture(root);
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const first = await startFixture(root);
  await startQuestion(first, first.port);
  const firstRecord = recordFor(first);
  const requestId = firstRecord?.pendingInputs?.[0]?.requestId;
  assert.ok(requestId);
  assert.ok(
    firstRecord?.messages.some(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some(
          (part) =>
            typeof part === "object" &&
            part !== null &&
            (part as { type?: unknown; toolCallId?: unknown }).type ===
              "tool-call" &&
            (part as { toolCallId?: unknown }).toolCallId === "ask-call-1",
        ),
    ),
    "the unanswered assistant tool-call is durable before restart",
  );
  await first.close();

  const restarted = await startFixture(root);
  try {
    await waitFor(() => {
      const rec = recordFor(restarted);
      return rec?.pendingInputs?.[0]?.requestId === requestId;
    }, "pending input after restart");
    assert.ok(
      Number(
        (globalThis as Record<string, unknown>).__inputRequestedCount ?? 0,
      ) >= 2,
      "the open question is re-published after restart",
    );

    await postUpdate(
      restarted.port,
      textMessage(2, "свободный ответ", questionMessage(42, 100)),
    );
    await waitFor(() => {
      const current = recordFor(restarted);
      return (
        current?.events.some(
          (ev) =>
            ev.type === "message.completed" &&
            ev.data?.message === "continued:свободный ответ",
        ) === true
      );
    }, "continuation after restart");
    assert.equal(recordFor(restarted)?.pendingInputs, undefined);
  } finally {
    await restarted.close();
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    rmSync(root, { recursive: true, force: true });
  }
});
