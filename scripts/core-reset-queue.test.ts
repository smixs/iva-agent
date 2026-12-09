/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// Обещание eve (R290 I-78 / T2439): /new идёт по порядку с ходами сессии
// (execution/parked-delivery-wait.ts:113-115). Ход, ждавший в очереди сессии, после сброса не
// просыпается на сброшенной записи и не падает «Session … not found» в журнал, а кончается
// видимым session.completed; поздний sessions.save активного хода файл сброшенной сессии не
// воскрешает.
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startIvaServer } from "eve/core/server";

const SERVER_AGENT = `const ctrl = globalThis.__ivaResetQueueCtrl;
const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const model = {
  specificationVersion: "v3",
  provider: "test",
  modelId: "reset-queue",
  supportedUrls: {},
  async doGenerate() {
    throw new Error("unexpected doGenerate");
  },
  async doStream(options) {
    ctrl.calls += 1;
    if (ctrl.calls === 1) {
      await new Promise((_resolve, reject) => {
        const fail = () => reject(options.abortSignal?.reason ?? new Error("aborted"));
        if (options.abortSignal?.aborted) fail();
        options.abortSignal?.addEventListener("abort", fail, { once: true });
      });
    }
    const stream = new ReadableStream({
      start(c) {
        c.enqueue({ type: "text-start", id: "t1" });
        c.enqueue({ type: "text-delta", id: "t1", delta: "queued-reply" });
        c.enqueue({ type: "text-end", id: "t1" });
        c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
        c.close();
      },
    });
    return { stream };
  },
};
export default { limits: { maxStepsPerTurn: 2 }, model };
`;

const SERVER_CHANNEL = `import { defineChannel } from "eve/channels";
const ctrl = globalThis.__ivaResetQueueCtrl;
const track = (type) => () => { ctrl.events.push(type); };
export default defineChannel({
  adapter: { createAdapterContext: ({ state, session }) => ({ state, session }) },
  routes: [
    {
      method: "POST",
      path: "/test/send",
      async handler(req, args) {
        const sess = await args.from("tg-reset-queue").send((await req.json()).message, { turnPolicy: "queue" });
        return Response.json({ sessionId: sess.id });
      },
    },
    {
      method: "POST",
      path: "/test/reset",
      async handler(_req, args) {
        return Response.json(await args.from("tg-reset-queue").reset());
      },
    },
  ],
  events: {
    "turn.started": track("turn.started"),
    "turn.cancelled": track("turn.cancelled"),
    "turn.completed": track("turn.completed"),
    "turn.failed": track("turn.failed"),
    "session.waiting": track("session.waiting"),
    "session.completed": track("session.completed"),
  },
});
`;

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test("startIvaServer: /new with a turn queued behind the active one drops it visibly and leaves no session file", async () => {
  const appDir = mkdtempSync(join(tmpdir(), "iva-reset-queue-"));
  mkdirSync(join(appDir, "agent", "channels"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(appDir, "node_modules"));
  writeFileSync(join(appDir, "agent", "agent.ts"), SERVER_AGENT);
  writeFileSync(join(appDir, "agent", "channels", "telegram.ts"), SERVER_CHANNEL);

  const ctrl = { calls: 0, events: [] as string[] };
  const g = globalThis as Record<string, unknown>;
  g.__ivaResetQueueCtrl = ctrl;
  const prevDir = process.env.ASSISTANT_DATA_DIR;
  const dataDir = join(appDir, "data");
  process.env.ASSISTANT_DATA_DIR = dataDir;
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" "));
  };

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

    const { sessionId } = await post("/test/send", { message: "U1" });
    for (let i = 0; i < 200 && ctrl.calls < 1; i++) await wait(10);
    assert.equal(ctrl.calls, 1, "turn 1 is in its model call");
    await post("/test/send", { message: "U2 queued behind turn 1" });

    const sessionFile = join(dataDir, "sessions", `${String(sessionId)}.json`);
    assert.equal(existsSync(sessionFile), true, "session file exists before /new");

    const resetRes = await post("/test/reset", {});
    const fileRightAfterReset = existsSync(sessionFile);

    for (let i = 0; i < 200 && ctrl.events.length < 4; i++) await wait(10);
    await wait(50);

    // Одна сводка, чтобы на базе было видно все расхождения сразу.
    assert.deepEqual(
      {
        reset: resetRes.status,
        fileRightAfterReset,
        fileAfterSettle: existsSync(sessionFile)
          ? `resurrected: ${readFileSync(sessionFile, "utf8").slice(0, 120)}`
          : false,
        modelCalls: ctrl.calls,
        notFoundErrors: errors.filter((e) => /not found/u.test(e)),
        channelEvents: ctrl.events,
      },
      {
        reset: "reset",
        fileRightAfterReset: false,
        fileAfterSettle: false,
        modelCalls: 1,
        notFoundErrors: [],
        // Активный ход кончается отменой, ход из очереди — видимым session.completed.
        channelEvents: ["turn.started", "turn.cancelled", "session.waiting", "session.completed"],
      },
    );
  } finally {
    console.error = origError;
    await srv.close();
    delete g.__ivaResetQueueCtrl;
    if (prevDir === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevDir;
    rmSync(appDir, { recursive: true, force: true });
  }
});
