import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TelegramQueueUpdate as TelegramUpdate } from "./lib/telegram-queue.ts";
import type { AgentWakeInput } from "../agent/lib/agent-wake.ts";

const dir = mkdtempSync(join(tmpdir(), "iva-restart-button-"));
process.env.ASSISTANT_DATA_DIR = dir;
process.env.TELEGRAM_BOT_TOKEN = "424242:test-token";
process.env.TELEGRAM_ALLOWED_USER_IDS = "42";
process.env.AGENT_LANGUAGE = "ru";
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const status = await import("../agent/lib/run-status.ts");
const queue = await import("./poller/queue.ts");
const { handleControl } = await import("./poller/control.ts");
const { chatTakeOverPatch } =
  await import("../agent/lib/telegram-turn-start.ts");

let nextChat = 9000;
async function interrupted(
  text = "Вопрос <tg-button> **текст**",
  media = false,
  group = false,
  en = false,
  thread = "",
) {
  const id = ++nextChat * (group ? -1 : 1);
  const key = `${id}:${thread}`;
  status.setChatStatus(key, {
    status: "running",
    sessionId: "interrupted",
    turnId: `t-${id}`,
    turnQuestion: text,
    turnQuestionMedia: media,
  });
  // Оборванный ход будит агента (ADR-0040): владельцу система не пишет, кнопки не шлёт.
  // Кнопка «Повторить» из прошлых версий по-прежнему работает: её данные — в записи чата.
  const wakes: AgentWakeInput[] = [];
  const deps = {
    listStatusesImpl: () => [
      { chatKey: key, status: status.getChatStatus(key) },
    ],
    now: () => Date.now() + 100_000,
    staleMs: 1,
    resetImpl: async () => {},
    wakeImpl: (input: AgentWakeInput) => {
      wakes.push(input);
    },
    logImpl: () => {},
    trImpl: (english: string, russian: string) => (en ? english : russian),
  };
  assert.equal(await queue.reapStaleRuns(deps), 1);
  assert.equal(await queue.reapStaleRuns(deps), 0);
  assert.equal(wakes.length, 1);
  const data = status.getChatStatus(key)?.restartRetryData ?? undefined;
  return { id, key, wake: wakes[0], data, question: text };
}
function tap(
  fx: Awaited<ReturnType<typeof interrupted>>,
  updateId: number,
): TelegramUpdate {
  return {
    update_id: updateId,
    callback_query: {
      id: `cq-${updateId}`,
      from: { id: 42, is_bot: false, first_name: "Owner" },
      data: fx.data!,
      message: {
        message_id: fx.id,
        date: 1,
        chat: { id: fx.id, type: "private" },
        text: `Предыдущий ход оборвался на «${fx.question}». Повторить?`,
      },
    },
  };
}
const io = {
  ackImpl: async () => {},
  editTapImpl: () => Promise.resolve(true),
  scheduleImpl: () => false,
};

void test("double restart wakes the agent once with the question, RU/EN", async () => {
  for (const en of [false, true]) {
    const fx = await interrupted(undefined, false, false, en);
    assert.equal(fx.wake.source, "interrupted");
    assert.equal(fx.wake.key, `interrupted:${fx.key}`);
    assert.match(fx.wake.reason, /interrupted/u);
    assert.ok(fx.wake.step?.includes("Вопрос <tg-button> **текст**"));
    assert.ok(fx.data?.startsWith(en ? "Try again:" : "Повторить:"));
    assert.ok(Buffer.byteLength(fx.data!) <= 64);
  }
});
void test("tap resubmits the full accepted question once, including after Bridge reload", async () => {
  const question = "Составь письмо ".repeat(70);
  const fx = await interrupted(question);
  assert.ok(fx.data);
  const first = tap(fx, 100);
  assert.equal(await handleControl(first, io), false);
  assert.ok(first.message?.text?.includes(question));
  assert.ok(!first.message?.text?.includes(fx.data.split(":")[1]));
  const { handleControl: reloaded } = (await import(
    `./poller/control.ts?restarted=${fx.id}`
  )) as typeof import("./poller/control.ts");
  assert.equal(await reloaded(tap(fx, 101), io), true);
  // A redelivery of the same update can still reach durable inbox deduplication.
  assert.equal(await reloaded(tap(fx, 100), io), false);
});
void test("a tap after /new or a newer accepted turn is stale", async () => {
  for (const reset of [true, false]) {
    const fx = await interrupted();
    if (reset)
      await queue.completeScopedResetState(fx.key, {
        clearQueue: false,
      });
    else status.setChatStatus(fx.key, chatTakeOverPatch({ status: "idle" }));
    assert.equal(await handleControl(tap(fx, reset ? 200 : 201), io), true);
  }
});
void test("an old notification cannot submit the next interrupted question", async () => {
  const fx = await interrupted("старый вопрос");
  status.setChatStatus(fx.key, {
    status: "running",
    sessionId: "next",
    turnQuestion: "новый вопрос",
  });
  await queue.reapStaleRuns({
    now: () => Date.now() + 100_000,
    staleMs: 1,
    resetImpl: async () => {},
    wakeImpl: () => {},
    logImpl: () => {},
  });
  assert.equal(await handleControl(tap(fx, 300), io), true);
});
void test("missing question, attachment and group reach the agent, not the chat", async () => {
  const empty = await interrupted("");
  assert.equal(empty.wake.step, null);
  const media = await interrupted("файл", true);
  assert.match(media.wake.step ?? "", /attachment/u);
  const group = await interrupted("ВОПРОС В ГРУППЕ", false, true);
  assert.match(group.wake.where, /^Group chat /u);
  assert.match(group.wake.step ?? "", /ВОПРОС В ГРУППЕ/u);
});

void test("a failed agent wake is logged once and the interrupted turn stays closed", async () => {
  const fx = await interrupted();
  status.setChatStatus(fx.key, { status: "running", sessionId: "failed-send" });
  let sends = 0;
  const errors: unknown[][] = [];
  const deps = {
    listStatusesImpl: () => [
      { chatKey: fx.key, status: status.getChatStatus(fx.key) },
    ],
    now: () => Date.now() + 100_000,
    staleMs: 1,
    resetImpl: async () => {},
    wakeImpl: () => {
      sends++;
      throw new Error("disk full");
    },
    logImpl: (...parts: unknown[]) => {
      errors.push(parts);
    },
  };
  assert.equal(await queue.reapStaleRuns(deps), 1);
  assert.equal(await queue.reapStaleRuns(deps), 0);
  assert.equal(sends, 1);
  assert.equal(errors.length, 1);
  assert.equal(status.getChatStatus(fx.key)?.status, "idle");
});

void test("an English notification still submits its original question after a language change", async () => {
  const fx = await interrupted("Send my question", false, false, true);
  const update = tap(fx, 401);
  assert.equal(await handleControl(update, io), false);
  assert.ok(update.message?.text?.includes("Send my question"));
});
void test("group and untrusted taps keep the question out of the model", async () => {
  const fx = await interrupted("private question");
  const foreign = tap(fx, 501);
  foreign.callback_query!.from!.id = 999;
  await handleControl(foreign, io);
  assert.equal(foreign.message, undefined);
  assert.equal(status.getChatStatus(fx.key)?.restartRetryUpdate, undefined);
  const group = tap(fx, 502);
  group.callback_query!.message!.chat = { id: -100, type: "supergroup" };
  assert.equal(await handleControl(group, io), true);
  assert.equal(group.message, undefined);
});

void test("a tap keeps its snapshotted question after a literal old-version takeover and return", async () => {
  const fx = await interrupted("original question");
  const prev = status.getChatStatus(fx.key);
  // chatTakeOverPatch from 16bd1b7d, with the old caller carrying ...prev.
  status.setChatStatus(fx.key, {
    status: "running",
    ingressId: null,
    ingressAt: null,
    turnAt: null,
    firstOutputAt: null,
    sessionId: null,
    turnId: null,
    draftId: null,
    latencyLogged: null,
    resetAt: null,
    ...prev,
  });
  const { rememberTurnQuestion } =
    await import("../agent/lib/turn-question.ts");
  rememberTurnQuestion(fx.key, {
    text: "new question after rollback",
    media: true,
  });
  const update = tap(fx, 601);
  assert.equal(await handleControl(update, io), false);
  assert.ok(update.message?.text?.includes("original question"));
  assert.ok(!update.message?.text?.includes("new question after rollback"));
});
