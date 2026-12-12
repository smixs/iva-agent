// Outbound text transform — обработка исходящего текста доверенным плагином до
// рендера, разбиения и outbound-Gate. Механизм один, швы разные: ответ модели,
// служебная реплика, статус и подпись к файлу зовут transformOutboundText,
// а уже его результат проверяет redactNotice/scanOutbound.
//
// Доверие читается из plugins.json на каждую отправку, а не на старте процесса:
// `untrust` обязан выключить обработку без ожидания сборки и рестарта. Сам обработчик
// регистрирует сгенерированный mount плагина; cron-пути без eve сначала зовут
// scripts/lib/outbound-plugin-loader.ts, потому что authored tree не может содержать
// dynamic import (authored-tree-guard). Имя плагина и вид исхода логировать можно,
// текст — никогда.
import { dataDir } from "./data-dir.ts";
import { pluginMode, readPluginsStateSafe } from "./plugin-store.ts";

export type OutboundTextPath = "chat" | "schedule" | "caption" | "status" | "notice";
export type OutboundTextMode = "rich" | "html" | "plain";

/** Что за текст уходит и каким основным режимом его рендерит ядро. */
export type OutboundTextContext = {
  readonly path: OutboundTextPath;
  readonly mode: OutboundTextMode;
};

export type OutboundTextHandler = (
  text: string,
  context: OutboundTextContext,
) => string | Promise<string>;

export const OUTBOUND_TEXT_CONTEXT: OutboundTextContext = { path: "chat", mode: "html" };

export type OutboundTextPlugin = {
  readonly name: string;
  readonly handler: OutboundTextHandler;
};

export type OutboundTextOutcome = {
  readonly plugin: string;
  readonly outcome: "applied" | "unchanged" | "threw" | "timeout" | "non-string";
};

/** Сколько ядро ждёт один обработчик перед откатом к исходному тексту. */
export const OUTBOUND_TEXT_TIMEOUT_MS = 1_000;

const registered = new Map<string, OutboundTextHandler>();
/** Точка, которую зовёт сгенерированный mount плагина. Регистрация сама по себе права не даёт. */
export function registerOutboundTextHandler(
  plugin: string,
  handler: OutboundTextHandler,
): void {
  if (typeof handler === "function") registered.set(plugin, handler);
}

/** Все зарегистрированные обработчики, которым состояние сейчас разрешает работать. */
export async function trustedOutboundTextPlugins(): Promise<OutboundTextPlugin[]> {
  if (registered.size === 0) return [];
  const { state, damaged } = await readPluginsStateSafe(dataDir());
  if (damaged) {
    console.error("[plugin] outbound text disabled: plugins state unreadable");
    return [];
  }
  return state.plugins
    .filter((entry) => pluginMode(entry) === "full" && registered.has(entry.name))
    .map((entry) => ({ name: entry.name, handler: registered.get(entry.name)! }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function logOutcome(plugin: string, outcome: OutboundTextOutcome["outcome"]): void {
  if (outcome === "applied" || outcome === "unchanged") return;
  console.error(`[plugin] outbound text ${outcome}: ${plugin}`);
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Транзакционно применить цепочку: результат возвращается только когда все обработчики
 * ответили строками. Любой сбой откатывает отправку к исходному тексту, а не к частично
 * преобразованному — иначе следующий плагин мог бы молча отменить работу предыдущего.
 */
export async function applyOutboundTextPlugins(
  text: string,
  plugins: readonly OutboundTextPlugin[],
  timeoutMs: number = OUTBOUND_TEXT_TIMEOUT_MS,
  context: OutboundTextContext = OUTBOUND_TEXT_CONTEXT,
): Promise<{ text: string; outcomes: OutboundTextOutcome[] }> {
  let current = text;
  const outcomes: OutboundTextOutcome[] = [];
  for (const plugin of plugins) {
    let outcome: OutboundTextOutcome["outcome"];
    let next: unknown;
    try {
      next = await withTimeout(
        Promise.resolve().then(() => plugin.handler(current, context)),
        timeoutMs,
      );
      outcome = typeof next === "string" ? (next === current ? "unchanged" : "applied") : "non-string";
    } catch (error) {
      outcome = error instanceof Error && error.message === "timeout" ? "timeout" : "threw";
    }
    outcomes.push({ plugin: plugin.name, outcome });
    if (outcome !== "applied" && outcome !== "unchanged") {
      logOutcome(plugin.name, outcome);
      return { text, outcomes };
    }
    current = next as string;
  }
  return { text: current, outcomes };
}

/** Единственная точка, которую зовут швы наружу. Без плагинов — тот же объект строки. */
export async function transformOutboundText(
  text: string,
  context: OutboundTextContext = OUTBOUND_TEXT_CONTEXT,
): Promise<string> {
  const plugins = await trustedOutboundTextPlugins();
  if (plugins.length === 0) return text;
  return (await applyOutboundTextPlugins(text, plugins, OUTBOUND_TEXT_TIMEOUT_MS, context)).text;
}
