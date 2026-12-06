/* eslint-disable @typescript-eslint/no-floating-promises, @typescript-eslint/require-await -- Node's test runner owns registrations; model doubles implement the SDK Promise interface. */
// Граница с eve: ручная и автоматическая свёртка готовятся между ходами.
// Ход никогда не ждёт вызов пересказа: готовый снимок применяет только
// следующий ход, а неготовый не блокирует ответ.
import assert from "node:assert/strict";
import test from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import { createToolLoopHarness } from "../node_modules/eve/dist/src/harness/tool-loop.js";
import type { HarnessSession } from "../node_modules/eve/dist/src/harness/types.js";
import {
  ContextContainer,
  contextStorage,
} from "../node_modules/eve/dist/src/context/container.js";

const SUMMARY = "Checkpoint: the owner asked about the weather twice.";

const generateResponse = (summary: string) => ({
  content: [{ type: "text" as const, text: summary }],
  finishReason: { unified: "stop" as const, raw: "stop" },
  usage: {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  },
  warnings: [],
});

const streamResponse = () => ({
  stream: new ReadableStream({
    start(c) {
      c.enqueue({ type: "stream-start", warnings: [] });
      c.enqueue({ type: "text-start", id: "t" });
      c.enqueue({ type: "text-delta", id: "t", delta: "answer" });
      c.enqueue({ type: "text-end", id: "t" });
      c.enqueue({
        type: "finish",
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 5, text: 5, reasoning: 0 },
        },
      });
      c.close();
    },
  }),
});

const model = (summary = SUMMARY) =>
  new MockLanguageModelV4({
    doGenerate: async () => generateResponse(summary),
    doStream: async () => streamResponse(),
  });

const flushMicrotasks = async () => {
  for (let index = 0; index < 80; index += 1) await Promise.resolve();
};

// Старшая часть заведомо длиннее пересказа: гейт «короче заменённого» детерминирован.
const OLDER = [
  { role: "user", content: `What is the weather? ${"context ".repeat(600)}` },
  { role: "assistant", content: `Sunny. ${"detail ".repeat(600)}` },
  { role: "user", content: `And the day after? ${"context ".repeat(600)}` },
  { role: "assistant", content: `Wind. ${"detail ".repeat(600)}` },
] as const;
const TAIL = [
  { role: "user", content: "And tomorrow?" },
  { role: "assistant", content: "Rain." },
] as const;
const HISTORY: HarnessSession["history"] = [...OLDER, ...TAIL] as never;

const session = (
  history: HarnessSession["history"] = HISTORY,
  compaction: Record<string, unknown> = {},
  sessionId = `test-${Math.random().toString(36).slice(2)}`,
): HarnessSession =>
  ({
    agent: {
      system: "Reply once.",
      tools: [],
      modelReference: { id: "iva/step-model" },
    },
    compaction: {
      threshold: 100_000,
      recentWindowTokens: 20_000,
      summaryMaxOutputTokens: 4_000,
      ...compaction,
    },
    continuationToken: "test",
    sessionId,
    history: [...history],
  });

const harnessFor = (
  used: ReturnType<typeof model>,
  events: string[],
  compactOnly = false,
) =>
  createToolLoopHarness({
    mode: "conversation",
    tools: new Map(),
    compactOnly,
    resolveModel: () => Promise.resolve(used),
    handleEvent: (event: { type: string }) => {
      events.push(event.type);
      return Promise.resolve();
    },
  } as unknown as Parameters<typeof createToolLoopHarness>[0]);

const run = async <T>(fn: () => Promise<T>) =>
  contextStorage.run(new ContextContainer(), fn);

test("compactOnly ставит пометку без вызова модели: история не усечена и чата нет", async () => {
  const events: string[] = [];
  const used = model();
  const harness = harnessFor(used, events, true);
  const start = session(HISTORY, { threshold: 1_000 });
  const result = await run(() => harness(start, undefined));
  await flushMicrotasks();
  assert.equal(used.doStreamCalls.length, 0, "у /compact нет ответа модели");
  assert.deepEqual(result.session.history, HISTORY);
  assert.equal(result.session.compaction.manualRequested, true);
  assert.equal(used.doGenerateCalls.length, 0, "сама пометка не зовёт модель");
  assert.ok(!events.includes("compaction.requested"), "проход начнёт следующий обычный ход");
  assert.ok(events.includes("session.waiting"));
  assert.ok(!events.includes("compaction.completed"), "применение ждёт следующий ход");
});

test("готовый пересказ применяется в начале следующего хода и снимает пометку", async (t) => {
  t.mock.method(console, "error", () => {});
  const events: string[] = [];
  const used = model();
  const mark = harnessFor(used, events, true);
  const marked = await run(() =>
    mark(session(HISTORY, { threshold: 1_000 }), undefined),
  );
  await flushMicrotasks();
  const harness = harnessFor(used, events);
  const started = await run(() => harness(marked.session, { message: "hi" }));
  assert.equal(used.doStreamCalls.length, 1, "первый ответ не ждёт пересказ");
  await flushMicrotasks();
  const result = await run(() => harness(started.session, { message: "next" }));
  const summaryCalls = used.doGenerateCalls.filter((call) =>
    JSON.stringify(call.prompt).includes("CHECKPOINT"),
  );
  assert.equal(summaryCalls.length, 1, "один вызов пересказа");
  assert.equal(used.doStreamCalls.length, 2, "ответы обоих шагов");
  assert.ok(events.includes("compaction.requested"));
  assert.ok(events.includes("compaction.completed"));
  const history = result.session.history as Array<{ content: unknown }>;
  assert.ok(history.some((message) => message.content === SUMMARY));
  assert.ok(history.some((message) => message.content === "And tomorrow?"));
  assert.ok(history.some((message) => message.content === "Rain."));
  assert.equal(result.session.compaction.manualRequested, undefined);
});

test("две пометки подряд — один фоновый проход", async (t) => {
  t.mock.method(console, "error", () => {});
  const events: string[] = [];
  const used = model();
  const mark = harnessFor(used, events, true);
  const initial = session(HISTORY, { threshold: 1_000 });
  const markedOnce = await run(() => mark(initial, undefined));
  const markedTwice = await run(() => mark(markedOnce.session, undefined));
  await flushMicrotasks();
  const harness = harnessFor(used, events);
  const started = await run(() => harness(markedTwice.session, { message: "hi" }));
  await flushMicrotasks();
  const result = await run(() => harness(started.session, { message: "next" }));
  assert.equal(
    used.doGenerateCalls.filter((call) =>
      JSON.stringify(call.prompt).includes("CHECKPOINT"),
    ).length,
    1,
    "один вызов пересказа на одну пометку",
  );
  assert.equal(result.session.compaction.manualRequested, undefined);
});

test("гонка: новое сообщение во время фонового сжатия не ждёт его и не теряется", async (t) => {
  t.mock.method(console, "error", () => {});
  let releaseSummary!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseSummary = resolve;
  });
  const used = new MockLanguageModelV4({
    doGenerate: async () => {
      await gate;
      return generateResponse(SUMMARY);
    },
    doStream: async () => streamResponse(),
  });
  const events: string[] = [];
  const harness = harnessFor(used, events);
  const first = await run(() =>
    harness(session(HISTORY, { threshold: 1_000 }), { message: "first" }),
  );
  for (let index = 0; index < 80 && used.doGenerateCalls.length === 0; index += 1) {
    await Promise.resolve();
  }
  assert.equal(used.doGenerateCalls.length, 1, "пересказ пошёл в фон после хода");

  const secondPromise = run(() => harness(first.session, { message: "new while compacting" }));
  const finished = await Promise.race([
    secondPromise.then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 150)),
  ]);
  assert.equal(finished, true, "новый ход идёт на старой истории, не дожидаясь свёртки");
  const second = await secondPromise;
  assert.ok(!events.includes("compaction.completed"), "пересказ ещё не применён");

  releaseSummary();
  await flushMicrotasks();
  assert.ok(
    events.includes("compaction.completed"),
    "пересказ завершён даже если пользователь больше не пишет",
  );
  const third = await run(() => harness(second.session, { message: "after" }));
  const history = third.session.history as Array<{ content: unknown }>;
  assert.ok(history.some((message) => message.content === SUMMARY), "пересказ применён");
  assert.ok(
    history.some((message) => message.content === "new while compacting"),
    "сообщение, пришедшее во время фонового сжатия, сохранилось",
  );
  assert.equal(
    used.doGenerateCalls.filter((call) =>
      JSON.stringify(call.prompt).includes("CHECKPOINT"),
    ).length,
    1,
    "гонка не порождает второй параллельный пересказ",
  );
  assert.equal(
    events.filter((event) => event === "compaction.completed").length,
    1,
    "применение готового пересказа не пишет второе завершение",
  );
});

test("завершение пересказа пишется без следующего сообщения пользователя", async (t) => {
  t.mock.method(console, "error", () => {});
  const events: string[] = [];
  const used = model();
  const harness = harnessFor(used, events);
  await run(() =>
    harness(session(HISTORY, { threshold: 1_000 }), { message: "last" }),
  );
  await flushMicrotasks();
  assert.equal(
    events.filter((event) => event === "compaction.requested").length,
    1,
  );
  assert.equal(
    events.filter((event) => event === "compaction.completed").length,
    1,
    "ответ провайдера принят и записан сразу, без следующего хода",
  );
});

test("отклонённый пересказ: история цела, повтор после роста, ручная пометка обходит ворота", async (t) => {
  t.mock.method(console, "error", () => {});
  const events: string[] = [];
  const longSummary = "not shorter. ".repeat(4_000);
  const used = model(longSummary);
  const start = session(HISTORY, { threshold: 1, manualRequested: true });
  const harness = harnessFor(used, events);
  const first = await run(() => harness(start, { message: "hi" }));
  await flushMicrotasks();
  assert.ok(events.includes("compaction.completed"), "ответ пересказа записан сразу");
  // Применение всегда отдельное: готовый снимок видит следующий обычный ход.
  const applied = await run(() => harness(first.session, { message: "next" }));
  await flushMicrotasks();
  const summaryCalls = () =>
    used.doGenerateCalls.filter((call) =>
      JSON.stringify(call.prompt).includes("CHECKPOINT"),
    ).length;
  assert.ok(summaryCalls() >= 1);
  const history = applied.session.history as Array<{ content: unknown }>;
  assert.ok(
    history.some(
      (message) =>
        typeof message.content === "string" &&
        message.content.startsWith("What is the weather?"),
    ),
    "история осталась как была",
  );
  assert.ok(!history.some((message) => message.content === longSummary));
  const failedAt = applied.session.compaction.failedAttemptInputTokens;
  assert.ok(typeof failedAt === "number" && failedAt > 0);
  assert.equal(applied.session.compaction.manualRequested, undefined);

  const beforeGated = summaryCalls();
  const gated = await run(() =>
    harness(
      {
        ...applied.session,
        compaction: {
          ...applied.session.compaction,
          failedAttemptInputTokens: 10_000_000,
        },
      },
      { message: "hi again" },
    ),
  );
  await flushMicrotasks();
  assert.equal(summaryCalls(), beforeGated, "вход не вырос — повтора нет");
  assert.equal(gated.session.compaction.failedAttemptInputTokens, 10_000_000);

  const manualMark = harnessFor(used, events, true);
  const marked = await run(() =>
    manualMark(
      {
        ...gated.session,
        compaction: { ...gated.session.compaction },
      },
      undefined,
    ),
  );
  await flushMicrotasks();
  await run(() => harness(marked.session, { message: "once more" }));
  assert.ok(summaryCalls() > beforeGated, "ручная пометка обходит ворота");
});
