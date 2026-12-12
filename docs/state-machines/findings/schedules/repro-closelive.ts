// Воспроизведение находки S1 (../schedules.md) на настоящем коде Ивы: agent/lib/reminder-tick.ts
// runReminderTick и agent/lib/reminder-store.ts. Подменены только ребёнок (fire.ts — его
// запуск записывается, а не исполняется) и пауза тика A после взятия строки (pause-store.ts).
//   node docs/state-machines/findings/schedules/repro-closelive.ts        — iva-core: тик B
//     приходит, пока тик A стоит
//   node docs/state-machines/findings/schedules/repro-closelive.ts --eve  — как в eve:
//     тик B начинается только после возврата тика A (nitro task.mjs:16-18)
import { mkdirSync, mkdtempSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReminderTickOptions } from "../../../../agent/lib/reminder-tick.ts";

type RunJob = NonNullable<ReminderTickOptions["runJob"]>;

const eve = process.argv.includes("--eve");
const repo = new URL("../../../../", import.meta.url);
const storeUrl = new URL("agent/lib/reminder-store.ts", repo).href;
const tickUrl = new URL("agent/lib/reminder-tick.ts", repo).href;
const pauseUrl = new URL("pause-store.ts", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (resolved.url === storeUrl && context.parentURL === tickUrl)
      return { ...resolved, url: pauseUrl, shortCircuit: true };
    return resolved;
  },
});

const data = join(mkdtempSync(join(tmpdir(), "iva-s1-")), "data");
mkdirSync(data, { recursive: true });
process.env.ASSISTANT_DATA_DIR = data;
// Импорт после хука: reminder-tick.ts должен получить pause-store.ts вместо reminder-store.ts.
const { add, list } = await import("../../../../agent/lib/reminder-store.ts");
const { runReminderTick } =
  await import("../../../../agent/lib/reminder-tick.ts");
const RUN_STALE_MS = 30 * 60_000; // agent/lib/run-status.ts:446

const spawned: string[] = [];
const runJob: RunJob = async (options) => {
  spawned.push(options.name);
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { skipped: false, ok: true, code: 0 };
};
const quiet = () => {};
const t0 = Date.now() - 1_000;
await add({
  id: "mama",
  text: "позвонить маме",
  schedule: { kind: "at", atMs: t0 },
});

let release = () => {};
Object.assign(globalThis, {
  __ivaPauseAfterClaim: new Promise<void>((resolve) => {
    release = resolve;
  }),
});
console.log(
  `1. секунда t0 — тик A берёт строку «mama» (${eve ? "eve" : "iva-core"})`,
);
const a = runReminderTick({
  dispatchOnly: true,
  nowMs: t0,
  runJob,
  log: quiet,
});
while ((await list()).find((row) => row.id === "mama")?.firedAt !== t0)
  await new Promise((resolve) => setTimeout(resolve, 10));
console.log(
  "2. процесс стоит дольше RUN_STALE_MS; тик A ещё не дошёл до запуска хода",
);
const late: ReminderTickOptions = {
  dispatchOnly: true,
  nowMs: t0 + RUN_STALE_MS + 1_000,
  runJob,
  log: quiet,
};
if (eve) {
  release();
  await a;
  console.log("3. eve: тик B начинается только после возврата тика A");
  await runReminderTick(late);
} else {
  console.log("3. iva-core: секундой позже приходит тик B, пока A стоит");
  const b = await runReminderTick(late);
  console.log("   тик B:", JSON.stringify(b));
  release();
  await a;
}
await new Promise((resolve) => setTimeout(resolve, 400));
const row = (await list()).find((candidate) => candidate.id === "mama");
console.log("   запуски fire.ts:", JSON.stringify(spawned));
console.log(
  `   строка: firedAt=${String(row?.firedAt)} delivered=${String(row?.delivered)} error=${String(row?.error)}`,
);
const both =
  spawned.includes("reminder-mama") && spawned.includes("reminder-mama-retry");
console.log(
  both
    ? "РЕЗУЛЬТАТ: на одно срабатывание запущены обычный ход и ход повтора — два хода (S1)"
    : "РЕЗУЛЬТАТ: на срабатывание один ход, как в eve",
);
process.exit(both === !eve ? 0 : 1);
