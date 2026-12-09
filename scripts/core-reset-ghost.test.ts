/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// Обещание eve (R286 L1 / T2398): результат фоновой свёртки применяется только к живой
// сессии. После /new (sessions.reset) фоновый пересказ, начатый до сброса, отбрасывает
// итог — pendingSummary не пишется, а файл сброшенной сессии не появляется снова.
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { LanguageModel, ModelMessage } from "ai";
import { startIvaServer } from "eve/core/server";
import { ToolBroker } from "eve/core/tool-broker";
import { runToolLoop } from "eve/core/tool-loop";
import { SessionManager } from "../packages/iva-core/src/sessions.ts";

const BG_SUMMARY = "GHOST-BACKGROUND-SUMMARY";
const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

function scriptedModel(onSummary: () => Promise<string>, replies: string[]): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "reset-ghost",
    supportedUrls: {},
    async doGenerate() {
      const text = await onSummary();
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

const big = (tag: string, len = 3995): string => `${tag} ${"x".repeat(Math.max(1, len - tag.length))}`;
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("runToolLoop: reset during background compaction drops pendingSummary and never recreates session file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-reset-ghost-loop-"));
  try {
    const sessions = new SessionManager(dir);
    const record = sessions.create({ channelKind: "channel:telegram" });
    for (let i = 0; i < 6; i++) {
      record.messages.push({ role: i % 2 ? "assistant" : "user", content: big(`H${String(i)}`) });
    }
    sessions.save(record);
    const sessionFile = join(dir, `${record.id}.json`);
    assert.equal(existsSync(sessionFile), true, "session file exists before reset");

    let releaseBg: (() => void) | undefined;
    const model = scriptedModel(
      () => new Promise<string>((resolve) => (releaseBg = () => resolve(BG_SUMMARY))),
      ["reply-1"],
    );
    const broker = new ToolBroker({ spillDir: join(dir, "spill") });
    const events: string[] = [];
    const grant = broker.issueGrant({
      sessionId: record.id,
      turnId: "turn_0",
      auth: null,
      channelKind: record.channelKind,
      abortController: new AbortController(),
      skills: new Map(),
      emit: () => {},
    });

    const step = { model, contextWindowTokens: 200_000, compactionThresholdTokens: 8_000 };
    const loopInput = {
      sessionId: record.id,
      turnId: "turn_0",
      messages: [...record.messages, { role: "user", content: big("T1") }] as ModelMessage[],
      systemPrompt: "",
      broker,
      grant,
      brokerUrl: "http://127.0.0.1:0",
      compaction: record.compaction,
      resolveStepModel: () => Promise.resolve(step),
      maxSteps: 4,
      emit: (ev: { readonly type: string }) => {
        events.push(ev.type);
      },
      onSaveState: () => sessions.save(record),
      isSessionActive: () => {
        const current = sessions.get(record.id);
        return current === record && current.status !== "reset";
      },
    };
    await runToolLoop(loopInput);
    broker.revokeGrant(grant.token);

    assert.equal(record.compaction.backgroundInFlight, true, "background compaction started after turn");
    for (let i = 0; i < 50 && !releaseBg; i++) await tick();
    assert.ok(releaseBg, "background compaction called summarizer");

    const resetRes = sessions.reset(record.id);
    assert.equal(resetRes.status, "reset");
    assert.equal(existsSync(sessionFile), false, "reset removed session file");

    releaseBg();
    for (let i = 0; i < 100 && record.compaction.backgroundInFlight; i++) await tick();

    assert.equal(record.compaction.backgroundInFlight, false, "background compaction settled");
    assert.equal(record.compaction.pendingSummary, undefined, "pendingSummary not written after reset");
    assert.equal(record.compaction.pendingCompactedCount, undefined, "pendingCompactedCount not written");
    assert.equal(record.compaction.pendingAtMessageCount, undefined, "pendingAtMessageCount not written");
    assert.equal(existsSync(sessionFile), false, "reset session file was not recreated as a ghost");
    assert.ok(!events.includes("compaction.completed"), "compaction.completed not emitted after reset");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const SERVER_AGENT = `const ctrl = globalThis.__ivaResetGhostCtrl;
const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const model = {
  specificationVersion: "v3",
  provider: "test",
  modelId: "reset-ghost-srv",
  supportedUrls: {},
  async doGenerate() {
    ctrl.bgStarted = true;
    const text = await new Promise((resolve) => {
      ctrl.releaseBg = () => resolve("GHOST-BACKGROUND-SUMMARY");
    });
    ctrl.bgFinished = true;
    return {
      content: [{ type: "text", text }],
      finishReason: { unified: "stop", raw: "stop" },
      usage,
      warnings: [],
    };
  },
  doStream() {
    const text = ctrl.replies.shift() ?? "ok";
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
};
export default {
  limits: { maxStepsPerTurn: 3 },
  model: {
    __eveKind: "dynamic",
    events: {
      "step.started": () => ({
        model,
        modelContextWindowTokens: 10_000,
        modelCompactionThresholdPercent: 80,
      }),
    },
  },
};
`;

const SERVER_CHANNEL = `import { defineChannel } from "eve/channels";
const ctrl = globalThis.__ivaResetGhostCtrl;
const track = (type) => () => { ctrl.events.push(type); };
export default defineChannel({
  adapter: { createAdapterContext: ({ state, session }) => ({ state, session }) },
  routes: [
    {
      method: "POST",
      path: "/test/send",
      async handler(req, args) {
        const sess = await args.from("tg-reset-ghost").send((await req.json()).message, { turnPolicy: "queue" });
        return Response.json({ sessionId: sess.id });
      },
    },
    {
      method: "POST",
      path: "/test/reset",
      async handler(_req, args) {
        const res = await args.from("tg-reset-ghost").reset();
        return Response.json(res);
      },
    },
  ],
  events: {
    "session.waiting": track("session.waiting"),
    "compaction.requested": track("compaction.requested"),
    "compaction.completed": track("compaction.completed"),
  },
});
`;

test("startIvaServer: /reset during background compaction leaves no ghost session file on disk", async () => {
  const appDir = mkdtempSync(join(tmpdir(), "iva-reset-ghost-srv-"));
  mkdirSync(join(appDir, "agent", "channels"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(appDir, "node_modules"));
  writeFileSync(join(appDir, "agent", "agent.ts"), SERVER_AGENT);
  writeFileSync(join(appDir, "agent", "channels", "telegram.ts"), SERVER_CHANNEL);

  const ctrl: {
    bgStarted: boolean;
    bgFinished: boolean;
    releaseBg?: () => void;
    replies: string[];
    events: string[];
  } = {
    bgStarted: false,
    bgFinished: false,
    replies: [big("A1", 8_000), "A2 short"],
    events: [],
  };
  const g = globalThis as Record<string, unknown>;
  g.__ivaResetGhostCtrl = ctrl;
  const prev = process.env.ASSISTANT_DATA_DIR;
  const dataDir = join(appDir, "data");
  process.env.ASSISTANT_DATA_DIR = dataDir;

  const srv = await startIvaServer({ rootDir: appDir, host: "127.0.0.1", port: 0 });
  try {
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`http://127.0.0.1:${String(srv.port)}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(res.ok, true);
      return (await res.json()) as Record<string, unknown>;
    };

    const { sessionId } = await post("/test/send", { message: big("U1", 12_000) });
    assert.equal(typeof sessionId, "string");
    for (let i = 0; i < 100 && ctrl.events.filter((e) => e === "session.waiting").length < 1; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    await post("/test/send", { message: big("U2", 10_000) });
    for (let i = 0; i < 100 && (!ctrl.bgStarted || ctrl.events.filter((e) => e === "session.waiting").length < 2); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(ctrl.bgStarted, true, "background compaction started after turn 2");

    const sessionFile = join(dataDir, "sessions", `${String(sessionId)}.json`);
    assert.equal(existsSync(sessionFile), true, "session file exists before /reset");

    const resetRes = await post("/test/reset", {});
    assert.equal(resetRes.status, "reset");
    assert.equal(existsSync(sessionFile), false, "session file removed by /reset");

    ctrl.releaseBg?.();
    for (let i = 0; i < 100 && !ctrl.bgFinished; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(
      existsSync(sessionFile),
      false,
      existsSync(sessionFile)
        ? `ghost session file recreated: ${readFileSync(sessionFile, "utf8").slice(0, 200)}`
        : "no ghost session file",
    );
    assert.ok(!ctrl.events.includes("compaction.completed"), "compaction.completed not emitted after /reset");
  } finally {
    await srv.close();
    delete g.__ivaResetGhostCtrl;
    if (prev === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prev;
    rmSync(appDir, { recursive: true, force: true });
  }
});
