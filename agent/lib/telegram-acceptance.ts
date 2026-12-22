import { AsyncLocalStorage } from "node:async_hooks";
import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type {
  TelegramChannelState,
  TelegramContext,
  TelegramInboundResultOrPromise,
  TelegramMessage,
} from "eve/channels/telegram";
import { parseTelegramUpdate } from "eve/channels/telegram";
import type { ChannelSource, RouteHandlerArgs } from "eve/channels";
import {
  acquireLock,
  loadJsonStrict,
  releaseLock,
  saveJsonAtomic,
} from "./json-store.ts";
import { dataDir } from "./data-dir.ts";
import { quarantineDamagedRecord } from "./damaged-record.ts";
import { chatKeyOf, hasTelegramPendingInputRequests } from "./run-status.ts";
import { traceInboundOutcome } from "./trace.ts";
import { TELEGRAM_QUEUE_RECEIPT_FIELD } from "./telegram-parts.ts";
import { isRecord } from "../../packages/guards/index.ts";
import {
  botIdFromUpdate,
  botScopedKey,
  isConfiguredPeerBot,
  liveTelegramEnv,
  resolveTelegramBot,
  TELEGRAM_BOT_ID_FIELD,
  TELEGRAM_BOT_ID_HEADER,
  TELEGRAM_PEER_BOT_FROM_FIELD,
  validTelegramBotId,
  type TelegramBotConfig,
} from "../../packages/telegram-bots/index.ts";
import {
  claimInboundPeerAssignment,
  completeInboundPeerAssignment,
} from "./colleague-assignments.ts";
import { colleagueBotIdOf, withTelegramBot } from "./telegram-bot-context.ts";
import { isColleaguesEnabled } from "./colleagues.ts";
import {
  addTelegramQueueReceipt,
  TELEGRAM_ACCEPTANCE_KIND_HEADER,
  TELEGRAM_ACCEPTANCE_ROUTE,
  TELEGRAM_CLOSED_SESSION_KIND,
  telegramTurnPolicy,
  validReceipt,
} from "./telegram-acceptance-wire.ts";

export {
  addTelegramQueueReceipt,
  TELEGRAM_ACCEPTANCE_KIND_HEADER,
  TELEGRAM_ACCEPTANCE_ROUTE,
  TELEGRAM_CLOSED_SESSION_KIND,
  telegramTurnPolicy,
};

type ReceiptContext = { receipt: string | null; handled: boolean };
type CompletedLedger = { botId: string; updates: number[] };
type AcceptedWebhookOptions = {
  completedUpdatesFile?: string;
  assignmentsFile?: string;
  settingsFile?: string;
  env?: NodeJS.ProcessEnv;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
};
type AcceptedWebhookHandler<TState> = (
  request: Request,
  args: RouteHandlerArgs<TState>,
) => Promise<Response>;
type TelegramReroute = {
  message: string;
  state: TelegramChannelState & { chatId: string };
};
type RequestMetadata = {
  botId: string | null;
  receipt: string | null;
  reroute: TelegramReroute | null;
  updateId: number | null;
  isBatchedPeerDm: boolean;
};

const receiptContext = new AsyncLocalStorage<ReceiptContext>();
const BOT_ID_PATTERN = /^(?<id>[1-9]\d*):/u;
const COMPLETED_UPDATES_LIMIT = 200;
// Process-local fence for bridge retries while one acceptance is still running.
// Remove with vercel/eve#2876, when replay can no longer outlive the 90 s acceptance window.
const inFlightUpdates = new Map<string, Promise<Response>>();
let missingWebhookSecretReported = false;

function telegramReroute(body: unknown): TelegramReroute | null {
  const update = parseTelegramUpdate(body);
  if (update?.kind !== "message") return null;
  const message = update.message;
  if (message.replyToMessage?.from?.isBot !== true) return null;
  const text = message.text || message.caption;
  if (text.trim().length === 0 && message.attachments.length === 0) return null;
  const privateChat = message.chat.type === "private";
  return {
    message: text,
    state: {
      botUsername: null,
      chatId: message.chat.id,
      chatType: message.chat.type,
      conversationId: privateChat ? null : message.replyToMessage.messageId,
      hitlCallbacks: {},
      messageThreadId: message.messageThreadId ?? null,
      nextHitlCallbackId: 0,
      pendingAuthMessageIds: {},
      pendingFreeformReplies: {},
      triggeringUserId: message.from?.id ?? null,
    },
  };
}

function hasValidWebhookSecret(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const expected = env.TELEGRAM_WEBHOOK_SECRET_TOKEN;
  if (!expected) {
    if (!missingWebhookSecretReported) {
      console.error(
        "[telegram] TELEGRAM_WEBHOOK_SECRET_TOKEN не задан: durable deduplication отключена",
      );
      missingWebhookSecretReported = true;
    }
    return false;
  }
  const supplied = request.headers.get("x-telegram-bot-api-secret-token");
  if (!supplied) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(supplied);
  return left.length === right.length && timingSafeEqual(left, right);
}

export interface PreparedPeerBotWebhookRequest {
  readonly request: Request;
  readonly peerBot: TelegramBotConfig | null;
  readonly assignmentId: string | null;
  readonly assignmentIds: readonly string[];
  readonly duplicateAssignment: boolean;
}

function stripPeerField(msg: Record<string, unknown>): {
  readonly cleaned: Record<string, unknown>;
  readonly stripped: boolean;
} {
  let stripped = false;
  const cleaned: Record<string, unknown> = { ...msg };
  if (TELEGRAM_PEER_BOT_FROM_FIELD in cleaned) {
    Reflect.deleteProperty(cleaned, TELEGRAM_PEER_BOT_FROM_FIELD);
    stripped = true;
  }
  if (Array.isArray(cleaned.iva_parts)) {
    cleaned.iva_parts = cleaned.iva_parts.map((part: unknown): unknown => {
      if (!isRecord(part) || !(TELEGRAM_PEER_BOT_FROM_FIELD in part)) {
        return part;
      }
      stripped = true;
      const copy = { ...part };
      Reflect.deleteProperty(copy, TELEGRAM_PEER_BOT_FROM_FIELD);
      return copy;
    });
  }
  return { cleaned, stripped };
}

function rebuildJsonRequest(request: Request, body: unknown): Request {
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  return new Request(request.url, {
    method: request.method,
    headers,
    body: JSON.stringify(body),
  });
}

/**
 * Готовит входящий webhook-запрос для eve, не изменяя код eve/:
 *   1) всегда удаляет внешнее поле `iva_peer_bot_from` (защита от подделки);
 *   2) если запрос аутентифицирован, опция коллег включена и отправитель `from.is_bot=true`
 *      является другим настроенным ботом этой установки (can_communicate_with_bots),
 *      переписывает `from.is_bot=false` и ставит доверенную метку `iva_peer_bot_from`,
 *      чтобы eve передала сообщение в runTelegramInbound;
 *   3) для личного поручения бота другому боту (private DM) регистрирует его в ledger
 *      поручений (дедупликация и однократная видимая строка владельцу в чате коллеги).
 */
export async function preparePeerBotWebhookRequest(
  request: Request,
  options: {
    readonly resolvedBot: TelegramBotConfig | null;
    readonly authenticated?: boolean;
    readonly env?: NodeJS.ProcessEnv;
    readonly settingsFile?: string;
    readonly assignmentsFile?: string;
    readonly apiBaseUrl?: string;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<PreparedPeerBotWebhookRequest> {
  const env = liveTelegramEnv(options.env ?? process.env);
  const authenticated =
    options.authenticated ?? hasValidWebhookSecret(request, env);
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return {
      request,
      peerBot: null,
      assignmentId: null,
      assignmentIds: [],
      duplicateAssignment: false,
    };
  }
  if (!isRecord(body) || !isRecord(body.message)) {
    return {
      request,
      peerBot: null,
      assignmentId: null,
      assignmentIds: [],
      duplicateAssignment: false,
    };
  }
  const { cleaned: cleanMessage, stripped } = stripPeerField(body.message);
  const from = isRecord(cleanMessage.from) ? cleanMessage.from : null;
  const peerBot =
    authenticated &&
    isColleaguesEnabled(options.settingsFile) &&
    from !== null &&
    from.is_bot === true
      ? isConfiguredPeerBot(
          from.id as string | number | null | undefined,
          options.resolvedBot?.botId,
          env,
        )
      : null;

  if (peerBot === null) {
    return {
      request: stripped
        ? rebuildJsonRequest(request, { ...body, message: cleanMessage })
        : request,
      peerBot: null,
      assignmentId: null,
      assignmentIds: [],
      duplicateAssignment: false,
    };
  }

  const origin = {
    botId: peerBot.botId as string,
    ...(peerBot.username ? { username: peerBot.username } : {}),
  };
  const nextMessage: Record<string, unknown> = {
    ...cleanMessage,
    from: { ...from, is_bot: false },
    [TELEGRAM_PEER_BOT_FROM_FIELD]: origin,
  };
  if (Array.isArray(nextMessage.iva_parts)) {
    nextMessage.iva_parts = nextMessage.iva_parts.map(
      (part: unknown): unknown => {
        if (
          !isRecord(part) ||
          !isRecord(part.from) ||
          part.from.is_bot !== true
        ) {
          return part;
        }
        const partFromId =
          typeof part.from.id === "string" || typeof part.from.id === "number"
            ? String(part.from.id)
            : "";
        if (partFromId !== peerBot.botId) return part;
        return {
          ...part,
          from: { ...part.from, is_bot: false },
          [TELEGRAM_PEER_BOT_FROM_FIELD]: origin,
        };
      },
    );
  }

  let finalMessage: Record<string, unknown> = nextMessage;
  const assignmentIds: string[] = [];
  const chat = isRecord(nextMessage.chat) ? nextMessage.chat : null;
  if (chat?.type === "private" && options.resolvedBot?.botId) {
    const hasPartsArray =
      Array.isArray(nextMessage.iva_parts) && nextMessage.iva_parts.length > 0;
    const candidateParts: Record<string, unknown>[] = hasPartsArray
      ? (nextMessage.iva_parts as unknown[]).filter(isRecord)
      : [nextMessage];
    const freshParts: Record<string, unknown>[] = [];
    const seenFreshIds = new Set<string>();
    let lastClaimedId: string | null = null;
    const fallbackId =
      typeof nextMessage.message_id === "number" ||
      typeof nextMessage.message_id === "string"
        ? nextMessage.message_id
        : typeof body.update_id === "number"
          ? body.update_id
          : 0;

    for (const part of candidateParts) {
      const partText =
        typeof part.text === "string"
          ? part.text
          : typeof part.caption === "string"
            ? part.caption
            : "";
      const partMessageId =
        typeof part.message_id === "number" ||
        typeof part.message_id === "string"
          ? part.message_id
          : fallbackId;
      const claimed = await claimInboundPeerAssignment({
        fromBotId: peerBot.botId as string,
        toBotId: options.resolvedBot.botId,
        messageId: partMessageId,
        text: partText,
        env,
        settingsFile: options.settingsFile,
        storeFile: options.assignmentsFile,
        apiBaseUrl: options.apiBaseUrl,
        fetchImpl: options.fetchImpl,
      });
      lastClaimedId = claimed.assignmentId;
      if (!claimed.duplicate && !seenFreshIds.has(claimed.assignmentId)) {
        seenFreshIds.add(claimed.assignmentId);
        assignmentIds.push(claimed.assignmentId);
        freshParts.push(part);
      }
    }

    if (freshParts.length === 0) {
      return {
        request,
        peerBot,
        assignmentId: lastClaimedId,
        assignmentIds: [],
        duplicateAssignment: true,
      };
    }

    if (hasPartsArray) {
      const carrier: Record<string, unknown> = { ...freshParts[0] };
      Reflect.deleteProperty(carrier, "iva_parts");
      if (
        TELEGRAM_QUEUE_RECEIPT_FIELD in nextMessage &&
        !(TELEGRAM_QUEUE_RECEIPT_FIELD in carrier)
      ) {
        carrier[TELEGRAM_QUEUE_RECEIPT_FIELD] =
          nextMessage[TELEGRAM_QUEUE_RECEIPT_FIELD];
      }
      if (
        TELEGRAM_BOT_ID_FIELD in nextMessage &&
        !(TELEGRAM_BOT_ID_FIELD in carrier)
      ) {
        carrier[TELEGRAM_BOT_ID_FIELD] = nextMessage[TELEGRAM_BOT_ID_FIELD];
      }
      finalMessage =
        freshParts.length === 1
          ? carrier
          : { ...carrier, iva_parts: freshParts };
    }
  }

  return {
    request: rebuildJsonRequest(request, { ...body, message: finalMessage }),
    peerBot,
    assignmentId: assignmentIds[0] ?? null,
    assignmentIds,
    duplicateAssignment: false,
  };
}

function configuredBotId(): string | null {
  return (
    BOT_ID_PATTERN.exec(process.env.TELEGRAM_BOT_TOKEN ?? "")?.groups?.id ??
    null
  );
}

export function wrapTelegramQueueOnMessage(
  onMessage: (
    context: TelegramContext,
    message: TelegramMessage,
  ) => TelegramInboundResultOrPromise,
): (
  context: TelegramContext,
  message: TelegramMessage,
) => Promise<Awaited<TelegramInboundResultOrPromise>> {
  return async (context, message) => {
    const raw = message?.raw;
    const receipt =
      typeof raw === "object" &&
      raw !== null &&
      !Array.isArray(raw) &&
      validReceipt(raw[TELEGRAM_QUEUE_RECEIPT_FIELD])
        ? raw[TELEGRAM_QUEUE_RECEIPT_FIELD]
        : null;
    if (typeof raw === "object" && raw !== null) {
      Reflect.deleteProperty(raw, TELEGRAM_QUEUE_RECEIPT_FIELD);
    }

    const result = await onMessage(context, message);
    // Trace: чем кончился inbound-пайплайн и каким апдейтом вызван начинающийся ход.
    // Место выбрано снаружи пайплайна: только здесь видны и сообщение, и его результат,
    // а сам пайплайн остаётся с одной точкой журнала (ADR-0010).
    const colleagueId = botIdFromUpdate({ message: raw });
    traceInboundOutcome(
      message,
      chatKeyOf(message.chat.id, message.messageThreadId, colleagueId),
      result?.context,
      result !== null && result !== undefined,
    );
    const active = receiptContext.getStore();
    if (result === null && receipt !== null && active?.receipt === receipt) {
      active.handled = true;
    }
    return result;
  };
}

async function metadataFromRequest(request: Request): Promise<RequestMetadata> {
  const headerBotId = request.headers.get(TELEGRAM_BOT_ID_HEADER)?.trim();
  const validHeaderBotId = validTelegramBotId(headerBotId) ? headerBotId : null;
  try {
    const body: unknown = await request.clone().json();
    const message =
      isRecord(body) && isRecord(body.message) ? body.message : null;
    const receipt = message?.[TELEGRAM_QUEUE_RECEIPT_FIELD];
    const chat = message && isRecord(message.chat) ? message.chat : null;
    const from = message && isRecord(message.from) ? message.from : null;
    const isBatchedPeerDm =
      chat?.type === "private" &&
      from?.is_bot === true &&
      Array.isArray(message?.iva_parts) &&
      message.iva_parts.length > 1;
    return {
      botId: validHeaderBotId ?? botIdFromUpdate(body),
      receipt: validReceipt(receipt) ? receipt : null,
      reroute: telegramReroute(body),
      updateId:
        isRecord(body) &&
        typeof body.update_id === "number" &&
        Number.isSafeInteger(body.update_id) &&
        body.update_id >= 0
          ? body.update_id
          : null,
      isBatchedPeerDm,
    };
  } catch (error) {
    console.error(
      `[telegram] не разобрал тело входящего запроса, dedup по update_id выключен: ${String(error)}`,
    );
    return {
      botId: validHeaderBotId,
      receipt: null,
      reroute: null,
      updateId: null,
      isBatchedPeerDm: false,
    };
  }
}

function validCompletedLedger(value: unknown): CompletedLedger {
  if (
    !isRecord(value) ||
    typeof value.botId !== "string" ||
    !Array.isArray(value.updates)
  ) {
    throw new Error("completed Telegram update ledger has invalid schema");
  }
  return value as CompletedLedger;
}

async function loadCompletedLedger(
  file: string,
  botId: string,
): Promise<{ ledger: CompletedLedger; recovered: boolean }> {
  try {
    const ledger = validCompletedLedger(
      await loadJsonStrict(file, { botId, updates: [] }),
    );
    const updates = ledger.updates.filter((id) => {
      if (Number.isSafeInteger(id) && id >= 0) return true;
      quarantineDamagedRecord(file, {
        reason: "invalid update id",
        record: id,
        label: "completed updates",
      });
      return false;
    });
    const recovered = updates.length !== ledger.updates.length;
    return { ledger: { ...ledger, updates }, recovered };
  } catch (error) {
    const message =
      error !== null && typeof error === "object" && "message" in error
        ? String(error.message)
        : String(error);
    if (
      !message.includes("damaged (invalid JSON)") &&
      !message.includes("ledger has invalid schema")
    ) {
      throw error;
    }
    console.error(
      `[telegram] ledger завершённых update пересоздан: ${message}`,
    );
    return { ledger: { botId, updates: [] }, recovered: true };
  }
}

async function withCompletedLedger<T>(
  file: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lock = `${file}.lock`;
  const token = await acquireLock(lock);
  try {
    return await fn();
  } finally {
    releaseLock(lock, token);
  }
}

async function hasCompletedUpdate(
  file: string,
  botId: string,
  updateId: number,
): Promise<boolean> {
  return withCompletedLedger(file, async () => {
    const { ledger, recovered } = await loadCompletedLedger(file, botId);
    if (recovered) await saveJsonAtomic(file, ledger);
    return ledger.botId === botId && ledger.updates.includes(updateId);
  });
}

async function recordCompletedUpdate(
  file: string,
  botId: string,
  updateId: number,
): Promise<void> {
  return withCompletedLedger(file, async () => {
    const { ledger, recovered } = await loadCompletedLedger(file, botId);
    const current = ledger.botId === botId ? ledger.updates : [];
    const updates = current.includes(updateId)
      ? current
      : [...current, updateId].slice(-COMPLETED_UPDATES_LIMIT);
    if (recovered || ledger.botId !== botId || updates !== current) {
      await saveJsonAtomic(file, { botId, updates });
    }
  });
}

// telegramChannel acknowledges webhooks before its waitUntil dispatch has called
// send(). The polling bridge needs a stronger receipt for durable FIFO replay:
// this wrapper runs the authored channel handler unchanged, but waits until its
// real Eve send has resolved before returning success.
export async function handleAcceptedTelegramWebhook<TState>(
  handler: AcceptedWebhookHandler<TState>,
  request: Request,
  args: RouteHandlerArgs<TState>,
  options: AcceptedWebhookOptions = {},
): Promise<Response> {
  const env = options.env ?? process.env;
  const {
    botId: requestedBotId,
    receipt,
    reroute,
    updateId,
    isBatchedPeerDm,
  } = await metadataFromRequest(request);
  const authenticated = hasValidWebhookSecret(request, env);
  const resolvedBot = resolveTelegramBot(requestedBotId, env);
  if (requestedBotId !== null && authenticated && resolvedBot === null) {
    return new Response(`unknown Telegram bot ${requestedBotId}`, {
      status: 404,
    });
  }
  const colleagueId = colleagueBotIdOf(resolvedBot);
  if (colleagueId !== null && !isColleaguesEnabled(options.settingsFile)) {
    return new Response(null, {
      status: 204,
      headers: { [TELEGRAM_ACCEPTANCE_KIND_HEADER]: "handled" },
    });
  }
  const botId = resolvedBot?.botId ?? configuredBotId();
  const completedFile =
    options.completedUpdatesFile ??
    join(
      dataDir(),
      colleagueId !== null
        ? `completed-updates.${colleagueId}.json`
        : "completed-updates.json",
    );
  // Старые/нестандартные payload без update_id сохраняют прежний путь обработки.
  // Для склеенной пачки межоботовых DM (iva_parts > 1) ранний выход по одному update_id
  // пропускается: preparePeerBotWebhookRequest проверяет каждую часть пачки по ledger
  // поручений, чтобы свежее поручение рядом с повтором не потерялось (specs/GroupAndAssignments.tla).
  if (
    !isBatchedPeerDm &&
    updateId !== null &&
    authenticated &&
    botId !== null &&
    (await hasCompletedUpdate(completedFile, botId, updateId))
  ) {
    return new Response(null, {
      status: 204,
      headers: { [TELEGRAM_ACCEPTANCE_KIND_HEADER]: "handled" },
    });
  }
  const prepared = await preparePeerBotWebhookRequest(request, {
    resolvedBot,
    authenticated,
    env,
    settingsFile: options.settingsFile,
    assignmentsFile: options.assignmentsFile,
    apiBaseUrl: options.apiBaseUrl,
    fetchImpl: options.fetchImpl,
  });
  if (prepared.duplicateAssignment) {
    return new Response(null, {
      status: 204,
      headers: { [TELEGRAM_ACCEPTANCE_KIND_HEADER]: "handled" },
    });
  }
  const effectiveRequest = prepared.request;
  const inFlightKey =
    updateId !== null && authenticated && botId !== null
      ? `${botId}:${updateId}`
      : null;
  const existing =
    inFlightKey === null ? undefined : inFlightUpdates.get(inFlightKey);
  if (existing) return (await existing).clone();

  const stateWithBot = (state: TState | undefined): TState | undefined => {
    if (colleagueId === null || state === undefined || !isRecord(state)) {
      return state;
    }
    return {
      ...state,
      botId: colleagueId,
      ...(resolvedBot?.username ? { botUsername: resolvedBot.username } : {}),
    };
  };
  const scopedAddress = (address: string): string =>
    botScopedKey(address, colleagueId);

  const processing = receiptContext.run(
    { receipt, handled: false },
    async () => {
      const background: Promise<unknown>[] = [];
      let accepted = false;
      let closedSession = false;
      const updateLabel = updateId === null ? "unknown" : String(updateId);

      const wrappedFrom: RouteHandlerArgs<TState>["from"] = (address) => {
        const source = args.from(scopedAddress(address));
        const send: ChannelSource<TState>["send"] = async (
          message,
          options,
        ) => {
          const nextOptions =
            options && "state" in options && options.state !== undefined
              ? {
                  ...options,
                  state: stateWithBot(options.state),
                  turnPolicy: telegramTurnPolicy(),
                }
              : {
                  ...options,
                  turnPolicy: telegramTurnPolicy(),
                };
          const active = await source.send(message, nextOptions);
          accepted = true;
          return active;
        };
        const respond: ChannelSource<TState>["respond"] = async (
          inputResponses,
          options,
        ) => {
          // A reply without pending input becomes a new turn. Carry only the
          // parsed command flag, never replace the validated reply address.
          const replyState = (route: TelegramReroute) =>
            stateWithBot({
              ...route.state,
              digestRequested:
                isRecord(options.state) && options.state.digestRequested === true,
            } as TState);
          const active = await args.resolveSession(scopedAddress(address));
          if (active !== undefined) {
            if (reroute !== null) {
              const scanStartedAt = Date.now();
              let pendingInput = false;
              let scanError: unknown;
              try {
                pendingInput = hasTelegramPendingInputRequests(
                  chatKeyOf(
                    reroute.state.chatId,
                    reroute.state.messageThreadId,
                    colleagueId,
                  ),
                  active.id,
                );
              } catch (error) {
                scanError = error;
              }
              const scanElapsedMs = Date.now() - scanStartedAt;
              if (!pendingInput) {
                if (scanError === undefined) {
                  console.error(
                    `[telegram] reply has no pending input after ${scanElapsedMs}ms; delivering as a new message (update ${updateLabel})`,
                  );
                } else {
                  const reason =
                    scanError instanceof Error
                      ? scanError.message
                      : typeof scanError === "string"
                        ? scanError
                        : "unknown error";
                  console.error(
                    `[telegram] pending input scan failed after ${scanElapsedMs}ms; delivering reply as a new message (update ${updateLabel}): ${reason}`,
                  );
                }
                return send(reroute.message, {
                  ...options,
                  state: replyState(reroute),
                });
              }
            }

            let result;
            try {
              result = await active.respond(inputResponses, {
                auth: options.auth,
                ...(options.context === undefined
                  ? {}
                  : { context: options.context }),
                ...(options.outputSchema === undefined
                  ? {}
                  : { outputSchema: options.outputSchema }),
              });
            } catch (error) {
              if (reroute === null) throw error;
              const reason =
                error instanceof Error ? error.message : String(error);
              console.error(
                `[telegram] reply response failed; delivering as a new message (update ${updateLabel}): ${reason}`,
              );
              return send(reroute.message, {
                ...options,
                state: replyState(reroute),
              });
            }
            if (result.status === "accepted") {
              accepted = true;
              return args.attachSession(result.sessionId);
            }
          }

          if (reroute === null) {
            closedSession = true;
            throw new Error("Telegram response targeted an inactive session");
          }
          console.error(
            `[telegram] reply to a closed session; delivering as a new message (update ${updateLabel})`,
          );
          return send(reroute.message, {
            ...options,
            state: replyState(reroute),
          });
        };
        return {
          cancel: source.cancel.bind(source),
          clear: source.clear.bind(source),
          compact: source.compact.bind(source),
          reset: source.reset.bind(source),
          respond,
          send,
        };
      };

      const wrappedArgs: RouteHandlerArgs<TState> = {
        ...args,
        from: wrappedFrom,
        resolveSession: (address) =>
          args.resolveSession(scopedAddress(address)),
        waitUntil: (task: Promise<unknown>) => {
          background.push(Promise.resolve(task));
        },
      };
      const invoke = () => handler(effectiveRequest, wrappedArgs);
      const response = await (resolvedBot
        ? withTelegramBot(resolvedBot, invoke)
        : invoke());

      if (!response.ok) return response;
      await Promise.allSettled(background);
      const handled = receiptContext.getStore()?.handled === true;
      if (accepted || handled) {
        if (accepted && prepared.assignmentIds.length > 0) {
          for (const assignmentId of prepared.assignmentIds) {
            try {
              await completeInboundPeerAssignment(assignmentId, {
                storeFile: options.assignmentsFile,
              });
            } catch (error) {
              console.error(
                "[telegram] не смог завершить запись поручения:",
                error,
              );
            }
          }
        }
        if (updateId !== null && authenticated && botId !== null) {
          try {
            await recordCompletedUpdate(completedFile, botId, updateId);
          } catch (error) {
            // Ход уже принят: ошибка ledger не должна вернуть 5xx и запустить тот же ход снова.
            console.error(
              "[telegram] не смог записать завершённый update:",
              error,
            );
          }
        }
        return new Response(null, {
          status: 204,
          headers: {
            [TELEGRAM_ACCEPTANCE_KIND_HEADER]: accepted ? "turn" : "handled",
          },
        });
      }
      if (closedSession) {
        return new Response("Telegram reply targeted a closed session", {
          status: 409,
          headers: {
            [TELEGRAM_ACCEPTANCE_KIND_HEADER]: TELEGRAM_CLOSED_SESSION_KIND,
          },
        });
      }
      return new Response("Telegram update was not accepted by Eve", {
        status: 503,
      });
    },
  );
  if (inFlightKey !== null) inFlightUpdates.set(inFlightKey, processing);
  try {
    return await processing;
  } finally {
    if (inFlightKey !== null && inFlightUpdates.get(inFlightKey) === processing)
      inFlightUpdates.delete(inFlightKey);
  }
}
