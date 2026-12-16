// TLA+ conformance: specs/ScheduleHost.tla, docs/state-machines/reminder-path/ReminderPath.tla, docs/state-machines/findings/schedules/chart/ScheduleHostChart.tla (view of ScheduleHost)
// Соответствие ScheduleHost/ReminderPath находкам S1 и S2 на исполняемом пути кода:
// тик напоминания и ребёнок fire.ts дают одно срабатывание = один ход = один текст;
// пустой прогон proactive, нашедший замок занятым, не закрывает провал прошлого прогона.
import "../lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import type { RunScheduledJobOptions, RunScheduledJobResult } from "#lib/schedule-runner.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TEMP_ROOT = mkdtempSync(join(tmpdir(), "iva-schedule-host-conformance-"));
after(() => rmSync(TEMP_ROOT, { recursive: true, force: true }));

const quiet = () => {};
const done: RunScheduledJobResult = {
  skipped: false,
  ok: true,
  code: 0,
  signal: null,
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

void test("ScheduleHost OneTextPerFiring: тик B после паузы не запускает второй ход и второй текст", async () => {
  const data = mkdtempSync(join(TEMP_ROOT, "s1-data-"));
  mkdirSync(data, { recursive: true });
  process.env.ASSISTANT_DATA_DIR = data;

  const repo = new URL("../../", import.meta.url);
  const storeUrl = new URL("agent/lib/reminder-store.ts", repo).href;
  const tickUrl = new URL("agent/lib/reminder-tick.ts", repo).href;
  const pauseUrl = new URL(
    "../../docs/state-machines/findings/schedules/pause-store.ts",
    import.meta.url,
  ).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      if (resolved.url === storeUrl && context.parentURL === tickUrl)
        return { ...resolved, url: pauseUrl, shortCircuit: true };
      return resolved;
    },
  });

  const { add, list } = await import("#lib/reminder-store.ts");
  const { runReminderTick } = await import("#lib/reminder-tick.ts");
  const { RUN_STALE_MS } = await import("#lib/run-status.ts");
  const { runReminderFire } = await import("./fire.ts");

  const texts: string[] = [];
  const calls: string[] = [];
  const runJob = async (options: RunScheduledJobOptions) => {
    const argv = [...options.argv];
    calls.push(options.name);
    const mode = typeof argv[2] === "string" ? argv[2] : undefined;
    const code = await runReminderFire(String(argv[1]), {
      env: {
        TELEGRAM_BOT_TOKEN: "bot-token",
      },
      chat: () => "555",
      colleaguesEnabled: () => false,
      translator: () => Promise.resolve((_en: string, ru: string) => ru),
      send: (_bot, _chat, text) => {
        texts.push(String(text));
        return Promise.resolve({ ok: true, fellBack: false, error: "" });
      },
      log: quiet,
    }, mode);
    return { ...done, ok: code === 0, code };
  };

  const t0 = Date.now() - 1_000;
  await add({
    id: "mama",
    text: "позвонить маме",
    schedule: { kind: "at", atMs: t0 },
    content: "text",
  });

  let release = () => {};
  Object.assign(globalThis, {
    __ivaPauseAfterClaim: new Promise<void>((resolve) => {
      release = resolve;
    }),
  });
  const memory = { firing: new Set<string>() };
  const first = runReminderTick({
    dispatchOnly: true,
    nowMs: t0,
    runJob,
    log: quiet,
    memory,
  });
  while ((await list()).find((row) => row.id === "mama")?.firedAt !== t0)
    await sleep(1);

  const second = runReminderTick({
    dispatchOnly: true,
    nowMs: t0 + RUN_STALE_MS + 1_000,
    runJob,
    log: quiet,
    memory,
  });
  await second;
  release();
  await first;
  let row = (await list()).find((candidate) => candidate.id === "mama");
  for (
    let attempt = 0;
    attempt < 300 && row?.delivered === null && row?.error === null;
    attempt++
  ) {
    await sleep(10);
    row = (await list()).find((candidate) => candidate.id === "mama");
  }

  assert.deepEqual(
    calls,
    ["reminder-mama"],
    "на одно срабатывание запущен ровно один ход",
  );
  assert.equal(texts.length, 1, "в чат ушёл ровно один текст");
  assert.equal(row?.delivered, true);
  assert.equal(row?.error, null);
});

void test("ScheduleHost OneTickInFlight: iva-core не зовёт расписание поверх незавершённого waitUntil", async () => {
  const appRoot = mkdtempSync(join(TEMP_ROOT, "core-app-"));
  mkdirSync(join(appRoot, "agent", "schedules"), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(appRoot, "node_modules"));
  writeFileSync(
    join(appRoot, "agent", "agent.ts"),
    `import { MockLanguageModelV4 } from "ai/test";
import { defineAgent } from "eve";
export default defineAgent({ model: new MockLanguageModelV4() });
`,
    "utf8",
  );
  writeFileSync(
    join(appRoot, "agent", "schedules", "probe.ts"),
    `import { defineSchedule } from "eve/schedules";
export default defineSchedule({
  cron: "* * * * * *",
  run({ waitUntil }) {
    const state = globalThis as {
      scheduleProbeCalls?: number;
      scheduleProbeRelease?: () => void;
    };
    state.scheduleProbeCalls = (state.scheduleProbeCalls ?? 0) + 1;
    waitUntil(new Promise<void>((resolve) => {
      state.scheduleProbeRelease = resolve;
    }));
  },
});
`,
    "utf8",
  );

  const state = globalThis as {
    scheduleProbeCalls?: number;
    scheduleProbeRelease?: () => void;
  };
  state.scheduleProbeCalls = 0;
  const releaseProbe = () => state.scheduleProbeRelease?.();
  const { startIvaServer } = await import("eve/core/server");
  const srv = await startIvaServer({ rootDir: appRoot, host: "127.0.0.1", port: 0 });
  try {
    for (let attempt = 0; attempt < 300 && (state.scheduleProbeCalls ?? 0) < 1; attempt++)
      await sleep(10);
    assert.equal(state.scheduleProbeCalls, 1, "первый тик расписания не начался");
    await sleep(1_200);
    assert.equal(
      state.scheduleProbeCalls,
      1,
      "следующее срабатывание обязано слиться в живую задачу расписания",
    );
    releaseProbe();
    for (let attempt = 0; attempt < 300 && (state.scheduleProbeCalls ?? 0) < 2; attempt++)
      await sleep(10);
    assert.equal(
      state.scheduleProbeCalls,
      2,
      "после улаживания waitUntil расписание запускается снова",
    );
  } finally {
    releaseProbe();
    await srv.close();
    delete state.scheduleProbeCalls;
    delete state.scheduleProbeRelease;
  }
});

void test("ScheduleHost FailureClosedByWork: пустой успех без замка не закрывает провал SIGTERM", async () => {
  const data = mkdtempSync(join(TEMP_ROOT, "s2-data-"));
  mkdirSync(data, { recursive: true });
  const statusPath = join(data, "rollup-status.json");
  const factsPath = join(data, "jobs.json");
  const lockPath = join(data, "proactive.lock");
  const child = fileURLToPath(
    new URL(
      "../../docs/state-machines/findings/schedules/proactive-lock-child.ts",
      import.meta.url,
    ),
  );
  const timeoutMs = 3_000;
  const options = (mode?: string): RunScheduledJobOptions => ({
    name: "proactive",
    argv: [child, lockPath, ...(mode ? [mode] : [])],
    root: ROOT,
    nodeBin: process.execPath,
    statusPath,
    factsPath,
    guardMs: 0,
    timeoutMs,
    killGraceMs: 100,
    wake: false,
    factOnSuccess: "after-failure",
    log: quiet,
  });

  const first = runScheduledJobImport(options("hang"));
  let since: number | null = null;
  while (since === null) {
    await sleep(5);
    try {
      const status = JSON.parse(readFileSync(statusPath, "utf8")) as {
        proactive?: { inProgressSince?: number };
      };
      since = status.proactive?.inProgressSince ?? null;
    } catch {
      since = null;
    }
  }
  await sleep(Math.max(0, since + timeoutMs + 5 - Date.now()));
  const second = runScheduledJobImport(options());
  const [a, b] = await Promise.all([first, second]);

  assert.equal(a.signal, "SIGTERM");
  assert.equal(b.code, 0);
  const facts = JSON.parse(readFileSync(factsPath, "utf8")) as Array<{
    ok: boolean;
    error?: string | null;
  }>;
  assert.equal(facts.length, 1, "пустой успех B не должен добавлять факт");
  const latest = facts.at(-1);
  assert.equal(
    latest?.ok,
    false,
    `последний факт обязан остаться провалом A, а не пустым успехом B: ${JSON.stringify(facts)}`,
  );
  assert.match(String(latest?.error), /SIGTERM/u);
  const status = JSON.parse(readFileSync(statusPath, "utf8")) as {
    proactive?: { lastSuccessAt?: number };
  };
  assert.equal(status.proactive?.lastSuccessAt, undefined);
});

async function runScheduledJobImport(
  options: RunScheduledJobOptions,
): Promise<RunScheduledJobResult> {
  const { runScheduledJob } = await import("#lib/schedule-runner.ts");
  return runScheduledJob(options);
}
