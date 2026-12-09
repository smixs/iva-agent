/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// Воспроизведение находок specs/SessionTurn.tla на настоящем iva-core (T2337).
// Каждый тест проходит, пока находка есть в коде: он проверяет поведение iva-core,
// которое расходится с обещанием eve. Когда находку исправят, тест упадёт — это знак
// перевести её в «исправлено» в session-turn.md и сдвинуть коммит сверки скилла.
// Запуск из корня репозитория:
//   node --test docs/state-machines/findings/session-turn.repro.test.ts
import "../../../scripts/lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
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
import { join } from "node:path";
import test from "node:test";
import { Client } from "eve/client";
import { startIvaServer } from "eve/core/server";

type FixtureOptions = {
  mode: "stop" | "tools" | "fail" | "slow";
  maxSteps?: number;
  throwingInstruction?: boolean;
};
type Ev = { type: string; data?: Record<string, unknown> };

// Поднимает iva-core с тестовой моделью.
async function startFixture(opts: FixtureOptions) {
  const appDir = mkdtempSync(join(tmpdir(), "iva-session-turn-repro-"));
  for (const dir of ["channels", "tools", "instructions"]) {
    mkdirSync(join(appDir, "agent", dir), { recursive: true });
  }
  symlinkSync(
    join(process.cwd(), "node_modules"),
    join(appDir, "node_modules"),
  );
  const bearer = "session-turn-repro";
  writeFileSync(
    join(appDir, "agent", "tools", "noop.ts"),
    `import { z } from "zod";
import { defineTool } from "eve/tools";
export default defineTool({
  description: "noop",
  inputSchema: z.object({}),
  async execute() { return { ok: true }; },
});
`,
  );
  writeFileSync(
    join(appDir, "agent", "agent.ts"),
    `const mode = ${JSON.stringify(opts.mode)};
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); }, { once: true });
  });
}
function textStream(text) {
  return new ReadableStream({ start(c) {
    c.enqueue({ type: "text-start", id: "t" });
    c.enqueue({ type: "text-delta", id: "t", delta: text });
    c.enqueue({ type: "text-end", id: "t" });
    c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
    c.close();
  } });
}
let calls = 0;
const model = {
  specificationVersion: "v3", provider: "test", modelId: "repro-model", supportedUrls: {},
  async doGenerate() { throw new Error("not used"); },
  async doStream(o) {
    const n = calls++;
    if (mode === "fail") { await sleep(20, o?.abortSignal); throw new Error("invalid api key"); }
    if (mode === "slow") await sleep(400, o?.abortSignal);
    if (mode === "tools") {
      return { stream: new ReadableStream({ start(c) {
        c.enqueue({ type: "tool-call", toolCallId: "call-" + n, toolName: "noop", input: "{}" });
        c.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage });
        c.close();
      } }) };
    }
    return { stream: textStream("answer " + n) };
  },
};
export default { model, limits: { maxStepsPerTurn: ${String(opts.maxSteps ?? 10)} } };
`,
  );
  // Канал как у Telegram: свой роут приёма и сброса, обработчик session.waiting.
  writeFileSync(
    join(appDir, "agent", "channels", "chat.ts"),
    `import { defineChannel } from "eve/channels";
export default defineChannel({
  adapter: { createAdapterContext: ({ state, session }) => ({ state, session }) },
  routes: [
    { method: "POST", path: "/repro/send", async handler(req, args) {
        const s = await args.from("chat-1").send((await req.json()).message);
        return Response.json({ sessionId: s.id });
    } },
    { method: "POST", path: "/repro/reset", async handler(_req, args) {
        return Response.json(await args.from("chat-1").reset());
    } },
  ],
  events: { "session.waiting": () => {} },
});
`,
  );
  if (opts.throwingInstruction) {
    // Синхронный бросок резолвера turn.started: server.ts:155 ловит только отказ промиса.
    writeFileSync(
      join(appDir, "agent", "instructions", "boom.ts"),
      `import { defineDynamic } from "eve/instructions";
let calls = 0;
export default defineDynamic({ events: { "turn.started": () => {
  if (calls++ === 0) throw new Error("boom");
  return null;
} } });
`,
    );
  }
  writeFileSync(
    join(appDir, "agent", "channels", "eve.ts"),
    `import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  auth: (req) => req.headers.get("authorization") === "Bearer ${bearer}"
    ? { authenticator: "repro", attributes: {} } : null,
});
`,
  );
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const prevProbe = process.env.IVA_HEALTH_PROBE;
  const dataDir = join(appDir, "data");
  process.env.ASSISTANT_DATA_DIR = dataDir;
  process.env.IVA_HEALTH_PROBE = "1";
  const srv = await startIvaServer({
    rootDir: appDir,
    host: "127.0.0.1",
    port: 0,
  });
  const base = `http://127.0.0.1:${String(srv.port)}`;
  return {
    base,
    bearer,
    dataDir,
    client: new Client({ host: base, auth: { bearer } }),
    close: async () => {
      await srv.close();
      if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
      else process.env.ASSISTANT_DATA_DIR = prevData;
      if (prevProbe === undefined) delete process.env.IVA_HEALTH_PROBE;
      else process.env.IVA_HEALTH_PROBE = prevProbe;
      rmSync(appDir, { recursive: true, force: true });
    },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function drain(stream: AsyncIterable<Ev>): Promise<Ev[]> {
  const out: Ev[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

type Fixture = Awaited<ReturnType<typeof startFixture>>;

async function snapshot(
  fx: Fixture,
  sessionId: string,
): Promise<{ events: Ev[]; status: string }> {
  const res = await fetch(`${fx.base}/eve/v1/session/${sessionId}/snapshot`, {
    headers: { authorization: `Bearer ${fx.bearer}` },
  });
  return (await res.json()) as { events: Ev[]; status: string };
}

const types = (evs: readonly Ev[]) => evs.map((e) => e.type);
const data = (e: Ev | undefined): Record<string, unknown> => e?.data ?? {};

test("F1 F2 F3: model failure gives turn.failed + session.failed without step.failed, and the session runs the next turn", async () => {
  const fx = await startFixture({ mode: "fail" });
  try {
    const created = await fx.client.sessions.create({ message: "turn 1" });
    const first = await drain(created.response);
    // F1: eve emission.ts:140-160 шлёт step.failed перед turn.failed; iva-core server.ts:633-655 — нет.
    assert.ok(
      !types(first).includes("step.failed"),
      JSON.stringify(types(first)),
    );
    // F2: ошибка ключа и временная ошибка одинаково кончаются session.failed.
    assert.deepEqual(types(first).slice(-2), ["turn.failed", "session.failed"]);
    // F3: после session.failed та же сессия принимает и исполняет следующий ход.
    const again = await created.session.send("turn 2");
    const second = await drain(again);
    const failedAt = types(second).indexOf("session.failed");
    const startedAfter = types(second).lastIndexOf("turn.started");
    assert.ok(
      failedAt >= 0 && startedAfter > failedAt,
      JSON.stringify(types(second)),
    );
  } finally {
    await fx.close();
  }
});

test("F4 F5: a turn that runs out of steps ends turn.completed after a tool-calls step, without reason step-limit", async () => {
  const fx = await startFixture({ mode: "tools", maxSteps: 2 });
  try {
    const created = await fx.client.sessions.create({ message: "work" });
    const evs = await drain(created.response);
    const steps = evs.filter((e) => e.type === "step.completed");
    assert.equal(steps.length, 2);
    // F4: последний шаг кончился вызовом инструмента, итога нет (tool-loop.ts:230, :481).
    assert.equal(data(steps.at(-1)).finishReason, "tool-calls");
    assert.ok(!types(evs).includes("message.completed"));
    // F5: turn.completed без reason "step-limit" (server.ts:597-607).
    const done = evs.find((e) => e.type === "turn.completed");
    assert.equal(data(done).reason, undefined);
    assert.equal(types(evs).at(-1), "session.waiting");
  } finally {
    await fx.close();
  }
});

test("F6 F7 F8: no session.started, no message.received, turn_0 carries sequence 1", async () => {
  const fx = await startFixture({ mode: "stop" });
  try {
    const created = await fx.client.sessions.create({ message: "hi" });
    const evs = await drain(created.response);
    assert.equal(types(evs)[0], "turn.started"); // F6
    assert.ok(!types(evs).includes("session.started")); // F6
    assert.ok(!types(evs).includes("message.received")); // F7
    const started = evs[0];
    assert.equal(data(started).turnId, "turn_0"); // F8
    assert.equal(data(started).sequence, 1); // F8: eve emission.ts:83 — turn_<sequence>
  } finally {
    await fx.close();
  }
});

test("F9: the stream of the second send replays the first turn", async () => {
  const fx = await startFixture({ mode: "stop" });
  try {
    const created = await fx.client.sessions.create({ message: "turn 1" });
    await drain(created.response);
    const second = await created.session.send("turn 2");
    const evs = await drain(second);
    const turnIds = new Set(evs.map((e) => data(e).turnId).filter(Boolean));
    assert.deepEqual([...turnIds].sort(), ["turn_0", "turn_1"]);
    assert.equal(types(evs).filter((t) => t === "session.waiting").length, 2);
  } finally {
    await fx.close();
  }
});

test("F10: cancel of a live turn answers cancelling, not accepted", async () => {
  const fx = await startFixture({ mode: "slow" });
  try {
    const created = await fx.client.sessions.create({ message: "slow" });
    await sleep(100);
    const res = await fetch(
      `${fx.base}/eve/v1/session/${created.response.sessionId}/cancel`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${fx.bearer}`,
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    const body = (await res.json()) as { status: string };
    // helper-tick.ts:131-133 и telegram-cancel-client.ts:48-54 принимают только accepted | no_active_turn.
    assert.equal(body.status, "cancelling");
    await drain(created.response);
  } finally {
    await fx.close();
  }
});

test("F11: a synchronous throw on turn.started leaves the turn without an end, status running, the stream open until the next turn closes it", async () => {
  const fx = await startFixture({ mode: "stop", throwingInstruction: true });
  try {
    const created = await fx.client.sessions.create({ message: "hi" });
    const sessionId = created.response.sessionId;
    await sleep(300);
    const snap = await snapshot(fx, sessionId);
    assert.deepEqual(types(snap.events), ["turn.started"]);
    assert.equal(snap.status, "running");
    // Поток ждёт границу, которой не будет: status running (server.ts:1070-1077, :1094-1106).
    const seen: Ev[] = [];
    const reading = (async () => {
      for await (const ev of created.response) seen.push(ev);
      return "closed";
    })();
    const raced = await Promise.race([
      reading,
      sleep(1_000).then(() => "still open"),
    ]);
    assert.equal(raced, "still open");
    // Контрпример 3: второй ход той же сессии закрывает поток первого своей границей.
    await created.session.send("turn 2");
    assert.equal(await reading, "closed");
    const last = seen.at(-1);
    assert.equal(last?.type, "session.waiting");
    assert.equal(data(last).turnId, "turn_1");
    assert.ok(
      !seen.some(
        (e) =>
          e.type.startsWith("turn.") &&
          e.type !== "turn.started" &&
          data(e).turnId === "turn_0",
      ),
    );
  } finally {
    await fx.close();
  }
});

test("F12: reset in the middle of a channel turn leaves a session file with status reset", async () => {
  const fx = await startFixture({ mode: "slow" });
  try {
    const post = (path: string, body: object) =>
      fetch(`${fx.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }).then(
        (r) => r.json() as Promise<{ sessionId: string; status: string }>,
      );
    const { sessionId } = await post("/repro/send", { message: "slow" });
    await sleep(100);
    // sessions.ts:243-259 удаляет файл сразу; отменённый ход кончается turn.cancelled +
    // session.waiting, и обработчик канала сохраняет запись снова (server.ts:408).
    assert.equal((await post("/repro/reset", {})).status, "reset");
    const file = join(fx.dataDir, "sessions", `${sessionId}.json`);
    await sleep(300);
    assert.ok(existsSync(file), "ghost file expected");
    const stored = JSON.parse(readFileSync(file, "utf8")) as {
      status: string;
    };
    assert.equal(stored.status, "reset");
  } finally {
    await fx.close();
  }
});
