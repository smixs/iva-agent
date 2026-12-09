/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// I-76: «Стоп» или steer в паузу между повторами сбойного вызова модели завершают ход сразу,
// а не ждут конца таймера (5 с после первой ошибки).
import assert from "node:assert/strict";
import test from "node:test";
import type { LanguageModel } from "ai";
import { ToolBroker } from "eve/core/tool-broker";
import { runToolLoop } from "eve/core/tool-loop";

function activeTimeouts(): number {
  return process.getActiveResourcesInfo().filter((name) => name === "Timeout")
    .length;
}

test("abort during retry backoff ends the turn at once and clears the backoff timer", async () => {
  const ac = new AbortController();
  let attempts = 0;
  const failingModel = {
    specificationVersion: "v3",
    provider: "test",
    modelId: "flaky",
    supportedUrls: {},
    doGenerate: () => Promise.reject(new Error("unused")),
    doStream() {
      attempts += 1;
      setTimeout(() => ac.abort(), 50);
      return Promise.reject(
        Object.assign(new Error("temporary 503"), { statusCode: 503 }),
      );
    },
  } as unknown as LanguageModel;

  const broker = new ToolBroker({ spillDir: "/tmp/iva-test-spill" });
  const grant = broker.issueGrant({
    sessionId: "s-backoff",
    turnId: "turn_0",
    auth: null,
    channelKind: "http",
    abortController: ac,
    skills: new Map(),
    emit: () => undefined,
  });
  const timersBefore = activeTimeouts();
  const started = Date.now();
  try {
    const res = await runToolLoop({
      sessionId: "s-backoff",
      turnId: "turn_0",
      messages: [{ role: "user", content: "hello" }],
      systemPrompt: "Iva",
      broker,
      grant,
      brokerUrl: "http://127.0.0.1:0",
      compaction: { compactionEpoch: 0 },
      resolveStepModel: () =>
        Promise.resolve({
          model: failingModel,
          contextWindowTokens: 200_000,
          compactionThresholdTokens: 160_000,
        }),
      maxSteps: 3,
      emit: () => undefined,
    });
    const elapsed = Date.now() - started;
    assert.equal(res.cancelled, true);
    assert.equal(res.finishReason, "cancelled");
    assert.equal(attempts, 1, "no second model call after the abort");
    assert.ok(
      elapsed < 1_000,
      `cancel took ${elapsed} ms, backoff was not interrupted`,
    );
    assert.equal(
      activeTimeouts(),
      timersBefore,
      "backoff timer is left pending after the abort",
    );
  } finally {
    broker.revokeGrant(grant.token);
  }
});
