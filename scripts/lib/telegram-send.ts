// Транспорт Outbox для cron-пути: ночные отчёты (rollup), Watch и Brief уходят прямым
// fetch к Bot API, без запущенного eve. Разметка, гейт и фолбэки живут в самом шве
// (agent/lib/outbox.ts) — здесь остаются только HTTP-вызов и трактовка ответа Telegram.
//
// Контракт sendTelegramHtml:
//   • model-markdown → валидный Telegram-HTML, режется на чанки ≤4096 (≤1024 для подписи);
//   • каждый чанк шлётся с parse_mode=HTML;
//   • если Telegram вернул 400 (не распарсил сущности) — ОДНА повторная попытка тем же
//     чанком, но без тегов и без parse_mode (так 400 по сущностям невозможен), fellBack=true;
//   • любой другой отказ обрывает отчёт: ok=false с первой ошибкой роняет cron-скрипт
//     ненулевым кодом, а оставшиеся чанки Telegram не получает;
//   • retryTransient=true даёт каждому HTML/plain-вызову до трёх попыток при сети,
//     5xx, 408, 425 и 429; по умолчанию повторов нет;
//     Rich-отправка и Watch с onAcknowledged останавливаются при неизвестном
//     исходе (обрыв после соединения/5xx/408; для Watch также отсутствие ID);
//   • beforeAttempt (по умолчанию нет) спрашивается перед каждой попыткой, повторы после паузы
//     тоже: false — попытки нет, отправка кончается отказом без повтора;
//   • пустой отчёт — тоже ok=false: слать нечего, и молчать об этом нельзя;
//   • НИКОГДА не бросает — на любую ошибку возвращает { ok:false, error }.
// Возвращает { ok, fellBack, error } — вызывающий cron-скрипт по fellBack даёт агенту
// обратную связь в ту же сессию, чтобы он переформатировал следующий отчёт.
import {
  redactNotice,
  sendThroughOutbox,
  type OutboxAck,
  type OutboxTransport,
} from "../../agent/lib/outbox.ts";
import { traceOutbox, type TraceScope } from "../../agent/lib/trace.ts";
import {
  confettiOnce,
  parseTelegramDelivery,
  telegramSendDidNotConnect,
  telegramSendNetworkCode,
  telegramSendStatusUnknown,
} from "../../agent/lib/telegram-delivery.ts";
import { rememberBackgroundMessage } from "../../agent/lib/telegram-background.ts";
import { botIdFromToken } from "../../packages/telegram-bots/index.ts";
import { TELEGRAM_WIDGETS } from "../../agent/lib/telegram-widget.ts";
import { classifyDeliverStatus } from "./deliver-policy.ts";
import { screenPayload } from "./telegram-buttons.ts";
import { loadOutboundPluginMounts } from "./outbound-plugin-loader.ts";

type TelegramRequest = Record<string, unknown>;
type FetchImpl = typeof fetch;
type Sleep = (ms: number) => Promise<void>;

type PostAck = OutboxAck & {
  readonly messageId?: number;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
  /** beforeAttempt said no: no request was made. */
  readonly withdrawn?: boolean;
  /** HTTP status of a refusal; absent for network errors. */
  readonly status?: number;
};

export type TelegramSendOptions = {
  /** Persist the received ID before this delivery is acknowledged by Outbox. */
  readonly onAcknowledged?: (messageId: number) => void;
  readonly caption?: boolean;
  readonly retryTransient?: boolean;
  /** Тема форума (message_thread_id), когда сообщение идёт в тему группы. */
  readonly threadId?: string;
  readonly sleep?: Sleep;
  readonly fetchImpl?: FetchImpl;
  /**
   * Чей это ход — для журнала (ADR-0010). Ночной отчёт уходит тем же швом, что и ответ
   * в диалоге, и без своего имени вьюер прочитал бы rollup как разговор в Telegram.
   * Сессию знает вызывающий скрипт (`response.sessionId` клиента eve), сам шов — нет.
   */
  readonly trace?: TraceScope;
  /**
   * Поднимать до rich message, когда разметка его требует (`<tg-button>`, таблица): так
   * плановые ходы доносят кнопки. Отказ rich-пути — обычный HTML-путь (Outbox).
   * По умолчанию выключено: ночные отчёты идут прежним HTML-путём.
   */
  readonly rich?: boolean;
  /**
   * Проверка перед каждой попыткой, включая повтор после паузы: false — сообщение больше не
   * нужно, попытки нет. Alert о брошенном напоминании перечитывает здесь факт доставки;
   * Watch — свежее состояние диалога (живое окно владельца).
   */
  readonly beforeAttempt?: () => Promise<boolean>;
};

// Rich-пост (`iva post`): те же гейт и фолбэки, плюс два поля Bot API, которых у
// ночного отчёта нет — беззвучная отправка и тема форума.
export type TelegramRichOptions = Omit<TelegramSendOptions, "caption"> & {
  readonly silent?: boolean;
  readonly threadId?: string;
};

const MAX_ATTEMPTS = 3;
const MAX_RETRY_MS = 30_000;

const realSleep: Sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// Сообщение брошенной ошибки: у fetch-сбоя оно информативнее, чем String(error).
function errorMessage(e: unknown): string {
  return String(
    e !== null &&
      (typeof e === "object" || typeof e === "function") &&
      "message" in e
      ? (e.message ?? e)
      : e,
  );
}

function telegramRetryAfterMs(text: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    const value = (parsed as { parameters?: { retry_after?: unknown } } | null)
      ?.parameters?.retry_after;
    if (
      (typeof value !== "number" && typeof value !== "string") ||
      (typeof value === "string" && !value.trim())
    )
      return undefined;
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return Math.min(MAX_RETRY_MS, seconds * 1000);
  } catch {
    return undefined;
  }
}

/** beforeAttempt сказал «не слать»: попытки не было, и повторять её незачем. */
class AttemptWithdrawn extends Error {}

function checkedFetch(
  fetchImpl: FetchImpl,
  beforeAttempt: (() => Promise<boolean>) | undefined,
): FetchImpl {
  if (beforeAttempt === undefined) return fetchImpl;
  return async (...request) => {
    if (!(await beforeAttempt()))
      throw new AttemptWithdrawn("not sent: withdrawn before the attempt");
    return fetchImpl(...request);
  };
}

async function post(
  bot: string,
  method: string,
  body: TelegramRequest,
  fetchImpl: FetchImpl,
): Promise<PostAck> {
  try {
    const res = await fetchImpl(
      `https://api.telegram.org/bot${bot}/${method}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (res.ok) {
      const parsed: unknown = await res.json?.().catch(() => null);
      const id = (parsed as { result?: { message_id?: unknown } } | null)
        ?.result?.message_id;
      return {
        ok: true,
        ...(Number.isSafeInteger(id) && (id as number) > 0
          ? { messageId: id as number }
          : {}),
      };
    }
    const text = await res.text();
    // 400 = Telegram не распарсил HTML: единственный статус, где повтор без тегов помогает.
    return {
      ok: false,
      error: `${res.status}: ${text}`,
      status: res.status,
      retryPlain: res.status === 400,
      retryable: classifyDeliverStatus(res.status) === "retry",
      outcomeUnknown: telegramSendStatusUnknown(res.status),
      ...(res.status === 429
        ? { retryAfterMs: telegramRetryAfterMs(text) }
        : {}),
    };
  } catch (e) {
    const withdrawn = e instanceof AttemptWithdrawn;
    const code = telegramSendNetworkCode(e);
    return {
      ok: false,
      error: errorMessage(e) + (code ? ` (${code})` : ""),
      retryPlain: false,
      retryable: !withdrawn,
      outcomeUnknown: !withdrawn && !telegramSendDidNotConnect(code),
      ...(withdrawn ? { withdrawn: true } : {}),
    };
  }
}

async function postWithTransientRetry(
  attempt: () => Promise<PostAck>,
  sleep: Sleep,
): Promise<PostAck> {
  for (let number = 1; ; number++) {
    const ack = await attempt();
    if (ack.ok || !ack.retryable || number >= MAX_ATTEMPTS) return ack;
    await sleep(
      ack.retryAfterMs ?? Math.min(MAX_RETRY_MS, 1000 * 2 ** (number - 1)),
    );
  }
}

type SendPost = (method: string, body: TelegramRequest) => Promise<PostAck>;
function poster(
  bot: string,
  retryTransient: boolean,
  options: {
    fetchImpl: FetchImpl;
    sleep: Sleep;
    beforeAttempt?: TelegramSendOptions["beforeAttempt"];
    onAcknowledged?: TelegramSendOptions["onAcknowledged"];
  },
): SendPost {
  let stopError = "";
  let triedRich = false;
  const attempt: SendPost = async (method, body) => {
    if (stopError)
      return { ok: false, error: stopError, retryPlain: false, stop: true };
    if (method === "sendRichMessage") triedRich = true;
    const ack = await post(
      bot,
      method,
      body,
      checkedFetch(options.fetchImpl, options.beforeAttempt),
    );
    // A withdrawal ends the whole send: the rich -> HTML fallback and later chunks must not
    // ask beforeAttempt again, a second answer could differ from the first.
    if (!ack.ok && ack.withdrawn) {
      stopError = ack.error;
      return { ok: false, error: stopError, retryPlain: false, stop: true };
    }
    if (
      ack.ok
        ? options.onAcknowledged && ack.messageId === undefined
        : ack.outcomeUnknown && (options.onAcknowledged || triedRich)
    ) {
      stopError = ack.ok ? "missing message_id" : ack.error;
      return { ok: false, error: stopError, retryPlain: false, outcomeUnknown: true };
    }
    if (ack.ok && ack.messageId !== undefined && options.onAcknowledged) {
      try {
        options.onAcknowledged(ack.messageId);
      } catch (error) {
        stopError = `receipt not durable: ${errorMessage(error)}`;
        return {
          ok: false,
          error: stopError,
          retryPlain: false,
          stop: true,
        };
      }
    }
    // Keep the existing HTML-only cron contract (including opt-in transient retry)
    // when no rich send was attempted and no durable receipt was requested.
    return !ack.ok && ack.outcomeUnknown ? { ...ack, outcomeUnknown: false } : ack;
  };
  return (method, body) =>
    retryTransient
      ? postWithTransientRetry(() => attempt(method, body), options.sleep)
      : attempt(method, body);
}

// Ночной отчёт — цельный документ, а не диалог: если Telegram отказал не по разметке
// (flood control, 5xx, бот заблокирован), остаток слать некуда и незачем — добитый
// 429 продлевает throttle на весь токен, общий с интерактивным каналом. Помечаем
// такой отказ как stop, и шов бросает хвост — ровно как cron-путь делал до шва.
function messageTransport(
  chat: string,
  sendPost: SendPost,
  extra: TelegramRequest,
  rich: boolean | undefined,
): OutboxTransport {
  return {
    ...(rich
      ? {
          sendRich: (markdown: string) =>
            sendPost("sendRichMessage", {
              chat_id: chat,
              rich_message: { markdown },
              ...extra,
            }),
        }
      : {}),
    sendHtml: async (html) => {
      const ack = await sendPost("sendMessage", {
        chat_id: chat,
        text: html,
        parse_mode: "HTML",
        ...extra,
      });
      return ack.ok || ack.retryPlain ? ack : { ...ack, stop: true };
    },
    // Виджет Watch, Brief, Insight. Отказ по самому виджету (400, нет метода) — шов шлёт
    // подпись текстом; сеть, 429 и 5xx после повторов обрывают отчёт, как у HTML-пути.
    ...(TELEGRAM_WIDGETS === "auto"
      ? {
          sendWidget: async (html: string, caption: string) => {
            const ack = await sendPost("sendWidget", {
              chat_id: chat,
              html,
              ...(caption ? { caption } : {}),
              ...extra,
            });
            if (ack.ok) return ack;
            return ack.retryable
              ? { ...ack, stop: true }
              : { ...ack, retryPlain: false };
          },
        }
      : {}),
    // Повтор без разметки — последний шанс этого чанка. Не вышел и он: дальше по
    // отчёту идти не с чем, каким бы кодом Telegram ни ответил.
    sendPlain: async (text) => {
      const ack = await sendPost("sendMessage", {
        chat_id: chat,
        text,
        ...extra,
      });
      return ack.ok ? ack : { ...ack, stop: true };
    },
  };
}

const deliveredIds = (messageIds: readonly number[]) =>
  messageIds.length ? { messageIds } : {};

/**
 * Delivers a scheduled model result through Telegram, retaining its delivery choice.
 *
 * A leading IVA quiet-delivery marker is removed before formatting and enables
 * Telegram's soundless notification mode for every delivery fallback.
 */
export async function sendTelegramHtml(
  bot: string,
  chat: string,
  md: unknown,
  {
    caption = false,
    retryTransient = false,
    threadId,
    sleep = realSleep,
    fetchImpl = fetch,
    trace,
    rich,
    beforeAttempt,
    onAcknowledged,
  }: TelegramSendOptions = {},
): Promise<{
  ok: boolean;
  fellBack: boolean;
  error: string;
  messageIds?: readonly number[];
}> {
  await loadOutboundPluginMounts();
  const { text, silent, confetti } =
    typeof md === "string"
      ? parseTelegramDelivery(md)
      : { text: md, silent: false, confetti: false };
  const effect = confettiOnce(confetti, chat);
  const messageIds: number[] = [];
  const sendPost = poster(bot, retryTransient, {
    fetchImpl,
    sleep,
    beforeAttempt,
    onAcknowledged,
  });
  const transport = messageTransport(
    chat,
    async (method, body) => {
      const ack = await sendPost(method, { ...body, ...effect() });
      if (ack.ok && ack.messageId !== undefined) {
        messageIds.push(ack.messageId);
        const origin = trace?.source;
        const botId = botIdFromToken(bot);
        if (
          botId &&
          trace?.turn &&
          trace.session &&
          (origin === "watch" || origin === "brief" || origin === "reminder")
        ) {
          // Use the actual post-Gate chunk, never the unscreened model output.
          const richBody = body.rich_message as
            { markdown?: string } | undefined;
          const preview = body.text ?? richBody?.markdown ?? body.caption;
          await rememberBackgroundMessage(
            {
              botId,
              chatId: chat,
              messageId: ack.messageId,
              origin,
              turnId: trace.turn,
              sessionId: trace.session,
            },
            typeof preview === "string" ? preview : "",
          );
        }
      }
      return ack;
    },
    {
      ...(silent ? { disable_notification: true } : {}),
      ...(threadId ? { message_thread_id: threadId } : {}),
    },
    rich,
  );
  try {
    const { ok, fellBack, error } = await traceOutbox(
      { source: "cron", ...trace },
      String(text),
      () =>
        sendThroughOutbox(text as string, transport, {
          limit: caption ? 1024 : 4096,
          outboundPath: "schedule",
        }),
    );
    // Пустой рендер шов сам вернул провалом (nothing delivered): ночной скрипт падает
    // ненулевым кодом, как падал на 400 «message text is empty».
    return {
      ok,
      fellBack,
      error,
      ...deliveredIds(messageIds),
    };
  } catch (e) {
    // Шов бросает только на нестроковом md (гейт работает по строке) — контракт
    // «никогда не бросает» держим здесь, у самой границы cron-скриптов.
    return { ok: false, fellBack: false, error: errorMessage(e) };
  }
}

/**
 * Rich-пост в чат: `iva post` и всё, что шлёт готовый markdown одним сообщением.
 *
 * Отличий от sendTelegramHtml два. Первое — метод: rich_message.markdown уходит в
 * sendRichMessage, где Telegram сам рендерит картинки между абзацами, таблицы и
 * <details>. Второе — rich-путь выбран вызывающим (alwaysRich), а не разметкой:
 * пост из текста и картинок никаких rich-конструкций не содержит, но HTML-путь
 * картинки не рендерит.
 *
 * Фолбэка тут нет намеренно. Отказ Bot API — ошибка отправки: ok=false с текстом
 * ошибки, и наружу не уходит ничего. У канала фолбэк на месте (ответ в диалоге
 * лучше отдать хоть как-то), но пост в ЧУЖОЙ чат владелец просил именно постом:
 * молча выдать вместо него HTML-куски без картинок и отчитаться об успехе —
 * потеря, которую никто не заметит. HTML/plain-транспорт поэтому оставлен как
 * заглушка со stop: шов доходит до неё, только если rich отвергли, и сразу
 * возвращает тот же отказ, не трогая Bot API второй раз.
 */
export async function sendTelegramRich(
  bot: string,
  chat: string,
  markdown: unknown,
  {
    silent = false,
    threadId,
    retryTransient = false,
    sleep = realSleep,
    fetchImpl = fetch,
    trace,
  }: TelegramRichOptions = {},
): Promise<{ ok: boolean; fellBack: boolean; error: string }> {
  await loadOutboundPluginMounts();
  const sendPost = poster(bot, retryTransient, { fetchImpl, sleep });
  const extra: TelegramRequest = {
    ...(silent ? { disable_notification: true } : {}),
    ...(threadId ? { message_thread_id: threadId } : {}),
  };
  // Отказ rich-пути, чтобы вернуть его вызывающему как ошибку отправки: шов
  // спрашивает транспорт, а не наоборот, и другого места запомнить причину нет.
  let refusal = "";
  const refuse = (): Promise<OutboxAck> =>
    Promise.resolve({
      ok: false,
      error: refusal || "sendRichMessage was not attempted",
      retryPlain: false,
      stop: true,
    });
  const transport: OutboxTransport = {
    sendRich: async (text) => {
      const ack = await sendPost("sendRichMessage", {
        chat_id: chat,
        rich_message: { markdown: text },
        ...extra,
      });
      if (!ack.ok) {
        refusal = ack.error;
        console.error(
          ack.outcomeUnknown
            ? "[telegram] sendRichMessage: delivery outcome unknown:"
            : "[telegram] sendRichMessage отвергнут, пост не отправлен:",
          ack.error.slice(0, 300),
        );
      }
      return ack;
    },
    // Ни одного вызова Bot API: пост либо ушёл rich-сообщением, либо не ушёл.
    sendHtml: refuse,
    sendPlain: refuse,
  };
  try {
    const { ok, fellBack, error } = await traceOutbox(
      { source: "cron", ...trace },
      String(markdown),
      () =>
        sendThroughOutbox(markdown as string, transport, {
          alwaysRich: true,
          outboundPath: "schedule",
        }),
    );
    // Пустой рендер шов сам вернул провалом (nothing delivered): iva post не отчитается
    // успехом за пост, который никуда не уехал.
    return { ok, fellBack, error };
  } catch (e) {
    return { ok: false, fellBack: false, error: errorMessage(e) };
  }
}

/**
 * Сообщение с кнопкой, собранное кодом (предложение плагина): в стиле меню владельца — rich
 * message или текст с клавиатурой, как предложение обновления (ADR-0015), — через
 * outbound-Gate. Фолбэка без кнопки нет: без неё сообщение теряет смысл, и вызывающий
 * получает отказ, а не «успех» текстом.
 */
export async function sendTelegramScreen(
  bot: string,
  chat: string,
  markdown: string,
  {
    sleep = realSleep,
    fetchImpl = fetch,
  }: Pick<TelegramSendOptions, "sleep" | "fetchImpl"> = {},
): Promise<{ ok: boolean; error: string }> {
  const payload = screenPayload(redactNotice(markdown));
  const method = "rich_message" in payload ? "sendRichMessage" : "sendMessage";
  const ack = await postWithTransientRetry(
    () => post(bot, method, { chat_id: chat, ...payload }, fetchImpl),
    sleep,
  );
  return { ok: ack.ok, error: ack.ok ? "" : ack.error };
}

/**
 * A refusal that repeating cannot change: HTTP 4xx except 429, 408 (says nothing about the
 * outcome) and 401 (the token was rejected, not this message). 5xx, 429, 408, 401 and network
 * errors may heal, so the caller retries them.
 */
const definitiveRefusal = (ack: PostAck) =>
  !ack.ok &&
  ack.status !== undefined &&
  ack.status >= 400 &&
  ack.status < 500 &&
  ack.status !== 401 &&
  ack.status !== 408 &&
  ack.status !== 429;

const notModified = (ack: PostAck) =>
  !ack.ok && /message is not modified/iu.test(ack.error);

/** Keep text literal in rich markdown. */
const literalMarkdown = (text: string) =>
  text.replace(/[\\`*_{}[\]()#+.!|<>~=$-]/gu, "\\$&");

/**
 * Close the recorded Watch messages: the first one is edited to the close text (empty markup
 * removes any classic buttons), the others of the same signal are deleted, so one signal never
 * ends as several identical lines. A definitive refusal (the owner deleted the message, the
 * chat is gone) counts as done and is reported in `refused`; a transient failure is `ok: false`
 * and the whole close is repeated later (an edit that already landed answers "not modified",
 * a delete that already landed answers "not found").
 */
export async function closeTelegramWatchSignal(
  bot: string,
  chat: string,
  { messageIds, text }: { messageIds: readonly number[]; text: string },
  { fetchImpl = fetch }: Pick<TelegramSendOptions, "fetchImpl"> = {},
): Promise<{ ok: boolean; error: string; refused?: string }> {
  let refused = "";
  const closeText = redactNotice(text);
  const edit = (extra: Record<string, unknown>, message_id: number) =>
    post(
      bot,
      "editMessageText",
      {
        chat_id: chat,
        message_id,
        ...extra,
        reply_markup: { inline_keyboard: [] },
      },
      fetchImpl,
    );
  for (const [index, message_id] of messageIds.entries()) {
    let ack: PostAck;
    if (index === 0) {
      ack = await edit({ text: closeText }, message_id);
      // The receipt does not say how the message went out. A rich message refuses a plain
      // `text` edit, so one definitive refusal is retried once in the rich form.
      if (definitiveRefusal(ack) && !notModified(ack)) {
        const plainRefusal = ack.ok ? "" : ack.error;
        ack = await edit(
          { rich_message: { markdown: literalMarkdown(closeText) } },
          message_id,
        );
        if (!ack.ok && definitiveRefusal(ack))
          ack = {
            ...ack,
            error: `plain edit: ${plainRefusal}; rich edit: ${ack.error}`,
          };
      }
    } else {
      ack = await post(
        bot,
        "deleteMessage",
        { chat_id: chat, message_id },
        fetchImpl,
      );
    }
    if (ack.ok || notModified(ack)) continue;
    if (!definitiveRefusal(ack)) return { ok: false, error: ack.error };
    refused ||= ack.error;
  }
  return { ok: true, error: "", ...(refused ? { refused } : {}) };
}
