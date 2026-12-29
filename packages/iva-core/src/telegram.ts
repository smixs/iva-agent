import { timingSafeEqual } from "node:crypto";
import type { ModelMessage } from "ai";
import { defineChannel, POST } from "./definitions.ts";
import type {
  AuthPrincipal,
  Channel,
  ChannelContinuationOps,
  ChannelEventHandlers,
  InputRequest,
  InputResponse,
  JsonObject,
  MessageStreamEvent,
  SessionAuthContext,
  SessionHandle,
  TurnPolicy,
  ValidatedInputResponse,
} from "./types.ts";

export type { ModelMessage };

export type TelegramChatType = "channel" | "group" | "private" | "supergroup";

export interface TelegramUser {
  readonly firstName?: string;
  readonly id: string;
  readonly isBot: boolean;
  readonly languageCode?: string;
  readonly lastName?: string;
  readonly username?: string;
}

export interface TelegramChat {
  readonly id: string;
  readonly title?: string;
  readonly type: TelegramChatType;
  readonly username?: string;
}

export interface TelegramAttachment {
  readonly fileId: string;
  readonly fileName?: string;
  readonly fileUniqueId?: string;
  readonly height?: number;
  readonly kind: "document" | "photo";
  readonly mediaType?: string;
  readonly size?: number;
  readonly width?: number;
}

export interface TelegramMessageReference {
  readonly chat: TelegramChat;
  readonly from?: TelegramUser;
  readonly messageId: string;
  readonly messageThreadId?: number;
}

export interface TelegramMessage {
  readonly attachments: readonly TelegramAttachment[];
  readonly caption: string;
  readonly chat: TelegramChat;
  readonly from?: TelegramUser;
  readonly messageId: string;
  readonly messageThreadId?: number;
  readonly raw: Record<string, unknown>;
  readonly replyToMessage?: TelegramMessageReference;
  readonly text: string;
}

export interface TelegramCallbackQuery {
  readonly data?: string;
  readonly from: TelegramUser;
  readonly id: string;
  readonly message?: TelegramMessageReference;
  readonly raw: Record<string, unknown>;
}

export type TelegramUpdate =
  | { readonly kind: "callback_query"; readonly callbackQuery: TelegramCallbackQuery }
  | { readonly kind: "message"; readonly message: TelegramMessage };

export type TelegramBotToken = string | (() => string | Promise<string>);
export type TelegramFetch = typeof fetch;
export type TelegramWebhookSecretToken = string | (() => string | Promise<string>);
export type TelegramWebhookVerifier = (
  request: Request,
  body: string,
) => unknown;

export interface TelegramCredentials {
  readonly botToken?: TelegramBotToken;
}

export interface TelegramChannelCredentials extends TelegramCredentials {
  readonly webhookSecretToken?: TelegramWebhookSecretToken;
  readonly webhookVerifier?: TelegramWebhookVerifier;
}

export interface TelegramApiOptions {
  readonly apiBaseUrl?: string;
  readonly credentials?: TelegramCredentials;
  readonly fetch?: TelegramFetch;
  readonly fileBaseUrl?: string;
}

export interface TelegramApiResponse {
  readonly body: unknown;
  readonly ok: boolean;
  readonly status: number;
}

export interface TelegramMessageResult {
  readonly id: string;
  readonly chatId?: string;
  readonly chatType?: TelegramChatType;
  readonly raw: unknown;
}

export interface TelegramEphemeralMessageParameters {
  readonly callback_query_id?: string;
  readonly receiver_user_id: number | string;
}

export interface TelegramMessageBody {
  readonly disable_notification?: boolean;
  readonly ephemeral_message_parameters?: TelegramEphemeralMessageParameters;
  readonly link_preview_options?: Readonly<Record<string, unknown>>;
  readonly message_thread_id?: number;
  readonly protect_content?: boolean;
  readonly reply_markup?: Readonly<Record<string, unknown>>;
  readonly reply_parameters?: Readonly<Record<string, unknown>>;
  readonly text: string;
}

export interface TelegramHitlState {
  hitlCallbacks?: Record<string, InputResponse>;
  nextHitlCallbackId?: number;
  pendingFreeformReplies?: Record<string, string>;
}

export interface TelegramChannelState extends TelegramHitlState {
  botUsername?: string | null;
  chatId: string | null;
  chatType: TelegramChatType | null;
  conversationId: string | null;
  messageThreadId: number | null;
  triggeringUserId?: string | null;
  pendingAuthMessageIds?: Record<string, string>;
}

export interface TelegramHandle {
  readonly botUsername: string | undefined;
  readonly chatId: string;
  readonly chatType: TelegramChatType | undefined;
  readonly conversationId: string | undefined;
  readonly messageThreadId: number | undefined;
  request(method: string, body?: Record<string, unknown>): Promise<TelegramApiResponse>;
  post(message: string | TelegramMessageBody): Promise<TelegramMessageResult>;
  postEphemeral(
    userId: number | string,
    message: string | TelegramMessageBody,
    options?: { readonly callbackQueryId?: string },
  ): Promise<TelegramMessageResult>;
  sendMessage(message: string | TelegramMessageBody): Promise<TelegramMessageResult>;
  startTyping(action?: string): Promise<void>;
  answerCallbackQuery(input: {
    readonly callbackQueryId: string;
    readonly showAlert?: boolean;
    readonly text?: string;
  }): Promise<TelegramApiResponse>;
  editMessageReplyMarkup(input: {
    readonly messageId: number | string;
    readonly replyMarkup?: Readonly<Record<string, unknown>>;
  }): Promise<TelegramApiResponse>;
  editMessageText(input: {
    readonly messageId: number | string;
    readonly replyMarkup?: Readonly<Record<string, unknown>>;
    readonly text: string;
  }): Promise<TelegramApiResponse>;
}

export interface TelegramContext {
  readonly telegram: TelegramHandle;
}

export interface TelegramChannelContext extends TelegramContext {
  state: TelegramChannelState;
}

export interface TelegramEventContext
  extends TelegramChannelContext, ChannelContinuationOps {}

export interface TelegramInboundResultObject {
  readonly auth: AuthPrincipal | SessionAuthContext | null;
  readonly context?: readonly string[];
  readonly title?: string;
}

export type TelegramInboundResult = TelegramInboundResultObject | null;
export type TelegramInboundResultOrPromise =
  | TelegramInboundResult
  | Promise<TelegramInboundResult>;

export interface TelegramReceiveTarget {
  readonly chatId: number | string;
  readonly conversationId?: number | string;
  readonly initialMessage?: string | TelegramMessageBody;
  readonly messageThreadId?: number;
}

export interface TelegramInstrumentationMetadata extends Record<string, unknown> {
  readonly audience: "direct" | "group" | "unknown";
  readonly chatId: string | null;
  readonly chatType: TelegramChatType | null;
  readonly triggeringUserId: string | null;
}

export interface TelegramVerifyOptions {
  readonly secretToken: TelegramWebhookSecretToken | undefined;
  readonly webhookVerifier?: TelegramWebhookVerifier;
}

export interface TelegramInputRequestMessage {
  readonly freeformRequestId?: string;
  readonly replyMarkup?: Readonly<Record<string, unknown>>;
  readonly text: string;
}

export type TelegramChannelEvents = ChannelEventHandlers<TelegramEventContext>;

export interface TelegramChannelConfig {
  readonly api?: Omit<TelegramApiOptions, "credentials">;
  readonly botUsername?: string;
  readonly credentials?: TelegramChannelCredentials;
  readonly events?: TelegramChannelEvents;
  readonly onCallbackQuery?: (
    ctx: TelegramContext,
    query: TelegramCallbackQuery,
  ) => void | Promise<void>;
  readonly resolveCallbackAuth?: (
    ctx: TelegramContext,
    query: TelegramCallbackQuery,
  ) =>
    | AuthPrincipal
    | SessionAuthContext
    | null
    | Promise<AuthPrincipal | SessionAuthContext | null>;
  readonly onMessage?: (
    ctx: TelegramContext,
    message: TelegramMessage,
  ) => TelegramInboundResultOrPromise;
  readonly route?: string;
  readonly turnPolicy?: TurnPolicy;
  readonly uploadPolicy?: "disabled" | Record<string, unknown>;
}

export type TelegramChannel = Channel<
  TelegramChannelState,
  TelegramChannelContext,
  TelegramReceiveTarget,
  TelegramInstrumentationMetadata
>;

export const TELEGRAM_MESSAGE_TEXT_MAX_LENGTH = 4096;
export const TELEGRAM_HITL_CALLBACK_PREFIX = "eve:";
export const TELEGRAM_CALLBACK_RESPONSE_PREFIX = "telegram_callback:";
export const TELEGRAM_REPLY_RESPONSE_PREFIX = "telegram_reply:";
export const TELEGRAM_FILE_URL_PROTOCOL = "telegram-file:";

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function numStr(v: unknown): string | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "string" && v.trim().length > 0) return v.trim();
  return undefined;
}

function parseChatType(v: unknown): TelegramChatType | null {
  if (v === "private" || v === "group" || v === "supergroup" || v === "channel") return v;
  return null;
}

function parseUser(v: unknown): TelegramUser | undefined {
  if (!isObj(v)) return undefined;
  const id = numStr(v.id);
  if (!id) return undefined;
  return {
    id,
    isBot: v.is_bot === true,
    firstName: typeof v.first_name === "string" ? v.first_name : undefined,
    lastName: typeof v.last_name === "string" ? v.last_name : undefined,
    username: typeof v.username === "string" ? v.username : undefined,
    languageCode: typeof v.language_code === "string" ? v.language_code : undefined,
  };
}

function parseChat(v: unknown): TelegramChat | null {
  if (!isObj(v)) return null;
  const id = numStr(v.id);
  const type = parseChatType(v.type);
  if (!id || !type) return null;
  return {
    id,
    type,
    title: typeof v.title === "string" ? v.title : undefined,
    username: typeof v.username === "string" ? v.username : undefined,
  };
}

function parseMsgRef(v: unknown): TelegramMessageReference | undefined {
  if (!isObj(v)) return undefined;
  const chat = parseChat(v.chat);
  const messageId = numStr(v.message_id);
  if (!chat || !messageId) return undefined;
  return {
    chat,
    messageId,
    from: parseUser(v.from),
    messageThreadId: typeof v.message_thread_id === "number" ? v.message_thread_id : undefined,
  };
}

function parseAttachments(v: Record<string, unknown>): TelegramAttachment[] {
  const out: TelegramAttachment[] = [];
  if (Array.isArray(v.photo) && v.photo.length > 0) {
    const photos = v.photo
      .filter(isObj)
      .map((p) => ({
        fileId: typeof p.file_id === "string" ? p.file_id : "",
        fileUniqueId: typeof p.file_unique_id === "string" ? p.file_unique_id : undefined,
        width: typeof p.width === "number" ? p.width : undefined,
        height: typeof p.height === "number" ? p.height : undefined,
        size: typeof p.file_size === "number" ? p.file_size : undefined,
      }))
      .filter((p) => p.fileId.length > 0)
      .sort((a, b) => (b.size ?? (b.width ?? 0) * (b.height ?? 0)) - (a.size ?? (a.width ?? 0) * (a.height ?? 0)));
    if (photos[0]) {
      out.push({ ...photos[0], kind: "photo", fileName: "photo.jpg", mediaType: "image/jpeg" });
    }
  }
  if (isObj(v.document) && typeof v.document.file_id === "string" && v.document.file_id.length > 0) {
    out.push({
      kind: "document",
      fileId: v.document.file_id,
      fileUniqueId: typeof v.document.file_unique_id === "string" ? v.document.file_unique_id : undefined,
      fileName: typeof v.document.file_name === "string" ? v.document.file_name : undefined,
      mediaType: typeof v.document.mime_type === "string" ? v.document.mime_type : undefined,
      size: typeof v.document.file_size === "number" ? v.document.file_size : undefined,
    });
  }
  return out;
}

export function parseTelegramUpdate(value: unknown): TelegramUpdate | null {
  if (!isObj(value)) return null;
  if (isObj(value.message)) {
    const chat = parseChat(value.message.chat);
    const messageId = numStr(value.message.message_id);
    if (chat && messageId) {
      return {
        kind: "message",
        message: {
          chat,
          messageId,
          from: parseUser(value.message.from),
          messageThreadId:
            typeof value.message.message_thread_id === "number"
              ? value.message.message_thread_id
              : undefined,
          replyToMessage: parseMsgRef(value.message.reply_to_message),
          text: typeof value.message.text === "string" ? value.message.text : "",
          caption: typeof value.message.caption === "string" ? value.message.caption : "",
          attachments: parseAttachments(value.message),
          raw: value.message,
        },
      };
    }
  }
  if (isObj(value.callback_query) && typeof value.callback_query.id === "string" && value.callback_query.id.length > 0) {
    const from = parseUser(value.callback_query.from);
    if (from) {
      return {
        kind: "callback_query",
        callbackQuery: {
          id: value.callback_query.id,
          from,
          data: typeof value.callback_query.data === "string" ? value.callback_query.data : undefined,
          message: parseMsgRef(value.callback_query.message),
          raw: value.callback_query,
        },
      };
    }
  }
  return null;
}

export function telegramContinuationToken(input: {
  readonly chatId: number | string;
  readonly conversationId?: number | string;
  readonly messageThreadId?: number;
}): string {
  const thread = input.messageThreadId === undefined ? "" : String(input.messageThreadId);
  const conversation = input.conversationId === undefined ? "" : String(input.conversationId);
  return `${String(input.chatId)}:${thread}:${conversation}`;
}

export function splitTelegramMessageText(
  text: string,
  maxLength = TELEGRAM_MESSAGE_TEXT_MAX_LENGTH,
): string[] {
  if (text.length <= maxLength) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > maxLength) {
    let split = rest.lastIndexOf("\n", maxLength);
    if (split < Math.floor(maxLength * 0.5)) split = rest.lastIndexOf(" ", maxLength);
    if (split <= 0) split = maxLength;
    chunks.push(rest.slice(0, split));
    rest = rest.slice(split).replace(/^\n/u, "");
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

export async function resolveTelegramBotToken(token?: TelegramBotToken): Promise<string> {
  const source = token ?? process.env.TELEGRAM_BOT_TOKEN;
  if (!source) throw new Error("TELEGRAM_BOT_TOKEN is required.");
  return typeof source === "function" ? await source() : source;
}

export async function resolveTelegramWebhookSecretToken(
  secretToken?: TelegramWebhookSecretToken,
): Promise<string> {
  const source = secretToken ?? process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN;
  if (!source) throw new Error("TELEGRAM_WEBHOOK_SECRET_TOKEN is required.");
  return typeof source === "function" ? await source() : source;
}

export async function verifyTelegramRequest(
  request: Request,
  options: TelegramVerifyOptions,
): Promise<string> {
  const body = await request.text();
  if (options.webhookVerifier !== undefined) {
    const result = await options.webhookVerifier(request, body);
    if (!result) throw new Error("telegramChannel: inbound webhook verifier rejected the request.");
    return typeof result === "string" ? result : body;
  }
  const secretToken = await resolveTelegramWebhookSecretToken(options.secretToken);
  const header = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!header) throw new Error("telegramChannel: inbound request missing Telegram secret-token header.");
  const a = Buffer.from(secretToken);
  const b = Buffer.from(header);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new Error("telegramChannel: inbound request secret-token mismatch.");
  }
  return body;
}

async function parseResponseBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export async function callTelegramApi(input: {
  readonly apiBaseUrl?: string;
  readonly body?: JsonObject;
  readonly botToken?: TelegramBotToken;
  readonly fetch?: TelegramFetch;
  readonly method: string;
}): Promise<TelegramApiResponse> {
  const apiFetch = input.fetch ?? fetch;
  const token = await resolveTelegramBotToken(input.botToken);
  const init: RequestInit = {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
  };
  if (input.body !== undefined) {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input.body)) {
      if (v !== undefined) clean[k] = v;
    }
    init.body = JSON.stringify(clean);
  }
  const response = await apiFetch(
    `${input.apiBaseUrl ?? "https://api.telegram.org"}/bot${token}/${encodeURIComponent(input.method)}`,
    init,
  );
  return {
    body: await parseResponseBody(response),
    ok: response.ok,
    status: response.status,
  };
}

function toMessageResult(body: unknown): TelegramMessageResult {
  const res = isObj(body) && isObj(body.result) ? body.result : null;
  const chat = res && isObj(res.chat) ? res.chat : null;
  return {
    id: res ? (numStr(res.message_id) ?? "") : "",
    chatId: chat ? numStr(chat.id) : undefined,
    chatType: chat ? (parseChatType(chat.type) ?? undefined) : undefined,
    raw: body,
  };
}

/** HTTP refusal, as opposed to a fetch failure that may have lost only the response. */
export class TelegramSendRejected extends Error {
  readonly status: number;

  constructor(status: number, body: unknown) {
    super(`Telegram sendMessage failed with HTTP ${status}: ${JSON.stringify(body)}`);
    this.status = status;
  }
}

export async function sendTelegramMessage(
  input: TelegramApiOptions & { readonly body: TelegramMessageBody; readonly chatId: number | string },
): Promise<TelegramMessageResult> {
  const response = await callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "sendMessage",
    body: { ...(input.body as unknown as JsonObject), chat_id: input.chatId },
  });
  if (!response.ok) {
    throw new TelegramSendRejected(response.status, response.body);
  }
  return toMessageResult(response.body);
}

export async function sendTelegramChatAction(
  input: TelegramApiOptions & { readonly action: string; readonly chatId: number | string; readonly messageThreadId?: number },
): Promise<TelegramApiResponse> {
  return callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "sendChatAction",
    body: { chat_id: input.chatId, action: input.action, message_thread_id: input.messageThreadId },
  });
}

export async function answerTelegramCallbackQuery(
  input: TelegramApiOptions & { readonly callbackQueryId: string; readonly showAlert?: boolean; readonly text?: string },
): Promise<TelegramApiResponse> {
  return callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "answerCallbackQuery",
    body: { callback_query_id: input.callbackQueryId, show_alert: input.showAlert, text: input.text },
  });
}

export async function editTelegramMessageText(
  input: TelegramApiOptions & {
    readonly chatId: number | string;
    readonly messageId: number | string;
    readonly replyMarkup?: Readonly<Record<string, unknown>>;
    readonly text: string;
  },
): Promise<TelegramApiResponse> {
  return callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "editMessageText",
    body: {
      chat_id: input.chatId,
      message_id: Number(input.messageId),
      text: input.text,
      reply_markup: input.replyMarkup as JsonObject | undefined,
    },
  });
}

export async function editTelegramMessageReplyMarkup(
  input: TelegramApiOptions & {
    readonly chatId: number | string;
    readonly messageId: number | string;
    readonly replyMarkup?: Readonly<Record<string, unknown>>;
  },
): Promise<TelegramApiResponse> {
  return callTelegramApi({
    apiBaseUrl: input.apiBaseUrl,
    botToken: input.credentials?.botToken,
    fetch: input.fetch,
    method: "editMessageReplyMarkup",
    body: {
      chat_id: input.chatId,
      message_id: Number(input.messageId),
      reply_markup: input.replyMarkup as JsonObject | undefined,
    },
  });
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

export function renderTelegramInputRequest(
  request: InputRequest,
  state: TelegramHitlState,
): TelegramInputRequestMessage {
  const options = request.options;
  if (options && options.length > 0) {
    const buttons = options.map((option) => {
      const next = state.nextHitlCallbackId ?? 0;
      state.nextHitlCallbackId = next + 1;
      const callbackData = `${TELEGRAM_HITL_CALLBACK_PREFIX}${next.toString(36)}`;
      state.hitlCallbacks = {
        ...state.hitlCallbacks,
        [callbackData]: { optionId: option.id, requestId: request.requestId },
      };
      return { callback_data: callbackData, text: truncateText(option.label, 64) };
    });
    const rows: Array<Array<{ callback_data: string; text: string }>> = [];
    for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
    return {
      replyMarkup: { inline_keyboard: rows },
      text: truncateText(request.prompt, 4000),
    };
  }
  return {
    freeformRequestId: request.requestId,
    replyMarkup: {
      force_reply: true,
      input_field_placeholder: "Type your answer",
      selective: true,
    },
    text: truncateText(request.prompt, 4000),
  };
}

export function registerTelegramFreeformPrompt(
  state: TelegramHitlState,
  input: { readonly messageId: string; readonly requestId: string },
): void {
  state.pendingFreeformReplies = {
    ...state.pendingFreeformReplies,
    [input.messageId]: input.requestId,
  };
}

export function telegramCallbackInputResponse(callbackData: string): ValidatedInputResponse {
  return {
    optionId: "selected",
    requestId: `${TELEGRAM_CALLBACK_RESPONSE_PREFIX}${callbackData}`,
  };
}

export function telegramReplyInputResponse(input: {
  readonly messageId: string;
  readonly text: string;
}): ValidatedInputResponse {
  return {
    requestId: `${TELEGRAM_REPLY_RESPONSE_PREFIX}${input.messageId}`,
    text: input.text,
  };
}

export function isTelegramSyntheticResponse(response: InputResponse): boolean {
  return (
    response.requestId.startsWith(TELEGRAM_CALLBACK_RESPONSE_PREFIX) ||
    response.requestId.startsWith(TELEGRAM_REPLY_RESPONSE_PREFIX)
  );
}

export function resolveTelegramInputResponses(
  state: TelegramHitlState,
  responses: readonly InputResponse[],
): ValidatedInputResponse[] {
  const resolved: InputResponse[] = [];
  for (const response of responses) {
    if (response.requestId.startsWith(TELEGRAM_CALLBACK_RESPONSE_PREFIX)) {
      const callbackData = response.requestId.slice(TELEGRAM_CALLBACK_RESPONSE_PREFIX.length);
      const mapped = state.hitlCallbacks?.[callbackData];
      if (mapped !== undefined) {
        resolved.push(mapped);
        delete state.hitlCallbacks?.[callbackData];
      }
      continue;
    }
    if (response.requestId.startsWith(TELEGRAM_REPLY_RESPONSE_PREFIX)) {
      const messageId = response.requestId.slice(TELEGRAM_REPLY_RESPONSE_PREFIX.length);
      const requestId = state.pendingFreeformReplies?.[messageId];
      if (requestId !== undefined && response.text !== undefined) {
        resolved.push({ requestId, text: response.text });
        delete state.pendingFreeformReplies?.[messageId];
      }
      continue;
    }
    resolved.push(response);
  }
  return resolved;
}

export function formatTelegramContextBlock(context: {
  readonly botUsername?: string;
  readonly chatId: string;
  readonly chatTitle?: string;
  readonly chatType: TelegramChatType;
  readonly isMentioned?: boolean;
  readonly messageId: string;
  readonly messageThreadId?: number;
  readonly userId?: string;
  readonly username?: string;
}): string {
  return [
    "<telegram_context>",
    "response_medium: telegram",
    `chat_id: ${context.chatId}`,
    `chat_type: ${context.chatType}`,
    ...(context.chatTitle ? [`chat_title: ${context.chatTitle}`] : []),
    `message_id: ${context.messageId}`,
    ...(context.messageThreadId !== undefined ? [`message_thread_id: ${context.messageThreadId}`] : []),
    ...(context.userId ? [`user_id: ${context.userId}`] : []),
    ...(context.username ? [`username: ${context.username}`] : []),
    ...(context.botUsername ? [`bot_username: ${context.botUsername}`] : []),
    ...(context.isMentioned !== undefined ? [`is_mentioned: ${context.isMentioned}`] : []),
    "</telegram_context>",
  ].join("\n");
}

export function defaultTelegramAuth(message: TelegramMessageReference): SessionAuthContext {
  const principal = {
    authenticator: "telegram-webhook",
    principalId: message.from?.id ?? message.chat.id,
    principalType: "user",
    attributes: {
      chat_id: message.chat.id,
      chat_type: message.chat.type,
      ...(message.messageThreadId !== undefined
        ? { message_thread_id: String(message.messageThreadId) }
        : {}),
    },
  };
  return { initiator: principal, current: principal };
}

function initialTelegramState(botUsername?: string): TelegramChannelState {
  return {
    botUsername: botUsername ?? null,
    chatId: null,
    chatType: null,
    conversationId: null,
    hitlCallbacks: {},
    messageThreadId: null,
    nextHitlCallbackId: 0,
    pendingAuthMessageIds: {},
    pendingFreeformReplies: {},
    triggeringUserId: null,
  };
}

function buildHandle(
  config: TelegramChannelConfig,
  state: TelegramChannelState,
  session?: SessionHandle,
): TelegramHandle {
  const api = config.api;
  const credentials = config.credentials;
  const sendBody = async (msg: string | TelegramMessageBody): Promise<TelegramMessageResult> => {
    const body: TelegramMessageBody = typeof msg === "string" ? { text: msg } : msg;
    const parts = splitTelegramMessageText(body.text);
    let first: TelegramMessageResult | null = null;
    for (const part of parts) {
      const posted = await sendTelegramMessage({
        apiBaseUrl: api?.apiBaseUrl,
        fetch: api?.fetch,
        credentials,
        chatId: state.chatId ?? "",
        body: {
          ...body,
          text: part,
          message_thread_id: body.message_thread_id ?? state.messageThreadId ?? undefined,
        },
      });
      if (!first) first = posted;
      if (posted.id && (state.chatType === "group" || state.chatType === "supergroup") && state.chatId) {
        state.conversationId = posted.id;
        session?.continuation?.rekey(
          telegramContinuationToken({
            chatId: state.chatId,
            conversationId: posted.id,
            messageThreadId: state.messageThreadId ?? undefined,
          }),
        );
      }
    }
    return first ?? { id: "", raw: null };
  };
  return {
    botUsername: state.botUsername ?? config.botUsername,
    chatId: state.chatId ?? "",
    chatType: state.chatType ?? undefined,
    conversationId: state.conversationId ?? undefined,
    messageThreadId: state.messageThreadId ?? undefined,
    request: (method, body) =>
      callTelegramApi({
        apiBaseUrl: api?.apiBaseUrl,
        botToken: credentials?.botToken,
        fetch: api?.fetch,
        method,
        body: body as JsonObject | undefined,
      }),
    post: sendBody,
    sendMessage: sendBody,
    postEphemeral: (userId, msg, opts) => {
      const body: TelegramMessageBody = typeof msg === "string" ? { text: msg } : msg;
      return sendBody({
        ...body,
        ephemeral_message_parameters: {
          receiver_user_id: userId,
          ...(opts?.callbackQueryId ? { callback_query_id: opts.callbackQueryId } : {}),
        },
      });
    },
    startTyping: async (action = "typing") => {
      if (!state.chatId) return;
      await sendTelegramChatAction({
        apiBaseUrl: api?.apiBaseUrl,
        fetch: api?.fetch,
        credentials,
        chatId: state.chatId,
        action,
        messageThreadId: state.messageThreadId ?? undefined,
      }).catch(() => undefined);
    },
    answerCallbackQuery: (query) =>
      answerTelegramCallbackQuery({
        apiBaseUrl: api?.apiBaseUrl,
        fetch: api?.fetch,
        credentials,
        ...query,
      }),
    editMessageReplyMarkup: (args) =>
      editTelegramMessageReplyMarkup({
        apiBaseUrl: api?.apiBaseUrl,
        fetch: api?.fetch,
        credentials,
        chatId: state.chatId ?? "",
        ...args,
      }),
    editMessageText: (args) =>
      editTelegramMessageText({
        apiBaseUrl: api?.apiBaseUrl,
        fetch: api?.fetch,
        credentials,
        chatId: state.chatId ?? "",
        ...args,
      }),
  };
}

function isBotMentioned(msg: TelegramMessage, botUsername?: string): boolean {
  if (!botUsername) return false;
  const text = `${msg.text} ${msg.caption}`.toLowerCase();
  const handle = `@${botUsername.replace(/^@/u, "").toLowerCase()}`;
  return text.includes(handle);
}

export function telegramChannel(config: TelegramChannelConfig = {}): TelegramChannel {
  const onMessage: NonNullable<TelegramChannelConfig["onMessage"]> =
    config.onMessage ??
    ((_ctx, message) => ({ auth: defaultTelegramAuth(message) }));

  const channel = defineChannel<
    TelegramChannelState,
    TelegramChannelContext,
    TelegramReceiveTarget,
    TelegramInstrumentationMetadata
  >({
    kindHint: "telegram",
    turnPolicy: config.turnPolicy,
    state: initialTelegramState(config.botUsername),
    metadata: (state) => ({
      audience:
        state.chatType === "private"
          ? "direct"
          : state.chatType === "group" || state.chatType === "supergroup"
            ? "group"
            : "unknown",
      chatId: state.chatId,
      chatType: state.chatType,
      triggeringUserId: state.triggeringUserId ?? null,
    }),
    context: (state, session) => ({
      state,
      telegram: buildHandle(config, state, session),
      ...(session.continuation ? { continuation: session.continuation } : {}),
    }),
    routes: [
      POST<TelegramChannelState>(
        config.route ?? "/eve/v1/telegram",
        async (req, { from, waitUntil }) => {
          let body: string;
          try {
            body = await verifyTelegramRequest(req, {
              secretToken: config.credentials?.webhookSecretToken,
              webhookVerifier: config.credentials?.webhookVerifier,
            });
          } catch {
            return new Response("unauthorized", { status: 401 });
          }
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(body);
          } catch {
            return new Response("ok");
          }
          const update = parseTelegramUpdate(parsedJson);
          if (!update) return new Response("ok");

          if (update.kind === "message") {
            const msg = update.message;
            if (msg.chat.type === "channel") return new Response("ok");
            const state: TelegramChannelState = {
              ...initialTelegramState(config.botUsername),
              chatId: msg.chat.id,
              chatType: msg.chat.type,
              conversationId:
                msg.chat.type === "private"
                  ? null
                  : (msg.replyToMessage?.messageId ?? msg.messageId),
              messageThreadId: msg.messageThreadId ?? null,
              triggeringUserId: msg.from?.id ?? null,
            };
            const tg = buildHandle(config, state);
            const dispatch = async () => {
              const inbound = (await onMessage({ telegram: tg }, msg)) as
                | {
                    readonly auth?: SessionAuthContext | null;
                    readonly context?: readonly string[];
                    readonly message?: string | Record<string, unknown>;
                    readonly inputResponses?: readonly InputResponse[];
                    readonly title?: string;
                    readonly state?: Partial<TelegramChannelState>;
                  }
                | null
                | undefined;
              if (!inbound) return;
              const mergedState: TelegramChannelState = inbound.state
                ? { ...state, ...inbound.state }
                : state;
              const token = telegramContinuationToken({
                chatId: mergedState.chatId ?? msg.chat.id,
                conversationId: mergedState.conversationId ?? undefined,
                messageThreadId: mergedState.messageThreadId ?? undefined,
              });
              const contextBlock = formatTelegramContextBlock({
                botUsername: config.botUsername,
                chatId: msg.chat.id,
                chatTitle: msg.chat.title,
                chatType: msg.chat.type,
                isMentioned: isBotMentioned(msg, config.botUsername),
                messageId: msg.messageId,
                messageThreadId: msg.messageThreadId,
                userId: msg.from?.id,
                username: msg.from?.username,
              });
              const fullContext = [contextBlock, ...(inbound.context ?? [])];
              const replyText = msg.text || msg.caption;
              const replyInputResponses =
                inbound.inputResponses && inbound.inputResponses.length > 0
                  ? inbound.inputResponses
                  : msg.replyToMessage?.from?.isBot === true && replyText.trim().length > 0
                    ? [
                        telegramReplyInputResponse({
                          messageId: msg.replyToMessage.messageId,
                          text: replyText,
                        }),
                      ]
                    : undefined;
              if (replyInputResponses && replyInputResponses.length > 0) {
                const result = await from(token).respond(replyInputResponses, {
                  auth: inbound.auth,
                  context: fullContext,
                  state: mergedState,
                });
                if (result.status !== "ignored" && result.status !== "no_active_session") return;
              }
              const outboundMessage = inbound.message ?? replyText;
              await from(token).send(outboundMessage, {
                auth: inbound.auth,
                context: fullContext,
                state: mergedState,
                title: inbound.title,
                turnPolicy: config.turnPolicy,
              });
            };
            waitUntil(dispatch());
            return new Response("ok");
          }

          const query = update.callbackQuery;
          const chat = query.message?.chat;
          const state: TelegramChannelState = {
            ...initialTelegramState(config.botUsername),
            chatId: chat?.id ?? null,
            chatType: chat?.type ?? null,
            conversationId:
              chat?.type === "private" ? null : (query.message?.messageId ?? null),
            messageThreadId: query.message?.messageThreadId ?? null,
            triggeringUserId: query.from.id,
          };
          const tg = buildHandle(config, state);
          const dispatchCb = async () => {
            if (query.data?.startsWith(TELEGRAM_HITL_CALLBACK_PREFIX) && query.message?.chat.id) {
              const token = telegramContinuationToken({
                chatId: query.message.chat.id,
                conversationId: state.conversationId ?? undefined,
                messageThreadId: state.messageThreadId ?? undefined,
              });
              await tg.answerCallbackQuery({ callbackQueryId: query.id }).catch(() => undefined);
              const auth = config.resolveCallbackAuth
                ? await config.resolveCallbackAuth({ telegram: tg }, query)
                : defaultTelegramAuth({ ...query.message, from: query.from });
              await from(token).respond([telegramCallbackInputResponse(query.data)], {
                auth,
                state,
              });
              return;
            }
            if (config.onCallbackQuery) {
              await config.onCallbackQuery({ telegram: tg }, query);
            }
          };
          waitUntil(dispatchCb());
          return new Response("ok");
        },
      ),
    ],
    events: config.events ?? {},
  });

  // Expose default deliver handler for HITL synthetic resolution in tests
  if (channel.adapter) {
    channel.adapter.deliver = (payload: unknown) => Promise.resolve(payload);
  }
  return channel;
}

export type { MessageStreamEvent };
