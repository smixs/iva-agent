// Срабатывание одного напоминания:
//   node --env-file-if-exists=.env scripts/reminders/fire.ts <id>
// Запускает её минутный тик (agent/lib/reminder-tick.ts) на строке, которую уже перевёл в
// fired. В срок идёт один ход агента: текст напоминания — это промпт, агент выполняет его
// свежей сессией с инструментами, а код отправляет финальный текст хода в чат и тему, где
// напоминание попросили. Ход упал, вышел со status "failed" или промолчал там, где молчать
// нельзя, — код владельцу не пишет ничего: причину, начало задания (до ALERT_EXCERPT знаков)
// и уже написанный черновик получает агент новым ходом в чате владельца (agent/lib/agent-wake.ts,
// ADR-0040, закон W1896/W1897 «никакой юзер не должен получать ошибки»).
// Третий исход — явное молчание: ход Reminder с заданием кончается пометкой
// `<!-- iva:none -->` и однострочным итогом; итог идёт в журнал и в факт строки
// (quietNote, phase quiet), в чат не уходит ничего и провалом это не считается.
// Одна попытка хода, одна доставка всех частей ответа по порядку. Факт
// (delivered/error) дописывается в ту же строку; если процесс упал, не сказав факта, тик
// запишет delivered=false с причиной по коду выхода.
//
// Вызов `fire.ts <id> abandoned` системных сообщений владельцу не шлёт никогда и кусок
// `row.text` в системные уведомления не кладёт. Вместо этого строка молча повторяется как
// обычное срабатывание: фоновая проверка сама решает `iva:none` или итог, личное напоминание
// доходит с опозданием. Повторяющаяся строка, у которой следующий плановый запуск ближе
// половины её интервала, тихо пропускается (её сделает следующий запуск). Если повтор
// оборвался или упал — запись в журнал и ещё попытка на следующем тике; после 3 неудач —
// запись провала в строку (одна строка в 40-open-failures), без сообщений в чат.
//
// Живёт в scripts/, а не в agent/: выталкивание наружу идёт через Telegram и клиента eve
// (scripts/authored-tree-guard.test.ts: agent/ не импортирует scripts/).
// Коды выхода: 0 — срабатывание отработало, повтор прошёл или больше не нужен; 1 — повтор не
// удался или таблица не читается; 2 — вызов без id, с чужим режимом или неизвестный id.
import { isEntrypoint } from "../lib/version-layout.ts";
import { SILENT_MARKER } from "../../packages/iva-core/src/turn-outcome.ts";
import { notificationChat } from "../../packages/notification-chat/index.ts";
import { resolveTelegramBot } from "../../packages/telegram-bots/index.ts";
import { isColleaguesEnabled } from "#lib/colleagues.ts";
import {
  RUN_STALE_MS,
  chatKeyOf,
  getChatStatus,
  setChatStatusIf,
  TURN_FIELDS_CLEARED,
} from "#lib/run-status.ts";
import {
  chatTakeOverPatch,
  markTelegramTurnAlive,
  takeOverTelegramChat,
} from "#lib/telegram-turn-start.ts";
import {
  ABANDONED_RETRY_LIMIT,
  claimAbandonedRetry,
  clearAbandonedRetry,
  isAbandonedRetryDelivered,
  list,
  markAbandonedRetryDelivered,
  needsAbandonedRetry,
  reminderContent,
  reminderPreflight,
  recordDelivery,
  recordTurnSession,
  shouldSkipAbandonedRetry,
  type Reminder,
  type ReminderChat,
  type ReminderPreflightSpec,
} from "#lib/reminder-store.ts";
import {
  formatPreflightFailureForPrompt,
  runReminderPreflight,
} from "../lib/reminder-preflight.ts";
import { resolveTimeZone } from "../../packages/timezone/index.ts";
import {
  formatReminderProgressForPrompt,
  readReminderProgress,
  type ReminderProgress,
} from "#lib/reminder-progress.ts";
import { appendTrace } from "#lib/trace.ts";
import { wakeAgent, type AgentWakeInput } from "#lib/agent-wake.ts";
import { dataDir } from "#lib/data-dir.ts";
import { failureLine, markHanded } from "#lib/open-failures.ts";
import { formatOwnerActionAuthoritySummary } from "#lib/owner-action-auth.ts";
import { formatZoned } from "#lib/zoned-time.ts";
import { noticeTranslator } from "../lib/notice-policy.ts";
import {
  describeTurnFailure,
  isQuietReply,
  reminderClientOptions,
  reminderPrompt,
  replyParts,
  runReminderTurn,
  type ReminderTurn,
  type TurnOutcome,
  type TurnWatch,
} from "../lib/reminder-turn.ts";
import { sendTelegramHtml } from "../lib/telegram-send.ts";

const USAGE = "usage: fire.ts <reminder id> [abandoned | running <minutes>]";
/** Сколько текста строки называет пробуждение агента: по нему агент узнаёт задание. */
const ALERT_EXCERPT = 200;

export type ReminderFireDependencies = {
  readonly env?: NodeJS.ProcessEnv;
  readonly list?: typeof list;
  readonly recordDelivery?: typeof recordDelivery;
  readonly send?: typeof sendTelegramHtml;
  readonly runTurn?: typeof runReminderTurn;
  readonly recordSession?: typeof recordTurnSession;
  readonly preflightSpec?: (row: Reminder) => ReminderPreflightSpec | null;
  readonly runPreflight?: typeof runReminderPreflight;
  readonly chat?: (env: NodeJS.ProcessEnv) => string | null;
  readonly colleaguesEnabled?: () => boolean;
  readonly translator?: typeof noticeTranslator;
  readonly now?: () => number;
  readonly log?: (...args: unknown[]) => void;
  /** Ошибка без живого хода будит агента (ADR-0040); владельцу система не пишет. */
  readonly wake?: (input: AgentWakeInput) => unknown;
  /** Отметка «сбой передан агенту»: Brief по этой строке второй раз не будит (W1897). */
  readonly markHanded?: (line: string) => unknown;
};

type Wiring = Required<ReminderFireDependencies>;

const DEFAULTS: Wiring = {
  env: process.env,
  list,
  recordDelivery,
  send: sendTelegramHtml,
  runTurn: runReminderTurn,
  recordSession: recordTurnSession,
  preflightSpec: (row) => reminderPreflight(row),
  runPreflight: runReminderPreflight,
  chat: notificationChat,
  colleaguesEnabled: () => isColleaguesEnabled(),
  translator: noticeTranslator,
  now: () => Date.now(),
  log: (...args: unknown[]) => console.log(...args),
  wake: (input) => wakeAgent(input),
  markHanded: (line) => markHanded(dataDir(), line),
};

/** Куда и чем отправлять: разобранный адресат срабатывания. */
type Target = {
  readonly token: string;
  readonly chat: string;
  readonly threadId: string | null;
  readonly botId: string | null;
};

/** Либо адресат, либо причина, по которой отправить некуда. */
type Route = { readonly target: Target } | { readonly reason: string };

/** Факт отмены в строке: владелец сам погасил ход, текста ему не ждать. */
const CANCELLED_BY_OWNER = "cancelled by owner";

/** Что отправлять и чем кончился ход: причина есть, только если текст хода не дошёл до кода. */
type Outcome = {
  readonly parts: readonly string[];
  readonly trace?: ReminderTurn["trace"];
  readonly error: string | null;
  /** Ход погашен снаружи (/stop): отправлять нечего и не нужно. */
  readonly cancelled?: boolean;
  readonly ownerStopped?: boolean;
  /** К отказу приложен уже написанный черновик; журнал называет это явно для живой проверки. */
  readonly draftAttached?: boolean;
  /**
   * Ход явно решил промолчать (`<!-- iva:none -->`): итог для журнала и факта строки,
   * владельцу не отправляется ничего. Назван — значит молчание, пустая строка тоже.
   */
  readonly quietNote?: string;
  /**
   * Ход не дал итога: причину и уже написанное получает агент новым ходом (ADR-0040).
   * Владельцу система ничего не отправляет — ни причину, ни черновик.
   */
  readonly wake?: { readonly reason: string; readonly done?: string };
};

/** Итог отправки: причина есть, только если Telegram отказал. */
type Sent = { readonly delivered: boolean; readonly error: string | null };

/**
 * Запись в состояние чата — вспомогательный след хода: её сбой (лок, диск) не должен ронять
 * срабатывание напоминания, но обязан остаться в журнале.
 */
function writeQuietly(
  log: (...args: unknown[]) => void,
  label: string,
  write: () => void,
): void {
  try {
    write();
  } catch (error) {
    log(`remind: run-status ${label} failed:`, error);
  }
}

/**
 * Взять чат под ход напоминания — тем же путём, что и канал
 * (agent/lib/telegram-turn-start.ts). Живой чужой ход не трогаем вовсе: напоминание тогда
 * идёт без присмотра, зато /stop владельца продолжает бить по его же сессии. Не взяли — false.
 * Запись напоминания — это запись с ЕГО sessionId, другого признака у неё нет: клейм чата
 * под чужим ходом остался бы в run-status неотличим от чужого.
 */
async function claimChat(
  chatKey: string,
  row: Reminder,
  sessionId: string,
  deps: Wiring,
): Promise<boolean> {
  try {
    return await takeOverTelegramChat({
      chatKey,
      patch: chatTakeOverPatch({ sessionId }),
      staleMs: RUN_STALE_MS,
      getStatusImpl: getChatStatus,
      setStatusIfImpl: setChatStatusIf,
      onWorkingStatusError: (error) =>
        deps.log("remind: run-status claim failed:", error),
    });
  } catch (error) {
    deps.log("remind: run-status claim failed:", error);
    return false;
  }
}

/** Пульс живого хода: без него долгий ход выглядит протухшим и стоп его не находит. */
function pulseChat(chatKey: string, sessionId: string): void {
  markTelegramTurnAlive({
    chatKey,
    sessionId,
    getStatusImpl: getChatStatus,
    setStatusIfImpl: setChatStatusIf,
  });
}

/** Снятие записи — CAS по своей сессии, и только так: чужой ход в том же чате не тронем. */
function releaseChat(chatKey: string, sessionId: string): void {
  setChatStatusIf(
    chatKey,
    { sessionId },
    { status: "idle", ...TURN_FIELDS_CLEARED },
  );
}

/**
 * Остановка сервиса (systemd stop при `iva update` и перезапуске) шлёт SIGTERM всей группе.
 * Node по умолчанию умирает от него, не дойдя до `finally` хода, и запись чата остаётся
 * running; восстановление перед стартом помечает её оборванной, и жнец Bridge закрывает ход
 * напоминания как ход владельца — с «Повторить» на вопрос прошлого, уже отвеченного хода
 * (R284, specs/ChatRecord.tla NoRetryOfClosedTurn). Поэтому на SIGTERM ход снимает запись тем
 * же CAS по своей сессии и умирает от того же сигнала; строку повторит тик как брошенную.
 */
function releaseOnStop(
  chatKey: string,
  sessionId: string,
  deps: Wiring,
): () => void {
  const stop = () => {
    writeQuietly(deps.log, "release", () => releaseChat(chatKey, sessionId));
    process.kill(process.pid, "SIGTERM");
  };
  process.once("SIGTERM", stop);
  return () => process.removeListener("SIGTERM", stop);
}

/**
 * Сессия хода — в строку напоминания, и до клейма чата: тик снимет запись умершего ребёнка
 * только по ней. Ребёнок, умерший между этими двумя записями, оставляет нечего снимать.
 */
async function stampSession(
  row: Reminder,
  sessionId: string,
  deps: Wiring,
): Promise<void> {
  try {
    await deps.recordSession(
      row.id,
      { firedAt: row.firedAt, sessionId },
      { log: deps.log },
    );
  } catch (error) {
    deps.log(
      `reminders: ${row.id} turn session not recorded: ${message(error)}`,
    );
  }
}

/** Присмотр чата за ходом срабатывания: чат, тема и (для коллеги) botId — из строки. */
function chatWatch(
  row: Reminder,
  target: Target,
  deps: Wiring,
  onRelease: (ownerStopped: boolean) => void,
): TurnWatch {
  const chatKey = chatKeyOf(target.chat, target.threadId, target.botId);
  let unhookStop = () => {};
  return {
    claim: async (sessionId) => {
      await stampSession(row, sessionId, deps);
      const claimed = await claimChat(chatKey, row, sessionId, deps);
      if (claimed) unhookStop = releaseOnStop(chatKey, sessionId, deps);
      return claimed;
    },
    pulse: (sessionId) =>
      writeQuietly(deps.log, "pulse", () => pulseChat(chatKey, sessionId)),
    release: (sessionId) =>
      writeQuietly(deps.log, "release", () => {
        unhookStop();
        const current = getChatStatus(chatKey);
        onRelease(
          current?.sessionId === sessionId && current.wasCancelled === true,
        );
        releaseChat(chatKey, sessionId);
      }),
  };
}

function message(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

function botToken(env: NodeJS.ProcessEnv): string {
  return String(env.TELEGRAM_BOT_TOKEN ?? "").trim();
}

/** Чат строки; у строк старой схемы и запросов не из Telegram — чат владельца из настроек. */
function chatOf(row: Reminder, deps: Wiring): ReminderChat | null {
  const owner = deps.chat(deps.env);
  return row.chat ?? (owner === null ? null : { id: owner, threadId: null });
}

function route(row: Reminder, deps: Wiring): Route {
  const chat = chatOf(row, deps);
  const colleagueBotId = chat?.botId ?? null;
  if (colleagueBotId !== null) {
    if (!deps.colleaguesEnabled()) {
      return { reason: "colleagues option is disabled" };
    }
    const bot = resolveTelegramBot(colleagueBotId, deps.env);
    if (bot === null) {
      return {
        reason: `colleague bot ${colleagueBotId} token is missing in TELEGRAM_COLLEAGUE_BOT_TOKENS`,
      };
    }
    return {
      target: {
        token: bot.token,
        chat: chat!.id,
        threadId: chat!.threadId,
        botId: colleagueBotId,
      },
    };
  }
  const token = botToken(deps.env);
  if (token === "")
    return { reason: "TELEGRAM_BOT_TOKEN is missing - run: iva config" };
  if (chat === null)
    return {
      reason:
        "no owner chat: set TELEGRAM_DIGEST_CHAT_ID or TELEGRAM_ALLOWED_USER_IDS",
    };
  return {
    target: {
      token,
      chat: chat.id,
      threadId: chat.threadId,
      botId: null,
    },
  };
}

/** Начало текста строки одной строкой: полное задание агент читает по id строки. */
function excerpt(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > ALERT_EXCERPT
    ? `${flat.slice(0, ALERT_EXCERPT)}…`
    : flat;
}

const isSignal = (row: { readonly id: string }) => row.id.startsWith("signal-");

/**
 * Что агент видит от строки, когда ход её не выполнил. Строка Signal — данные плагина, она
 * идёт целиком. Текст Reminder — задание модели: от него идёт начало.
 */
const subject = (row: Reminder) =>
  isSignal(row) ? row.text : excerpt(row.text);

/** Сколько итога молчания хранят журнал и строка: одна строка, а не простыня хода. */
const QUIET_NOTE_MAX = 500;

/** Итог молчания одной строкой с пределом — той же меркой, что отрывок для Alert. */
function quietNoteText(note: string): string {
  const flat = note.replace(/\s+/gu, " ").trim();
  return flat.length > QUIET_NOTE_MAX
    ? `${flat.slice(0, QUIET_NOTE_MAX)}…`
    : flat;
}

/** Итог ядра в ответ владельцу; `waiting` — нормальный конец хода у eve (T40). */
function replyOf(
  turn: {
    readonly outcome: TurnOutcome;
    readonly cancelled?: boolean;
    readonly draft?: string;
  },
  allowQuiet: boolean,
  tr: (en: string, ru: string) => string,
): Outcome {
  if (turn.cancelled === true)
    return { parts: [], error: CANCELLED_BY_OWNER, cancelled: true };
  const fallback = (cause: string, error: string): Outcome => ({
    parts: [],
    error,
    wake: { reason: cause },
  });
  const outcome = turn.outcome;
  if (outcome.kind === "text") {
    // Ядро оставляет iva:silent в начале ответа. Тихой должна быть каждая часть.
    const silent = outcome.text.startsWith(SILENT_MARKER);
    const text = silent ? outcome.text.slice(SILENT_MARKER.length) : outcome.text;
    if (isQuietReply(text))
      return fallback(
        tr(
          "the model answered with the service silence word instead of the result",
          "модель ответила служебным словом молчания вместо результата",
        ),
        "agent turn returned QUIET",
      );
    const parts = replyParts(text);
    if (!parts.length) {
      const reason = "the model returned an empty reply";
      return fallback(describeTurnFailure(reason, tr), `agent turn failed: ${reason}`);
    }
    return {
      parts: silent ? parts.map((part) => `${SILENT_MARKER}\n${part}`) : parts,
      error: null,
    };
  }
  if (outcome.kind === "none") {
    if (allowQuiet)
      return { parts: [], error: null, quietNote: quietNoteText(outcome.note) };
    return fallback(
      tr(
        "the model stayed silent where silence is not allowed",
        "модель промолчала там, где молчание запрещено",
      ),
      "agent turn returned iva:none",
    );
  }
  const cause = describeTurnFailure(outcome.reason, tr);
  const draft = turn.draft?.trim() ?? "";
  return {
    parts: [],
    error: `agent turn failed: ${outcome.reason}`,
    draftAttached: draft !== "",
    wake: draft === "" ? { reason: cause } : { reason: cause, done: draft },
  };
}

/** Клиент хода строки: Signal называет себя своим видом, остальное — Reminder; для коллеги несёт botId. */
const clientFor = (row: Reminder, env: NodeJS.ProcessEnv) =>
  reminderClientOptions(env, isSignal(row) ? "signal" : "reminder", {
    botId: row.chat?.botId ?? null,
    reminderId: row.id,
    firedAt: row.firedAt ?? row.nextRunAtMs,
  });

function unfinishedProgressSources(progress: ReminderProgress | null): string[] {
  if (progress === null) return [];
  return Object.entries(progress.sources)
    .filter(([, entry]) => entry.status !== "done")
    .map(([name, entry]) => `${name}=${entry.status}`);
}

/** Один ход агента по тексту напоминания. Любой его провал отдаётся причиной словами. */
async function agentOutcome(
  row: Reminder,
  target: Target,
  deps: Wiring,
  options: { readonly isAbandonedRetry?: boolean } = {},
): Promise<Outcome> {
  const tz = resolveTimeZone(deps.env.ASSISTANT_TIMEZONE);
  const tr = await deps.translator(deps.env);
  // Молчать вправе ход Reminder с заданием; Signal — данные плагина, у него всегда ответ.
  const allowQuiet = !isSignal(row);
  let ownerStopped: boolean | undefined;

  try {
    const [savedProgress, ownerAuthority] = await Promise.all([
      readReminderProgress(row.id),
      formatOwnerActionAuthoritySummary({ nowMs: deps.now(), timeZone: tz }),
    ]);
    const unfinishedSources = unfinishedProgressSources(savedProgress);
    const mustWakeForUnfinished =
      options.isAbandonedRetry === true || unfinishedSources.length > 0;

    let preflightContext: string | undefined;
    let preflightFailure: string | undefined;
    if (allowQuiet) {
      const spec = deps.preflightSpec(row);
      if (spec !== null) {
        const pre = await deps.runPreflight(row, spec, { env: deps.env });
        if (pre.kind === "skip") {
          if (mustWakeForUnfinished) {
            const reasons = [
              ...(options.isAbandonedRetry === true ? ["abandoned retry"] : []),
              ...(unfinishedSources.length > 0
                ? [`unfinished sources: ${unfinishedSources.join(", ")}`]
                : []),
            ];
            const reasonText = reasons.join("; ");
            deps.log(
              `reminders: ${row.id} preflight skip blocked (${reasonText}), waking LLM`,
            );
            appendTrace({
              kind: "reminder",
              name: "preflight_skip_blocked",
              source: "reminder",
              data: {
                reminderId: row.id,
                note: pre.note.slice(0, 300),
                reason: reasonText,
                unfinishedSources,
                isAbandonedRetry: options.isAbandonedRetry === true,
              },
            });
            preflightContext = [
              `Preflight reported no new delta (${pre.note}), but skip was blocked because ${reasonText}.`,
              "Resume and verify every unfinished source in saved progress before concluding.",
            ].join("\n");
          } else {
            deps.log(
              `reminders: ${row.id} preflight skipped LLM (${pre.elapsedMs}ms): ${pre.note}`,
            );
            return {
              parts: [],
              error: null,
              quietNote: quietNoteText(pre.note),
            };
          }
        } else if (pre.kind === "context") {
          preflightContext = pre.context;
          deps.log(
            `reminders: ${row.id} preflight collected ${pre.context.length} chars (${pre.elapsedMs}ms)`,
          );
        } else {
          preflightFailure = formatPreflightFailureForPrompt(pre);
          deps.log(
            `reminders: ${row.id} preflight failed (${pre.elapsedMs}ms), waking LLM: ${pre.reason}`,
          );
        }
      }
    }

    const prompt = reminderPrompt(
      {
        id: row.id,
        text: row.text,
        scheduledAt: formatZoned(row.firedAt ?? row.nextRunAtMs, tz),
        allowQuiet,
        ownerAuthority,
        ...(savedProgress === null
          ? {}
          : { progress: formatReminderProgressForPrompt(savedProgress) }),
        ...(preflightContext === undefined ? {} : { preflightContext }),
        ...(preflightFailure === undefined ? {} : { preflightFailure }),
      },
      tr,
    );
    const turn = await deps.runTurn(prompt, clientFor(row, deps.env), {
      log: deps.log,
      // Пока ход идёт, чат и тема строки видят его сессию: по ней /stop гасит её.
      watch: chatWatch(row, target, deps, (stopped) => {
        ownerStopped = stopped;
      }),
      // Событийная сверка состояния у сервера по сигналу от тика напоминания (P1).
      reconcile: (check) => {
        process.on("SIGHUP", check);
        return () => process.removeListener("SIGHUP", check);
      },
    });
    return {
      ...replyOf(turn, allowQuiet, tr),
      trace: turn.trace,
      ownerStopped,
    };
  } catch (error) {
    const rawError = message(error);
    return {
      parts: [],
      error: `agent turn failed: ${rawError}`,
      wake: { reason: describeTurnFailure(rawError, tr) },
    };
  }
}

/**
 * Ход строки не дал итога: агент получает задание строки, причину и уже сделанное новым ходом
 * в чате владельца и решает сам — повторить, обойти, объяснить (ADR-0040, W1896/W1897).
 */
function wakeForRow(
  row: Reminder,
  wake: NonNullable<Outcome["wake"]>,
  error: string | null,
  deps: Wiring,
): void {
  const kind = isSignal(row) ? "signal" : "reminder";
  try {
    const id = deps.wake({
      key: `${kind}:${row.id}`,
      source: kind,
      where: isSignal(row)
        ? `Signal ${row.id}: ${subject(row)}`
        : `Reminder ${row.id} (${formatZoned(row.firedAt ?? row.nextRunAtMs, resolveTimeZone(deps.env.ASSISTANT_TIMEZONE))}): ${excerpt(row.text)}`,
      reason: wake.reason,
      done: wake.done ?? null,
    });
    // wakeAgent не бросает: неудачу записи он возвращает null (и пишет в Trace).
    if (id === null) {
      deps.log(`reminders: ${row.id} agent wake not written`);
      return;
    }
    // Строка, которую запишет факт, уже у агента: Brief её второй раз не отдаёт (W1897).
    if (error !== null)
      deps.markHanded(
        failureLine({ source: "reminder", name: `reminder-${row.id}`, reason: error }),
      );
  } catch (failure) {
    deps.log(`reminders: ${row.id} agent wake failed: ${message(failure)}`);
  }
}

function deliveryLine(id: string, sent: Sent): string {
  return sent.error === null
    ? `reminders: ${id} delivered`
    : `reminders: ${id} not delivered: ${sent.error}`;
}

async function deliver(
  row: Reminder,
  target: Target,
  parts: readonly string[],
  deps: Wiring,
  trace?: ReminderTurn["trace"],
  beforeAttempt?: () => Promise<boolean>,
): Promise<Sent> {
  // Отказ одной части не держит остальные, но успех отмечаем только за весь ответ.
  const errors: string[] = [];
  for (const part of parts) {
    const result = await deps.send(target.token, target.chat, part, {
      retryTransient: true,
      rich: true,
      threadId: target.threadId ?? undefined,
      trace: { ...trace, source: "reminder" },
      ...(beforeAttempt === undefined ? {} : { beforeAttempt }),
    });
    if (!result.ok) errors.push(result.error);
  }
  const error = errors.length ? errors.join("; ") : null;
  const sent = { delivered: error === null, error };
  deps.log(deliveryLine(row.id, sent));
  return sent;
}

/**
 * Запись факта — отдельная забота: её падение (лок, диск) не валит срабатывание и не меняет
 * итог отправки, но остаётся видимым в журнале.
 */
async function recordFact(
  row: Reminder,
  sent: Sent,
  error: string | null,
  deps: Wiring,
  quietNote?: string,
): Promise<boolean> {
  try {
    await deps.recordDelivery(
      row.id,
      {
        firedAt: row.firedAt,
        delivered: sent.delivered,
        error,
        ...(quietNote === undefined ? {} : { quietNote }),
      },
      { log: deps.log },
    );
    return true;
  } catch (failure) {
    deps.log(
      `reminders: ${row.id} delivery fact not recorded: ${message(failure)}`,
    );
    return false;
  }
}

/** Провал хода виден в журнале, а не только в строке: docs/reminders.md обещает его там. */
function noteTurnFailure(row: Reminder, outcome: Outcome, deps: Wiring): void {
  if (outcome.error !== null)
    deps.log(
      `reminders: ${row.id} ${outcome.error}${outcome.draftAttached === true ? "; draft attached" : ""}`,
    );
}

/** Сломаться могли оба шва: в строку идут обе причины, ни одна не теряется. */
function reason(outcome: Outcome, sent: Sent): string | null {
  const parts = [outcome.error, sent.error].filter(
    (part): part is string => part !== null,
  );
  return parts.length === 0 ? null : parts.join("; ");
}

/** Ход, отправка, факт. Без адресата ход не запускается: жечь токены некуда. */
async function fireRow(row: Reminder, deps: Wiring): Promise<void> {
  const routed = route(row, deps);
  if (!("target" in routed)) {
    deps.log(`reminders: ${row.id} not delivered: ${routed.reason}`);
    await recordFact(
      row,
      { delivered: false, error: null },
      routed.reason,
      deps,
    );
    return;
  }
  let outcome: Outcome =
    reminderContent(row) === "text"
      ? { parts: [row.text], error: null }
      : await agentOutcome(row, routed.target, deps);
  if (outcome.cancelled === true && outcome.ownerStopped === false) {
    // /stop leaves wasCancelled in the watched Chat record before turn.cancelled.
    // A session reset cancels the turn without that explicit owner-stop fact: the agent
    // gets that fact and decides whether to redo the task (ADR-0040).
    outcome = {
      parts: [],
      error: "conversation reset interrupted the turn",
      wake: { reason: "a conversation reset interrupted the reminder turn" },
    };
  }

  noteTurnFailure(row, outcome, deps);
  if (outcome.wake !== undefined) {
    // Ошибка не идёт владельцу: её получает агент (ADR-0040). Строка — несостоявшаяся доставка.
    wakeForRow(row, outcome.wake, outcome.error, deps);
    await recordFact(
      row,
      { delivered: false, error: null },
      outcome.error,
      deps,
    );
    return;
  }
  if (outcome.quietNote !== undefined) {
    // Ход отработал и решил молчать: итог — в журнал и в факт строки, в чат ничего,
    // даже тихого. Провалом это не считается: ни error, ни Alert.
    deps.log(
      `reminders: ${row.id} kept quiet${outcome.quietNote === "" ? "" : `: ${outcome.quietNote}`}`,
    );
    await recordFact(
      row,
      { delivered: false, error: null },
      outcome.error,
      deps,
      outcome.quietNote,
    );
    return;
  }
  if (outcome.cancelled === true) {
    // Владелец погасил ход сам: дословный текст напоминания ему не отправляем, в строке —
    // факт отмены (повторного срабатывания у сработавшей строки нет).
    await recordFact(
      row,
      { delivered: false, error: null },
      outcome.error,
      deps,
    );
    return;
  }
  const sent = await deliver(row, routed.target, outcome.parts, deps, outcome.trace);
  await recordFact(row, sent, reason(outcome, sent), deps);
}

/**
 * Повтор брошенного срабатывания вместо системного Alert: системный текст и кусок `row.text`
 * владельцу не отправляются никогда. Повторяющаяся строка со следующим плановым запуском ближе
 * половины интервала тихо пропускается; иначе идёт обычный ход агента (фоновая проверка сама
 * решает `iva:none` или итог, личное напоминание доходит с опозданием). При сбое повтора —
 * запись в журнал и попытка на следующем тике; после 3 неудач — одна строка провала в
 * 40-open-failures (delivered=false, error), без сообщений в чат.
 */
async function retryAbandoned(id: string, deps: Wiring): Promise<number> {
  const row = await loadRow(id, deps);
  if (typeof row === "number") return row;
  if (!needsAbandonedRetry(row) || row.firedAt === null) {
    deps.log(`reminders: ${row.id} has an outcome now, no retry`);
    await clearAbandonedRetry(row.id);
    return 0;
  }
  const firedAt = row.firedAt;
  const finishDelivered = async (): Promise<number> => {
    deps.log(
      `reminders: ${row.id} abandoned retry already delivered, recording fact without re-sending`,
    );
    const recorded = await recordFact(
      row,
      { delivered: true, error: null },
      null,
      deps,
    );
    if (!recorded) return 1;
    await clearAbandonedRetry(row.id);
    return 0;
  };
  if (isAbandonedRetryDelivered(row.id, firedAt)) {
    return finishDelivered();
  }
  if (shouldSkipAbandonedRetry(row, deps.now())) {
    deps.log(
      `reminders: ${row.id} abandoned retry skipped: next scheduled run is closer than half its interval`,
    );
    const recorded = await recordFact(
      row,
      { delivered: false, error: null },
      null,
      deps,
      "abandoned firing skipped: next scheduled run is soon",
    );
    if (!recorded) return 1;
    await clearAbandonedRetry(row.id);
    return 0;
  }

  const claim = await claimAbandonedRetry(row.id, firedAt);
  if (claim.delivered) {
    return finishDelivered();
  }
  if (claim.exhausted) {
    const reasonText = `abandoned: failed after ${ABANDONED_RETRY_LIMIT} retries`;
    deps.log(`reminders: ${row.id} ${reasonText}`);
    const recorded = await recordFact(
      row,
      { delivered: false, error: null },
      reasonText,
      deps,
    );
    if (recorded) await clearAbandonedRetry(row.id);
    return 1;
  }

  const recordRetryFailure = async (failureReason: string): Promise<number> => {
    deps.log(
      `reminders: ${row.id} abandoned retry ${claim.attempt}/${ABANDONED_RETRY_LIMIT} failed: ${failureReason}`,
    );
    if (claim.attempt < ABANDONED_RETRY_LIMIT) return 1;
    const reasonText = `abandoned: failed after ${ABANDONED_RETRY_LIMIT} retries (${failureReason})`;
    wakeForRow(row, { reason: reasonText }, reasonText, deps);
    const recorded = await recordFact(
      row,
      { delivered: false, error: null },
      reasonText,
      deps,
    );
    if (recorded) await clearAbandonedRetry(row.id);
    return 1;
  };

  const routed = route(row, deps);
  if (!("target" in routed)) {
    return recordRetryFailure(routed.reason);
  }

  const outcome: Outcome =
    reminderContent(row) === "text"
      ? { parts: [row.text], error: null }
      : await agentOutcome(row, routed.target, deps, { isAbandonedRetry: true });
  if (outcome.cancelled === true && outcome.ownerStopped === false) {
    return recordRetryFailure("conversation reset interrupted the turn");
  }
  if (outcome.cancelled === true) {
    noteTurnFailure(row, outcome, deps);
    const recorded = await recordFact(
      row,
      { delivered: false, error: null },
      outcome.error,
      deps,
    );
    if (!recorded) return 1;
    await clearAbandonedRetry(row.id);
    return 0;
  }
  if (outcome.error !== null) {
    return recordRetryFailure(outcome.error);
  }
  if (outcome.quietNote !== undefined) {
    deps.log(
      `reminders: ${row.id} kept quiet${outcome.quietNote === "" ? "" : `: ${outcome.quietNote}`}`,
    );
    const recorded = await recordFact(
      row,
      { delivered: false, error: null },
      null,
      deps,
      outcome.quietNote,
    );
    if (!recorded) return 1;
    await clearAbandonedRetry(row.id);
    return 0;
  }

  // Перед каждой попыткой доставки перечитываем строку: опоздавший факт от прошлого процесса
  // снимает повторную отправку.
  let withdrawn = false;
  const stillPending = async (): Promise<boolean> => {
    const current = await loadRow(id, deps);
    if (typeof current === "number") return false;
    withdrawn = current.firedAt !== firedAt || !needsAbandonedRetry(current);
    return !withdrawn;
  };
  if (!(await stillPending())) {
    deps.log(`reminders: ${row.id} has an outcome now, no retry`);
    await clearAbandonedRetry(row.id);
    return 0;
  }

  const sent = await deliver(
    row,
    routed.target,
    outcome.parts,
    deps,
    outcome.trace,
    stillPending,
  );
  if (withdrawn) {
    deps.log(`reminders: ${row.id} has an outcome now, no retry`);
    await clearAbandonedRetry(row.id);
    return 0;
  }
  if (!sent.delivered) {
    return recordRetryFailure(sent.error ?? "delivery failed");
  }
  const recorded = await recordFact(row, sent, null, deps);
  if (!recorded) {
    try {
      await markAbandonedRetryDelivered(row.id, firedAt);
    } catch (error) {
      deps.log(
        `reminders: ${row.id} abandoned retry delivery mark not recorded: ${message(error)}`,
      );
    }
    return 1;
  }
  await clearAbandonedRetry(row.id);
  return 0;
}

/** Строка срабатывания или код выхода: чужой id и нечитаемая таблица заканчивают ребёнка. */
async function loadRow(id: string, deps: Wiring): Promise<Reminder | number> {
  let rows: readonly Reminder[];
  try {
    rows = await deps.list();
  } catch (error) {
    console.error(`reminders: ${id}: ${message(error)}`);
    return 1;
  }
  const row = rows.find((candidate) => candidate.id === id);
  if (row !== undefined) return row;
  console.error(`reminders: ${id}: unknown id`);
  return 2;
}

/**
 * Уведомление владельцу на следующем тике напоминания, пока прошлый ход ещё жив на сервере (P2).
 * Строку в таблице не закрывает: настоящий исход допишет идущий ход.
 */
async function notifyStillRunning(
  id: string,
  minutesArg: string | undefined,
  deps: Wiring,
): Promise<number> {
  const row = await loadRow(id, deps);
  if (typeof row === "number") return row;
  const routed = route(row, deps);
  if (!("target" in routed)) {
    deps.log(`reminders: ${row.id} running notice not delivered: ${routed.reason}`);
    return 1;
  }
  const parsed = Number(minutesArg);
  const minutes =
    Number.isFinite(parsed) && parsed >= 1
      ? Math.round(parsed)
      : Math.max(
          1,
          Math.round((deps.now() - (row.firedAt ?? deps.now())) / 60_000),
        );
  const tr = await deps.translator(deps.env);
  const text = tr(
    `Reminder ${row.id}: previous turn has been running for ${minutes} minutes, /stop will cancel it.`,
    `Напоминание ${row.id}: прошлый ход идёт ${minutes} минут, /stop снимет.`,
  );
  const sent = await deliver(row, routed.target, [text], deps);
  return sent.delivered ? 0 : 1;
}

/**
 * Одно срабатывание. Возвращает код выхода вместо process.exit: так его проверяет тест, а
 * точку входа закрывает нижний `isEntrypoint`.
 */
export async function runReminderFire(
  id: string,
  dependencies?: ReminderFireDependencies,
  mode?: string,
  detail?: string,
): Promise<number> {
  if (
    id.trim() === "" ||
    (mode !== undefined && mode !== "abandoned" && mode !== "running")
  ) {
    console.error(USAGE);
    return 2;
  }
  const deps: Wiring = { ...DEFAULTS, ...dependencies };
  if (mode === "abandoned") return retryAbandoned(id, deps);
  if (mode === "running") return notifyStillRunning(id, detail, deps);
  const row = await loadRow(id, deps);
  if (typeof row === "number") return row;
  await fireRow(row, deps);
  return 0;
}

if (isEntrypoint(import.meta.url)) {
  // Гасим дефолтный SIGHUP до входа в ход и после него: сигнал нужен только для сверки.
  process.on("SIGHUP", () => {});
  process.exit(
    await runReminderFire(
      process.argv[2] ?? "",
      undefined,
      process.argv[3],
      process.argv[4],
    ),
  );
}
