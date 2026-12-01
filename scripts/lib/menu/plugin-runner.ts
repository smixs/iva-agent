/**
 * Исполнение команд декларативного экрана плагина `sh.iva/menu.json` (ADR-0033)
 * и загрузка карточек Marketplace для `/menu → 🧩 Плагины`.
 *
 * Жёсткие границы:
 * - Окружение дочерних команд — то же узкое, что у MCP proxy (`PATH`, `HOME`,
 *   `PLUGIN_ROOT`, `PLUGIN_DATA`, `<name>.env`): токены Ивы туда не попадают.
 * - Произвольный JS плагина внутри процесса Bridge никогда не загружается.
 * - Каждая команда живёт в своей группе процессов (`detached: true` на POSIX) и
 *   убивается целиком по таймауту или отмене.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { readPluginEnv } from "#lib/plugin-config.ts";
import {
  expandPluginPlaceholders,
  type LocalizedText,
  type PluginMenuCommand,
  type PluginMenuOption,
} from "#lib/plugin-reader.ts";
import {
  pluginDataDir,
  pluginRoot,
  readPluginsState,
} from "#lib/plugin-store.ts";
import {
  mcpUnitName,
  pluginUnitScope,
  serviceUnitName,
} from "../plugin-units.ts";
import { marketplaceSlug, marketplaceSources } from "../marketplace.ts";
import { parsePluginSource } from "../plugin-source.ts";
import { servicePath } from "../../../packages/claude-command/index.ts";
import { isRecord } from "../../../packages/guards/index.ts";

const MAX_OUTPUT_BYTES = 16 * 1024;
const DEFAULT_CMD_TIMEOUT_MS = 15_000;
const DEFAULT_AUTH_TIMEOUT_MS = 300_000;
const AUTH_URL_WAIT_MS = 12_000;
const MARKETPLACE_CACHE_TTL_MS = 10 * 60 * 1000;

export type PluginCommandResult = {
  readonly ok: boolean;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
};

export type PluginStatusView = {
  readonly state?: string;
  readonly summary: string;
  readonly detail?: string;
  readonly hint?: string;
};

export type PluginAuthHandle = {
  readonly url: string;
  readonly submit: (code: string) => Promise<{ readonly ok: boolean; readonly output: string }>;
  readonly cancel: () => void;
};

export type MarketplaceCard = {
  readonly name: string;
  readonly marketplace: string;
  readonly title: string;
  readonly description: string;
  readonly tagline?: LocalizedText;
  readonly summary?: LocalizedText;
  readonly runs?: LocalizedText;
  readonly keys: readonly string[];
  readonly network: readonly string[];
  readonly repository?: string;
};

/**
 * Узкое окружение команды `sh.iva/menu.json`: `PATH`, `HOME`, `<name>.env`,
 * `PLUGIN_ROOT`, `PLUGIN_DATA` — ровно тот же состав, что у MCP proxy (ADR-0009).
 */
export function pluginMenuCommandEnv(options: {
  readonly name: string;
  readonly dataDir: string;
  readonly inherited?: Readonly<Record<string, string | undefined>>;
}): Record<string, string> {
  const inherited = options.inherited ?? process.env;
  const root = pluginRoot(options.dataDir, options.name);
  const data = pluginDataDir(options.dataDir, options.name);
  const fromEnvFile = readPluginEnv(options.name, options.dataDir);
  const env: Record<string, string> = {};
  const home = inherited.HOME ?? homedir();
  const basePath = servicePath(dirname(process.execPath), home);
  const pathParts = new Set(basePath.split(delimiter).filter(Boolean));
  if (inherited.PATH) {
    for (const part of inherited.PATH.split(delimiter)) {
      if (part) pathParts.add(part);
    }
  }
  env.PATH = [...pathParts].join(delimiter);
  if (home) env.HOME = home;
  for (const [key, value] of Object.entries(fromEnvFile)) env[key] = value;
  env.PLUGIN_ROOT = root;
  env.PLUGIN_DATA = data;
  return env;
}

function resolveMenuExecutable(root: string, command: string): string {
  return command.startsWith("./") ? resolve(root, command) : command;
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== "win32" && typeof child.pid === "number") {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* уже завершился */
    }
  }
}

export function runPluginMenuCommand(options: {
  readonly name: string;
  readonly dataDir: string;
  readonly spec: PluginMenuCommand;
  readonly inheritedEnv?: Readonly<Record<string, string | undefined>>;
}): Promise<PluginCommandResult> {
  const root = pluginRoot(options.dataDir, options.name);
  const data = pluginDataDir(options.dataDir, options.name);
  mkdirSync(data, { recursive: true });
  const env = pluginMenuCommandEnv({
    name: options.name,
    dataDir: options.dataDir,
    inherited: options.inheritedEnv,
  });
  const command = resolveMenuExecutable(root, options.spec.command);
  const args = (options.spec.args ?? []).map((arg) =>
    expandPluginPlaceholders(arg, { root, data }),
  );
  const timeoutMs = options.spec.timeoutMs ?? DEFAULT_CMD_TIMEOUT_MS;

  return new Promise((resolveResult) => {
    const child = spawn(command, args, {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult({
        ok: !timedOut && code === 0,
        code,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        timedOut,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, "SIGTERM");
      setTimeout(() => killTree(child, "SIGKILL"), 1_000).unref();
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < MAX_OUTPUT_BYTES)
        stdout = (stdout + chunk).slice(0, MAX_OUTPUT_BYTES);
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < MAX_OUTPUT_BYTES)
        stderr = (stderr + chunk).slice(0, MAX_OUTPUT_BYTES);
    });
    child.on("error", (error: Error) => {
      stderr = stderr ? `${stderr}\n${error.message}` : error.message;
      finish(1);
    });
    child.on("close", (code) => finish(code));
  });
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Разбор ответа `status`: JSON `{ state?, summary, detail?, hint? }` или обычный текст. */
export function parseStatusOutput(result: PluginCommandResult): PluginStatusView {
  if (result.timedOut) {
    return { state: "error", summary: "Status check timed out." };
  }
  if (result.stdout) {
    try {
      const parsed: unknown = JSON.parse(result.stdout);
      if (isRecord(parsed) && typeof parsed.summary === "string") {
        return {
          state: asTrimmedString(parsed.state),
          summary: parsed.summary.trim().slice(0, 400),
          detail: asTrimmedString(parsed.detail)?.slice(0, 400),
          hint: asTrimmedString(parsed.hint)?.slice(0, 500),
        };
      }
    } catch {
      /* обычный текст — ниже */
    }
    return {
      state: result.ok ? "ok" : "error",
      summary: result.stdout.slice(0, 500),
    };
  }
  if (result.stderr) {
    return { state: "error", summary: result.stderr.slice(0, 500) };
  }
  return {
    state: result.ok ? "ok" : "error",
    summary: result.ok ? "OK" : `Exited with code ${result.code ?? "?"}`,
  };
}

/** Разбор ответа `optionsCommand`: JSON-массив `[{ value, label }]` (до 24 вариантов). */
export function parseOptionsOutput(stdout: string): readonly PluginMenuOption[] {
  if (!stdout.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: PluginMenuOption[] = [];
  const seen = new Set<string>();
  for (const item of parsed.slice(0, 24)) {
    if (!isRecord(item)) continue;
    const value = asTrimmedString(item.value);
    if (!value || seen.has(value)) continue;
    let label: LocalizedText = value;
    if (typeof item.label === "string" && item.label.trim()) {
      label = item.label.trim();
    } else if (isRecord(item.label) && typeof item.label.en === "string") {
      const en = item.label.en.trim();
      const ru =
        typeof item.label.ru === "string" ? item.label.ru.trim() : undefined;
      if (en) label = ru ? { en, ru } : { en };
    }
    seen.add(value);
    out.push({ value, label });
  }
  return out;
}

/** Вытащить первую `https://` ссылку из вывода интерактивной команды входа. */
export function extractAuthUrl(output: string): string | null {
  const match = /https:\/\/[^\s<>'")]+/u.exec(output);
  if (!match) return null;
  try {
    const parsed = new URL(match[0]);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Интерактивный вход `auth-code` (ADR-0033): запускает команду входа (например `agy acp --login`),
 * ждёт `https://` ссылку, затем принимает ответный код/URL и передаёт его в `stdin`.
 */
export function startPluginAuthCode(options: {
  readonly name: string;
  readonly dataDir: string;
  readonly spec: PluginMenuCommand;
  readonly inheritedEnv?: Readonly<Record<string, string | undefined>>;
}): Promise<PluginAuthHandle | { readonly error: string }> {
  const root = pluginRoot(options.dataDir, options.name);
  const data = pluginDataDir(options.dataDir, options.name);
  mkdirSync(data, { recursive: true });
  const env = pluginMenuCommandEnv({
    name: options.name,
    dataDir: options.dataDir,
    inherited: options.inheritedEnv,
  });
  const command = resolveMenuExecutable(root, options.spec.command);
  const args = (options.spec.args ?? []).map((arg) =>
    expandPluginPlaceholders(arg, { root, data }),
  );
  const totalTimeoutMs = options.spec.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;

  return new Promise((resolveStart) => {
    const child = spawn(command, args, {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    let combined = "";
    let afterSubmit = "";
    let submitted = false;
    let urlFound = false;
    let exited = false;
    let exitCode: number | null = null;
    let finishSubmit: ((res: { ok: boolean; output: string }) => void) | null =
      null;

    const cleanup = () => {
      clearTimeout(urlTimer);
      clearTimeout(totalTimer);
      if (!exited) {
        killTree(child, "SIGTERM");
        setTimeout(() => {
          if (!exited) killTree(child, "SIGKILL");
        }, 1_000).unref();
      }
    };

    const totalTimer = setTimeout(() => {
      cleanup();
      if (!urlFound) {
        urlFound = true;
        resolveStart({ error: "Auth command timed out." });
      } else if (finishSubmit) {
        const done = finishSubmit;
        finishSubmit = null;
        done({ ok: false, output: "Auth timed out waiting for completion." });
      }
    }, totalTimeoutMs);

    const urlTimer = setTimeout(() => {
      if (urlFound) return;
      urlFound = true;
      cleanup();
      const snippet = combined.trim().slice(-300);
      resolveStart({
        error: snippet
          ? `No sign-in URL printed within ${Math.round(AUTH_URL_WAIT_MS / 1000)}s: ${snippet}`
          : `No sign-in URL printed within ${Math.round(AUTH_URL_WAIT_MS / 1000)}s.`,
      });
    }, AUTH_URL_WAIT_MS);

    const onChunk = (chunk: string) => {
      if (submitted) {
        if (afterSubmit.length < MAX_OUTPUT_BYTES)
          afterSubmit = (afterSubmit + chunk).slice(0, MAX_OUTPUT_BYTES);
        return;
      }
      if (combined.length < MAX_OUTPUT_BYTES)
        combined = (combined + chunk).slice(0, MAX_OUTPUT_BYTES);
      if (!urlFound) {
        const url = extractAuthUrl(combined);
        if (url) {
          urlFound = true;
          clearTimeout(urlTimer);
          resolveStart({
            url,
            submit: (code: string) =>
              new Promise((resolveSubmit) => {
                if (exited) {
                  resolveSubmit({
                    ok: exitCode === 0,
                    output: (afterSubmit || combined).trim().slice(-500),
                  });
                  return;
                }
                submitted = true;
                finishSubmit = resolveSubmit;
                const submitTimer = setTimeout(() => {
                  if (!finishSubmit) return;
                  const done = finishSubmit;
                  finishSubmit = null;
                  cleanup();
                  done({
                    ok: false,
                    output: "Timed out waiting for sign-in confirmation.",
                  });
                }, 30_000);
                const origFinish = finishSubmit;
                finishSubmit = (res) => {
                  clearTimeout(submitTimer);
                  origFinish(res);
                };
                try {
                  child.stdin.write(`${code.trim()}\n`);
                  child.stdin.end();
                } catch (error) {
                  const done = finishSubmit;
                  finishSubmit = null;
                  cleanup();
                  done({
                    ok: false,
                    output:
                      error instanceof Error ? error.message : String(error),
                  });
                }
              }),
            cancel: cleanup,
          });
        }
      }
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", onChunk);
    child.stderr.on("data", onChunk);

    child.on("error", (error: Error) => {
      exited = true;
      clearTimeout(urlTimer);
      clearTimeout(totalTimer);
      if (!urlFound) {
        urlFound = true;
        resolveStart({ error: error.message });
      } else if (finishSubmit) {
        const done = finishSubmit;
        finishSubmit = null;
        done({ ok: false, output: error.message });
      }
    });

    child.on("close", (code) => {
      exited = true;
      exitCode = code;
      clearTimeout(urlTimer);
      clearTimeout(totalTimer);
      if (!urlFound) {
        urlFound = true;
        resolveStart({
          error:
            combined.trim().slice(-400) ||
            `Auth command exited with code ${code ?? "?"} before printing a sign-in URL.`,
        });
      } else if (finishSubmit) {
        const done = finishSubmit;
        finishSubmit = null;
        done({
          ok: code === 0,
          output: (afterSubmit || combined).trim().slice(-500),
        });
      }
    });
  });
}

/**
 * Перезапустить только юниты MCP proxy и сервисов указанного плагина (~1 с,
 * сама Ива не перезапускается). Вызывается сразу после правки `<name>.env`.
 */
export async function restartPluginUnits(options: {
  readonly sc?: (args: string[]) => Promise<{ ok: boolean; err?: string }>;
  readonly dataDir: string;
  readonly name: string;
  readonly mcpServers: readonly string[];
  readonly services: readonly string[];
}): Promise<number> {
  if (!options.sc) return 0;
  const scope = pluginUnitScope(options.dataDir);
  const candidates: string[] = [];
  for (const server of options.mcpServers) {
    candidates.push(mcpUnitName(options.name, server, scope));
    candidates.push(`iva-mcp-${options.name}-${server}.service`);
  }
  for (const service of options.services) {
    candidates.push(serviceUnitName(options.name, service, scope));
    candidates.push(`iva-plugin-${options.name}-${service}.service`);
  }
  let restarted = 0;
  for (const unit of candidates) {
    const active = await options.sc(["is-active", unit]).catch(() => ({ ok: false }));
    if (!active.ok) continue;
    const res = await options.sc(["restart", unit]).catch(() => ({ ok: false }));
    if (res.ok) restarted += 1;
  }
  return restarted;
}

function parseLocalizedCardField(raw: unknown): LocalizedText | undefined {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (!isRecord(raw) || typeof raw.en !== "string" || !raw.en.trim())
    return undefined;
  const en = raw.en.trim();
  const ru = typeof raw.ru === "string" ? raw.ru.trim() : undefined;
  return ru ? { en, ru } : { en };
}

function stringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string" && v.length > 0);
}

export function marketplaceMenuCacheDir(dataDir: string, slug: string): string {
  return join(dataDir, "marketplace-menu-cache", slug);
}

function ensureMarketplaceCache(
  dataDir: string,
  slug: string,
  source: string,
): string | null {
  const dir = marketplaceMenuCacheDir(dataDir, slug);
  const manifestPath = join(dir, ".agents", "plugins", "marketplace.json");
  if (existsSync(manifestPath)) {
    try {
      const ageMs = Date.now() - statSync(manifestPath).mtimeMs;
      if (ageMs < MARKETPLACE_CACHE_TTL_MS) return dir;
    } catch {
      /* перечитаем ниже */
    }
  }
  let url = source;
  try {
    const parsed = parsePluginSource(source);
    if (parsed.kind === "git") url = parsed.url;
  } catch {
    /* оставляем как есть */
  }
  if (!url) return existsSync(manifestPath) ? dir : null;

  mkdirSync(dir, { recursive: true });
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (!existsSync(join(dir, ".git"))) {
    const cloned = spawnSync(
      "git",
      ["clone", "-q", "--depth", "1", "--", url, dir],
      { env, timeout: 20_000, encoding: "utf8" },
    );
    if (cloned.status !== 0) return existsSync(manifestPath) ? dir : null;
  } else {
    spawnSync("git", ["fetch", "-q", "--depth", "1", "origin", "HEAD"], {
      cwd: dir,
      env,
      timeout: 20_000,
      encoding: "utf8",
    });
    spawnSync("git", ["reset", "-q", "--hard", "FETCH_HEAD"], {
      cwd: dir,
      env,
      timeout: 10_000,
      encoding: "utf8",
    });
  }
  return existsSync(manifestPath) ? dir : null;
}

/**
 * Прочитать список доступных плагинов из всех настроенных Marketplace (кэш + git pull).
 * Дополнительно читает `cards.json`, если список его несёт (для RU/EN описания, Keys и Network).
 */
export async function loadMarketplaceCatalog(
  dataDir: string,
): Promise<MarketplaceCard[]> {
  const state = await readPluginsState(dataDir);
  const sources = marketplaceSources(state.marketplaces);

  const out: MarketplaceCard[] = [];
  for (const source of sources) {
    const slug = marketplaceSlug(source);
    const dir = ensureMarketplaceCache(dataDir, slug, source);
    if (!dir) continue;
    let manifest: unknown;
    try {
      manifest = JSON.parse(
        readFileSync(join(dir, ".agents", "plugins", "marketplace.json"), "utf8"),
      );
    } catch {
      continue;
    }
    if (!isRecord(manifest) || !Array.isArray(manifest.plugins)) continue;
    const marketName = asTrimmedString(manifest.name) ?? slug;

    let cards: Record<string, unknown> = {};
    try {
      const parsedCards: unknown = JSON.parse(
        readFileSync(join(dir, "cards.json"), "utf8"),
      );
      if (isRecord(parsedCards) && isRecord(parsedCards.plugins)) {
        cards = parsedCards.plugins;
      }
    } catch {
      /* cards.json необязателен */
    }

    for (const item of manifest.plugins) {
      if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim())
        continue;
      const name = item.name.trim();
      const card = isRecord(cards[name]) ? cards[name] : null;
      out.push({
        name,
        marketplace: marketName,
        title: (card && asTrimmedString(card.title)) ?? name,
        description: asTrimmedString(item.description) ?? "",
        tagline: card ? parseLocalizedCardField(card.tagline) : undefined,
        summary: card ? parseLocalizedCardField(card.summary) : undefined,
        runs: card ? parseLocalizedCardField(card.runs) : undefined,
        keys: card ? stringList(card.keys) : [],
        network: card ? stringList(card.network) : [],
        repository: card ? asTrimmedString(card.repository) : undefined,
      });
    }
  }
  return out;
}
