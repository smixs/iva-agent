// Пробуждение агента по ошибке (ADR-0040) для процессов, где Gate загружен: канал агента,
// ребёнок напоминания, тик proactive, ночь, Brain, обновление. Строка режет и значения ключей
// установки, и формы ключей (API_KEY_PATTERNS из Gate). Хранилище, очередь и разбор строк —
// `agent-wake-store.ts`; мост берёт их оттуда, потому что обязан стартовать без Gate.
import { redactForAgent } from "./security-gate.ts";
import {
  wakeAgent as writeWake,
  type AgentWakeInput,
} from "./agent-wake-store.ts";

export * from "./agent-wake-store.ts";

/** Строка пробуждения с полной вычисткой Gate. Никогда не бросает; id строки или null. */
export function wakeAgent(
  input: AgentWakeInput,
  options: { dir?: string; now?: number; env?: NodeJS.ProcessEnv } = {},
): string | null {
  return writeWake(input, { ...options, redact: redactForAgent });
}
