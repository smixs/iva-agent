// Ребёнок прогона proactive для воспроизведения S2: те же строки замка, что
// scripts/proactive/tick.ts:1557-1564, на настоящем agent/lib/fs-atomic.ts. Настоящий tick.ts
// здесь не запускается: со свободным замком он пошёл бы в сервер и в Telegram.
import {
  acquireFileLock,
  releaseFileLock,
} from "../../../../agent/lib/fs-atomic.ts";

const [lockPath, mode] = process.argv.slice(2);
const lock = await acquireFileLock(lockPath, {
  timeoutMs: 1_000, // LOCK_WAIT_MS, tick.ts:94
  staleMs: 40 * 60_000, // LOCK_STALE_MS, tick.ts:89
});
if (lock === null) {
  console.log("proactive: another run holds the lock, skipped");
  process.exit(0);
}
if (mode === "hang") {
  // Завис и держит замок до SIGTERM раннера.
  setInterval(() => {}, 1 << 30);
} else {
  releaseFileLock(lock);
  process.exit(0);
}
