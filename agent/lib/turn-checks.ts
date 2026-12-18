// Owner-проверки хода от доверенных плагинов (IVA-CHECKS-1218): `replyCheck` и
// `toolCallGuard` расширения. Регистрация права не даёт: на каждый вызов читается
// plugins.json, и работают только плагины в режиме enabled && trusted — `untrust`
// выключает проверку без сборки и рестарта, как outboundText (ADR-0037).
// Сами точки вызова живут в eve-ядре (eve/core/turn-checks): финальный текст хода
// и вызов инструмента. Тексты и аргументы не логируются, только имя плагина.
import {
  setReplyCheck,
  setToolCallGuard,
  type ToolCallInfo,
} from "eve/core/turn-checks";
import { dataDir } from "./data-dir.ts";
import { pluginMode, readPluginsStateSafe } from "./plugin-store.ts";

type Result = string | null | undefined | Promise<string | null | undefined>;
export type ReplyCheckHandler = (text: string) => Result;
export type ToolCallGuardHandler = (call: ToolCallInfo) => Result;

const replyChecks = new Map<string, ReplyCheckHandler>();
const toolGuards = new Map<string, ToolCallGuardHandler>();

async function trusted<T>(
  registered: ReadonlyMap<string, T>,
): Promise<Array<[string, T]>> {
  if (registered.size === 0) return [];
  const { state, damaged } = await readPluginsStateSafe(dataDir());
  if (damaged) return [];
  return state.plugins
    .filter(
      (entry) => pluginMode(entry) === "full" && registered.has(entry.name),
    )
    .map((entry): [string, T] => [entry.name, registered.get(entry.name)!])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

async function firstFinding<T>(
  registered: ReadonlyMap<string, T>,
  call: (handler: T) => Result,
  kind: string,
): Promise<string | null> {
  for (const [name, handler] of await trusted(registered)) {
    try {
      const found = await call(handler);
      if (typeof found === "string" && found.trim()) return found.trim();
    } catch {
      console.error(`[plugin] ${kind} threw: ${name}`);
    }
  }
  return null;
}

export function registerReplyCheckHandler(
  plugin: string,
  handler: ReplyCheckHandler,
): void {
  if (typeof handler !== "function") return;
  replyChecks.set(plugin, handler);
  setReplyCheck((text) =>
    firstFinding(replyChecks, (h) => h(text), "reply check"),
  );
}

export function registerToolCallGuardHandler(
  plugin: string,
  handler: ToolCallGuardHandler,
): void {
  if (typeof handler !== "function") return;
  toolGuards.set(plugin, handler);
  setToolCallGuard((call) =>
    firstFinding(toolGuards, (h) => h(call), "tool call guard"),
  );
}

export const __testing = {
  reset(): void {
    replyChecks.clear();
    toolGuards.clear();
    setReplyCheck(null);
    setToolCallGuard(null);
  },
};
