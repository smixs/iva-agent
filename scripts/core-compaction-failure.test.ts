/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// Обещание eve (harness/tool-loop.ts:3620-3626 на 951deb0c): неудачный пересказ
// отклоняется, история остаётся и автоматическая свёртка ждёт роста истории;
// «Стоп» во время свёртки не заменяет историю выжимкой.
// Модель: specs/CompactionFailure.tla (инварианты SummarizerFailureKeepsHistory,
// CancelDuringCompactionKeepsHistory, NoRetryWithoutGrowth; R286-B5 / D6).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { LanguageModel, ModelMessage } from "ai";
import { COMPACTION_CHECKPOINT_MARKER, compactMessages } from "eve/core/compaction";
import { ToolBroker } from "eve/core/tool-broker";
import { runToolLoop, type SessionCompactionState } from "eve/core/tool-loop";

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

function makeModel(
  onGenerate: (opts: { abortSignal?: AbortSignal }) => Promise<string>,
  replyText = "ok",
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "compaction-failure-test",
    supportedUrls: {},
    async doGenerate(opts: { abortSignal?: AbortSignal }) {
      const text = await onGenerate(opts);
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage,
        warnings: [],
      };
    },
    doStream() {
      const stream = new ReadableStream({
        start(c) {
          c.enqueue({ type: "text-start", id: "t1" });
          c.enqueue({ type: "text-delta", id: "t1", delta: replyText });
          c.enqueue({ type: "text-end", id: "t1" });
          c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
          c.close();
        },
      });
      return Promise.resolve({ stream });
    },
  } as unknown as LanguageModel;
}

function longHistory(): ModelMessage[] {
  const prior = `PRIOR-HEAD ${"a".repeat(600)} PRIOR-MIDDLE-FACT ${"b".repeat(600)} PRIOR-TAIL`;
  const msgs: ModelMessage[] = [
    { role: "user", content: COMPACTION_CHECKPOINT_MARKER },
    { role: "assistant", content: prior },
  ];
  for (let i = 1; i <= 40; i++) {
    const id = `MSG-${String(i).padStart(3, "0")}`;
    msgs.push({
      role: i % 2 ? "user" : "assistant",
      content: `${id} ${"y".repeat(960)} FACT-${id}`,
    });
  }
  msgs.push({ role: "user", content: "NEW-QUESTION" });
  return msgs;
}

const allText = (messages: readonly ModelMessage[]): string =>
  messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("D6a: сбой пересказчика (529/таймаут/пустой ответ) перед шагом оставляет историю и ждёт роста", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-d6-prestep-"));
  try {
    const broker = new ToolBroker({ spillDir: dir });
    const compaction: SessionCompactionState = { compactionEpoch: 0 };
    const events: { type: string }[] = [];
    let calls = 0;
    let mode: "throw" | "empty" | "ok" = "throw";
    let reply = "ok";
    const model = {
      specificationVersion: "v3",
      provider: "test",
      modelId: "compaction-failure-test",
      supportedUrls: {},
      doGenerate() {
        calls += 1;
        if (mode === "throw") return Promise.reject(new Error("529 overloaded"));
        const text = mode === "empty" ? "   " : "GOOD-SUMMARY PRIOR-MIDDLE-FACT";
        return Promise.resolve({
          content: [{ type: "text", text }],
          finishReason: { unified: "stop", raw: "stop" },
          usage,
          warnings: [],
        });
      },
      doStream() {
        const text = reply;
        const stream = new ReadableStream({
          start(c) {
            if (text) {
              c.enqueue({ type: "text-start", id: "t1" });
              c.enqueue({ type: "text-delta", id: "t1", delta: text });
              c.enqueue({ type: "text-end", id: "t1" });
            }
            c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
            c.close();
          },
        });
        return Promise.resolve({ stream });
      },
    } as unknown as LanguageModel;
    const step = { model, contextWindowTokens: 200_000, compactionThresholdTokens: 8_000 };
    const run = async (messages: ModelMessage[], turnId: string) => {
      const grant = broker.issueGrant({
        sessionId: "sess-d6-fail",
        turnId,
        auth: null,
        channelKind: "channel:telegram",
        abortController: new AbortController(),
        skills: new Map(),
        emit: () => {},
      });
      try {
        return await runToolLoop({
          sessionId: "sess-d6-fail",
          turnId,
          messages,
          systemPrompt: "",
          broker,
          grant,
          brokerUrl: "http://127.0.0.1:0",
          compaction,
          resolveStepModel: () => Promise.resolve(step),
          maxSteps: 2,
          emit: (ev) => events.push(ev),
        });
      } finally {
        broker.revokeGrant(grant.token);
      }
    };

    const initial = longHistory();
    const res1 = await run(initial, "turn_1");
    assert.equal(res1.finishReason, "stop");
    assert.equal(compaction.compactionEpoch, 0, "эпоха свёртки не выросла после сбоя");
    assert.equal(
      events.filter((e) => e.type === "compaction.completed").length,
      0,
      "compaction.completed не уходит при провале пересказчика",
    );
    const text1 = allText(res1.messages);
    assert.ok(!text1.includes("deterministic summary"), "выжимка не подменила историю");
    assert.ok(text1.includes("PRIOR-MIDDLE-FACT"), "факт из прошлого пересказа сохранён");
    for (let i = 1; i <= 40; i++) {
      const id = `MSG-${String(i).padStart(3, "0")}`;
      assert.ok(text1.includes(`FACT-${id}`), `факт ${id} сохранён`);
    }
    const callsAfterFail = calls;

    // Повтор на том же размере истории (без роста) не дёргает пересказчик снова.
    reply = "";
    await run(initial, "turn_2_same_size");
    assert.equal(calls, callsAfterFail, "автосвёртка ждёт роста истории после провала");
    reply = "ok";

    // История выросла — пересказчик пробует снова; пустой ответ тоже отклоняется.
    mode = "empty";
    const grown: ModelMessage[] = [...res1.messages, { role: "user", content: "MORE ".repeat(200) }];
    const res3 = await run(grown, "turn_3_empty");
    assert.equal(calls, callsAfterFail + 1, "после роста истории пересказчик вызван снова");
    assert.equal(compaction.compactionEpoch, 0, "пустой пересказ отклонён");
    assert.ok(!allText(res3.messages).includes("deterministic summary"));
    assert.ok(allText(res3.messages).includes("PRIOR-MIDDLE-FACT"));

    // После ещё одного роста валидный пересказ применяется.
    mode = "ok";
    const grownMore: ModelMessage[] = [...res3.messages, { role: "user", content: "EVEN-MORE ".repeat(200) }];
    const res4 = await run(grownMore, "turn_4_ok");
    assert.equal(compaction.compactionEpoch, 1, "валидный пересказ применился");
    assert.ok(allText(res4.messages).includes("GOOD-SUMMARY PRIOR-MIDDLE-FACT"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D6b: «Стоп» во время свёртки перед шагом оставляет историю и не применяет свёртку", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-d6-cancel-"));
  try {
    const broker = new ToolBroker({ spillDir: dir });

    // Вариант 1: пересказчик падает по abortSignal.
    {
      const ac = new AbortController();
      const compaction: SessionCompactionState = { compactionEpoch: 0 };
      const events: { type: string }[] = [];
      const model = makeModel(
        (opts) =>
          new Promise<string>((_, reject) => {
            opts.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
            setTimeout(() => ac.abort(), 10);
          }),
      );
      const grant = broker.issueGrant({
        sessionId: "sess-d6-cancel-reject",
        turnId: "turn_0",
        auth: null,
        channelKind: "channel:telegram",
        abortController: ac,
        skills: new Map(),
        emit: () => {},
      });
      const res = await runToolLoop({
        sessionId: "sess-d6-cancel-reject",
        turnId: "turn_0",
        messages: longHistory(),
        systemPrompt: "",
        broker,
        grant,
        brokerUrl: "http://127.0.0.1:0",
        compaction,
        resolveStepModel: () =>
          Promise.resolve({ model, contextWindowTokens: 200_000, compactionThresholdTokens: 8_000 }),
        maxSteps: 2,
        emit: (ev) => events.push(ev),
      });
      broker.revokeGrant(grant.token);

      assert.equal(res.cancelled, true);
      assert.equal(res.finishReason, "cancelled");
      assert.equal(compaction.compactionEpoch, 0);
      assert.equal(events.filter((e) => e.type === "compaction.completed").length, 0);
      const out = allText(res.messages);
      assert.ok(!out.includes("deterministic summary"));
      assert.ok(out.includes("PRIOR-MIDDLE-FACT"));
      assert.ok(out.includes("FACT-MSG-001") && out.includes("FACT-MSG-040"));
    }

    // Вариант 2: «Стоп» пришёл, но пересказчик успел вернуть текст — отменённый ход не меняет историю.
    {
      const ac = new AbortController();
      const compaction: SessionCompactionState = { compactionEpoch: 0 };
      const model = makeModel(async () => {
        ac.abort();
        await tick();
        return "LATE-SUMMARY";
      });
      const grant = broker.issueGrant({
        sessionId: "sess-d6-cancel-late",
        turnId: "turn_0",
        auth: null,
        channelKind: "channel:telegram",
        abortController: ac,
        skills: new Map(),
        emit: () => {},
      });
      const res = await runToolLoop({
        sessionId: "sess-d6-cancel-late",
        turnId: "turn_0",
        messages: longHistory(),
        systemPrompt: "",
        broker,
        grant,
        brokerUrl: "http://127.0.0.1:0",
        compaction,
        resolveStepModel: () =>
          Promise.resolve({ model, contextWindowTokens: 200_000, compactionThresholdTokens: 8_000 }),
        maxSteps: 2,
        emit: () => {},
      });
      broker.revokeGrant(grant.token);

      assert.equal(res.cancelled, true);
      assert.equal(compaction.compactionEpoch, 0);
      assert.ok(!allText(res.messages).includes("LATE-SUMMARY"));
      assert.ok(allText(res.messages).includes("PRIOR-MIDDLE-FACT"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D6: сбой фонового пересказчика не кладёт выжимку в pendingSummary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-d6-bg-"));
  try {
    const broker = new ToolBroker({ spillDir: dir });
    const compaction: SessionCompactionState = { compactionEpoch: 0 };
    const events: { type: string }[] = [];
    let bgCalls = 0;
    const model = makeModel(() => {
      bgCalls += 1;
      return Promise.reject(new Error("429 rate limited"));
    });
    // История между 85 % и 100 % порога (8 000): pre-step не срабатывает, фоновая — срабатывает.
    const msgs: ModelMessage[] = Array.from({ length: 7 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: `BG-${i} ${"x".repeat(3_990)}`,
    }));
    const grant = broker.issueGrant({
      sessionId: "sess-d6-bg",
      turnId: "turn_0",
      auth: null,
      channelKind: "channel:telegram",
      abortController: new AbortController(),
      skills: new Map(),
      emit: () => {},
    });
    await runToolLoop({
      sessionId: "sess-d6-bg",
      turnId: "turn_0",
      messages: msgs,
      systemPrompt: "",
      broker,
      grant,
      brokerUrl: "http://127.0.0.1:0",
      compaction,
      resolveStepModel: () =>
        Promise.resolve({ model, contextWindowTokens: 200_000, compactionThresholdTokens: 8_000 }),
      maxSteps: 2,
      emit: (ev) => events.push(ev),
    });
    broker.revokeGrant(grant.token);

    for (let i = 0; i < 50 && compaction.backgroundInFlight; i++) await tick();
    assert.equal(bgCalls, 1, "фоновый пересказчик был вызван");
    assert.equal(compaction.backgroundInFlight, false, "флаг фоновой свёртки снят");
    assert.equal(compaction.pendingSummary, undefined, "выжимка не попала в pendingSummary");
    assert.equal(events.filter((e) => e.type === "compaction.completed").length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D6: compactMessages по умолчанию строгий и не подменяет историю выжимкой при сбое или отмене", async () => {
  const failing = makeModel(() => Promise.reject(new Error("timeout")));
  await assert.rejects(
    () => compactMessages({ messages: longHistory(), model: failing, tailBudgetTokens: 2_000 }),
    /timeout/u,
  );

  const ac = new AbortController();
  ac.abort(new Error("owner stop"));
  await assert.rejects(
    () =>
      compactMessages({
        messages: longHistory(),
        model: failing,
        abortSignal: ac.signal,
        allowFallback: true,
        tailBudgetTokens: 2_000,
      }),
    /owner stop/u,
  );
});
