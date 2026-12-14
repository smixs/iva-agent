/* eslint-disable @typescript-eslint/require-await -- Model doubles implement the SDK Promise interface. */
// Граница с eve: проход свёртки перед шагом не теряет вопросы пользователя.
// Хвост держится только пока умещается рядом с головой пересказа; всё, что не
// умещается, уходит в старшую часть — и пересказчик её видит. Приёмка T90
// поймала потерю: крупный multipart-вопрос text+image молча выпадал, а
// возобновление реплеило прежний строковый вопрос (16.11.2026).
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import {
  COMPACTION_CHECKPOINT_MARKER,
  compactMessages,
  estimateTokens,
  getInputTokenCount,
  shouldCompact,
} from "eve/core/compaction";

const CONFIG = {
  threshold: 104_857,
  recentWindowTokens: 20_000,
  summaryMaxOutputTokens: 8_192,
};

const summarizer = (summary: string) =>
  new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: summary }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 },
      },
      warnings: [],
    }),
  });

void test("свёртка кириллицы: обрезка должна укладываться в порог по счётчику модели", async () => {
  const text =
    "Прочитай записи инструмента и проверь, какие задачи остались открыты. ";
  const measured: ModelMessage[] = [
    { role: "user", content: text.repeat(70) },
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "read-1",
          toolName: "read",
          input: {},
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "read-1",
          toolName: "read",
          output: { type: "text", value: text.repeat(85) },
        },
      ],
    },
  ];
  const messages: ModelMessage[] = [
    ...measured,
    { role: "user", content: "Что осталось?" },
  ];
  const config = {
    threshold: 2_500,
    recentWindowTokens: 100,
    summaryMaxOutputTokens: 100,
  };
  // Simulate a provider whose measured Cyrillic prompt is larger than the character estimate.
  const usage = {
    ...config,
    lastKnownPromptMessageCount: measured.length,
    lastKnownInputTokens: Math.ceil(estimateTokens(measured) * 1.6),
  };
  assert.ok(shouldCompact(messages, usage), "исходный вход выше порога");

  const model = summarizer("Проверены открытые задачи.");
  const capped = await compactMessages(messages, model, config);
  assert.ok(
    capped && capped.some((message) => message.role === "tool"),
    "эвристика сохранила tool-result",
  );
  assert.equal(
    shouldCompact(capped, config),
    false,
    "по знакам/4 обрезка влезает",
  );
  assert.equal(
    model.doGenerateCalls.length,
    0,
    "без замера обрезка обходится без пересказа",
  );

  const higherThreshold = { ...usage, threshold: 4_000 };
  assert.ok(
    shouldCompact(messages, higherThreshold),
    "обрезка нужна и при большем пороге",
  );
  assert.deepEqual(
    await compactMessages(messages, model, higherThreshold),
    capped,
  );
  assert.equal(
    model.doGenerateCalls.length,
    0,
    "достаточная обрезка обходится без пересказа",
  );

  const result = await compactMessages(messages, model, usage);
  assert.equal(
    model.doGenerateCalls.length,
    1,
    "обрезки недостаточно при замере модели",
  );
  assert.ok(
    result?.some((message) => message.content === "Проверены открытые задачи."),
  );
  assert.deepEqual(result?.at(-1), messages.at(-1));
});

void test("свёртка крупного multipart-вопроса: запрос виден пересказчику и остаётся в истории", async () => {
  const model = summarizer("Old answer summarized.");
  const messages: ModelMessage[] = [
    { role: "user", content: "OLD_QUESTION" },
    { role: "assistant", content: "older answer ".repeat(40_000) },
    {
      role: "user",
      content: [
        { type: "text", text: "LATEST_MULTIPART_REQUEST: describe this image" },
        {
          type: "image",
          image: `data:image/jpeg;base64,${"A".repeat(600_000)}`,
          mediaType: "image/jpeg",
        },
      ],
    },
  ];

  const result = await compactMessages(messages, model, CONFIG);

  assert.ok(result !== null, "свёртка принята");
  assert.equal(model.doGenerateCalls.length, 1, "один вызов пересказа");
  const summaryPrompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
  const replacement = JSON.stringify(result);
  assert.ok(
    summaryPrompt.includes("LATEST_MULTIPART_REQUEST"),
    "пересказчик видел последний запрос",
  );
  assert.ok(
    summaryPrompt.includes("image/jpeg"),
    "вложение оставило след в транскрипте пересказа",
  );
  assert.ok(
    replacement.includes("LATEST_MULTIPART_REQUEST"),
    "запрос остался в истории отрисованным реплеем",
  );
  assert.ok(!replacement.includes("A".repeat(600_000)), "base64 не вернулся в историю");
  assert.ok(!replacement.includes("OLD_QUESTION"), "прежний вопрос не реплеится вместо нового");
});

void test("сокращение хвоста: вытесненный вопрос попадает в пересказ, последний остаётся дословно", async () => {
  const model = summarizer("Earlier questions summarized.");
  const earliest = `EARLIEST_QUESTION ${"x".repeat(400_000)}`;
  const messages: ModelMessage[] = [
    { role: "user", content: earliest },
    { role: "assistant", content: "answer one" },
    { role: "user", content: `MIDDLE_QUESTION ${"y".repeat(60_000)}` },
    { role: "assistant", content: "answer two" },
    { role: "user", content: "LATEST_QUESTION" },
  ];

  const result = await compactMessages(messages, model, CONFIG);

  assert.ok(result !== null, "свёртка принята");
  assert.equal(model.doGenerateCalls.length, 1, "один вызов пересказа");
  const summaryPrompt = JSON.stringify(model.doGenerateCalls[0]?.prompt);
  const replacement = JSON.stringify(result);
  assert.ok(
    summaryPrompt.includes("EARLIEST_QUESTION"),
    "вытесненный из хвоста вопрос представлен в пересказе",
  );
  assert.ok(replacement.includes("MIDDLE_QUESTION"), "средний вопрос остался дословно");
  assert.ok(replacement.includes("LATEST_QUESTION"), "последний вопрос остался дословно");
  assert.ok(
    !replacement.includes(earliest),
    "тело вытесненного вопроса не удерживается целиком",
  );
});

// R286 D2/D4 (T2383): пересказчик видит всю старую часть беседы и прошлый пересказ целиком.
// Обещание eve: стенограмма сжимается с самых старых сообщений, ни одно не выбрасывается
// (compaction-prompt.ts degradeOversizedTranscript); прошлый пересказ — отдельным блоком
// <previous-checkpoint> без обреза (compaction.ts extractPreviousCheckpoint).
const summaryPromptText = (model: MockLanguageModelV4): string =>
  JSON.stringify(model.doGenerateCalls[0]?.prompt ?? [])
    .replaceAll("\\n", "\n");

const previousCheckpointBlock = (prompt: string): string =>
  /<previous-checkpoint>\n([\s\S]*?)\n<\/previous-checkpoint>/u.exec(prompt)?.[1] ?? "";

void test("D2: каждое сообщение старой части доходит до пересказчика, новейшие тоже", async () => {
  const model = summarizer("Checkpoint.");
  const messages: ModelMessage[] = Array.from({ length: 300 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: `MSG-${String(i + 1).padStart(4, "0")} ${"y".repeat(990)}`,
  }));

  const result = await compactMessages({ messages, model, tailBudgetTokens: 2_000 });

  const prompt = summaryPromptText(model);
  assert.ok(result.compactedMessageCount > 250, "старая часть — почти вся беседа");
  const missing = Array.from(
    { length: result.compactedMessageCount },
    (_, i) => `MSG-${String(i + 1).padStart(4, "0")}`,
  ).filter((id) => !prompt.includes(id));
  assert.deepEqual(missing, [], "пересказчик видел каждое убираемое сообщение");
});

void test("D2: сверх бюджета стенограмма сжимается с самых старых сообщений", async () => {
  const model = summarizer("Checkpoint.");
  const messages: ModelMessage[] = Array.from({ length: 80 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: `OLD-${String(i).padStart(2, "0")} ${"d".repeat(2_400)}DEEP-${String(i).padStart(2, "0")} ${"e".repeat(2_600)}`,
  }));

  const result = await compactMessages({ messages, model, tailBudgetTokens: 2_000 });

  const prompt = summaryPromptText(model);
  const older = result.compactedMessageCount;
  const id = (i: number) => String(i).padStart(2, "0");
  assert.ok(older > 60, "старая часть шире бюджета стенограммы");
  for (let i = 0; i < older; i++) assert.ok(prompt.includes(`OLD-${id(i)}`), `OLD-${id(i)} видно`);
  assert.ok(!prompt.includes(`DEEP-${id(0)}`), "самое старое сообщение сжато первым");
  assert.ok(prompt.includes(`DEEP-${id(older - 1)}`), "новейшее сообщение старой части не сжато");
});

void test("D4: прошлый пересказ свёртки перед шагом идёт блоком <previous-checkpoint> целиком", async () => {
  const model = summarizer("Checkpoint.");
  const prior = `PRIOR-HEAD ${"a".repeat(4_500)} PRIOR-MIDDLE-FACT ${"b".repeat(4_500)} PRIOR-TAIL`;
  const messages: ModelMessage[] = [
    { role: "user", content: COMPACTION_CHECKPOINT_MARKER },
    { role: "assistant", content: prior },
    ...Array.from({ length: 6 }, (_, i): ModelMessage => ({
      role: i % 2 ? "assistant" : "user",
      content: `N${i} ${"x".repeat(3_990)}`,
    })),
  ];

  await compactMessages({ messages, model, tailBudgetTokens: 2_000 });

  assert.equal(previousCheckpointBlock(summaryPromptText(model)), prior);
});

void test("D4: прошлый пересказ фоновой свёртки идёт блоком <previous-checkpoint> целиком", async () => {
  const model = summarizer("Checkpoint.");
  const prior = `BG-HEAD ${"a".repeat(4_500)} BG-MIDDLE-FACT ${"b".repeat(4_500)} BG-TAIL`;
  const messages: ModelMessage[] = [
    {
      role: "user",
      content: [
        "<!-- eve:compaction-checkpoint -->",
        "<compacted_conversation_checkpoint>",
        prior,
        "</compacted_conversation_checkpoint>",
        "Continue the conversation naturally from the compacted checkpoint above.",
      ].join("\n"),
    },
    ...Array.from({ length: 6 }, (_, i): ModelMessage => ({
      role: i % 2 ? "user" : "assistant",
      content: `B${i} ${"x".repeat(3_990)}`,
    })),
  ];

  await compactMessages({ messages, model, tailBudgetTokens: 2_000 });

  assert.equal(previousCheckpointBlock(summaryPromptText(model)), prior);
});

void test("T3128: порог свёртки сравнивается с полным контекстом, system учитывается один раз", () => {
  const messages: ModelMessage[] = [
    { role: "user", content: "x".repeat(28_000) },
    { role: "assistant", content: "ok" },
  ];
  const messageTokens = estimateTokens(messages);
  const systemTokens = 1_000;
  const threshold = messageTokens + systemTokens;
  assert.equal(
    shouldCompact(messages, {
      threshold,
      lastKnownSystemTokens: systemTokens,
    }),
    true,
    "message estimate below threshold still compacts when system crosses it",
  );
  assert.equal(
    shouldCompact(messages, {
      threshold: threshold + 1,
      lastKnownSystemTokens: systemTokens,
    }),
    false,
    "the same system tokens are not subtracted twice from the budget",
  );

  const priorCount = messages.length;
  const priorTotal = messageTokens + systemTokens;
  const grown = [...messages, { role: "user" as const, content: "more" }];
  assert.equal(
    getInputTokenCount(grown, {
      threshold,
      lastKnownInputTokens: priorTotal,
      lastKnownPromptMessageCount: priorCount,
      lastKnownSystemTokens: systemTokens,
    }),
    priorTotal + estimateTokens(grown.slice(priorCount)),
    "a provider-measured full request grows only by the appended messages",
  );
});
