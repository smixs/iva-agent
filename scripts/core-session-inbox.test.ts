/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startIvaServer } from "eve/core/server";
import { SessionManager } from "../packages/iva-core/src/sessions.ts";

interface FixtureEvent {
  readonly type: string;
  readonly turnId?: string;
}

interface FixtureControl {
  calls: string[][];
  events: FixtureEvent[];
  firstDelayMs: number;
  nextDelayMs: number;
  instructionDelayed: boolean;
}

interface Fixture {
  readonly base: string;
  readonly ctrl: FixtureControl;
  readonly send: (message: string, policy?: "queue" | "steer") => Promise<void>;
  readonly close: () => Promise<void>;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(what: string, cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await wait(15);
  }
  throw new Error(`timeout waiting for ${what}`);
}

const countEvents = (ctrl: FixtureControl, type: string): number =>
  ctrl.events.filter((event) => event.type === type).length;

function writeFixtureApp(appDir: string, key: string, instructionDelayMs?: number): void {
  mkdirSync(join(appDir, "agent", "channels"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(appDir, "node_modules"));
  writeFileSync(
    join(appDir, "agent", "agent.ts"),
    `const ctrl = globalThis[${JSON.stringify(key)}];
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const userTexts = (prompt) => (prompt ?? [])
  .filter((message) => message.role === "user")
  .map((message) => typeof message.content === "string"
    ? message.content
    : message.content.map((part) => part.text ?? "").join(""));
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    }, { once: true });
  });
}
const model = {
  specificationVersion: "v3",
  provider: "test",
  modelId: "session-inbox",
  supportedUrls: {},
  async doGenerate() {
    throw new Error("unexpected doGenerate");
  },
  async doStream(options) {
    const texts = userTexts(options.prompt);
    ctrl.calls.push(texts);
    const firstTurn = texts.length === 1 && texts[0] === "m1";
    await sleep(firstTurn ? ctrl.firstDelayMs : ctrl.nextDelayMs, options.abortSignal);
    return { stream: new ReadableStream({ start(controller) {
      controller.enqueue({ type: "text-start", id: "text" });
      controller.enqueue({ type: "text-delta", id: "text", delta: "answer" });
      controller.enqueue({ type: "text-end", id: "text" });
      controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
      controller.close();
    } }) };
  },
};
export default { limits: { maxStepsPerTurn: 2 }, model };
`,
  );
  if (instructionDelayMs !== undefined) {
    mkdirSync(join(appDir, "agent", "instructions"), { recursive: true });
    writeFileSync(
      join(appDir, "agent", "instructions", "slow.ts"),
      `import { defineDynamic } from "eve/instructions";
const ctrl = globalThis[${JSON.stringify(key)}];
export default defineDynamic({ events: { "turn.started": async () => {
  if (!ctrl.instructionDelayed) {
    ctrl.instructionDelayed = true;
    await new Promise((resolve) => setTimeout(resolve, ${String(instructionDelayMs)}));
  }
  return null;
} } });
`,
    );
  }
  writeFileSync(
    join(appDir, "agent", "channels", "telegram.ts"),
    `import { defineChannel } from "eve/channels";
const ctrl = globalThis[${JSON.stringify(key)}];
const track = (type) => (data) => {
  ctrl.events.push({ type, turnId: data?.turnId });
};
export default defineChannel({
  adapter: { createAdapterContext: ({ state, session }) => ({ state, session }) },
  routes: [{
    method: "POST",
    path: "/test/send",
    async handler(req, args) {
      const body = await req.json();
      const options = body.policy ? { turnPolicy: body.policy } : {};
      const session = await args.from("session-inbox-chat").send(body.message, options);
      return Response.json({ sessionId: session.id });
    },
  }],
  events: {
    "turn.started": track("turn.started"),
    "turn.completed": track("turn.completed"),
    "turn.cancelled": track("turn.cancelled"),
    "turn.failed": track("turn.failed"),
  },
});
`,
  );
}

async function startFixture(
  key: string,
  options: { firstDelayMs: number; nextDelayMs: number; instructionDelayMs?: number },
): Promise<Fixture> {
  const appDir = mkdtempSync(join(tmpdir(), "iva-session-inbox-"));
  writeFixtureApp(appDir, key, options.instructionDelayMs);
  const ctrl: FixtureControl = {
    calls: [],
    events: [],
    firstDelayMs: options.firstDelayMs,
    nextDelayMs: options.nextDelayMs,
    instructionDelayed: false,
  };
  const globals = globalThis as Record<string, unknown>;
  globals[key] = ctrl;
  const previousDataDir = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = join(appDir, "data");
  const srv = await startIvaServer({ rootDir: appDir, host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${String(srv.port)}`;
  const close = async (): Promise<void> => {
    await srv.close();
    delete globals[key];
    if (previousDataDir === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = previousDataDir;
    rmSync(appDir, { recursive: true, force: true });
  };
  const send = async (message: string, policy?: "queue" | "steer"): Promise<void> => {
    const res = await fetch(`${base}/test/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(policy === undefined ? { message } : { message, policy }),
    });
    assert.equal(res.ok, true, `send ${message}: HTTP ${String(res.status)}`);
  };
  return { base, ctrl, send, close };
}

test("SessionInbox Coalesced: messages accepted during a turn become one next turn", async () => {
  const fixture = await startFixture("__ivaSessionInboxF2", { firstDelayMs: 300, nextDelayMs: 20 });
  const { ctrl } = fixture;
  try {
    await fixture.send("m1", "queue");
    await waitUntil("first model call", () => ctrl.calls.length >= 1);
    await fixture.send("m2", "queue");
    await fixture.send("m3", "queue");
    await waitUntil("second turn completed", () => countEvents(ctrl, "turn.completed") >= 2);
    await wait(150);
    assert.deepEqual(
      {
        calls: ctrl.calls,
        started: countEvents(ctrl, "turn.started"),
        completed: countEvents(ctrl, "turn.completed"),
      },
      {
        calls: [["m1"], ["m1", "m2", "m3"]],
        started: 2,
        completed: 2,
      },
      "Coalesced: m2 and m3 must share one next turn instead of producing a turn each",
    );
  } finally {
    await fixture.close();
  }
});

test("SessionInbox SteerPreempts: steer arriving while cancellation settles joins the next turn", async () => {
  const fixture = await startFixture("__ivaSessionInboxF3", {
    firstDelayMs: 30,
    nextDelayMs: 20,
    instructionDelayMs: 500,
  });
  const { ctrl } = fixture;
  try {
    await fixture.send("m1", "steer");
    await waitUntil("first turn started", () => countEvents(ctrl, "turn.started") >= 1);
    await fixture.send("m2", "steer");
    await fixture.send("m3", "steer");
    await waitUntil("first turn cancelled", () => countEvents(ctrl, "turn.cancelled") >= 1);
    await waitUntil("next turn completed", () => countEvents(ctrl, "turn.completed") >= 1);
    await wait(150);
    assert.deepEqual(
      {
        calls: ctrl.calls,
        cancelled: countEvents(ctrl, "turn.cancelled"),
        completed: countEvents(ctrl, "turn.completed"),
      },
      {
        calls: [["m1", "m2", "m3"]],
        cancelled: 1,
        completed: 1,
      },
      "SteerPreempts: m3 must not wait behind a separate turn for m2",
    );
  } finally {
    await fixture.close();
  }
});

test("SessionInbox SteerCancelsActive: send without turnPolicy uses the steer default", async () => {
  const fixture = await startFixture("__ivaSessionInboxF4", { firstDelayMs: 250, nextDelayMs: 20 });
  const { ctrl } = fixture;
  try {
    await fixture.send("m1");
    await waitUntil("first model call", () => ctrl.calls.length >= 1);
    await fixture.send("m2");
    await waitUntil(
      "cancelled first turn and completed second turn",
      () =>
        countEvents(ctrl, "turn.completed") >= 2 ||
        (countEvents(ctrl, "turn.cancelled") >= 1 && countEvents(ctrl, "turn.completed") >= 1),
    );
    await wait(150);
    assert.deepEqual(
      {
        calls: ctrl.calls,
        cancelled: countEvents(ctrl, "turn.cancelled"),
        completed: countEvents(ctrl, "turn.completed"),
      },
      {
        calls: [["m1"], ["m1", "m2"]],
        cancelled: 1,
        completed: 1,
      },
      "SteerCancelsActive: a send without turnPolicy must cancel the active turn",
    );
  } finally {
    await fixture.close();
  }
});

function pendingInputSample(sessionId: string): ReturnType<SessionManager["create"]> {
  const scratch = mkdtempSync(join(tmpdir(), "iva-session-format-"));
  const record = new SessionManager(scratch).create({ channelKind: "telegram" });
  rmSync(scratch, { recursive: true, force: true });
  return {
    ...record,
    id: sessionId,
    pendingInputs: [{
      requestId: "req-1",
      batchId: "batch-1",
      turnId: "turn_0",
      stepIndex: 0,
      callId: "call-1",
      toolName: "ask_question",
      prompt: "continue?",
      input: {},
      createdAt: "2026-08-01T00:00:00.000Z",
    }],
  };
}

test("SessionFormat: session file has no indentation; old and new files are read both ways", () => {
  const dir = mkdtempSync(join(tmpdir(), "iva-session-format-"));
  try {
    const manager = new SessionManager(dir);
    const session = manager.create({ channelKind: "telegram" });
    const file = join(dir, `${session.id}.json`);
    session.messages.push({ role: "user", content: "привет" });
    manager.save(session);
    const saved = readFileSync(file, "utf8");
    assert.equal(saved.includes("\n"), false, "saved session file must have no indentation/newlines");
    assert.equal(saved, JSON.stringify(JSON.parse(saved)), "file is compact JSON");

    // Old format (indentation 2), as written before this change.
    const legacyId = "iva_legacy_indented";
    const legacy = pendingInputSample(legacyId);
    const legacyRecord = { ...legacy };
    (legacyRecord as { pendingTurns?: unknown }).pendingTurns = [{
      id: "pt_1",
      message: "queued",
      enqueuedAt: "2026-08-01T00:00:00.000Z",
    }];
    writeFileSync(join(dir, `${legacyId}.json`), JSON.stringify(legacyRecord, null, 2));
    const legacyManager = new SessionManager(dir);
    assert.ok(legacyManager.get(legacyId)?.pendingTurns?.length === 1, "new code reads the indented old file");
    assert.ok(legacyManager.listPendingSessions().some((r) => r.id === legacyId));
    assert.ok(legacyManager.listPendingInputSessions().some((r) => r.id === legacyId));

    // New format (no indentation), as written after this change.
    const compactId = "iva_compact";
    const compactRecord = { ...legacyRecord, id: compactId };
    const compactRaw = JSON.stringify(compactRecord);
    assert.equal(compactRaw.includes("\n"), false);
    writeFileSync(join(dir, `${compactId}.json`), compactRaw);
    const compactManager = new SessionManager(dir);
    assert.ok(compactManager.get(compactId)?.pendingTurns?.length === 1, "code reads the compact new file");
    assert.ok(compactManager.listPendingSessions().some((r) => r.id === compactId));
    assert.ok(compactManager.listPendingInputSessions().some((r) => r.id === compactId));
    // Rollback is safe: the previous (indented) writer/reader parses compact JSON the same way.
    assert.deepEqual(JSON.parse(compactRaw), compactRecord);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
