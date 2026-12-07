// Чат хода для инструментов моста `scripts/iva-acp-tools-mcp.ts` на пути antigravity.
// Инструменты там исполняет `agy acp` в своём процессе, и контекст хода eve до них не
// доходит. Провайдер кладёт в env моста урезанную копию auth хода, мост восстанавливает
// из неё ctx.session: helper, remind, schedule и send_file видят тот же чат, что в eve.
// Только локаторы чата и вид хода — без имён, заголовков и токенов: env едет по ACP JSON-RPC.

import { isRecord } from "../../packages/guards/index.ts";

export const ACP_TURN_AUTH_ENV = "IVA_TURN_AUTH";

const KEPT_ATTRIBUTES = [
  "chat_id",
  "chat_type",
  "message_thread_id",
  "bot_id",
  "iva_turn",
  "iva_helper",
] as const;

export type AcpTurnAuthEntry = {
  readonly authenticator: string;
  readonly principalType?: string;
  readonly attributes: Readonly<Record<string, string>>;
};

export type AcpTurnAuth = {
  readonly sessionId: string;
  readonly turnId: string;
  readonly initiator: AcpTurnAuthEntry | null;
  readonly current: AcpTurnAuthEntry | null;
};

type LooseAuth = {
  readonly authenticator?: unknown;
  readonly principalType?: unknown;
  readonly attributes?: unknown;
} | null;

function entryOf(raw: unknown): AcpTurnAuthEntry | null {
  if (!isRecord(raw) || typeof raw.authenticator !== "string") return null;
  const source = isRecord(raw.attributes) ? raw.attributes : {};
  const attributes: Record<string, string> = {};
  for (const key of KEPT_ATTRIBUTES) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) attributes[key] = value;
  }
  return {
    authenticator: raw.authenticator,
    ...(typeof raw.principalType === "string"
      ? { principalType: raw.principalType }
      : {}),
    attributes,
  };
}

/** Урезанная копия auth хода eve для env моста; null — у хода нет auth. */
export function acpTurnAuthOf(
  auth:
    | { readonly initiator?: LooseAuth; readonly current?: LooseAuth }
    | null
    | undefined,
  key: { readonly sessionId?: string; readonly turnId?: string } = {},
): AcpTurnAuth | null {
  const initiator = entryOf(auth?.initiator);
  const current = entryOf(auth?.current);
  if (initiator === null && current === null) return null;
  return {
    sessionId: key.sessionId ?? "",
    turnId: key.turnId ?? "",
    initiator,
    current,
  };
}

export function encodeAcpTurnAuth(auth: AcpTurnAuth): string {
  return JSON.stringify(auth);
}

/** Разбор env моста; битое значение — как будто чата нет. */
export function decodeAcpTurnAuth(raw: string | undefined): AcpTurnAuth | null {
  if (raw === undefined || raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  return acpTurnAuthOf(
    {
      initiator: parsed.initiator as LooseAuth,
      current: parsed.current as LooseAuth,
    },
    {
      sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : "",
      turnId: typeof parsed.turnId === "string" ? parsed.turnId : "",
    },
  );
}
