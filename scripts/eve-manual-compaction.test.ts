/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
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
import { join } from "node:path";
import test from "node:test";
import type { LanguageModel, ModelMessage } from "ai";
import {
  COMPACTION_CHECKPOINT_MARKER,
  estimateTokens,
} from "eve/core/compaction";
import { startIvaServer } from "eve/core/server";
import { createToolLoopHarness } from "eve/core/tool-loop";

function fakeModel(replies: string[]): LanguageModel {
  let i = 0;
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "test-model",
    supportedUrls: {},
    doGenerate() {
      const text = replies[Math.min(i++, replies.length - 1)] ?? "summary";
      return Promise.resolve({
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: {
            total: 500,
            noCache: 500,
            cacheRead: 0,
            cacheWrite: 0,
          },
          outputTokens: { total: 50, text: 50, reasoning: 0 },
        },
        warnings: [],
      });
    },
    doStream() {
      const text = replies[Math.min(i++, replies.length - 1)] ?? "reply";
      const stream = new ReadableStream({
        start(c) {
          c.enqueue({ type: "text-start", id: "t1" });
          c.enqueue({ type: "text-delta", id: "t1", delta: text });
          c.enqueue({ type: "text-end", id: "t1" });
          c.enqueue({
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: 500,
                noCache: 500,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 50, text: 50, reasoning: 0 },
            },
          });
          c.close();
        },
      });
      return Promise.resolve({ stream });
    },
  } as unknown as LanguageModel;
}

function createTempIvaApp(agentSource: string): {
  readonly appDir: string;
  readonly cleanup: () => void;
} {
  const appDir = mkdtempSync(join(tmpdir(), "iva-manual-compact-"));
  mkdirSync(join(appDir, "agent", "channels"), { recursive: true });
  symlinkSync(
    join(process.cwd(), "node_modules"),
    join(appDir, "node_modules"),
  );
  writeFileSync(join(appDir, "agent", "agent.ts"), agentSource, "utf8");
  writeFileSync(
    join(appDir, "agent", "channels", "eve.ts"),
    `import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  auth: () => ({ authenticator: "test", attributes: {} }),
});
`,
    "utf8",
  );
  return {
    appDir,
    cleanup: () => rmSync(appDir, { recursive: true, force: true }),
  };
}

async function runWithServer(
  agentSource: string,
  fn: (ctx: {
    readonly base: string;
    readonly srv: Awaited<ReturnType<typeof startIvaServer>>;
    readonly appDir: string;
  }) => Promise<void>,
): Promise<void> {
  const { appDir, cleanup } = createTempIvaApp(agentSource);
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const prevProbe = process.env.IVA_HEALTH_PROBE;
  process.env.ASSISTANT_DATA_DIR = join(appDir, "data");
  process.env.IVA_HEALTH_PROBE = "1";
  const srv = await startIvaServer({
    rootDir: appDir,
    host: "127.0.0.1",
    port: 0,
  });
  try {
    await fn({ base: `http://127.0.0.1:${srv.port}`, srv, appDir });
  } finally {
    await srv.close();
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    if (prevProbe === undefined) delete process.env.IVA_HEALTH_PROBE;
    else process.env.IVA_HEALTH_PROBE = prevProbe;
    cleanup();
  }
}

async function waitForTurnIdle(
  srv: Awaited<ReturnType<typeof startIvaServer>>,
  sessionId: string,
  minCompleted: number,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const rec = srv.sessions.get(sessionId);
    const completed =
      rec?.events.filter((e) => e.type === "turn.completed").length ?? 0;
    if (rec && rec.status === "idle" && completed >= minCompleted) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(
    `session ${sessionId} did not settle to ${minCompleted} completed turns`,
  );
}

test("manual compaction flag compacts history before the next model step", async () => {
  const events: Array<{ type: string }> = [];
  const step = createToolLoopHarness({
    resolveModel: () =>
      Promise.resolve(
        fakeModel(["Checkpoint summary", "Answer after compact"]),
      ),
    handleEvent: (ev) => {
      events.push(ev);
    },
  });
  const history: ModelMessage[] = [
    { role: "user", content: "First old question " + "a".repeat(2000) },
    { role: "assistant", content: "First old answer " + "b".repeat(2000) },
    { role: "user", content: "Second old question " + "c".repeat(2000) },
    { role: "assistant", content: "Second old answer " + "d".repeat(2000) },
  ];
  const res = await step(
    {
      agent: { system: "You are Iva." },
      compaction: { threshold: 100_000, manualRequested: true },
      history,
    },
    { message: "Continue" },
  );
  assert.equal(res.settledTurn.output, "Answer after compact");
  assert.ok(events.some((e) => e.type === "compaction.requested"));
  assert.ok(events.some((e) => e.type === "compaction.completed"));
});

test("POST /compact compacts history immediately before the next send and reports before/after tokens", async () => {
  const agentSource = `import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { defineAgent } from "eve";
let streamTurn = 0;
export default defineAgent({
  model: new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: "Compact checkpoint: kept key facts." }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 400, noCache: 400, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 15, text: 15, reasoning: 0 },
      },
      warnings: [],
    }),
    doStream: async (options) => {
      streamTurn += 1;
      const sawCheckpoint = JSON.stringify(options.prompt).includes("Compact checkpoint: kept key facts.");
      const reply = streamTurn <= 2
        ? "Detailed answer #" + streamTurn + " " + "x".repeat(2400)
        : (sawCheckpoint ? "SAW_CHECKPOINT" : "NO_CHECKPOINT");
      return {
        stream: convertArrayToReadableStream([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: reply },
          { type: "text-end", id: "t1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 20, text: 20, reasoning: 0 },
            },
          },
        ]),
      };
    },
  }),
});
`;

  await runWithServer(agentSource, async ({ base, srv }) => {
    const created = await fetch(`${base}/eve/v1/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message: "First long prompt " + "a".repeat(2400),
      }),
    });
    assert.equal(created.status, 200);
    const { sessionId } = (await created.json()) as { sessionId: string };
    await waitForTurnIdle(srv, sessionId, 1);

    const turn2 = await fetch(
      `${base}/eve/v1/session/${encodeURIComponent(sessionId)}/send`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: "Second long prompt " + "b".repeat(2400),
        }),
      },
    );
    assert.equal(turn2.status, 200);
    await waitForTurnIdle(srv, sessionId, 2);

    const beforeRec = srv.sessions.get(sessionId);
    assert.ok(beforeRec);
    const beforeEst = estimateTokens(beforeRec.messages);

    // Compact immediately — BEFORE any next send!
    const compactRes = await fetch(
      `${base}/eve/v1/session/${encodeURIComponent(sessionId)}/compact`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    assert.equal(compactRes.status, 200);
    const compactBody = (await compactRes.json()) as {
      status: string;
      beforeTokens?: number;
      afterTokens?: number;
      compactedMessageCount?: number;
    };
    assert.equal(compactBody.status, "compacted");
    assert.equal(typeof compactBody.beforeTokens, "number");
    assert.equal(typeof compactBody.afterTokens, "number");
    assert.ok(
      (compactBody.afterTokens ?? Infinity) < (compactBody.beforeTokens ?? 0),
      `expected afterTokens < beforeTokens, got ${JSON.stringify(compactBody)}`,
    );

    // History is ALREADY shorter right after POST compact, before any next send.
    const afterRec = srv.sessions.get(sessionId);
    assert.ok(afterRec);
    assert.ok(estimateTokens(afterRec.messages) < beforeEst);
    assert.equal(afterRec.messages[0]?.role, "user");
    assert.equal(afterRec.messages[0]?.content, COMPACTION_CHECKPOINT_MARKER);
    assert.equal(afterRec.messages[1]?.role, "assistant");
    assert.equal(afterRec.messages.at(-1)?.role, "assistant");
    assert.equal(afterRec.compaction.compactionEpoch, 1);
    assert.equal(afterRec.compaction.manualRequested, false);
    assert.ok(afterRec.events.some((e) => e.type === "compaction.completed"));

    // Next send immediately sees the compacted checkpoint.
    const turn3 = await fetch(
      `${base}/eve/v1/session/${encodeURIComponent(sessionId)}/send`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "Follow up after compact" }),
      },
    );
    assert.equal(turn3.status, 200);
    await waitForTurnIdle(srv, sessionId, 3);
    const lastMessage = srv.sessions
      .get(sessionId)
      ?.events.filter((e) => e.type === "message.completed")
      .at(-1);
    assert.equal(lastMessage?.data.message, "SAW_CHECKPOINT");
  });
});

test("POST /compact reports nothing_to_compact for a short conversation and leaves history intact", async () => {
  const agentSource = `import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { defineAgent } from "eve";
export default defineAgent({
  model: new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error("should not call summarizer on trivial conversation");
    },
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Hi!" },
        { type: "text-end", id: "t1" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 5, text: 5, reasoning: 0 },
          },
        },
      ]),
    }),
  }),
});
`;

  await runWithServer(agentSource, async ({ base, srv }) => {
    const created = await fetch(`${base}/eve/v1/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Hi" }),
    });
    const { sessionId } = (await created.json()) as { sessionId: string };
    await waitForTurnIdle(srv, sessionId, 1);

    const beforeMessages = structuredClone(
      srv.sessions.get(sessionId)?.messages,
    );
    const compactRes = await fetch(
      `${base}/eve/v1/session/${encodeURIComponent(sessionId)}/compact`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    assert.equal(compactRes.status, 200);
    const body = (await compactRes.json()) as { status: string };
    assert.equal(body.status, "nothing_to_compact");
    assert.deepEqual(srv.sessions.get(sessionId)?.messages, beforeMessages);
    assert.equal(srv.sessions.get(sessionId)?.status, "idle");
  });
});

test("POST /compact reports failed honestly when compaction fails without blocking the session or corrupting history", async () => {
  const agentSource = `import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { defineAgent } from "eve";
let turn = 0;
export default defineAgent({
  model: new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error("provider temporarily unavailable");
    },
    doStream: async () => {
      turn += 1;
      return {
        stream: convertArrayToReadableStream([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "Reply #" + turn + " " + "z".repeat(2000) },
          { type: "text-end", id: "t1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 20, text: 20, reasoning: 0 },
            },
          },
        ]),
      };
    },
  }),
});
`;

  await runWithServer(agentSource, async ({ base, srv }) => {
    const created = await fetch(`${base}/eve/v1/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "First prompt " + "a".repeat(2000) }),
    });
    const { sessionId } = (await created.json()) as { sessionId: string };
    await waitForTurnIdle(srv, sessionId, 1);

    await fetch(
      `${base}/eve/v1/session/${encodeURIComponent(sessionId)}/send`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "Second prompt " + "b".repeat(2000) }),
      },
    );
    await waitForTurnIdle(srv, sessionId, 2);

    const beforeMessages = structuredClone(
      srv.sessions.get(sessionId)?.messages,
    );

    const compactRes = await fetch(
      `${base}/eve/v1/session/${encodeURIComponent(sessionId)}/compact`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    assert.equal(compactRes.status, 200);
    const body = (await compactRes.json()) as {
      status: string;
      error?: string;
    };
    assert.equal(body.status, "failed");
    assert.match(body.error ?? "", /provider temporarily unavailable/u);

    // History stays completely intact and session stays unblocked.
    assert.deepEqual(srv.sessions.get(sessionId)?.messages, beforeMessages);
    assert.equal(srv.sessions.get(sessionId)?.status, "idle");

    const nextSend = await fetch(
      `${base}/eve/v1/session/${encodeURIComponent(sessionId)}/send`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "Still responsive?" }),
      },
    );
    assert.equal(nextSend.status, 200);
    await waitForTurnIdle(srv, sessionId, 3);
  });
});

test("POST /compact during an active turn waits for the turn to finish without losing context, then compacts immediately", async () => {
  const gateMarker = `iva-compact-midturn-${process.pid}-${Date.now()}`;
  const gateDir = mkdtempSync(join(tmpdir(), `${gateMarker}-`));
  const startedFile = join(gateDir, "turn2-started");
  const releaseFile = join(gateDir, "turn2-release");
  const summaryLogFile = join(gateDir, "summary-ran");

  const agentSource = `import { existsSync, writeFileSync } from "node:fs";
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test";
import { defineAgent } from "eve";
let turn = 0;
export default defineAgent({
  model: new MockLanguageModelV4({
    doGenerate: async () => {
      writeFileSync(${JSON.stringify(summaryLogFile)}, String(Date.now()), "utf8");
      return {
        content: [{ type: "text", text: "Mid-turn compacted checkpoint." }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 400, noCache: 400, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 15, text: 15, reasoning: 0 },
        },
        warnings: [],
      };
    },
    doStream: async (options) => {
      turn += 1;
      if (turn === 2) {
        writeFileSync(${JSON.stringify(startedFile)}, "1", "utf8");
        while (!existsSync(${JSON.stringify(releaseFile)})) {
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      const promptStr = JSON.stringify(options.prompt);
      const reply = turn === 2
        ? (promptStr.includes("TURN1_SECRET") ? "TURN2_KEPT_CONTEXT " + "y".repeat(2000) : "LOST_CONTEXT")
        : turn === 3
          ? (promptStr.includes("Mid-turn compacted checkpoint.") ? "TURN3_SAW_COMPACT" : "TURN3_MISSED_COMPACT")
          : "TURN1_REPLY " + "x".repeat(2000);
      return {
        stream: convertArrayToReadableStream([
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: reply },
          { type: "text-end", id: "t1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 20, text: 20, reasoning: 0 },
            },
          },
        ]),
      };
    },
  }),
});
`;

  try {
    await runWithServer(agentSource, async ({ base, srv }) => {
      const created = await fetch(`${base}/eve/v1/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "TURN1_SECRET " + "a".repeat(2400) }),
      });
      const { sessionId } = (await created.json()) as { sessionId: string };
      await waitForTurnIdle(srv, sessionId, 1);

      // Start turn 2 (blocks on releaseFile).
      await fetch(
        `${base}/eve/v1/session/${encodeURIComponent(sessionId)}/send`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            message: "Second turn while compacting " + "b".repeat(2400),
          }),
        },
      );

      const { existsSync } = await import("node:fs");
      const startDeadline = Date.now() + 5_000;
      while (!existsSync(startedFile) && Date.now() < startDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(existsSync(startedFile), "turn 2 should be running");

      // Fire /compact while turn 2 is mid-flight!
      const compactPromise = fetch(
        `${base}/eve/v1/session/${encodeURIComponent(sessionId)}/compact`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        },
      );

      // Give event loop a moment; compaction must NOT have run while turn 2 is active.
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        existsSync(summaryLogFile),
        false,
        "compaction waits for active turn",
      );

      // Release turn 2: turn 2 completes with full context, then compaction runs immediately.
      writeFileSync(releaseFile, "go", "utf8");
      const compactRes = await compactPromise;
      assert.equal(compactRes.status, 200);
      const compactBody = (await compactRes.json()) as {
        status: string;
        beforeTokens?: number;
        afterTokens?: number;
      };
      assert.equal(compactBody.status, "compacted");
      assert.ok(
        (compactBody.afterTokens ?? Infinity) < (compactBody.beforeTokens ?? 0),
      );

      const completedMessages = srv.sessions
        .get(sessionId)
        ?.events.filter((e) => e.type === "message.completed")
        .map((e) => e.data.message);
      assert.ok(
        completedMessages?.some(
          (m) => typeof m === "string" && m.startsWith("TURN2_KEPT_CONTEXT"),
        ),
        `turn 2 must keep full context, got ${JSON.stringify(completedMessages)}`,
      );

      // Turn 3 sees the compacted history right away.
      await fetch(
        `${base}/eve/v1/session/${encodeURIComponent(sessionId)}/send`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message: "Turn 3 after mid-turn compact" }),
        },
      );
      await waitForTurnIdle(srv, sessionId, 3);
      const turn3Msg = srv.sessions
        .get(sessionId)
        ?.events.filter((e) => e.type === "message.completed")
        .at(-1)?.data.message;
      assert.equal(turn3Msg, "TURN3_SAW_COMPACT");
    });
  } finally {
    rmSync(gateDir, { recursive: true, force: true });
  }
});
