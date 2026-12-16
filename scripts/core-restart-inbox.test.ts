/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// Обещание eve (R290 I-11 / T2468): сообщение, принятое send() за идущим ходом,
// сохраняется в записи сессии до ответа accepted и после перезапуска процесса
// доигрывается ровно один раз; обычный путь и уже обработанные сообщения не дублируются.
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const TS_HOOKS_URL = pathToFileURL(
  resolve(process.cwd(), "scripts/lib/ts-esm-hooks.ts"),
).href;

interface LoggedEvent {
  readonly type: string;
  readonly turnId?: string;
  readonly message?: string;
  readonly text?: string;
}

interface SessionSnapshot {
  readonly id: string;
  readonly status: string;
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>;
  readonly pendingTurns?: ReadonlyArray<{ readonly id: string; readonly message: unknown }>;
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function readNdjson<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

async function waitUntil(what: string, cond: () => boolean, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await wait(20);
  }
  throw new Error(`timeout waiting for ${what}`);
}

function makeFixtureApp(firstDelayMs: number, nextDelayMs = 20): string {
  const appDir = mkdtempSync(join(tmpdir(), "iva-restart-inbox-"));
  mkdirSync(join(appDir, "agent", "channels"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(appDir, "node_modules"));
  const file = (name: string) => JSON.stringify(join(appDir, name));

  writeFileSync(
    join(appDir, "agent", "agent.ts"),
    `import { appendFileSync, existsSync, readFileSync } from "node:fs";
const callsFile = ${file("calls.log")};
const userTexts = (prompt) =>
  (prompt ?? [])
    .filter((m) => m.role === "user")
    .map((m) =>
      typeof m.content === "string"
        ? m.content
        : m.content.map((p) => p.text ?? "").join(""),
    );
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });
}
const model = {
  specificationVersion: "v3",
  provider: "test",
  modelId: "restart-inbox",
  supportedUrls: {},
  async doGenerate() {
    throw new Error("unexpected doGenerate");
  },
  async doStream(opts) {
    const texts = userTexts(opts.prompt);
    const seenBefore = existsSync(callsFile)
      ? readFileSync(callsFile, "utf8").split("\\n").filter(Boolean).length
      : 0;
    appendFileSync(callsFile, JSON.stringify(texts) + "\\n");
    const delayMs = seenBefore === 0 ? ${String(firstDelayMs)} : ${String(nextDelayMs)};
    await sleep(delayMs, opts.abortSignal);
    const reply = "reply:" + (texts[texts.length - 1] ?? "");
    const stream = new ReadableStream({
      start(c) {
        c.enqueue({ type: "text-start", id: "t1" });
        c.enqueue({ type: "text-delta", id: "t1", delta: reply });
        c.enqueue({ type: "text-end", id: "t1" });
        c.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
        });
        c.close();
      },
    });
    return { stream };
  },
};
export default { model, limits: { maxStepsPerTurn: 2 } };
`,
  );

  writeFileSync(
    join(appDir, "agent", "channels", "telegram.ts"),
    `import { appendFileSync } from "node:fs";
import { defineChannel } from "eve/channels";
const eventsFile = ${file("events.log")};
const logEvent = (type) => (data) => {
  appendFileSync(
    eventsFile,
    JSON.stringify({
      type,
      turnId: data?.turnId,
      message: data?.message,
      text: data?.text,
    }) + "\\n",
  );
};
export default defineChannel({
  adapter: { createAdapterContext: ({ state, session }) => ({ state, session }) },
  routes: [
    {
      method: "POST",
      path: "/test/send",
      async handler(req, args) {
        const body = await req.json();
        const sess = await args
          .from("chat-restart-inbox")
          .send(body.message, { turnPolicy: body.policy ?? "queue" });
        return Response.json({ sessionId: sess.id });
      },
    },
  ],
  events: {
    "turn.started": logEvent("turn.started"),
    "message.completed": logEvent("message.completed"),
    "turn.completed": logEvent("turn.completed"),
    "turn.cancelled": logEvent("turn.cancelled"),
    "turn.failed": logEvent("turn.failed"),
  },
});
`,
  );

  writeFileSync(
    join(appDir, "serve.ts"),
    `import ${JSON.stringify(TS_HOOKS_URL)};
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startIvaServer } from "eve/core/server";
const appDir = process.argv[2];
process.env.ASSISTANT_DATA_DIR = join(appDir, "data");
process.env.IVA_HEALTH_PROBE = "1";
const srv = await startIvaServer({ rootDir: appDir, host: "127.0.0.1", port: 0 });
writeFileSync(join(appDir, "port"), String(srv.port));
setInterval(() => undefined, 1 << 30);
`,
  );

  return appDir;
}

interface ServerProc {
  readonly child: ChildProcess;
  readonly base: string;
  readonly stdout: () => string;
  readonly stderr: () => string;
  readonly killHard: () => Promise<void>;
}

async function startChildServer(appDir: string): Promise<ServerProc> {
  rmSync(join(appDir, "port"), { force: true });
  let out = "";
  let err = "";
  const child = spawn(process.execPath, [join(appDir, "serve.ts"), appDir], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (d: Buffer) => {
    out += d.toString("utf8");
  });
  child.stderr?.on("data", (d: Buffer) => {
    err += d.toString("utf8");
  });
  await waitUntil(
    "server port",
    () => existsSync(join(appDir, "port")) || child.exitCode !== null,
    15_000,
  );
  if (child.exitCode !== null) {
    throw new Error(`server exited early (${String(child.exitCode)}): ${err}`);
  }
  const port = readFileSync(join(appDir, "port"), "utf8").trim();
  const killHard = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolveExit) => {
      child.once("exit", () => resolveExit());
    });
    child.kill("SIGKILL");
    await exited;
  };
  return {
    child,
    base: `http://127.0.0.1:${port}`,
    stdout: () => out,
    stderr: () => err,
    killHard,
  };
}

async function postSend(
  base: string,
  message: string,
  policy: "queue" | "steer" = "queue",
): Promise<string> {
  const res = await fetch(`${base}/test/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, policy }),
  });
  assert.equal(res.ok, true, `send ${message}: HTTP ${String(res.status)}`);
  const body = (await res.json()) as { sessionId: string };
  return body.sessionId;
}

function readSession(appDir: string, sessionId: string): SessionSnapshot {
  return JSON.parse(
    readFileSync(join(appDir, "data", "sessions", `${sessionId}.json`), "utf8"),
  ) as SessionSnapshot;
}

test("P1: message accepted behind active turn survives SIGKILL and runs once after cold restart", async () => {
  const appDir = makeFixtureApp(5000, 20);
  let proc: ServerProc | null = null;
  try {
    proc = await startChildServer(appDir);
    const sessionId = await postSend(proc.base, "m1", "queue");
    await waitUntil(
      "m1 model call started",
      () => readNdjson<string[]>(join(appDir, "calls.log")).length >= 1,
    );

    // m2 принят, пока m1 идёт; send() вернул accepted.
    await postSend(proc.base, "m2", "queue");
    const beforeCrash = readSession(appDir, sessionId);
    assert.equal(
      beforeCrash.pendingTurns?.length ?? 0,
      1,
      "m2 must be persisted in pendingTurns before accepted returns",
    );
    assert.equal(beforeCrash.pendingTurns?.[0]?.message, "m2");

    await proc.killHard();

    // Холодный старт: никто новых сообщений не шлёт, сервер сам доигрывает m2.
    proc = await startChildServer(appDir);
    await waitUntil(
      "m2 turn completed after restart",
      () =>
        readNdjson<LoggedEvent>(join(appDir, "events.log")).some(
          (e) => e.type === "turn.completed",
        ),
      5000,
    );
    await wait(150);

    const calls = readNdjson<string[]>(join(appDir, "calls.log"));
    const events = readNdjson<LoggedEvent>(join(appDir, "events.log"));
    const replies = events
      .filter((e) => e.type === "message.completed")
      .map((e) => e.message ?? e.text ?? "");
    const afterResume = readSession(appDir, sessionId);

    assert.deepEqual(calls, [["m1"], ["m1", "m2"]]);
    assert.deepEqual(replies, ["reply:m2"]);
    assert.equal(
      events.filter((e) => e.type === "turn.completed").length,
      1,
      "m2 completes once",
    );
    assert.equal(afterResume.pendingTurns, undefined, "pendingTurns cleared after resume");
    assert.match(
      proc.stdout(),
      new RegExp(`\\[iva-core\\] resumed 1 pending turn\\(s\\) for session ${sessionId} after restart`),
    );
  } finally {
    await proc?.killHard();
    rmSync(appDir, { recursive: true, force: true });
  }
});

test("P1 FIFO: multiple messages accepted behind active turn survive restart in order in one coalesced turn", async () => {
  const appDir = makeFixtureApp(5000, 20);
  let proc: ServerProc | null = null;
  try {
    proc = await startChildServer(appDir);
    const sessionId = await postSend(proc.base, "m1", "queue");
    await waitUntil(
      "m1 model call started",
      () => readNdjson<string[]>(join(appDir, "calls.log")).length >= 1,
    );

    await postSend(proc.base, "m2", "queue");
    await postSend(proc.base, "m3", "queue");
    await proc.killHard();

    proc = await startChildServer(appDir);
    await waitUntil(
      "coalesced m2 and m3 turn completed after restart",
      () =>
        readNdjson<LoggedEvent>(join(appDir, "events.log")).some(
          (e) => e.type === "turn.completed",
        ),
      5000,
    );
    await wait(150);

    const calls = readNdjson<string[]>(join(appDir, "calls.log"));
    const replies = readNdjson<LoggedEvent>(join(appDir, "events.log"))
      .filter((e) => e.type === "message.completed")
      .map((e) => e.message ?? e.text ?? "");
    const afterResume = readSession(appDir, sessionId);

    assert.deepEqual(calls, [["m1"], ["m1", "m2", "m3"]]);
    assert.deepEqual(replies, ["reply:m3"]);
    assert.equal(
      readNdjson<LoggedEvent>(join(appDir, "events.log")).filter(
        (e) => e.type === "turn.completed",
      ).length,
      1,
      "m2 and m3 complete as one coalesced turn",
    );
    assert.equal(afterResume.pendingTurns, undefined);
  } finally {
    await proc?.killHard();
    rmSync(appDir, { recursive: true, force: true });
  }
});

test("P2 + P3: normal queued path runs m2 once and completed messages do not replay after restart", async () => {
  const appDir = makeFixtureApp(200, 20);
  let proc: ServerProc | null = null;
  try {
    proc = await startChildServer(appDir);
    const sessionId = await postSend(proc.base, "m1", "queue");
    await waitUntil(
      "m1 model call started",
      () => readNdjson<string[]>(join(appDir, "calls.log")).length >= 1,
    );
    await postSend(proc.base, "m2", "queue");

    await waitUntil(
      "both turns completed without restart",
      () =>
        readNdjson<LoggedEvent>(join(appDir, "events.log")).filter(
          (e) => e.type === "turn.completed",
        ).length >= 2,
      5000,
    );
    await wait(100);

    const callsBeforeRestart = readNdjson<string[]>(join(appDir, "calls.log"));
    assert.deepEqual(callsBeforeRestart, [["m1"], ["m1", "m2"]]);
    assert.equal(readSession(appDir, sessionId).pendingTurns, undefined);

    // P3: перезапуск после завершения m1 и m2 не должен запускать ни одного хода повторно.
    await proc.killHard();
    proc = await startChildServer(appDir);
    await wait(400);

    const callsAfterRestart = readNdjson<string[]>(join(appDir, "calls.log"));
    assert.deepEqual(callsAfterRestart, [["m1"], ["m1", "m2"]]);
    assert.equal(
      readNdjson<LoggedEvent>(join(appDir, "events.log")).filter(
        (e) => e.type === "turn.completed",
      ).length,
      2,
    );
  } finally {
    await proc?.killHard();
    rmSync(appDir, { recursive: true, force: true });
  }
});
