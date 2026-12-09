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
import { Client, type MessageStreamEvent } from "eve/client";
import { startIvaServer } from "eve/core/server";
import { foldHelperSnapshot } from "../agent/lib/helper-snapshot.ts";
import { runReminderTurn } from "./lib/reminder-turn.ts";

interface TempServerContext {
  readonly base: string;
  readonly bearer: string;
  readonly srv: Awaited<ReturnType<typeof startIvaServer>>;
  readonly channelEvents: Array<{
    readonly type: string;
    readonly data: Record<string, unknown>;
  }>;
  readonly close: () => Promise<void>;
}

async function startFixtureServer(opts: {
  readonly mode: "tool-success" | "fail" | "fatal" | "cancel";
}): Promise<TempServerContext> {
  const appDir = mkdtempSync(join(tmpdir(), "iva-stream-boundary-"));
  mkdirSync(join(appDir, "agent", "channels"), { recursive: true });
  mkdirSync(join(appDir, "agent", "tools"), { recursive: true });
  symlinkSync(
    join(process.cwd(), "node_modules"),
    join(appDir, "node_modules"),
  );

  const bearer = "boundary-test-bearer";
  const channelEvents: Array<{
    readonly type: string;
    readonly data: Record<string, unknown>;
  }> = [];

  writeFileSync(
    join(appDir, "agent", "tools", "check_agreements.ts"),
    `import { z } from "zod";
import { defineTool } from "eve/tools";
export default defineTool({
  description: "Check open agreements",
  inputSchema: z.object({ scope: z.string() }),
  async execute({ scope }, ctx) {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 120);
      ctx.abortSignal.addEventListener("abort", () => {
        clearTimeout(t);
        reject(new Error("tool aborted"));
      }, { once: true });
    });
    return { scope, openCount: 2 };
  },
});
`,
    "utf8",
  );

  writeFileSync(
    join(appDir, "agent", "agent.ts"),
    `const mode = ${JSON.stringify(opts.mode)};
let stepCalls = 0;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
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
  modelId: "test-boundary-model",
  supportedUrls: {},
  async doGenerate() {
    return {
      content: [{ type: "text", text: "ok" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 5, text: 5, reasoning: 0 },
      },
      warnings: [],
    };
  },
  async doStream(callOpts) {
    const call = stepCalls++;
    const signal = callOpts?.abortSignal;
    if (mode === "fail") {
      await sleep(100, signal);
      throw new Error("model quota exceeded");
    }
    if (mode === "fatal") {
      await sleep(100, signal);
      throw Object.assign(new Error("provider rejected the request"), { statusCode: 400 });
    }
    if (mode === "cancel") {
      await sleep(10_000, signal);
      throw new Error("should have been aborted");
    }
    if (call === 0) {
      await sleep(100, signal);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({
            type: "tool-call",
            toolCallId: "call-agreements-1",
            toolName: "check_agreements",
            input: JSON.stringify({ scope: "inbox" }),
          });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: {
              inputTokens: { total: 120, noCache: 120, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 20, text: 20, reasoning: 0 },
            },
          });
          controller.close();
        },
      });
      return { stream };
    }
    await sleep(120, signal);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "text-start", id: "t1" });
        controller.enqueue({
          type: "text-delta",
          id: "t1",
          delta: "Договорённости проверены: 2 открытых пункта.",
        });
        controller.enqueue({ type: "text-end", id: "t1" });
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 240, noCache: 240, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 35, text: 35, reasoning: 0 },
          },
        });
        controller.close();
      },
    });
    return { stream };
  },
};

export default {
  model,
  limits: { maxStepsPerTurn: 10 },
};
`,
    "utf8",
  );

  writeFileSync(
    join(appDir, "agent", "channels", "eve.ts"),
    `import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  auth: (req) => {
    const auth = req.headers.get("authorization") ?? "";
    if (auth !== "Bearer ${bearer}") return null;
    return { authenticator: "test-bearer", attributes: {} };
  },
});
`,
    "utf8",
  );

  writeFileSync(
    join(appDir, "agent", "channels", "telegram.ts"),
    `import { defineChannel } from "eve/channels";
const sink = globalThis.__ivaTestChannelEvents;
export default defineChannel({
  adapter: {
    createAdapterContext: ({ state, session }) => ({ state, session }),
  },
  routes: [
    {
      method: "POST",
      path: "/test/tg-send",
      async handler(req, args) {
        const body = await req.json();
        const sess = await args.from("tg-chat-1").send(body.message);
        return Response.json({ sessionId: sess.id });
      },
    },
  ],
  events: {
    "turn.completed": (data) => { sink?.push({ type: "turn.completed", data }); },
    "turn.failed": (data) => { sink?.push({ type: "turn.failed", data }); },
    "turn.cancelled": (data) => { sink?.push({ type: "turn.cancelled", data }); },
    "session.waiting": (data) => { sink?.push({ type: "session.waiting", data }); },
    "session.failed": (data) => { sink?.push({ type: "session.failed", data }); },
  },
});
`,
    "utf8",
  );

  const g = globalThis as Record<string, unknown>;
  g.__ivaTestChannelEvents = channelEvents;

  const prevData = process.env.ASSISTANT_DATA_DIR;
  const prevProbe = process.env.IVA_HEALTH_PROBE;
  process.env.ASSISTANT_DATA_DIR = join(appDir, "data");
  process.env.IVA_HEALTH_PROBE = "1";

  const srv = await startIvaServer({
    rootDir: appDir,
    host: "127.0.0.1",
    port: 0,
  });

  return {
    base: `http://127.0.0.1:${String(srv.port)}`,
    bearer,
    srv,
    channelEvents,
    close: async () => {
      delete g.__ivaTestChannelEvents;
      await srv.close();
      if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
      else process.env.ASSISTANT_DATA_DIR = prevData;
      if (prevProbe === undefined) delete process.env.IVA_HEALTH_PROBE;
      else process.env.IVA_HEALTH_PROBE = prevProbe;
      rmSync(appDir, { recursive: true, force: true });
    },
  };
}

function observeClientEvents(
  observed: MessageStreamEvent[],
  onSessionCreated?: (info: {
    readonly sessionId: string;
    readonly client: Client;
  }) => void,
) {
  return (options: {
    readonly host: string;
    readonly auth: { readonly bearer: () => Promise<string> };
    readonly headers?: Readonly<Record<string, string>>;
  }) => {
    const real = new Client(options);
    return Promise.resolve({
      sessions: {
        create: async (input: { readonly message: string }) => {
          const created = await real.sessions.create(input);
          onSessionCreated?.({
            sessionId: created.response.sessionId,
            client: real,
          });
          const wrappedResponse = {
            sessionId: created.response.sessionId,
            cancel: () => created.response.cancel(),
            async *[Symbol.asyncIterator]() {
              for await (const ev of created.response) {
                observed.push(ev);
                yield ev;
              }
            },
          };
          return {
            response: wrappedResponse,
            session: created.session,
          };
        },
      },
    });
  };
}

test("P1: live long reminder turn with tool call on real iva-core reaches session.waiting and delivers text", async () => {
  const fx = await startFixtureServer({ mode: "tool-success" });
  const observed: MessageStreamEvent[] = [];
  try {
    const turn = await runReminderTurn(
      "Проверь договорённости за последний час",
      {
        host: fx.base,
        auth: { bearer: () => Promise.resolve(fx.bearer) },
      },
      {
        createClient: observeClientEvents(observed),
        inactivityMs: 250,
      },
    );

    assert.equal(turn.status, "waiting");
    assert.equal(turn.cancelled, false);
    assert.equal(turn.message, "Договорённости проверены: 2 открытых пункта.");

    const types = observed.map((e) => e.type);
    const completedIdx = types.indexOf("turn.completed");
    const waitingIdx = types.indexOf("session.waiting");
    assert.ok(
      types.includes("actions.requested"),
      `expected actions.requested in ${JSON.stringify(types)}`,
    );
    assert.ok(
      types.includes("action.result"),
      `expected action.result in ${JSON.stringify(types)}`,
    );
    assert.ok(
      completedIdx >= 0,
      `expected turn.completed in ${JSON.stringify(types)}`,
    );
    assert.ok(
      waitingIdx > completedIdx,
      `expected session.waiting after turn.completed in ${JSON.stringify(types)}`,
    );
  } finally {
    await fx.close();
  }
});

// D7 (T2387): временный сбой модели паркует сессию, как eve (harness/emission.ts:180-198);
// читатель напоминания берёт причину из turn.failed до границы session.waiting.
test("P2a: recoverable model failure on real iva-core emits turn.failed then session.waiting, the reminder reader keeps the cause", async () => {
  const fx = await startFixtureServer({ mode: "fail" });
  const observed: MessageStreamEvent[] = [];
  try {
    const turn = await runReminderTurn(
      "Проверь почту",
      {
        host: fx.base,
        auth: { bearer: () => Promise.resolve(fx.bearer) },
      },
      {
        createClient: observeClientEvents(observed),
      },
    );

    assert.equal(turn.status, "failed");
    assert.equal(turn.cancelled, false);
    assert.match(turn.message ?? "", /model quota exceeded/u);

    const types = observed.map((e) => e.type);
    assert.deepEqual(types.slice(-2), ["turn.failed", "session.waiting"]);
    assert.ok(!types.includes("session.failed"), JSON.stringify(types));
  } finally {
    await fx.close();
  }
});

test("P2c: terminal model failure on real iva-core emits turn.failed then session.failed with the cause", async () => {
  const fx = await startFixtureServer({ mode: "fatal" });
  const observed: MessageStreamEvent[] = [];
  try {
    const turn = await runReminderTurn(
      "Проверь почту",
      { host: fx.base, auth: { bearer: () => Promise.resolve(fx.bearer) } },
      { createClient: observeClientEvents(observed) },
    );
    assert.equal(turn.status, "failed");
    assert.match(turn.message ?? "", /provider rejected the request/u);
    const types = observed.map((e) => e.type);
    assert.deepEqual(types.slice(-2), ["turn.failed", "session.failed"]);
    const sessionFailed = observed[observed.length - 1];
    assert.equal(sessionFailed?.type, "session.failed");
    assert.match(
      String(sessionFailed.data.message),
      /provider rejected the request/u,
    );
  } finally {
    await fx.close();
  }
});

test("P2b: cancelled live turn on real iva-core emits turn.cancelled followed by session.waiting and closes stream cleanly", async () => {
  const fx = await startFixtureServer({ mode: "cancel" });
  const observed: MessageStreamEvent[] = [];
  try {
    const turn = await runReminderTurn(
      "Долгий отменяемый ход",
      {
        host: fx.base,
        auth: { bearer: () => Promise.resolve(fx.bearer) },
      },
      {
        createClient: observeClientEvents(observed, ({ sessionId, client }) => {
          setTimeout(() => {
            void client.sessions.attach(sessionId).cancel({ tasks: true });
          }, 80);
        }),
        inactivityMs: 5_000,
      },
    );

    assert.equal(turn.status, "waiting");
    assert.equal(turn.cancelled, true);

    const types = observed.map((e) => e.type);
    const cancelledIdx = types.indexOf("turn.cancelled");
    const waitingIdx = types.indexOf("session.waiting");
    assert.ok(
      cancelledIdx >= 0,
      `expected turn.cancelled in ${JSON.stringify(types)}`,
    );
    assert.ok(
      waitingIdx > cancelledIdx,
      `expected session.waiting after turn.cancelled in ${JSON.stringify(types)}`,
    );
  } finally {
    await fx.close();
  }
});

test("P3: telegram channel events and helper foldHelperSnapshot receive session boundaries and valid turn sequence", async () => {
  for (const mode of ["tool-success", "fail", "fatal"] as const) {
    const fx = await startFixtureServer({ mode });
    try {
      const res = await fetch(`${fx.base}/test/tg-send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "check" }),
      });
      assert.equal(res.status, 200);
      const { sessionId } = (await res.json()) as { sessionId: string };

      const client = new Client({
        host: fx.base,
        auth: { bearer: fx.bearer },
      });
      const streamEvents: MessageStreamEvent[] = [];
      const streamRes = await fetch(
        `${fx.base}/eve/v1/session/${encodeURIComponent(sessionId)}/stream`,
        { headers: { authorization: `Bearer ${fx.bearer}` } },
      );
      assert.equal(streamRes.status, 200);
      const raw = await streamRes.text();
      for (const line of raw.split("\n")) {
        if (line.trim())
          streamEvents.push(JSON.parse(line) as MessageStreamEvent);
      }

      const streamTypes = streamEvents.map((e) => e.type);
      const channelTypes = fx.channelEvents.map((e) => e.type);
      if (mode === "tool-success") {
        assert.ok(
          streamTypes.includes("session.waiting"),
          `stream=${JSON.stringify(streamTypes)}`,
        );
        assert.ok(
          channelTypes.includes("turn.completed"),
          `channel=${JSON.stringify(channelTypes)}`,
        );
        assert.ok(
          channelTypes.includes("session.waiting"),
          `channel=${JSON.stringify(channelTypes)}`,
        );
      } else {
        // Временный сбой паркует сессию, терминальный хоронит её (D7, T2387).
        const boundary = mode === "fail" ? "session.waiting" : "session.failed";
        assert.deepEqual(streamTypes.slice(-2), ["turn.failed", boundary]);
        assert.deepEqual(channelTypes, ["turn.failed", boundary]);
      }

      const snap = await client.sessions.attach(sessionId).snapshot();
      const folded = foldHelperSnapshot(snap.events);
      assert.equal(folded.ended, true);
      if (mode === "tool-success") {
        assert.equal(folded.outcome, "done");
        assert.equal(
          folded.text,
          "Договорённости проверены: 2 открытых пункта.",
        );
      } else {
        assert.equal(folded.outcome, "failed");
        assert.match(
          folded.reason ?? "",
          mode === "fail"
            ? /model quota exceeded/u
            : /provider rejected the request/u,
        );
      }
    } finally {
      await fx.close();
    }
  }
});

test("P1/P3: replayed completed stream and second follow-up turn on same session both reach session.waiting without hanging", async () => {
  const fx = await startFixtureServer({ mode: "tool-success" });
  try {
    const client = new Client({
      host: fx.base,
      auth: { bearer: fx.bearer },
    });
    const created = await client.sessions.create({ message: "turn 1" });
    // Wait until turn 1 finishes completely before connecting GET /stream (replay path)
    await new Promise((resolve) => setTimeout(resolve, 450));
    const replayed: MessageStreamEvent[] = [];
    for await (const ev of created.response) {
      replayed.push(ev);
    }
    const replayedTypes = replayed.map((e) => e.type);
    assert.ok(
      replayedTypes.includes("session.waiting"),
      `replayed stream missing session.waiting: ${JSON.stringify(replayedTypes)}`,
    );

    // Second turn on the same session must wait for turn 2's session.waiting
    const turn2Stream = await created.session.send("turn 2");
    const turn2Events: MessageStreamEvent[] = [];
    for await (const ev of turn2Stream) {
      turn2Events.push(ev);
    }
    const waitingCount = turn2Events.filter(
      (e) => e.type === "session.waiting",
    ).length;
    assert.equal(
      waitingCount,
      2,
      `expected 2 session.waiting boundaries across 2 turns, got ${String(waitingCount)} in ${JSON.stringify(turn2Events.map((e) => e.type))}`,
    );
  } finally {
    await fx.close();
  }
});
