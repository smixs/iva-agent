// Конфиг плагина в РАНТАЙМЕ: то, чем сгенерированный mount поднимает eve Extension.
//
// Значения владельца лежат в `data/custom/plugins/<name>.config.json` и читаются при
// загрузке модуля, а НЕ во время сборки версии. Разница принципиальная: запечённый в
// бандл ключ пришлось бы пересобирать версией на каждую правку конфига, и он остался бы
// лежать в `.output` даже после того, как владелец его убрал.
//
// Функция НИКОГДА не кидает. Mount загружается в процессе агента, и исключение здесь
// уронило бы весь ход, а не один плагин: битый или отсутствующий файл — это пустой
// конфиг, а жаловаться на значения будет схема самого расширения.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { writeFileAtomicSync } from "./fs-atomic.ts";
import { dataDir } from "./data-dir.ts";
import { pluginConfigFile, pluginEnvFile } from "./plugin-store.ts";

/**
 * Состояние файла конфига: три исхода, а не два (agent/lib/settings.ts решает так же).
 * «Файла нет» — нормальная жизнь плагина без настроек; «испорчен» — ошибка владельца,
 * о которой обязан сказать и журнал, и `iva doctor`. Одна формула на обе поверхности:
 * разойтись им нельзя, иначе доктор начнёт ругаться на то, что рантайм принимает.
 */
export type PluginConfigState =
  | { readonly state: "missing" }
  | { readonly state: "loaded"; readonly values: Record<string, unknown> }
  | { readonly state: "damaged"; readonly reason: string };

export function readPluginConfigState(
  name: string,
  dir: string = dataDir(),
): PluginConfigState {
  let raw: string;
  try {
    raw = readFileSync(pluginConfigFile(dir, name), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "missing" }
      : { state: "damaged", reason: (error as Error).message };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      state: "damaged",
      reason: `invalid JSON: ${(error as Error).message}`,
    };
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? { state: "loaded", values: parsed as Record<string, unknown> }
    : { state: "damaged", reason: "must contain a JSON object" };
}

/**
 * Значения конфига плагина `name`, как их написал владелец. Файла нет, он не читается
 * или в нём не объект — пустой конфиг.
 *
 * Тип выводится из места вызова: проверяет значения схема расширения (Standard Schema
 * у eve), и второй валидации здесь быть не должно — она разошлась бы с первой.
 *
 * Пустой конфиг из-за ошибки в файле выглядит точно как конфиг, которого нет, поэтому
 * настройка владельца исчезала бесследно. Значение по-прежнему пустое (уронить ход
 * нельзя), но теперь об этом есть строка в журнале.
 */
export function readPluginConfig<T = Record<string, unknown>>(name: string): T {
  const config = readPluginConfigState(name);
  if (config.state === "damaged")
    console.error(
      `[plugin ${name}] ${pluginConfigFile(dataDir(), name)} is unusable: ${config.reason} - using an empty config`,
    );
  return (config.state === "loaded" ? config.values : {}) as T;
}

/**
 * Env плагина: `data/custom/plugins/<name>.env`, как его написал владелец. Это
 * ЕДИНСТВЕННЫЙ источник секретов для MCP-серверов плагина (ADR-0009): env агента им
 * не передаётся. Файла нет или он не читается — пустой набор, без исключения наружу.
 *
 * Разбор — `parseEnv` из `node:util`: тот же формат, что у `--env-file` самого Node,
 * и своего парсера dotenv у нас не будет.
 */
export function readPluginEnv(
  name: string,
  /** Каталог данных. Задаёт его только прокси: у него свой процесс и свой аргумент. */
  dir: string = dataDir(),
): Record<string, string> {
  let raw: string;
  try {
    raw = readFileSync(pluginEnvFile(dir, name), "utf8");
  } catch {
    return {};
  }
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(parseEnv(raw))) {
    if (typeof value === "string") values[key] = value;
  }
  return values;
}

/** О какой переменной уже предупреждали: одна строка в журнал на весь процесс. */
const warned = new Set<string>();

/**
 * Подставить в шаблон значения из `<name>.env` — ОДИН проход, без рекурсии.
 * Неизвестная переменная даёт пустую строку и одно предупреждение в журнал: заголовок
 * с пустым токеном сервер отвергнет понятной ошибкой, а ход из-за опечатки в env
 * падать не должен.
 *
 * Читается при КАЖДОМ вызове: владелец правит `<name>.env` без рестарта агента.
 */
export function expandPluginEnv(name: string, template: string): string {
  if (!template.includes("${")) return template;
  const values = readPluginEnv(name);
  return template.replaceAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu, (_, key) => {
    const value = values[key as string];
    if (value !== undefined) return value;
    const seen = `${name}\0${key as string}`;
    if (!warned.has(seen)) {
      warned.add(seen);
      console.warn(
        `[plugin ${name}] ${key as string} is not set in ${name}.env; using an empty value`,
      );
    }
    return "";
  });
}

function formatEnvValue(value: string): string {
  if (/[\r\n]/u.test(value))
    throw new Error("plugin env values must be single-line");
  if (value === "" || /[\s#"'`\\$]/u.test(value))
    return JSON.stringify(value);
  return value;
}

/**
 * Записать или удалить одну переменную в `data/custom/plugins/<name>.env`.
 * Атомарно, с правами `0600` (файл держит секреты плагина). Остальные строки и
 * комментарии файла сохраняются.
 */
export function writePluginEnvValue(
  name: string,
  key: string,
  value: string | null,
  dir: string = dataDir(),
): void {
  const file = pluginEnvFile(dir, name);
  let lines: string[] = [];
  try {
    lines = readFileSync(file, "utf8").split(/\r?\n/u);
    if (lines.length > 0 && lines.at(-1) === "") lines.pop();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const keyPattern = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`, "u");
  const next: string[] = [];
  let replaced = false;
  for (const line of lines) {
    if (keyPattern.test(line)) {
      if (value !== null && !replaced) {
        next.push(`${key}=${formatEnvValue(value)}`);
        replaced = true;
      }
      continue;
    }
    next.push(line);
  }
  if (value !== null && !replaced) {
    next.push(`${key}=${formatEnvValue(value)}`);
  }
  const body = next.length > 0 ? `${next.join("\n")}\n` : "";
  writeFileAtomicSync(file, body, { mode: 0o600 });
}

/**
 * Записать или удалить одно верхнеуровневое поле в `data/custom/plugins/<name>.config.json`.
 * Атомарно; если файл повреждён — кидает ошибку вместо молчаливой перезаписи.
 */
export function writePluginConfigValue(
  name: string,
  key: string,
  value: unknown,
  dir: string = dataDir(),
): void {
  const state = readPluginConfigState(name, dir);
  if (state.state === "damaged")
    throw new Error(`${name}.config.json is damaged: ${state.reason}`);
  const next: Record<string, unknown> =
    state.state === "loaded" ? { ...state.values } : {};
  if (value === undefined || value === null || value === "") {
    delete next[key];
  } else {
    next[key] = value;
  }
  writeFileAtomicSync(
    pluginConfigFile(dir, name),
    `${JSON.stringify(next, null, 2)}\n`,
    { mode: 0o600 },
  );
}
