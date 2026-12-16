// Повтор контрпримеров SessionInbox.tla (F1–F4) на настоящем iva-core этой ветки.
// Не тест CI: лежит вне agent/ scripts/ services/ и печатает REPRODUCED, когда код ведёт себя
// так, как показал контрпример модели (то есть обещание eve нарушено). Код продукта не трогает.
//
// Запуск из корня репозитория с установленными зависимостями (npm ci):
//   node specs/repro/session-inbox-repro.ts            # все случаи
//   node specs/repro/session-inbox-repro.ts F1         # один случай
// F1–F4 — находки: ожидается REPRODUCED. H1–H3 — обещания, которые код держит: ожидается HOLDS.
// Выход 0 — всё как ожидалось; 1 — NOT REPRODUCED или BROKEN (код изменился: сверить модель,
// docs/state-machines/findings/inbox.md и скилл specs/skills/iva-verify-inbox).
//
// Сервер iva-core идёт в дочернем процессе (startIvaServer из eve/core/server); F1 убивает его
// SIGKILL, как сбой процесса. Модель — фикстура: пишет, какие сообщения владельца видел каждый
// вызов, и ждёт заданное время. Канал — фикстура с одним маршрутом send(message, turnPolicy).
import "../../scripts/lib/ts-esm-hooks.ts";
import { spawn, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const SELF = fileURLToPath(import.meta.url);

// ---------- фикстура приложения ----------
type AppMode = { delayMs: number; firstTurnInstructionDelayMs?: number };
type Case = { id: string; title: string; run: () => Promise<string | null> };
type LoggedEvent = { type: string; turnId?: string };

function makeApp(mode: AppMode): string {
  const appDir = mkdtempSync(join(tmpdir(), "iva-inbox-repro-"));
  mkdirSync(join(appDir, "agent", "channels"), { recursive: true });
  mkdirSync(join(appDir, "agent", "instructions"), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(appDir, "node_modules"));
  const log = (name: string) => JSON.stringify(join(appDir, name));
  writeFileSync(
    join(appDir, "agent", "agent.ts"),
    `import { appendFileSync } from "node:fs";
const delayMs = ${String(mode.delayMs)};
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(new Error("aborted")); }, { once: true });
  });
}
const userTexts = (prompt) => (prompt ?? []).filter((m) => m.role === "user").map((m) =>
  typeof m.content === "string" ? m.content : m.content.map((p) => p.text ?? "").join(""));
const model = {
  specificationVersion: "v3", provider: "test", modelId: "inbox-repro", supportedUrls: {},
  async doGenerate() { throw new Error("not used"); },
  async doStream(opts) {
    appendFileSync(${log("calls.log")}, JSON.stringify(userTexts(opts.prompt)) + "\\n");
    globalThis.__inboxActive = (globalThis.__inboxActive ?? 0) + 1;
    appendFileSync(${log("active.log")}, String(globalThis.__inboxActive) + "\\n");
    try { await sleep(delayMs, opts.abortSignal); } finally { globalThis.__inboxActive -= 1; }
    const stream = new ReadableStream({ start(c) {
      c.enqueue({ type: "text-start", id: "t" });
      c.enqueue({ type: "text-delta", id: "t", delta: "ответ" });
      c.enqueue({ type: "text-end", id: "t" });
      c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                 outputTokens: { total: 1, text: 1, reasoning: 0 } } });
      c.close();
    } });
    return { stream };
  },
};
export default { model, limits: { maxStepsPerTurn: 3 } };
`,
  );
  if (mode.firstTurnInstructionDelayMs !== undefined) {
    // Пролог хода ждёт динамические инструкции без проверки отмены (server.ts:526-527):
    // так ход, которому уже послан abort, остаётся «идущим» заданное время.
    writeFileSync(
      join(appDir, "agent", "instructions", "slow.ts"),
      `import { defineDynamic } from "eve/instructions";
let first = true;
export default defineDynamic({ events: { "turn.started": async () => {
  if (first) { first = false; await new Promise((r) => setTimeout(r, ${String(mode.firstTurnInstructionDelayMs)})); }
  return null;
} } });
`,
    );
  }
  writeFileSync(
    join(appDir, "agent", "channels", "telegram.ts"),
    `import { appendFileSync } from "node:fs";
import { defineChannel } from "eve/channels";
const ev = (type) => (data) => { appendFileSync(${log("events.log")}, JSON.stringify({ type, turnId: data?.turnId }) + "\\n"); };
export default defineChannel({
  adapter: { createAdapterContext: ({ state, session }) => ({ state, session }) },
  routes: [{
    method: "POST", path: "/test/send",
    async handler(req, args) {
      const body = await req.json();
      const opts = body.policy ? { turnPolicy: body.policy } : {};
      const s = await args.from("chat-1").send(body.message, opts);
      return Response.json({ sessionId: s.id });
    },
  }, {
    method: "POST", path: "/test/cancel",
    async handler(_req, args) { return Response.json(await args.from("chat-1").cancel()); },
  }],
  events: {
    "turn.started": ev("turn.started"), "turn.completed": ev("turn.completed"),
    "turn.cancelled": ev("turn.cancelled"), "turn.failed": ev("turn.failed"),
  },
});
`,
  );
  return appDir;
}

// ---------- помощники ----------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lines = <T>(file: string): T[] =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as T)
    : [];
const events = (app: string) => lines<LoggedEvent>(join(app, "events.log"));
const calls = (app: string) => lines<string[]>(join(app, "calls.log"));

async function until(what: string, cond: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await sleep(25);
  }
  throw new Error(`timeout waiting for ${what}`);
}

async function serve(
  app: string,
): Promise<{ child: ChildProcess; base: string }> {
  rmSync(join(app, "port"), { force: true });
  const child = spawn(process.execPath, [SELF, "--serve", app], {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr?.on("data", (d: Buffer) =>
    appendFileSync(join(app, "server.err"), d),
  );
  await until("server port", () => existsSync(join(app, "port")), 20000);
  return {
    child,
    base: `http://127.0.0.1:${readFileSync(join(app, "port"), "utf8")}`,
  };
}

async function send(base: string, message: string, policy?: string) {
  const res = await fetch(`${base}/test/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(policy ? { message, policy } : { message }),
  });
  if (!res.ok) throw new Error(`send ${message}: HTTP ${String(res.status)}`);
}

const count = (app: string, type: string) =>
  events(app).filter((e) => e.type === type).length;

function sessionUserTexts(app: string): string[] {
  const dir = join(app, "data", "sessions");
  const file = readdirSync(dir).find(
    (f) => f.startsWith("iva_") && f.endsWith(".json"),
  );
  if (!file) return [];
  const rec = JSON.parse(readFileSync(join(dir, file), "utf8")) as {
    messages: { role: string; content: string }[];
  };
  return rec.messages
    .filter((m) => m.role === "user")
    .map((m) => String(m.content));
}

// ---------- случаи ----------
const cases: Case[] = [
  {
    id: "F1",
    title:
      "перезапуск процесса теряет сообщение, принятое за идущим ходом (NoLoss)",
    async run() {
      const app = makeApp({ delayMs: 3000 });
      let { child, base } = await serve(app);
      try {
        await send(base, "m1", "queue");
        await until("turn 1 started", () => count(app, "turn.started") >= 1);
        await send(base, "m2", "queue"); // send() ответил accepted: Bridge снял бы m2 с хранения
        child.kill("SIGKILL");
        await new Promise((r) => child.once("exit", r));
        const onDisk = sessionUserTexts(app);
        ({ child, base } = await serve(app));
        await sleep(1500);
        const seen = calls(app).flat();
        return onDisk.includes("m1") &&
          !onDisk.includes("m2") &&
          !seen.includes("m2")
          ? `m2 принято send(), после SIGKILL в истории сессии ${JSON.stringify(onDisk)}, ход с m2 не начался`
          : null;
      } finally {
        child.kill("SIGKILL");
        rmSync(app, { recursive: true, force: true });
      }
    },
  },
  {
    id: "F2",
    title:
      "два сообщения во время хода дают два хода, а не один склеенный (Coalesced)",
    async run() {
      const app = makeApp({ delayMs: 400 });
      const { child, base } = await serve(app);
      try {
        await send(base, "m1", "queue");
        await until("turn 1 started", () => count(app, "turn.started") >= 1);
        await send(base, "m2", "queue");
        await send(base, "m3", "queue");
        await until("second model call", () => calls(app).length >= 2);
        const c = calls(app);
        const second = c[1] ?? [];
        return second.includes("m2") && !second.includes("m3")
          ? `второй вызов модели видел ${JSON.stringify(second)} — без m3`
          : null;
      } finally {
        child.kill("SIGKILL");
        rmSync(app, { recursive: true, force: true });
      }
    },
  },
  {
    id: "F3",
    title: "steer не перебивает ход, ждущий в цепочке (SteerPreempts)",
    async run() {
      const app = makeApp({ delayMs: 50, firstTurnInstructionDelayMs: 800 });
      const { child, base } = await serve(app);
      try {
        await send(base, "m1", "steer");
        await until("turn 1 started", () => count(app, "turn.started") >= 1);
        await send(base, "m2", "steer"); // abort хода 1, m2 встаёт в цепочку
        await send(base, "m3", "steer"); // ход 1 ещё идёт: abort снова ему, m3 — за m2
        await until("next turn completed", () => count(app, "turn.completed") >= 1);
        const ev = events(app);
        const firstCall = calls(app)[0] ?? [];
        const t2 = ev.find((e) => e.type === "turn.completed");
        return t2 &&
          firstCall.includes("m2") &&
          !firstCall.includes("m3") &&
          ev.some((e) => e.type === "turn.cancelled")
          ? `ход 1 отменён; ход с m2 дошёл до turn.completed (${String(t2.turnId)}), модель видела ${JSON.stringify(firstCall)} — без m3; m3 получил отдельный ход`
          : null;
      } finally {
        child.kill("SIGKILL");
        rmSync(app, { recursive: true, force: true });
      }
    },
  },
  {
    id: "F4",
    title:
      "send() без turnPolicy не перебивает идущий ход (SteerCancelsActive)",
    async run() {
      const app = makeApp({ delayMs: 600 });
      const { child, base } = await serve(app);
      try {
        await send(base, "m1");
        await until("turn 1 started", () => count(app, "turn.started") >= 1);
        await send(base, "m2");
        await until(
          "first turn completed or cancelled",
          () => count(app, "turn.completed") >= 1 || count(app, "turn.cancelled") >= 1,
        );
        const ev = events(app);
        return !ev.some((e) => e.type === "turn.cancelled") &&
          ev[1]?.type === "turn.completed"
          ? `ход 1 дошёл до turn.completed, отмены не было; m2 ждал его конца`
          : null;
      } finally {
        child.kill("SIGKILL");
        rmSync(app, { recursive: true, force: true });
      }
    },
  },
];

// Обещания, которые код держит (зелёные инварианты SessionInbox.cfg): здесь ожидается HOLDS.
// Правка кода, ломающая обещание, даёт BROKEN — так проверка видна и на настоящем коде.
const holds: Case[] = [
  {
    id: "H1",
    title:
      "ходы по одному и по порядку, без повторного хода сообщения (OneAtATime, FifoOrder, NoDoubleTurn)",
    async run() {
      const app = makeApp({ delayMs: 300 });
      const { child, base } = await serve(app);
      try {
        await send(base, "m1", "queue");
        await until("turn 1 started", () => count(app, "turn.started") >= 1);
        await send(base, "m2", "queue");
        await send(base, "m3", "queue");
        await until("m3 reached the model", () =>
          calls(app).some((call) => call.includes("m3")),
        );
        await sleep(400);
        const maxActive = Math.max(...lines<number>(join(app, "active.log")));
        const firstPos = new Map<string, number>();
        calls(app).forEach((call, turnIndex) => {
          call.forEach((message, messageIndex) => {
            if (!firstPos.has(message)) firstPos.set(message, turnIndex * 100 + messageIndex);
          });
        });
        const positions = ["m1", "m2", "m3"].map((m) => firstPos.get(m));
        const ordered = positions.every((p) => p !== undefined) &&
          positions[0]! < positions[1]! &&
          positions[1]! < positions[2]!;
        const started = count(app, "turn.started");
        return maxActive === 1 && ordered && started <= 3
          ? `модель вызывалась по одному (max ${String(maxActive)}), первые позиции m1/m2/m3 ${JSON.stringify(positions)}, ходов ${String(started)}`
          : null;
      } finally {
        child.kill("SIGKILL");
        rmSync(app, { recursive: true, force: true });
      }
    },
  },
  {
    id: "H2",
    title: "steer отменяет идущий ход (SteerCancelsActive)",
    async run() {
      const app = makeApp({ delayMs: 3000 });
      const { child, base } = await serve(app);
      try {
        await send(base, "m1", "steer");
        await until("turn 1 started", () => count(app, "turn.started") >= 1);
        await send(base, "m2", "steer");
        await until(
          "turn 1 cancelled",
          () => count(app, "turn.cancelled") >= 1,
          1500,
        );
        return "ход 1 отменён сообщением m2 с «Перебивать»";
      } catch {
        return null;
      } finally {
        child.kill("SIGKILL");
        rmSync(app, { recursive: true, force: true });
      }
    },
  },
  {
    id: "H3",
    title:
      "сообщение отменённого хода остаётся в истории (NoLoss без перезапуска)",
    async run() {
      const app = makeApp({ delayMs: 3000 });
      const { child, base } = await serve(app);
      try {
        await send(base, "m1", "queue");
        await until("turn 1 started", () => count(app, "turn.started") >= 1);
        await fetch(`${base}/test/cancel`, { method: "POST" });
        await until(
          "turn 1 cancelled",
          () => count(app, "turn.cancelled") >= 1,
        );
        await send(base, "m2", "queue");
        await until("model sees m2", () =>
          calls(app).some((c) => c.includes("m2")),
        );
        const c = calls(app).find((x) => x.includes("m2")) ?? [];
        return c.includes("m1")
          ? `после /stop ход с m2 видит ${JSON.stringify(c)}`
          : null;
      } finally {
        child.kill("SIGKILL");
        rmSync(app, { recursive: true, force: true });
      }
    },
  },
];

async function main() {
  if (!existsSync(join(ROOT, "node_modules", "eve"))) {
    console.error(
      "session-inbox-repro: нет node_modules/eve — сначала npm ci в корне репозитория",
    );
    process.exit(2);
  }
  const pick = new Set(process.argv.slice(2));
  let failed = 0;
  const all = [
    ...cases.map((c) => ({ c, yes: "REPRODUCED", no: "NOT REPRODUCED" })),
    ...holds.map((c) => ({ c, yes: "HOLDS", no: "BROKEN" })),
  ];
  for (const { c, yes, no } of all) {
    if (pick.size > 0 && !pick.has(c.id)) continue;
    try {
      const got = await c.run();
      if (got) console.log(`${yes} ${c.id}: ${c.title}\n  ${got}`);
      else {
        console.log(`${no} ${c.id}: ${c.title}`);
        failed++;
      }
    } catch (error) {
      console.log(
        `ERROR ${c.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
      failed++;
    }
  }
  process.exit(failed === 0 ? 0 : 1);
}

// ---------- дочерний процесс: сервер iva-core ----------
if (process.argv[2] === "--serve") {
  const appDir = process.argv[3];
  process.env.ASSISTANT_DATA_DIR = join(appDir, "data");
  process.env.IVA_HEALTH_PROBE = "1";
  const { startIvaServer } = await import("eve/core/server");
  const srv = await startIvaServer({
    rootDir: appDir,
    host: "127.0.0.1",
    port: 0,
  });
  writeFileSync(join(appDir, "port"), String(srv.port));
  setInterval(() => undefined, 1 << 30);
} else {
  await main();
}
