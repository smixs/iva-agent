// Воспроизведение находки S2 (../schedules.md) на настоящем коде Ивы:
// agent/lib/schedule-runner.ts runScheduledJob, agent/lib/job-facts.ts, agent/lib/fs-atomic.ts.
// Срок прогона сжат до 3 с (в жизни 30 мин, PROACTIVE_TIMEOUT_MS); период cron равен сроку,
// как у "0,30 * * * *". Хозяин iva-core зовёт второй прогон на границе срока
// (packages/iva-core/src/server.ts:1180-1186), не дожидаясь первого.
//   node docs/state-machines/findings/schedules/repro-falseclose.mjs        — iva-core
//   node docs/state-machines/findings/schedules/repro-falseclose.mjs --eve  — как в eve:
//     срабатывание на границе сливается в живой прогон (nitro task.mjs:16-18)
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const eve = process.argv.includes("--eve");
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const child = fileURLToPath(new URL("proactive-lock-child.mjs", import.meta.url));
const { runScheduledJob } = await import(join(repo, "agent/lib/schedule-runner.ts"));
const { latestFact } = await import(join(repo, "agent/lib/job-facts.ts"));

const data = join(mkdtempSync(join(tmpdir(), "iva-s2-")), "data");
mkdirSync(data, { recursive: true });
const statusPath = join(data, "rollup-status.json");
const factsPath = join(data, "jobs.json");
const lockPath = join(data, "proactive.lock");
const TIMEOUT_MS = 3_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const options = (mode) => ({
  name: "proactive",
  argv: [child, lockPath, ...(mode ? [mode] : [])],
  root: repo,
  nodeBin: process.execPath,
  statusPath,
  factsPath,
  guardMs: 0, // agent/schedules/proactive.ts:29
  timeoutMs: TIMEOUT_MS,
  killGraceMs: 500,
  wake: false,
  factOnSuccess: "after-failure", // agent/schedules/proactive.ts:33
  log: (...args) => console.log("  runner:", ...args),
});

console.log(`1. :00 — прогон A берёт бронь и замок и зависает (${eve ? "eve" : "iva-core"})`);
const first = runScheduledJob(options("hang"));
let since = null;
while (since === null) {
  await sleep(20);
  try {
    since = JSON.parse(readFileSync(statusPath, "utf8")).proactive?.inProgressSince ?? null;
  } catch {
    since = null;
  }
}
await sleep(since + TIMEOUT_MS + 5 - Date.now());
let second = Promise.resolve(null);
if (eve) {
  console.log("2. :30 — Nitro: задача proactive жива, срабатывание слито в неё");
} else {
  console.log("2. :30 — iva-core зовёт прогон B поверх живого A; бронь A истекла");
  second = runScheduledJob(options());
}
console.log("3. срок A вышел — SIGTERM; замок A остаётся до протухания (40 мин)");
const [a, b] = await Promise.all([first, second]);
console.log("   итог A:", JSON.stringify(a));
console.log("   итог B:", JSON.stringify(b));
const facts = JSON.parse(readFileSync(factsPath, "utf8"));
for (const fact of facts)
  console.log(`   факт: ok=${fact.ok} error=${fact.error ?? "-"} startedAt=${fact.startedAt}`);
const latest = latestFact(facts, "proactive");
const closed = latest?.ok === true && facts.some((fact) => fact.ok === false);
console.log(
  closed
    ? "РЕЗУЛЬТАТ: провал A закрыт «успехом» B, который нашёл замок занятым и работы не делал (S2)"
    : `РЕЗУЛЬТАТ: последний факт ok=${latest?.ok} — провал A открыт, как в eve`,
);
process.exit(closed === !eve ? 0 : 1);
