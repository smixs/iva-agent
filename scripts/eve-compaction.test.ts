/* eslint-disable @typescript-eslint/require-await -- Model doubles implement the SDK Promise interface. */
// TLA+ conformance: specs/CompactionTranscript.tla (CheckpointAnnotations, EveryOlderMessageSummarized, PriorCheckpointWhole)
// Граница с eve: проход свёртки перед шагом не теряет вопросы пользователя.
// Хвост держится только пока умещается рядом с головой пересказа; всё, что не
// умещается, уходит в старшую часть — и пересказчик её видит. Приёмка T90
// поймала потерю: крупный multipart-вопрос text+image молча выпадал, а
// возобновление реплеило прежний строковый вопрос (16.11.2026).
import assert from "node:assert/strict";
import test from "node:test";
import type { ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import fc from "fast-check";
import { injectionWarning } from "#lib/telegram-gate-notice.ts";
import {
  buildCheckpointMessages,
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

const helperReceipt = (may: string): ModelMessage => ({
  role: "tool",
  content: [{
    type: "tool-result", toolCallId: "start", toolName: "helper",
    output: {
      type: "text",
      value: `h-abc123. Allowed: ${may}. The helper works in the background. Answer the owner now that you handed the work off; do not answer for the helper. When it finishes you will get a system event.`,
    },
  }],
});

void test("свёртка: injectionWarning и may переживают два пересказа и фоновое восстановление", async () => {
  const warning = injectionWarning();
  const may = "Только черновик. Не отправлять";
  const model = summarizer("Checkpoint.");
  const last = { role: "user", content: "Продолжай" } as const;
  let messages: ModelMessage[] = [
    { role: "user", content: [{ type: "text", text: `${warning}\nDATA_ONLY` }] },
    { role: "assistant", content: [{ type: "tool-call", toolName: "helper", toolCallId: "start", input: { action: "start", task: "draft", may } }] },
    helperReceipt(may),
  ];
  for (let pass = 0; pass < 2; pass++) {
    const result = await compactMessages({
      messages: [...messages, { role: "assistant", content: "old ".repeat(2000) }, last],
      model, tailBudgetTokens: 20,
    });
    assert.ok(result.compactedMessageCount > 0);
    assert.equal(result.summary.split(warning).length, 2, result.summary);
    assert.equal(result.summary.split(may).length, 2, result.summary);
    assert.match(result.summary, /h-abc123/u);
    assert.doesNotMatch(result.summary, /DATA_ONLY/u);
    messages = [...buildCheckpointMessages(result.summary), last];
    assert.deepEqual(result.messages, messages);
  }
});

void test("свёртка: обрезка read_file оставляет предупреждение, но не описание", async () => {
  const warning = injectionWarning();
  const model = summarizer("Checkpoint.");
  const receipt = helperReceipt("Только посмотреть список писем, ответ оставить в черновиках.");
  const result = await compactMessages({
    messages: [receipt, { role: "tool", content: [{
      type: "tool-result", toolName: "read_file", toolCallId: "read",
      output: { type: "json", value: { content: `${warning}\n${"description ".repeat(1000)}` } },
    }] }],
    model, threshold: 500,
  });
  assert.equal(model.doGenerateCalls.length, 0);
  assert.deepEqual(result.messages[0], receipt);
  assert.ok(JSON.stringify(result.messages).includes(warning));
  assert.doesNotMatch(JSON.stringify(result.messages), /description/u);
  const next = await compactMessages({
    messages: [...result.messages, { role: "assistant", content: "old ".repeat(1000) }],
    model, threshold: 500, tailBudgetTokens: 0,
  });
  assert.equal(model.doGenerateCalls.length, 1);
  assert.ok(next.summary.includes(warning));
  assert.match(next.summary, /ответ оставить в черновиках/u);
});

void test("свёртка: в ходе помощника остаётся may, но не текст задания", async () => {
  const may = "nothing, look and draft only";
  const result = await compactMessages({
    messages: [
      { role: "user", content: `Helper h-123abc. Now: 2026-12-15 10:30. Allowed: ${may}. Task: PRIVATE_TASK` },
      { role: "assistant", content: "work ".repeat(1000) },
    ],
    model: summarizer("Checkpoint."), tailBudgetTokens: 0, appendResumptionGuard: false,
  });
  assert.ok(result.summary.includes(may));
  assert.doesNotMatch(result.summary, /PRIVATE_TASK/u);
});

void test("свёртка: после исхода границы не возвращаются даже с прежним пересказом", async () => {
  const old = { role: "assistant", content: "work ".repeat(1000) } as const;
  const first = await compactMessages({
    messages: [helperReceipt("draft only"), old],
    model: summarizer("Checkpoint."), tailBudgetTokens: 0, appendResumptionGuard: false,
  });
  assert.match(first.summary, /draft only/u);
  const done = { role: "user", content: "h-abc123: помощник закончил. Прочитай helper outcome и расскажи владельцу." } as const;
  const next = await compactMessages({
    messages: [...first.messages, old, done],
    model: summarizer(first.summary), tailBudgetTokens: 100,
  });
  assert.equal(next.summary, "Checkpoint.");
  assert.deepEqual(next.messages, [...buildCheckpointMessages("Checkpoint."), done]);
});

void test("свёртка: обрезанный исход помощника снимает границы, но сохраняет предупреждение", async () => {
  const warning = injectionWarning();
  const outcome = JSON.stringify({ type: "helper_outcome", untrusted: true, id: "h-abc123", summary: "old ".repeat(1000) });
  const pruned = await compactMessages({
    messages: [helperReceipt("draft only"), { role: "tool", content: [{
      type: "tool-result", toolCallId: "outcome", toolName: "helper",
      output: { type: "text", value: `${warning}\n${outcome}` },
    }] }], threshold: 500,
  });
  const next = await compactMessages({
    messages: [...pruned.messages, { role: "assistant", content: "work ".repeat(1000) }],
    model: summarizer("Checkpoint."), threshold: 500, tailBudgetTokens: 0,
  });
  assert.ok(next.summary.includes(warning));
  assert.doesNotMatch(next.summary, /draft only|h-abc123/u);
});

void test("свёртка: без пометок пересказ не меняется; неудачный запуск не задаёт may", async () => {
  const result = await compactMessages({
    messages: [
      { role: "user", content: "old ".repeat(1000) },
      { role: "assistant", content: [{ type: "tool-call", toolName: "helper", toolCallId: "start", input: { action: "start", may: "draft" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "start", toolName: "helper", output: { type: "text", value: "No slots" } }] },
    ],
    model: summarizer("No changes."), tailBudgetTokens: 0, appendResumptionGuard: false,
  });
  assert.deepEqual(result.messages, buildCheckpointMessages("No changes."));
});

void test("свёртка: произвольные границы остаются одной пометкой без потери текста", async () => {
  await fc.assert(fc.asyncProperty(fc.string({ maxLength: 450 }), async (text) => {
    const may = `draft: "${text}"\nтолько чтение`;
    const result = await compactMessages({
      messages: [helperReceipt(may), { role: "assistant", content: "work ".repeat(1000) }],
      model: summarizer("Checkpoint."), tailBudgetTokens: 0, appendResumptionGuard: false,
    });
    assert.ok(result.summary.includes(JSON.stringify(may)));
  }), { numRuns: 20 });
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
