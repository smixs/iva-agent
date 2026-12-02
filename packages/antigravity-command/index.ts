// Shared contract for locating the Antigravity CLI (`agy`), building its allowlisted
// child environment, and filtering Gemini models. Pure Node stdlib with zero external
// dependencies so both `agent/` and `scripts/` can import it (ADR-0003).
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";

export const ANTIGRAVITY_DEFAULT_MODEL = "gemini-4-neon";
export const ANTIGRAVITY_DEFAULT_HELPER_MODEL = "gemini-4-carbon";
export const ANTIGRAVITY_CONTEXT_WINDOW = 1_000_000;
export const ANTIGRAVITY_REASONING_LEVELS = [
  "low",
  "medium",
  "high",
  "xhigh",
] as const;
export const ANTIGRAVITY_INSTALL_HINT =
  "Install official Antigravity CLI (agy) from https://antigravity.google/download";
export const ANTIGRAVITY_LOGIN_HINT =
  "agy acp --login (or /menu -> Plugins -> Antigravity)";

const SERVICE_PATH_TAIL = ["/usr/local/bin", "/usr/bin", "/bin"] as const;
const FALLBACK_BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"] as const;

const NON_GEMINI_FAMILY_RE =
  /(?:^|[-_./:\s])(?:claude|gpt|o1|o3|o4|sonnet|opus|haiku|fable)(?:$|[-_./:\s])/iu;
const GEMINI_PREFIX_RE = /^gemini(?:$|[-_./])/iu;
const GEMINI_CONTAINS_RE = /gemini/iu;

const ALLOWED_EXACT_ENV_KEYS: ReadonlySet<string> = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "TERM",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
]);

const SECRET_SUFFIX_RE = /(?:_TOKEN|_SECRET|_PASSWORD)$/u;

/** True for Gemini family model identifiers; rejects Claude/OpenAI and other non-Gemini IDs. */
export function isGeminiModelId(id: string): boolean {
  const normalized = id.trim();
  if (!normalized) return false;
  if (NON_GEMINI_FAMILY_RE.test(normalized)) return false;
  return (
    GEMINI_PREFIX_RE.test(normalized) || GEMINI_CONTAINS_RE.test(normalized)
  );
}

/**
 * Resolves the `agy` executable path.
 * Checks `ANTIGRAVITY_COMMAND` or `AGY_COMMAND` first (must be executable if absolute
 * or resolved on PATH), then searches PATH + `${home}/.local/bin` + `/opt/homebrew/bin`
 * + `/usr/local/bin` for `agy`.
 */
export function resolveAntigravity(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home?: string,
): string | null {
  const resolvedHome = resolveHome(env, home);
  const configured = configuredCommand(env);
  if (configured !== null) {
    if (isAbsolute(configured.value)) {
      return executable(configured.value) ? configured.value : null;
    }
    return which(configured.value, searchDirs(env.PATH, resolvedHome));
  }
  return which("agy", searchDirs(env.PATH, resolvedHome));
}

/** Human-readable explanation when `agy` or the configured command cannot be found. */
export function antigravityNotFound(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home?: string,
): string {
  const resolvedHome = resolveHome(env, home);
  const configured = configuredCommand(env);
  const searched = searchDirs(env.PATH, resolvedHome).join(delimiter);
  if (configured !== null) {
    return `${configured.key}=${configured.value} is not found or not executable (PATH: ${searched})`;
  }
  return `Antigravity CLI (agy) not found (PATH: ${searched}) — ${ANTIGRAVITY_INSTALL_HINT} (or point ANTIGRAVITY_COMMAND at the binary)`;
}

/**
 * Builds a minimal allowlisted environment for spawning `agy`.
 * Never forwards Telegram tokens or unrelated provider API keys.
 */
export function buildAntigravityChildEnv(
  inherited: Readonly<Record<string, string | undefined>> = process.env,
  extra?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(inherited)) {
    if (typeof value !== "string") continue;
    if (isAllowedChildEnvKey(key)) {
      result[key] = value;
    }
  }

  const resolvedHome = resolveHome(inherited);
  const nodeBinDir = dirname(process.execPath);
  const serviceDirs = [
    ...(resolvedHome ? [join(resolvedHome, ".local", "bin")] : []),
    nodeBinDir,
    ...SERVICE_PATH_TAIL,
  ];
  const inheritedDirs = splitPath(inherited.PATH);
  result.PATH = dedupe([...serviceDirs, ...inheritedDirs]).join(delimiter);

  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (typeof value === "string") {
        result[key] = value;
      } else {
        delete result[key];
      }
    }
  }

  return result;
}

function isAllowedChildEnvKey(key: string): boolean {
  if (ALLOWED_EXACT_ENV_KEYS.has(key)) return true;
  if (
    (key.startsWith("LC_") || key.startsWith("XDG_")) &&
    !SECRET_SUFFIX_RE.test(key)
  ) {
    return true;
  }
  return false;
}

function configuredCommand(
  env: Readonly<Record<string, string | undefined>>,
): { key: "ANTIGRAVITY_COMMAND" | "AGY_COMMAND"; value: string } | null {
  const primary = (env.ANTIGRAVITY_COMMAND ?? "").trim();
  if (primary) return { key: "ANTIGRAVITY_COMMAND", value: primary };
  const alias = (env.AGY_COMMAND ?? "").trim();
  if (alias) return { key: "AGY_COMMAND", value: alias };
  return null;
}

function resolveHome(
  env: Readonly<Record<string, string | undefined>>,
  home?: string,
): string {
  const candidate = home ?? env.HOME ?? homedir();
  return candidate.trim();
}

function splitPath(pathValue: string | undefined): string[] {
  if (!pathValue) return [];
  return pathValue
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function searchDirs(pathValue: string | undefined, home: string): string[] {
  return dedupe([
    ...splitPath(pathValue),
    ...(home ? [join(home, ".local", "bin")] : []),
    ...FALLBACK_BIN_DIRS,
  ]);
}

function dedupe(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function which(head: string, dirs: readonly string[]): string | null {
  for (const dir of dirs) {
    const candidate = join(dir, head);
    if (executable(candidate)) return candidate;
  }
  return null;
}

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
