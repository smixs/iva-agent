/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion -- conversion keeps the injectable fetch boundary source-compatible. */
// Запрос к iva-core немедленно свернуть сессию — штатный роут
// POST /eve/v1/session/:sessionId/compact под общим токеном внутренних клиентов Ивы
// (agent/lib/eve-auth.ts).
import { localChannelUrl } from "./telegram-cancel-route.ts";

/** Адрес роута свёртки сессии по правилу хоста собственных роутов канала. */
export const localSessionCompactUrl = (
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
) =>
  localChannelUrl(
    `/eve/v1/session/${encodeURIComponent(sessionId)}/compact`,
    env,
  );

export type SessionCompactOutcome =
  | {
      readonly status: "compacted";
      readonly beforeTokens: number;
      readonly afterTokens: number;
    }
  | { readonly status: "nothing_to_compact"; readonly beforeTokens?: number }
  | { readonly status: "no_active_session" }
  | { readonly status: "failed"; readonly error?: string }
  | { readonly status: "accepted" };

type FetchResponse = {
  status: number;
  json?: () => Promise<unknown>;
};
type FetchImpl = (url: string, init: RequestInit) => Promise<FetchResponse>;

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseCompactBody(body: unknown): SessionCompactOutcome {
  if (!body || typeof body !== "object") return { status: "failed" };
  const record = body as Record<string, unknown>;
  if (
    record.status === "compacted" &&
    isFiniteNonNegative(record.beforeTokens) &&
    isFiniteNonNegative(record.afterTokens)
  ) {
    return {
      status: "compacted",
      beforeTokens: record.beforeTokens,
      afterTokens: record.afterTokens,
    };
  }
  if (record.status === "nothing_to_compact") {
    return isFiniteNonNegative(record.beforeTokens)
      ? { status: "nothing_to_compact", beforeTokens: record.beforeTokens }
      : { status: "nothing_to_compact" };
  }
  if (record.status === "no_active_session") {
    return { status: "no_active_session" };
  }
  if (record.status === "accepted") {
    return { status: "accepted" };
  }
  return typeof record.error === "string"
    ? { status: "failed", error: record.error }
    : { status: "failed" };
}

/**
 * Запрашивает немедленную свёртку сессии у ядра iva-core.
 * - 200: структурированный итог (`compacted` с токенами было/стало, `nothing_to_compact`,
 *   `no_active_session` или `failed`).
 * - 202: отложенная пометка (совместимость со старым сервером).
 * - 4xx: отказ роута — логируется и возвращается `{ status: "failed" }`.
 * - 5xx / таймаут / сетевой обрыв: выбрасывает исключение.
 */
export async function requestSessionCompact({
  url,
  bearer,
  fetchImpl = fetch as unknown as FetchImpl,
  timeoutMs = 60_000,
  logImpl = console.error,
}: {
  url: string;
  bearer: string;
  fetchImpl?: FetchImpl;
  timeoutMs?: number;
  logImpl?: (...parts: unknown[]) => void;
}): Promise<SessionCompactOutcome> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
    },
    body: "{}",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const { status } = response;
  if (status === 202) return { status: "accepted" };
  if (status === 200) {
    const body = await response.json?.().catch(() => null);
    return parseCompactBody(body);
  }
  if (status >= 400 && status < 500) {
    logImpl(`[telegram] eve отклонила свёртку сессии: HTTP ${String(status)}`);
    return { status: "failed", error: `HTTP ${String(status)}` };
  }
  throw new Error(`eve compact route answered HTTP ${String(status)}`);
}
