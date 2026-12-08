// Вход /compact из моста: роут сразу запускает свёртку сессии в ядре iva-core и
// возвращает одну живую строку ответа Ивы (было → стало в токенах контекста, либо
// честный ответ при пустой/короткой истории или сбое). Никаких промежуточных статусов.
import type { RouteHandlerArgs } from "eve/channels";
import { verifyTelegramRequest } from "eve/channels/telegram";
import type { SessionCompactOutcome } from "./eve-compact.ts";
import {
  parseTelegramResetTarget,
  type ResetTarget,
} from "./telegram-reset-route.ts";
import { getChatStatus } from "./run-status.ts";
import { getLang } from "./i18n.ts";

export const TELEGRAM_COMPACT_ROUTE = "/eve/v1/telegram/compact";

export function formatCompactTokenCount(tokens: number): string {
  const safe = Number.isFinite(tokens) ? Math.max(0, Math.round(tokens)) : 0;
  return String(safe).replace(/\B(?=(\d{3})+(?!\d))/gu, " ");
}

export function formatCompactReply(
  outcome: SessionCompactOutcome,
  lang: "ru" | "en" = getLang(),
): string {
  const pick = (en: string, ru: string) => (lang === "ru" ? ru : en);
  if (outcome.status === "compacted") {
    const before = formatCompactTokenCount(outcome.beforeTokens);
    const after = formatCompactTokenCount(outcome.afterTokens);
    return pick(
      `Compressed our conversation: ${before} → ${after} context tokens.`,
      `Сжала разговор: было ${before} → стало ${after} токенов контекста.`,
    );
  }
  if (outcome.status === "nothing_to_compact") {
    return pick(
      "Nothing to compress yet — our conversation is still short.",
      "Сжимать пока нечего — разговор совсем короткий.",
    );
  }
  if (outcome.status === "no_active_session") {
    return pick(
      "There's nothing to compress yet: the conversation has just been cleared.",
      "Пока сжимать нечего: разговор только что очищен.",
    );
  }
  if (outcome.status === "accepted") {
    return pick(
      "I'll compress the conversation before the next answer.",
      "Сожму разговор перед следующим ответом.",
    );
  }
  return pick(
    "Couldn't compress our conversation right now, kept everything as is — try again in a moment.",
    "Не получилось сжать разговор сейчас, оставила всё как есть — попробуй ещё раз чуть позже.",
  );
}

async function readCompactRequest(req: Request, secretToken?: string) {
  let raw;
  try {
    raw = await verifyTelegramRequest(req, { secretToken });
  } catch {
    return new Response("unauthorized", { status: 401 });
  }
  let body: { chatKey?: unknown; target?: unknown } | null;
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    return new Response("invalid JSON", { status: 400 });
  }
  const key = body?.chatKey;
  const target = parseTelegramResetTarget(body?.target);
  if (
    typeof key !== "string" ||
    !/^(?:bot:[1-9]\d*:)?-?\d+:\d*$/u.test(key) ||
    !target
  )
    return new Response("chatKey and target are required", { status: 400 });
  return { key, target };
}

type CompactOperations = Pick<
  RouteHandlerArgs,
  "attachSession" | "resolveSession"
>;
function resolveCompactSession(
  target: ResetTarget,
  operations: CompactOperations,
) {
  if (target.sessionId !== undefined)
    return operations.attachSession(target.sessionId);
  const address = target.address;
  return operations.resolveSession(
    `${address.chatId}:${address.messageThreadId ?? ""}:${address.conversationId ?? ""}`,
  );
}

export async function handleTelegramCompactRequest(
  req: Request,
  operations: CompactOperations,
  compact: (sessionId: string) => Promise<SessionCompactOutcome>,
  secretToken?: string,
): Promise<Response> {
  const parsed = await readCompactRequest(req, secretToken);
  if (parsed instanceof Response) return parsed;
  const { key, target } = parsed;
  const session = await resolveCompactSession(target, operations);
  if (!session || getChatStatus(key)?.resetAt !== undefined)
    return Response.json({
      text: formatCompactReply({ status: "no_active_session" }),
    });
  const outcome = await compact(session.id).catch(
    (error: unknown): SessionCompactOutcome => ({
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  return Response.json({
    text: formatCompactReply(outcome),
  });
}
