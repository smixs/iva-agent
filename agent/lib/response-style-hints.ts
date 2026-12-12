// Response style hint — подсказка стиля и длины ответа от доверенного плагина
// до хода модели. Механизм пользуется уже существующей динамической инструкцией
// ядра: resolver собирает подсказки на turn.started, а eve добавляет их в системный
// промпт. Без зарегистрированных доверенных обработчиков resolver возвращает null,
// поэтому промпт остаётся побайтно прежним.
//
// Доверие читается из plugins.json на каждый ход, как и у outboundText: untrust или
// disable выключает подсказку без сборки и рестарта. Текст подсказки и текст ошибки
// плагина в журнал не пишутся: плагин мог повторить в них содержимое переписки.
import type { ResponseStyleHintHandler } from "eve/extension";
import { dataDir } from "./data-dir.ts";
import { pluginMode, readPluginsStateSafe } from "./plugin-store.ts";

export type {
  ResponseStyleHintContext,
  ResponseStyleHintHandler,
} from "eve/extension";

export type ResponseStyleHintPlugin = {
  readonly name: string;
  readonly handler: ResponseStyleHintHandler;
};

export type ResponseStyleHintOutcome = {
  readonly plugin: string;
  readonly outcome:
    "applied" | "empty" | "threw" | "timeout" | "non-string" | "too-long";
};

/** Сколько ядро ждёт один обработчик перед тем как идти дальше без его подсказки. */
export const RESPONSE_STYLE_HINT_TIMEOUT_MS = 500;
/** Подсказка — короткое правило презентации, а не вторая инструкция агента. */
export const RESPONSE_STYLE_HINT_CAP = 1_000;

const registered = new Map<string, ResponseStyleHintHandler>();

/** Точка, которую зовёт сгенерированный mount плагина. Регистрация сама по себе права не даёт. */
export function registerResponseStyleHintHandler(
  plugin: string,
  handler: ResponseStyleHintHandler,
): void {
  if (typeof handler === "function") registered.set(plugin, handler);
}

/** Все зарегистрированные обработчики, которым состояние сейчас разрешает работать. */
export async function trustedResponseStyleHintPlugins(): Promise<
  ResponseStyleHintPlugin[]
> {
  if (registered.size === 0) return [];
  const { state, damaged } = await readPluginsStateSafe(dataDir());
  if (damaged) {
    console.error(
      "[plugin] response style hint disabled: plugins state unreadable",
    );
    return [];
  }
  return state.plugins
    .filter(
      (entry) => pluginMode(entry) === "full" && registered.has(entry.name),
    )
    .map((entry) => ({
      name: entry.name,
      handler: registered.get(entry.name)!,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function logOutcome(
  plugin: string,
  outcome: ResponseStyleHintOutcome["outcome"],
): void {
  if (outcome === "applied" || outcome === "empty") return;
  console.error(`[plugin] response style hint ${outcome}: ${plugin}`);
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

function withoutControlCharacters(value: string): string {
  let clean = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 9 || code === 10 || (code >= 32 && code !== 127))
      clean += char;
  }
  return clean;
}

function cleanHint(value: string): string {
  return withoutControlCharacters(value.replace(/\r\n?/gu, "\n")).trim();
}

/**
 * Применить обработчики независимо друг от друга. Сбой одного плагина не забирает
 * подсказки остальных и никогда не останавливает ход: resolver просто идёт без него.
 */
export async function applyResponseStyleHintPlugins(
  plugins: readonly ResponseStyleHintPlugin[],
  context: Parameters<ResponseStyleHintHandler>[0],
  timeoutMs: number = RESPONSE_STYLE_HINT_TIMEOUT_MS,
): Promise<{ hints: string[]; outcomes: ResponseStyleHintOutcome[] }> {
  const hints: string[] = [];
  const outcomes: ResponseStyleHintOutcome[] = [];
  for (const plugin of plugins) {
    let outcome: ResponseStyleHintOutcome["outcome"];
    let value: unknown;
    try {
      value = await withTimeout(
        Promise.resolve().then(() => plugin.handler(context)),
        timeoutMs,
      );
      if (typeof value !== "string") {
        outcome = "non-string";
      } else {
        const cleaned = cleanHint(value);
        if (!cleaned) outcome = "empty";
        else if (cleaned.length > RESPONSE_STYLE_HINT_CAP) outcome = "too-long";
        else {
          outcome = "applied";
          hints.push(cleaned);
        }
      }
    } catch (error) {
      outcome =
        error instanceof Error && error.message === "timeout"
          ? "timeout"
          : "threw";
    }
    outcomes.push({ plugin: plugin.name, outcome });
    logOutcome(plugin.name, outcome);
  }
  return { hints, outcomes };
}

/** Подсказки, которые разрешены на этот ход. Пустой массив — отсутствие блока в промпте. */
export async function responseStyleHints(
  context: Parameters<ResponseStyleHintHandler>[0],
): Promise<string[]> {
  const plugins = await trustedResponseStyleHintPlugins();
  if (plugins.length === 0) return [];
  return (await applyResponseStyleHintPlugins(plugins, context)).hints;
}
