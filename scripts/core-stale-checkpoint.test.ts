/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// Обещание eve (background-compaction.ts:129-134): готовый фоновый пересказ ложится
// только на ту историю, с которой снят. Путь — контрпример TLC
// specs/AcpCompactionRotation-prestep-keeps-pending.cfg (CoreKeepsNewestCheckpoint).
import assert from "node:assert/strict";
import test from "node:test";
import type { LanguageModel, ModelMessage } from "ai";
import { ToolBroker } from "eve/core/tool-broker";
import { runToolLoop, type SessionCompactionState } from "eve/core/tool-loop";

const BG = "S1-BACKGROUND-SUMMARY";
const PRESTEP = "S2-PRESTEP-SUMMARY";
const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

function scriptedModel(summaries: (() => Promise<string>)[], replies: string[]): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "stale-checkpoint",
    supportedUrls: {},
    async doGenerate() {
      const next = summaries.shift();
      const text = next ? await next() : "UNEXPECTED-SUMMARY";
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage,
        warnings: [],
      };
    },
    doStream() {
      const text = replies.shift() ?? "UNEXPECTED-REPLY";
      const stream = new ReadableStream({
        start(c) {
          c.enqueue({ type: "text-start", id: "t1" });
          c.enqueue({ type: "text-delta", id: "t1", delta: text });
          c.enqueue({ type: "text-end", id: "t1" });
          c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
          c.close();
        },
      });
      return Promise.resolve({ stream });
    },
  } as unknown as LanguageModel;
}

const big = (tag: string): string => `${tag} ${"x".repeat(3995 - tag.length)}`;
const text = (messages: readonly ModelMessage[]): string =>
  messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("background summary ready mid-turn is dropped by the pre-step compaction, never applied over it", async () => {
  const sessionId = "sess-stale-checkpoint";
  const broker = new ToolBroker({ spillDir: "/tmp/iva-stale-checkpoint-spill" });
  const compaction: SessionCompactionState = { compactionEpoch: 0 };
  let releaseBg: (() => void) | undefined;
  const summaries = [
    () => new Promise<string>((resolve) => (releaseBg = () => resolve(BG))),
    () => Promise.resolve(PRESTEP),
  ];
  const model = scriptedModel(summaries, ["r1", "r2", "r3", "r4"]);
  const step = { model, contextWindowTokens: 200_000, compactionThresholdTokens: 8_000 };
  let messages: ModelMessage[] = [];
  for (let i = 0; i < 6; i++) messages.push({ role: i % 2 ? "assistant" : "user", content: big(`H${i}`) });

  const turn = async (user: string, resolve: () => Promise<typeof step> = () => Promise.resolve(step)) => {
    const grant = broker.issueGrant({
      sessionId,
      turnId: `turn_${user.slice(0, 2)}`,
      auth: null,
      channelKind: "channel:telegram",
      abortController: new AbortController(),
      skills: new Map(),
      emit: () => {},
    });
    const res = await runToolLoop({
      sessionId,
      turnId: `turn_${user.slice(0, 2)}`,
      messages: [...messages, { role: "user", content: user }],
      systemPrompt: "",
      broker,
      grant,
      brokerUrl: "http://127.0.0.1:0",
      compaction,
      resolveStepModel: resolve,
      maxSteps: 4,
      emit: () => {},
    });
    broker.revokeGrant(grant.token);
    messages = res.messages;
  };

  // Ход 1 выше 85 % порога: фоновый пересказ S1 по снимку, висит.
  await turn(big("T1"));
  assert.equal(compaction.backgroundInFlight, true, "background compaction started after turn 1");

  // Ход 2: пока ждём resolveStepModel, S1 готов (эпоха совпала); затем свёртка перед шагом -> S2.
  await turn(big("T2"), async () => {
    for (let i = 0; i < 50 && !releaseBg; i++) await tick();
    releaseBg?.();
    for (let i = 0; i < 50 && (compaction.backgroundInFlight || !compaction.pendingSummary); i++) await tick();
    assert.equal(compaction.pendingSummary, BG, "S1 is ready before the pre-step compaction");
    return step;
  });
  assert.equal(compaction.compactionEpoch, 1, "pre-step compaction ran in turn 2");
  assert.ok(text(messages).includes(PRESTEP), "S2 checkpoint is in history");

  await turn("T3 short");
  await turn("T4 short");
  const all = text(messages);
  assert.ok(!all.includes(BG), "older S1 never replaces the newer S2 checkpoint");
  assert.ok(all.includes(PRESTEP), "S2 checkpoint survives");
  assert.ok(all.includes("T2 "), "turn 2 message survives");
});
