// One classifier and one human text for calls, schedule stderr, doctor and Notices.
import { readClaudeAuthSnapshot } from "./claude-auth-rotation.ts";
export const MODEL_AUTH_REPEAT_MS = 24 * 60 * 60 * 1000;
export type AuthLanguage = "ru" | "en";
const PROVIDERS: Readonly<Record<string, string>> = {
  claude: "Claude",
  antigravity: "Antigravity",
  codex: "ChatGPT",
  openrouter: "OpenRouter",
  opencode: "OpenCode",
  ollama: "Ollama",
  custom: "API",
};

function record(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      return record(JSON.parse(value));
    } catch {
      return {};
    }
  }
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/** The runtime and all auth evidence use the same installation provider. */
export function modelAuthProvider(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const provider = env.MODEL_PROVIDER ?? "ollama";
  return Object.hasOwn(PROVIDERS, provider) ? provider : "custom";
}

function errorLines(text: string): string {
  const lines = text
    .split("\n")
    .filter((line) => !/отброшено:|discarded:|^\s*Card\b/iu.test(line));
  const errors = lines.filter((line) =>
    /\b\w*Error:|\bstatusCode\b|token refresh failed|CODEX_AUTH_EXPIRED|^\s*(?:OAuth session expired|Failed to authenticate|invalid_grant|not logged in)/iu.test(
      line,
    ),
  );
  // Schedule stderr includes content. Only the final exception and explicit status/auth lines count.
  if (text.includes("\n")) {
    const last = [...errors]
      .reverse()
      .find((line) => /\b\w*Error:/u.test(line));
    return errors
      .filter((line) => line === last || !/\b\w*Error:/u.test(line))
      .join("\n");
  }
  return lines.join("\n");
}
function errorEvidence(error: unknown): string {
  const obj = record(error);
  const details = record(obj.details);
  return [
    typeof error === "string" && Object.keys(obj).length === 0
      ? errorLines(error)
      : "",
    ...[obj, details].flatMap((value) => [
      ...["message", "code", "upstreamMessage", "apiErrorMessage", "tail"].map(
        (key) => (typeof value[key] === "string" ? errorLines(value[key]) : ""),
      ),
      ...["statusCode", "upstreamStatusCode"].map((key) =>
        typeof value[key] === "number" || typeof value[key] === "string"
          ? `statusCode: ${value[key]}`
          : "",
      ),
    ]),
  ].join("\n");
}
/** Read only error evidence, never stacks, tool results or request bodies. */
export function modelAuthFailure(
  error: unknown,
  provider?: string,
): string | null {
  const evidence = errorEvidence(error);
  const resolved = modelAuthProvider(
    provider === undefined ? process.env : { MODEL_PROVIDER: provider },
  );
  if (
    /oauth session expired|failed to authenticate|invalid_grant|CODEX_AUTH_EXPIRED|not logged in/iu.test(
      evidence,
    )
  )
    return resolved;
  const statuses = [
    ...evidence.matchAll(
      /(?:\bHTTP(?:\/\d(?:\.\d)?)?\s+|\bAPI Error:\s*|\bstatusCode["']?\s*[:=]\s*|^\s*(?:\w*Error:\s*)?)([45]\d\d)\b/gimu,
    ),
  ].map((match) => Number(match[1]));
  if (
    statuses.some(
      (status) =>
        status === 429 || status === 408 || status === 402 || status >= 500,
    )
  )
    return null;
  const auth =
    /not signed in|(?:run|please|use)\s+\/login\b|invalid[ _-]?(?:x[ _-]?)?api[ _-]?key|unauthorized|token refresh failed:\s*(?:400|401)/iu.test(
      evidence,
    );
  const forbiddenKey =
    statuses.includes(403) &&
    /\b(?:key|token|authorization|authentication)\b/iu.test(evidence);
  return auth || forbiddenKey || statuses.includes(401) ? resolved : null;
}

/**
 * Где владелец входит сам: путь кнопками в Telegram, без команд терминала (W1900, решение pi
 * 19.12.2026). Claude входит только на машине установки — тогда остаётся просьба словами.
 */
function signInPath(provider: string, lang: AuthLanguage): string | null {
  if (provider === "antigravity")
    return lang === "ru"
      ? "откройте /menu → Модель, выберите Antigravity и нажмите «Войти в Google»"
      : "open /menu → Model, choose Antigravity and tap «Sign in to Google»";
  if (provider === "codex")
    return lang === "ru"
      ? "откройте /menu → Модель и выберите OpenAI (подписка) — я пришлю ссылку для входа"
      : "open /menu → Model and choose OpenAI (subscription) — I'll send a sign-in link";
  return null;
}

const SIGNS_IN = new Set(["claude", "antigravity", "codex"]);

// Ива сама не может работать: владельцу — только просьба о действии, без текста ошибки и без
// команд терминала (W1900, 19.12.2026: «нужно снова войти в Claude»; ADR-0040).
export function modelAuthText(provider: string, lang: AuthLanguage): string {
  if (provider === "claude" && readClaudeAuthSnapshot().source === "external")
    return lang === "ru"
      ? "Нужно обновить внешний пропуск Claude: проверьте службу синхронизации пропуска на машине, где стоит Ива, затем напишите мне любое сообщение."
      : "The external Claude pass needs renewing: check the pass synchronization service on the machine running Iva, then send me any message.";
  const name = Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider] : "API";
  if (!SIGNS_IN.has(provider))
    return lang === "ru"
      ? "Нужен новый ключ API: замените его в /menu → Модель, затем напишите мне любое сообщение."
      : "I need a new API key: replace it in /menu → Model, then send me any message.";
  const path = signInPath(provider, lang);
  if (path === null)
    return lang === "ru"
      ? `Нужно снова войти в ${name} на машине, где стоит Ива, затем напишите мне любое сообщение.`
      : `I need you to sign in to ${name} again on the machine running Iva, then send me any message.`;
  return lang === "ru"
    ? `Нужно снова войти в ${name}: ${path}, затем напишите мне любое сообщение.`
    : `I need you to sign in to ${name} again: ${path}, then send me any message.`;
}

/** Вход вернулся: короткое «снова на связи»; задания, упавшие без входа, разбирает агент. */
export function modelAuthRecoveryText(
  provider: string,
  lang: AuthLanguage,
): string {
  const name = Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider] : "API";
  return lang === "ru"
    ? `Вход в ${name} восстановлен, я снова на связи.`
    : `Login to ${name} is restored, I am available again.`;
}

/** A direct SDK caller reports its successful call in the existing schedule stderr tail. */
export function modelAuthSuccessLine(provider: string, at: number): string {
  return `iva-model-auth-success ${provider} ${at}`;
}
export function modelAuthSuccess(
  tail: string,
): { provider: string; at: number } | null {
  const match =
    /^iva-model-auth-success (claude|codex|openrouter|opencode|ollama|custom) (\d+)$/mu.exec(
      tail,
    );
  if (!match) return null;
  const at = Number(match[2]);
  return Number.isSafeInteger(at) && at > 0 ? { provider: match[1], at } : null;
}
