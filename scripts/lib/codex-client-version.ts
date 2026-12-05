// Версия, которой Ива представляется каталогу моделей Codex. Сам каталог живой,
// поэтому и версия клиента подтягивается живьём из пакета официального CLI, а
// сутки лежит в data/ — без неё backend прячет модели, чья minimal_client_version
// выше той, что знает эта установка. Провал сети не ломает выбор модели: сначала
// читается даже протухший кэш, последним путём остаётся проверенный пол.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const FALLBACK_CODEX_CLIENT_VERSION = "0.174.0";
export const CODEX_CLIENT_VERSION_CACHE_FILE = "codex-client-version.json";

const REGISTRY_URL = "https://registry.npmjs.org/@openai%2Fcodex/latest";
const REGISTRY_FETCH_TIMEOUT_MS = 4_000;
const DEFAULT_REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;

export interface ResolveCodexClientVersionOptions {
  dataDir?: string;
  fetchFn?: typeof fetch;
  now?: number;
  refreshAfterMs?: number;
  fallbackVersion?: string;
}

type CachedVersion = {
  version: string;
  fetchedAtMs: number;
};

const versionParts = (value: string): [number, number, number] | null => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
};

export function compareCodexClientVersions(one: string, other: string): number {
  const a = versionParts(one);
  const b = versionParts(other);
  if (!a || !b) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function validVersion(value: unknown): string | null {
  return typeof value === "string" && versionParts(value) ? value.trim() : null;
}

function newestVersion(one: string, other: string): string {
  return compareCodexClientVersions(one, other) >= 0 ? one : other;
}

function cacheFile(dataDir: string): string {
  return join(dataDir, CODEX_CLIENT_VERSION_CACHE_FILE);
}

function readCache(dataDir: string): CachedVersion | null {
  try {
    const parsed = JSON.parse(readFileSync(cacheFile(dataDir), "utf8")) as {
      version?: unknown;
      fetchedAt?: unknown;
    };
    const version = validVersion(parsed.version);
    const fetchedAtMs =
      typeof parsed.fetchedAt === "string" ? Date.parse(parsed.fetchedAt) : NaN;
    if (!version || !Number.isFinite(fetchedAtMs)) return null;
    return { version, fetchedAtMs };
  } catch {
    return null;
  }
}

function writeCache(dataDir: string, version: string, now: number): void {
  try {
    const file = cacheFile(dataDir);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify({
        schema: "iva-codex-client-version/v1",
        version,
        fetchedAt: new Date(now).toISOString(),
      }),
      { mode: 0o600 },
    );
    renameSync(tmp, file);
  } catch {
    // Кэш — ускорение, не условие работы: каталог всё равно спросится с fallback.
  }
}

async function fetchRegistryVersion(fetchFn: typeof fetch): Promise<string> {
  const res = await fetchFn(REGISTRY_URL, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(REGISTRY_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`npm registry returned HTTP ${res.status}`);
  const body = (await res.json()) as { version?: unknown };
  const version = validVersion(body.version);
  if (!version) throw new Error("npm registry returned no stable version");
  return version;
}

/** Актуальная stable-версия официального @openai/codex с кэшем на сутки. */
export async function resolveCodexClientVersion({
  dataDir,
  fetchFn = fetch,
  now = Date.now(),
  refreshAfterMs = DEFAULT_REFRESH_AFTER_MS,
  fallbackVersion = FALLBACK_CODEX_CLIENT_VERSION,
}: ResolveCodexClientVersionOptions = {}): Promise<string> {
  const cached = dataDir ? readCache(dataDir) : null;
  const cachedVersion = cached
    ? newestVersion(cached.version, fallbackVersion)
    : null;
  if (cached && now - cached.fetchedAtMs <= refreshAfterMs)
    return cachedVersion ?? fallbackVersion;

  try {
    const registryVersion = await fetchRegistryVersion(fetchFn);
    const selected = newestVersion(registryVersion, fallbackVersion);
    if (dataDir) writeCache(dataDir, selected, now);
    return selected;
  } catch {
    return cachedVersion ?? fallbackVersion;
  }
}
