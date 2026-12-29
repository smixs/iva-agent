// Outbox — единственный шов наружу. Всё, что агент говорит в Telegram, проходит
// здесь: ответ модели из Channel (agent/channels/telegram.ts) и ночные отчёты
// cron-скриптов (scripts/lib/telegram-send.ts). Внутри шва живут outbound-Gate,
// маршрутизация в rich-сообщение, нарезка на HTML-чанки и plain-фолбэк — снаружи
// остаётся только транспорт Bot API, свой у каждого пути. Новый путь наружу
// пишется как OutboxTransport, и обойти гейт по дороге больше нечем.
//
// Служебные реплики самого harness (статус «Работаю…», ack на кнопку, уведомление
// о падении хода, экраны /menu, экран обновления) идут мимо шва: это не текст модели,
// а UI канала. Но мимо шва — не мимо гейта. Правило одно на весь репо:
//   • реплика из одних статических строк (лейблы фаз, кнопки, «Работаю…») гейт не
//     проходит — редактить в ней нечего;
//   • реплика, в которую подставлен runtime-контент (текст ошибки, вывод команды,
//     содержимое файла), проходит гейт ДО отправки — иначе секрет уезжает в чат в
//     обход Outbox;
//   • гейт стоит на вызове Bot API, а не во вьюхе над ним: у канала это noticeSender
//     ниже, у моста — tg() в scripts/poller/transport.ts, у апдейтера — call() в
//     scripts/lib/telegram-status.ts, у Brain — своя отправка. Один вызов гейтит
//     тикер, сводку, «уже идёт» и перерисовку разом, и следующий экран гейт забыть
//     не сможет;
//   • отдельный гейт на СБОРКЕ текста остаётся ровно там, где текст потом режут
//     (гист в error-humanizer, деталь ошибки в telegram-media): обрезанный ключ гейт
//     уже не узнаёт, и его голова уехала бы в чат целой.
// Речь только о том, что видит чат: вывод в терминал и journal (апдейтер печатает
// туда ход сборки) гейт не проходит — там и так лежит полный лог.
// Скрипты, которым авторское дерево недоступно на загрузке (CLI, апдейтер), берут
// то же самое через scripts/lib/notice.ts.
//
// Импорты с расширением .ts намеренно: модуль грузится не только из eve-бандла, но
// и голым node (cron → scripts/lib/telegram-send.ts), где «./x.js» → «./x.ts» никто
// не переписывает.
import { scanOutbound } from "./security-gate.ts";
import {
  transformOutboundText,
  type OutboundTextContext,
  type OutboundTextMode,
  type OutboundTextPath,
} from "./outbound-text.ts";
import { traceOutboundGate } from "./trace.ts";
import {
  hasRichButtons,
  htmlToPlain,
  needsRichMessage,
  shortenButtonsData,
  withButtonTypes,
  toTelegramHtmlChunks,
} from "./telegram-format.ts";
import {
  noteWidgetRefusal,
  splitWidgets,
  widgetProblem,
  type ReplyPart,
} from "./telegram-widget.ts";

// Ответ транспорта на одну попытку доставки.
//   retryPlain=true — точно не принято, тот же кусок можно отправить без разметки;
//   outcomeUnknown=true — запрос мог дойти, ни повтор, ни фолбэк не безопасны;
//   stop=true — отказ накрывает не один кусок, а всю отправку (flood control, 5xx,
//     бот заблокирован): шов бросает хвост, не добивая Bot API оставшимися чанками.
// Без stop шов идёт к следующему куску: потерять кусок ответа лучше, чем весь хвост.
export type OutboxAck =
  | { ok: true }
  | {
      ok: false;
      error: string;
      retryPlain: boolean;
      stop?: boolean;
      outcomeUnknown?: boolean;
    };

export type OutboxTransport = {
  sendHtml: (html: string) => Promise<OutboxAck>;
  sendPlain: (text: string) => Promise<OutboxAck>;
  // Только там, где Bot API это умеет (sendRichMessage): таблицы, таск-листы,
  // <details>, блочные формулы. Без него шов сразу идёт HTML-путём.
  sendRich?: (markdown: string) => Promise<OutboxAck>;
  // Только там, где транспорт умеет sendWidget (Bot API 10.4). Без него шов шлёт
  // вместо виджета его подпись текстом (agent/lib/telegram-widget.ts).
  sendWidget?: (html: string, caption: string) => Promise<OutboxAck>;
};

export type OutboxResult = {
  ok: boolean; // всё, что шов начал отправлять, доставлено
  delivered: number; // сколько сообщений реально ушло в чат
  fellBack: boolean; // хотя бы один кусок ушёл без разметки или кнопки ушли без rich
  error: string; // неизвестный исход важнее прежнего отказа или потери кнопок
  outcomeUnknown?: true; // возможная доставка без квитанции; агенту нельзя повторять вслепую
};

// Outbound-гейт: редактим утёкшие секреты и эксфил-URL ДО отправки. Fail-open —
// нашли что-то, шлём отредактированное и громко логируем (блокировать текст целиком
// хуже редкой утечки для единственного владельца инсталляции).
export function redactNotice(text: string): string {
  const guard = scanOutbound(text);
  if (!guard.clean)
    console.error(
      "[security] outbound leak redacted:",
      guard.findings.map((f) => `${f.type}:${f.name}`).join(", "),
    );
  // Trace: вердикт outbound-Gate. Стоит на самом вызове гейта, поэтому в журнал попадает
  // и ответ модели через шов, и служебная реплика канала через noticeSender. Ключ хода
  // берётся из контекста хода (его ставит traceOutbox вокруг отправки), вне хода событие
  // не пишется вовсе — сигнатура шва при этом не меняется (ADR-0010).
  traceOutboundGate(guard.clean, guard.findings, text.length, guard.text);
  return guard.text;
}

// Служебная реплика канала уходит одним сообщением, без нарезки и rich-пути, но не
// мимо гейта: обёртка клеит гейт к самому вызову Bot API — как tg() у моста. Бренд на
// типе делает шов обязательным, а не рекомендованным: NoticeSend собирается только
// здесь, а эффекты inbound-пайплайна и уведомление о сбое просят именно его, поэтому
// сырое замыкание над Bot API в них не подставить — tsgo отвергнет.
export type NoticeSend = ((text: string) => Promise<unknown>) & {
  readonly gated: "outbound";
};

export function noticeSender(
  send: (text: string) => Promise<unknown>,
  outbound: OutboundTextContext = { path: "notice", mode: "plain" },
): NoticeSend {
  return Object.assign(
    async (text: string) => send(redactNotice(await transformOutboundText(text, outbound))),
    {
      gated: "outbound" as const,
    },
  );
}

function recordDeliveryFailure(
  result: OutboxResult,
  ack: Extract<OutboxAck, { ok: false }>,
  prefix = "",
): boolean {
  if (ack.outcomeUnknown) {
    result.outcomeUnknown = true;
    result.error = `delivery outcome unknown: ${prefix}${ack.error}`;
  } else if (result.ok) {
    result.error = prefix + ack.error;
  }
  result.ok = false;
  return Boolean(ack.outcomeUnknown || ack.stop);
}

// Только определённый отказ допускает HTML. В нём rich-кнопки становятся
// подписями без тапа; потерю видно в Trace: fellBack и причина отказа.
async function sendRichFirst(
  text: string,
  transport: OutboxTransport,
  alwaysRich: boolean,
  result: OutboxResult,
): Promise<"sent" | "fallback" | "stop"> {
  if (!transport.sendRich || !(alwaysRich || needsRichMessage(text)))
    return "fallback";
  const rich = await transport.sendRich(
    shortenButtonsData(withButtonTypes(text)),
  );
  if (rich.ok) {
    result.delivered++;
    return "sent";
  }
  if (rich.outcomeUnknown || rich.stop) {
    recordDeliveryFailure(result, rich);
    return "stop";
  }
  if (hasRichButtons(text)) {
    result.fellBack = true;
    result.error = `buttons dropped: ${rich.error}`;
  }
  return "fallback";
}

// Один текстовый кусок ответа: rich-путь, затем HTML-чанки с plain-повтором. true —
// транспорт сказал stop, и остаток ответа шов не шлёт.
async function deliverText(
  text: string,
  transport: OutboxTransport,
  limit: number,
  alwaysRich: boolean,
  result: OutboxResult,
): Promise<boolean> {
  const rich = await sendRichFirst(text, transport, alwaysRich, result);
  if (rich !== "fallback") return rich === "stop";

  // toTelegramHtmlChunks режет И конвертирует, гарантируя длину каждого чанка
  // ≤limit ПОСЛЕ конвертации. Пустые чанки не шлём: Telegram отвергает пустой текст.
  for (const html of toTelegramHtmlChunks(text, limit)) {
    if (!html) continue;
    const sent = await transport.sendHtml(html);
    if (sent.ok) {
      result.delivered++;
      continue;
    }
    if (sent.outcomeUnknown || sent.stop || !sent.retryPlain) {
      if (recordDeliveryFailure(result, sent)) return true;
      continue;
    }
    // Один повтор тем же куском без тегов и parse_mode. htmlToPlain декодирует
    // сущности, иначе &amp; уйдёт литералом.
    result.fellBack = true;
    const plain = await transport.sendPlain(htmlToPlain(html));
    if (plain.ok) {
      result.delivered++;
      continue;
    }
    if (recordDeliveryFailure(result, plain, "plain retry ")) return true;
  }
  return false;
}

// Виджет уходит sendWidget. Не ушёл (транспорт не умеет, HTML не влез, Telegram отказал) —
// вместо него подпись обычным текстом: худший случай равен ответу без виджета. Потеря
// видна в Trace (fellBack и причина), кроме транспорта без sendWidget: там подпись — штатный вид.
async function deliverWidget(
  widget: Extract<ReplyPart, { kind: "widget" }>,
  transport: OutboxTransport,
  limit: number,
  alwaysRich: boolean,
  result: OutboxResult,
): Promise<boolean> {
  if (transport.sendWidget) {
    const problem = widgetProblem(widget.html);
    const sent: OutboxAck = problem
      ? { ok: false, error: problem, retryPlain: false }
      : await transport.sendWidget(widget.html, widget.caption);
    if (sent.ok) {
      result.delivered++;
      return false;
    }
    if (sent.stop || sent.outcomeUnknown)
      return recordDeliveryFailure(result, sent);
    noteWidgetRefusal(sent.error);
    result.fellBack = true;
    if (!result.error) result.error = `widget dropped: ${sent.error}`;
  }
  if (!widget.caption) return false;
  return deliverText(widget.caption, transport, limit, alwaysRich, result);
}

export async function sendThroughOutbox(
  message: string,
  transport: OutboxTransport,
  // alwaysRich — путь, где rich выбран вызывающим, а не разметкой: `iva post` шлёт
  // пост целиком одним сообщением, и в нём может не быть ни одной конструкции, которую
  // видит needsRichMessage (пост из абзацев и картинок). Решать за такую отправку по
  // тексту нельзя: HTML-путь картинки не рендерит вовсе.
  {
    limit = 4096,
    alwaysRich = false,
    outboundPath = "chat",
    outboundMode,
    outboundTransformed = false,
  }: {
    limit?: number;
    alwaysRich?: boolean;
    outboundPath?: OutboundTextPath;
    outboundMode?: OutboundTextMode;
    /** Вложенный шов (failureSender через noticeSender) уже провёл текст через плагин. */
    outboundTransformed?: boolean;
  } = {},
): Promise<OutboxResult> {
  // Сначала доверенный плагин, затем гейт по всему ответу, HTML виджетов включительно:
  // секрет не уедет и в пузыре, а результат преобразования проверен как исходный текст.
  const outbound: OutboundTextContext = {
    path: outboundPath,
    mode: outboundMode ?? (alwaysRich || transport.sendRich ? "rich" : "html"),
  };
  const transformed = outboundTransformed
    ? message
    : await transformOutboundText(message, outbound);
  const text = redactNotice(transformed);

  const result: OutboxResult = {
    ok: true,
    delivered: 0,
    fellBack: false,
    error: "",
  };

  // Ответ без виджета — один текстовый кусок, ровно прежний путь.
  for (const part of splitWidgets(text)) {
    const stop =
      part.kind === "widget"
        ? await deliverWidget(part, transport, limit, alwaysRich, result)
        : await deliverText(part.text, transport, limit, alwaysRich, result);
    if (stop) break;
  }
  // Пустой результат — провал самого шва, а не «успех с нулём доставок»: рендер
  // схлопнулся в пустоту, и вызывающий, забывший проверить delivered, не должен принять
  // это за отправку. Инвариант живёт здесь, а не тремя копиями у вызывающих: ночной
  // скрипт по ok=false падает ненулевым кодом, канал не засчитывает латентность.
  if (result.delivered === 0) {
    result.ok = false;
    if (!result.error) result.error = "nothing delivered: empty rendering";
  }
  return result;
}

// ── Сообщение-статус долгого хода ─────────────────────────────────────────────────────────
// Один пост, правки на месте, удаление в конце хода (specs/ProgressMessage.tla). Это не
// ответ модели: он не rich, не виджет и не режется на куски — одно сообщение Bot API на
// любой вход, всегда без звука. Гейт и конвертер те же, что у ответа; TELEGRAM_RICH_REPLIES
// не читается. Ответ Telegram разбирается здесь, а не у транспорта: ack — единственное, что
// знает вызывающий (draft stream).

/** Ответ Bot API на один вызов: тело разобрано, status — код HTTP. */
export type StatusReply = {
  ok: boolean;
  status: number;
  description?: string;
  result?: { message_id?: unknown };
  parameters?: { retry_after?: unknown };
};

/** Транспорт статуса: только провод. `plain` — тот же текст без тегов и parse_mode. */
export type StatusTransport = {
  send: (text: string, mode: "html" | "plain") => Promise<StatusReply>;
  edit: (
    id: number,
    text: string,
    mode: "html" | "plain",
  ) => Promise<StatusReply>;
  remove: (id: number) => Promise<StatusReply>;
};

/**
 * Что вызывающий должен сделать с отказом:
 *   ok    — дошло (у поста с id сообщения, у правки «не изменено» тоже ok);
 *   gone  — любой 4xx кроме 429 и разметки: сообщения нет или его нельзя тронуть;
 *   wait  — 429, подождать retryAfterMs;
 *   error — 5xx или сеть.
 */
export type StatusAck =
  | { kind: "ok"; messageId?: number }
  | { kind: "gone" }
  | { kind: "wait"; retryAfterMs: number }
  | { kind: "error"; error: string; unsent?: true };

const STATUS_LIMIT = 4096;

// Сообщение-статус одно: берём первый чанк конвертера. Пустая отрисовка — не отправляем.
async function statusHtml(text: string): Promise<string> {
  const gated = redactNotice(
    await transformOutboundText(text, { path: "status", mode: "html" }),
  );
  return toTelegramHtmlChunks(gated, STATUS_LIMIT)[0] ?? "";
}

const markupRefusal = (reply: StatusReply): boolean =>
  reply.status === 400 &&
  /can['’]?t parse entities|unsupported start tag|unexpected end tag|can['’]?t find end of|entity/iu.test(
    reply.description ?? "",
  );

function classify(reply: StatusReply, edit: boolean): StatusAck {
  if (reply.ok) {
    const id = reply.result?.message_id;
    return typeof id === "number" && Number.isSafeInteger(id)
      ? { kind: "ok", messageId: id }
      : { kind: "ok" };
  }
  if (
    edit &&
    reply.status === 400 &&
    /message is not modified/iu.test(reply.description ?? "")
  )
    return { kind: "ok" };
  if (reply.status === 429) {
    const seconds = Number(reply.parameters?.retry_after);
    return {
      kind: "wait",
      retryAfterMs:
        1000 * Math.max(1, Number.isFinite(seconds) ? Math.ceil(seconds) : 1),
    };
  }
  if (reply.status >= 400 && reply.status < 500) return { kind: "gone" };
  return { kind: "error", error: `status ${reply.status}` };
}

// Пост и правка делят тело: HTML, при отказе по разметке один повтор без тегов.
async function sendStatusBody(
  text: string,
  call: (body: string, mode: "html" | "plain") => Promise<StatusReply>,
  edit: boolean,
): Promise<StatusAck> {
  const html = await statusHtml(text);
  if (!html) return { kind: "error", error: "empty rendering", unsent: true };
  try {
    const reply = await call(html, "html");
    if (!markupRefusal(reply)) return classify(reply, edit);
    const plain = htmlToPlain(html).slice(0, STATUS_LIMIT);
    if (!plain.trim()) return { kind: "error", error: "empty rendering" };
    return classify(await call(plain, "plain"), edit);
  } catch (err) {
    return { kind: "error", error: String(err) };
  }
}

export function postStatusThroughOutbox(
  text: string,
  t: StatusTransport,
): Promise<StatusAck> {
  return sendStatusBody(text, (body, mode) => t.send(body, mode), false);
}

export function editStatusThroughOutbox(
  id: number,
  text: string,
  t: StatusTransport,
): Promise<StatusAck> {
  return sendStatusBody(text, (body, mode) => t.edit(id, body, mode), true);
}

export async function deleteStatusThroughOutbox(
  id: number,
  t: StatusTransport,
): Promise<StatusAck> {
  try {
    return classify(await t.remove(id), false);
  } catch (err) {
    return { kind: "error", error: String(err) };
  }
}
