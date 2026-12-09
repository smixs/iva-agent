// Обёртка над настоящим agent/lib/reminder-store.ts для воспроизведения S1: первый вызов
// sweepFired ждёт, пока воспроизведение не отпустит его. Это пауза тика ровно после взятия
// строки (reminder-tick.ts:383 -> :396) — там, где в жизни стоит процесс (сон, SIGSTOP).
// Остальное — настоящий модуль.
import { sweepFired as realSweepFired } from "../../../../agent/lib/reminder-store.ts";

export * from "../../../../agent/lib/reminder-store.ts";

export async function sweepFired(
  ...args: Parameters<typeof realSweepFired>
): ReturnType<typeof realSweepFired> {
  const g = globalThis as { __ivaPauseAfterClaim?: Promise<void> | null };
  const gate = g.__ivaPauseAfterClaim;
  if (gate) {
    g.__ivaPauseAfterClaim = null;
    await gate;
  }
  return realSweepFired(...args);
}
