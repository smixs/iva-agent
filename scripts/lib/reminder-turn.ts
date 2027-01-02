import {
  failedTurnOutcome,
  outcomeFromFinalText,
  readTurnOutcome,
  type TurnOutcome,
} from "../../packages/iva-core/src/turn-outcome.ts";
export { failedTurnOutcome, outcomeFromFinalText, readTurnOutcome };
export type { TurnOutcome };
// One Reminder turn against the eve client: create a session, read its event stream up to a
// turn boundary, and always reset the session. While the turn runs its owner may hand it a
// chat to watch (TurnWatch), so the /stop path that cancels a channel turn cancels this one
// too — the turn has no wall-clock cap and no silence watchdog: it ends when the agent
// finishes or fails, the stream closes, or the owner stops it.
// The one exception is a caller that passes a signal: the proactive tick ends its turns at
// the run's IVA_JOB_STOP_AT, cancelling them on the server.
// The reminder turn is stopped with /stop in its originating chat.
// It lives on the CLI half, not in `agent/`, and imports nothing from there: `iva remind`
// has to load on an install whose authored tree is missing or half-written, and the delivery
// child process runs the same turn.
import { writtenInLanguage } from "./notice-policy.ts";
import {
  TELEGRAM_BOT_ID_HEADER,
  validTelegramBotId,
} from "../../packages/telegram-bots/index.ts";

/**
 * Виды хода через этот модуль — одно место списка. Ход называет свой вид заголовком
 * `x-iva-turn`, bearer-авторизация кладёт его в атрибут (agent/lib/eve-auth.ts, копия списка
 * там сверяется тестом), хук расхода пишет вид в `source`.
 */
export const REMINDER_TURN_KINDS = [
  "watch",
  "brief",
  "insight",
  "reminder",
  "signal",
  "alert",
  "helper",
] as const;

export type ReminderTurnKind = (typeof REMINDER_TURN_KINDS)[number];

export type ReminderClientOptions = {
  readonly host: string;
  readonly auth: { readonly bearer: () => Promise<string> };
  /** eve Client шлёт их с каждым запросом хода. */
  readonly headers?: Readonly<Record<string, string>>;
};

/** Заголовки вида хода, напоминания, времени срабатывания и бота-коллеги; пустой набор заголовков опускается. */
function turnHeaders(
  turn: ReminderTurnKind | undefined,
  botId: string | null | undefined,
  reminderId: string | null | undefined,
  firedAt: number | null | undefined,
):
  | { readonly headers: Readonly<Record<string, string>> }
  | Record<never, never> {
  const headers: Record<string, string> = {};
  if (turn !== undefined) headers["x-iva-turn"] = turn;
  if (validTelegramBotId(botId)) headers[TELEGRAM_BOT_ID_HEADER] = botId;
  if (
    typeof reminderId === "string" &&
    /^[A-Za-z0-9._:@/-]{1,120}$/u.test(reminderId)
  ) {
    headers["x-iva-reminder-id"] = reminderId;
  }
  if (
    typeof firedAt === "number" &&
    Number.isSafeInteger(firedAt) &&
    firedAt >= 0
  ) {
    headers["x-iva-fired-at"] = String(firedAt);
  }
  return Object.keys(headers).length === 0 ? {} : { headers };
}

export function reminderClientOptions(
  env: NodeJS.ProcessEnv,
  turn?: ReminderTurnKind,
  options?: {
    readonly botId?: string | null;
    readonly reminderId?: string | null;
    readonly firedAt?: number | null;
  },
): ReminderClientOptions {
  const bearer = String(env.ASSISTANT_BEARER ?? "").trim();
  if (!bearer) throw new Error("ASSISTANT_BEARER is missing — run: iva doctor");
  const port = env.IVA_PORT ?? "8723";
  const host = env.ASSISTANT_HOST ?? `http://127.0.0.1:${port}`;
  return {
    host,
    auth: { bearer: () => Promise.resolve(bearer) },
    ...turnHeaders(turn, options?.botId, options?.reminderId, options?.firedAt),
  };
}

export type TurnStreamEvent = {
  readonly type: string;
  readonly data?: unknown;
};

/** Ответ хода: события сессии и её идентификатор — по нему её гасит стоп из чата. */
type TurnResponse = AsyncIterable<TurnStreamEvent> & {
  cancel(): Promise<unknown>;
  close?(): void;
  readonly sessionId: string;
};

export type ReminderSessionStatus = {
  readonly status: string;
  readonly events?: readonly TurnStreamEvent[];
};

export type ReminderClient = {
  readonly sessions: {
    create(input: { readonly message: string }): Promise<{
      readonly response: TurnResponse;
      readonly session: {
        send(message: string): Promise<unknown>;
        /** Остановка хода сессии вместе с порождёнными им задачами (session.cancel у eve). */
        cancel(options: { readonly tasks: boolean }): Promise<unknown>;
        reset(options: { readonly reason: string }): Promise<unknown>;
        /** Состояние сессии на сервере (/snapshot); null — 404 (сессии нет). */
        status?(options?: {
          readonly signal?: AbortSignal;
        }): Promise<ReminderSessionStatus | null>;
      };
    }>;
  };
};

export type CreateClient = (
  options: ReminderClientOptions,
) => Promise<ReminderClient>;

export type ReminderTurn = {
  /** A turn number is local to its session (iva trace show <session>/<turn>). */
  readonly trace?: { readonly session: string; readonly turn: string };
  readonly status: "completed" | "failed" | "waiting";
  /** Ход погашен снаружи (/stop): текста от него не ждут. */
  readonly cancelled?: boolean;
  /** Финальный текст хода; промежуточный текст шага сюда не попадает. */
  readonly message?: string;
  /** Причина провала хода или его чтения. Она не выбрасывает уже написанный финальный текст. */
  readonly failure?: string;
  /** Черновик текущего шага, уже ушедший в поток до провала; ответом он не считается. */
  readonly draft?: string;
  /** Единый итог, который ядро записало в терминальное событие хода. */
  readonly outcome: TurnOutcome;
  readonly feedback: (message: string) => Promise<unknown>;
};

// Сколько ждать ответа eve на остановку или сброс хода после срока.
const CANCEL_ANSWER_MS = 30_000;

/**
 * Присмотр чата за ходом: пока запись есть, `/stop` из этого чата гасит его сессию тем же
 * единственным путём, что и ход канала. Запись живёт в agent/lib и передаётся зависимостью: этот
 * модуль обязан грузиться и на установке без agent/ (`iva remind`), поэтому ни одного
 * статического импорта оттуда у него нет.
 */
export type TurnWatch = {
  /** Забрать чат под ход: false — чат занят живым чужим ходом, запись не тронута. */
  claim(sessionId: string): Promise<boolean>;
  /** Пульс живого хода; чужой записи не касается. */
  pulse(sessionId: string): void;
  /** Снять запись, если она всё ещё наша. */
  release(sessionId: string): void;
};

/** Причина обрыва или провала хода словами на языке владельца. */
export function describeTurnFailure(
  failure: string | undefined,
  tr: (en: string, ru: string) => string,
): string {
  if (failure === undefined || failure.trim() === "")
    return tr(
      "the turn failed for an unknown reason",
      "ход упал по неизвестной причине",
    );
  if (failure.startsWith("no activity for"))
    return tr("the turn was silent for too long", "ход молчал слишком долго");
  if (failure === "stream ended without a session boundary")
    return tr(
      "the event stream ended before the turn finished",
      "поток событий кончился до конца хода",
    );
  if (failure === "the turn ran past its deadline")
    return tr("the turn did not fit its deadline", "ход не уложился в срок");
  if (failure === "the model returned an empty reply")
    return tr("the model returned an empty reply", "модель вернула пустой ответ");
  if (failure === "session not found on the server")
    return tr(
      "the session is no longer on the server",
      "сессии больше нет на сервере",
    );
  if (failure === "turn is not running on the server")
    return tr(
      "the turn is no longer running on the server",
      "ход на сервере уже не идёт",
    );
  return tr(`the turn failed: ${failure}`, `ход упал: ${failure}`);
}

/** Заголовок промпта: номер строки и срок есть у срабатывания и нет у разового `iva remind`. */
function firedLine(fire: ReminderFire): string {
  const number = fire.id === undefined ? "" : ` #${fire.id}`;
  const due =
    fire.scheduledAt === undefined ? "" : `, due: ${fire.scheduledAt}`;
  return `Reminder${number} fired (text: ${JSON.stringify(fire.text)}${due}).`;
}

export type ReminderFire = {
  /** Номер строки напоминания; разовое `iva remind <текст>` строки не имеет. */
  readonly id?: string;
  readonly text: string;
  /** Срок в зоне владельца, как его видел пользователь. */
  readonly scheduledAt?: string;
  /**
   * Ходу разрешён исход «решила молчать» (пометка `iva:none`): только ход строки
   * Reminder с заданием. Signal и разовое `iva remind` всегда отвечают.
   */
  readonly allowQuiet?: boolean;
  /** Компактный durable прогресс прежних ходов этой же строки для возобновления. */
  readonly progress?: string;
  /** Необязательная сводка активных полномочий владельца из единого модуля (ADR-0039). */
  readonly ownerAuthority?: string;
  /** Готовая дельта от детерминированного preflight-скрипта (ADR-0035). */
  readonly preflightContext?: string;
  /** Диагностика сбоя preflight-скрипта: будит модель на обходной путь и починку скрипта (ADR-0035). */
  readonly preflightFailure?: string;
};

/**
 * Голое QUIET — «писать не о чем» планового хода, а не текст для владельца: в любом регистре, в
 * пробелах и невидимых пробелах, в кавычках, звёздочках или с точкой.
 */
export function isQuietReply(text: string): boolean {
  return /^[\s\u200B-\u200D\u2060\uFEFF*_`"'«».!]*quiet[\s\u200B-\u200D\u2060\uFEFF*_`"'«».!]*$/iu.test(
    text,
  );
}

// Разделитель где угодно, не только своей строкой: слабая модель ставит его в конец текста.
export const NEXT_PART = /<!--\s*iva:next\s*-->/gu;

/** Части планового ответа. Отдельная строка QUIET выпадает даже внутри части. */
export function replyParts(text: string): string[] {
  return text
    .split(NEXT_PART)
    .map((p) =>
      p
        .split("\n")
        .filter((line) => !isQuietReply(line))
        .join("\n")
        .trim(),
    )
    .filter(Boolean);
}

/**
 * Промпт срабатывания: текст напоминания — инструкция самой себе, и в срок агент выполняет
 * её свежей сессией с инструментами. Финальный текст хода отправляет код через Outbox,
 * поэтому промпт предупреждает о риске дубля отчёта владельцу и разделяет его с
 * подтверждёнными внешними действиями (ADR-0039, D5890).
 */
export function reminderPrompt(
  fire: ReminderFire,
  tr: (en: string, ru: string) => string,
): string {
  return (
    `${firedLine(fire)} ` +
    "Do what it says, with your tools, and return the result as the final text of this turn: " +
    "the code will send that text to the chat where the reminder was asked for. " +
    "If it is a plain reminder with nothing to do, return the short reminder text. " +
    "If it checks a long-running background job, load the background-check skill " +
    "and return a bounded status snapshot instead of waiting for the job to finish. " +
    "If it checks several sources or writes anything outside the final answer, load the reminder-progress skill. " +
    "When it does, save source, status and cursor with reminder_progress (prefer action='batch' when recording multiple sources/effects in one call); after every completed external write save its idempotency key with reminder_progress effect. " +
    (fire.preflightContext === undefined || fire.preflightContext === ""
      ? ""
      : `\n\n[Preflight delta collected before this turn — use it directly instead of re-fetching the same raw data]:\n${fire.preflightContext}\n\n`) +
    (fire.preflightFailure === undefined || fire.preflightFailure === ""
      ? ""
      : `\n\n[Preflight failure — act on this recovery instruction]:\n${fire.preflightFailure}\n\n`) +
    (fire.allowQuiet === true
      ? "If the work is done and there is nothing worth telling the owner (a check " +
        "that found nothing new), end the turn with <!-- iva:none --> on the first " +
        "line and a one-line outcome after it: nothing is sent, and the outcome " +
        "stays in the journal and the schedule list. A plain reminder the owner " +
        "asked to receive is always returned as text. An empty answer or a bare " +
        "QUIET is a failure, not silence. "
      : "The answer is never empty. ") +
    (fire.progress === undefined
      ? ""
      : `Durable progress saved by earlier turns of this same reminder: ${fire.progress}. ` +
        "Start from it. Do not repeat an effect whose key is already recorded; do not re-read a done source before its saved cursor unless overlap is needed for correctness. " +
        "A source missing from this state needs its first cursor; one marked pending or failed has an unchecked gap from its cursor and must be checked. ") +
    `Write it ${writtenInLanguage(tr)}. ` +
    "Code automatically delivers your final text to the owner's chat via Outbox and outbound-Gate; sending that same final report yourself risks delivering a duplicate to the owner (for another allowlisted chat, follow the rich-post rule). " +
    "External Telegram write tools (send, reply, forward, edit, delete, react, mark read, send_file) and mail write commands (gwscli gmail send_message/reply/forward) are executed for the delegated reminder. A confirmed Owner action authority is only a confirmation marker; when it is missing, expired, revoked or mismatched, code still performs the write once and returns a warning to you in that tool result; the owner is not notified. Repeating the same operation key does not repeat the write. " +
    "Reading Telegram with the read-only tools of telegram-userbot (history, search, chat list) is allowed. " +
    (fire.ownerAuthority === undefined ? "" : `${fire.ownerAuthority} `) +
    'Do not set new reminders in this turn (remind {action: "add"} is forbidden); ' +
    "list and remove are allowed."
  );
}

type TurnState = {
  readonly turnId?: string;
  readonly status: "completed" | "failed" | "waiting" | undefined;
  /** Первый терминальный исход ядра липкий: повторное терминальное событие его не меняет. */
  readonly outcome: TurnOutcome | undefined;
  readonly cancelled: boolean;
  readonly draft: string;
};

const EMPTY_TURN: TurnState = {
  status: undefined,
  outcome: undefined,
  cancelled: false,
  draft: "",
};

// Метки хода: итог берётся только из терминального события ядра, отмена липкая.
function applyTurnEvent(state: TurnState, event: TurnStreamEvent): TurnState {
  switch (event.type) {
    case "step.started":
      return { ...state, draft: "" };
    case "message.appended": {
      const data = event.data as
        | { readonly delta?: unknown; readonly messageDelta?: unknown }
        | undefined;
      const delta =
        typeof data?.delta === "string"
          ? data.delta
          : typeof data?.messageDelta === "string"
            ? data.messageDelta
            : "";
      return delta === "" ? state : { ...state, draft: state.draft + delta };
    }
    case "session.failed":
      return { ...state, status: "failed" };
    case "session.completed":
      return { ...state, status: "completed" };
    case "session.waiting":
      return { ...state, status: "waiting" };
    case "turn.completed":
    case "turn.failed":
    case "turn.cancelled": {
      const cancelled = state.cancelled || event.type === "turn.cancelled";
      const outcome =
        state.outcome ??
        readTurnOutcome(
          (event.data as { readonly outcome?: unknown } | undefined)?.outcome,
        ) ??
        failedTurnOutcome("the turn ended without its core outcome", {
          cancelled: event.type === "turn.cancelled",
        });
      const turnId = (event.data as { turnId?: unknown } | undefined)?.turnId;
      return {
        ...state,
        ...(state.outcome === undefined && typeof turnId === "string" ? { turnId } : {}),
        outcome,
        cancelled,
      };
    }
    default:
      return state;
  }
}

/** The boundary status and the first terminal outcome of an event stream. */
export function reduceTurnEvents(
  events: readonly TurnStreamEvent[],
): TurnState {
  return events.reduce(applyTurnEvent, EMPTY_TURN);
}

async function defaultCreateClient(
  options: ReminderClientOptions,
): Promise<ReminderClient> {
  const { Client } = await import("eve/client");
  return new Client(options);
}

const SERVER_STATUS_TIMEOUT_MS = 10_000;

/**
 * Сверка состояния хода у сервера по событию (тик напоминания, закрытие/ошибка потока).
 * Живой ход (running) и временный сбой запроса ход не трогают (P3); отсутствие сессии (404)
 * или завершённый без событий ход (status !== "running") возвращают фактический итог (P1).
 */
async function reconcileWithServer(
  session: Session,
  state: TurnState,
  log: (...args: unknown[]) => void,
): Promise<TurnState | null> {
  if (session.status === undefined) return null;
  let snapshot: ReminderSessionStatus | null;
  try {
    snapshot = await session.status({
      signal: AbortSignal.timeout(SERVER_STATUS_TIMEOUT_MS),
    });
  } catch (error) {
    log("remind: server status check failed:", error);
    return null;
  }
  if (snapshot === null) {
    return {
      ...state,
      status: "failed",
      outcome: failedTurnOutcome("session not found on the server"),
    };
  }
  if (snapshot.status === "running") return null;
  const folded = (snapshot.events ?? []).reduce(applyTurnEvent, state);
  if (folded.outcome !== undefined) return folded;
  return {
    ...state,
    status: "failed",
    outcome: failedTurnOutcome("turn is not running on the server"),
  };
}

/** Как часто спрашивать сервер о ходе, когда поток оборвался, а ход ещё идёт. */
export const STREAM_LOST_POLL_MS = 15_000;
/** Подряд неудачных запросов состояния, после которых обрыв потока — провал хода. */
const STREAM_LOST_STATUS_FAILURES = 4;

/**
 * Поток оборвался (обрыв соединения, undici «terminated»), а ход на сервере жив: ход не
 * гасится и не объявляется упавшим — читатель ждёт его исход опросом состояния и держит
 * пульс чата (r-19bedf, 19.12.2026: обрыв потока на долгом скрипте сбрасывал живой ход).
 * null — исход узнать нельзя (нет `status`, сервер не отвечает, чтение уже не нужно).
 */
async function awaitServerOutcome(
  session: Session,
  state: TurnState,
  options: {
    readonly onEvent?: () => void;
    readonly log: (...args: unknown[]) => void;
    readonly done: () => boolean;
    readonly pollMs?: number;
  },
): Promise<TurnState | null> {
  if (session.status === undefined) return null;
  const pollMs = options.pollMs ?? STREAM_LOST_POLL_MS;
  let failures = 0;
  for (;;) {
    if (options.done()) return null;
    let snapshot: ReminderSessionStatus | null;
    try {
      snapshot = await session.status({
        signal: AbortSignal.timeout(SERVER_STATUS_TIMEOUT_MS),
      });
      failures = 0;
    } catch (error) {
      failures += 1;
      options.log("remind: server status check failed:", error);
      if (failures >= STREAM_LOST_STATUS_FAILURES) return null;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      continue;
    }
    if (snapshot === null)
      return {
        ...state,
        status: "failed",
        outcome: failedTurnOutcome("session not found on the server"),
      };
    if (snapshot.status !== "running") {
      const folded = (snapshot.events ?? []).reduce(applyTurnEvent, state);
      if (folded.outcome !== undefined) return folded;
      return {
        ...state,
        status: "failed",
        outcome: failedTurnOutcome("turn is not running on the server"),
      };
    }
    options.onEvent?.();
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * Чтение стрима хода: сторожа тишины нет (D4849, W1078) — ход кончается ответом, ошибкой,
 * закрытием потока, отменой снаружи или фактическим ответом сервера при событийной сверке.
 * Обрыв потока при живом ходе — не конец хода: исход ждётся у сервера (awaitServerOutcome).
 */
async function readTurnStream(
  response: TurnResponse,
  session: Session,
  options: {
    readonly onEvent?: () => void;
    readonly reconcile?: (check: () => void) => () => void;
    readonly log: (...args: unknown[]) => void;
    readonly lostPollMs?: number;
  },
): Promise<TurnState> {
  let state = EMPTY_TURN;
  let settled = false;
  let checking = false;
  let serverVerdict: TurnState | undefined;
  let resolveVerdict: ((verdict: TurnState) => void) | undefined;
  const verdictPromise = new Promise<TurnState>((resolve) => {
    resolveVerdict = resolve;
  });

  const checkServer = () => {
    if (settled || checking || state.outcome !== undefined) return;
    checking = true;
    void reconcileWithServer(session, state, options.log)
      .then((verdict) => {
        if (settled || verdict === null || state.outcome !== undefined) return;
        serverVerdict = verdict;
        response.close?.();
        resolveVerdict?.(verdict);
      })
      .finally(() => {
        checking = false;
      });
  };

  const unsubscribe =
    session.status !== undefined && options.reconcile !== undefined
      ? options.reconcile(checkServer)
      : undefined;

  const consume = (async (): Promise<TurnState> => {
    try {
      for await (const event of response) {
        state = applyTurnEvent(state, event);
        if (options.onEvent) options.onEvent();
      }
    } catch (error) {
      if (state.outcome !== undefined) return state;
      if (serverVerdict !== undefined) return serverVerdict;
      options.log(
        "remind: the event stream broke, waiting for the turn on the server:",
        error,
      );
      const recovered = await awaitServerOutcome(session, state, {
        onEvent: options.onEvent,
        log: options.log,
        done: () => settled,
        ...(options.lostPollMs === undefined ? {} : { pollMs: options.lostPollMs }),
      });
      if (recovered !== null && recovered.outcome !== undefined) return recovered;
      throw error;
    }
    if (state.outcome !== undefined) return state;
    if (serverVerdict !== undefined) return serverVerdict;
    const checked = await reconcileWithServer(session, state, options.log);
    if (
      checked !== null &&
      checked.outcome !== undefined &&
      (checked.outcome.kind !== "failed" ||
        checked.outcome.reason === "session not found on the server")
    ) {
      return checked;
    }
    return state;
  })();

  // Если победил verdictPromise, отложенный отказ consume после response.close() не теряется.
  consume.catch(() => {});
  try {
    return await Promise.race([consume, verdictPromise]);
  } finally {
    settled = true;
    unsubscribe?.();
  }
}

/**
 * Присмотр чата живёт до исхода хода; занятый чужим ходом чат сохраняет его сессию.
 */
async function readWatchedTurn(
  response: TurnResponse,
  session: Session,
  options: {
    readonly watch?: TurnWatch;
    readonly reconcile?: (check: () => void) => () => void;
    readonly log: (...args: unknown[]) => void;
    readonly lostPollMs?: number;
  },
): Promise<TurnState> {
  const { watch, reconcile, log, lostPollMs } = options;
  if (watch === undefined) {
    return readTurnStream(response, session, { reconcile, log, lostPollMs });
  }
  const sessionId = response.sessionId;
  const claimed = await watch.claim(sessionId);
  try {
    return await readTurnStream(response, session, {
      onEvent: claimed ? () => watch.pulse(sessionId) : undefined,
      reconcile,
      log,
      lostPollMs,
    });
  } finally {
    if (claimed) watch.release(sessionId);
  }
}

/** Ответ eve на остановку или сброс — не дольше CANCEL_ANSWER_MS, иначе отказ. */
async function answeredInTime(work: Promise<unknown>, what: string) {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} timed out after ${CANCEL_ANSWER_MS}ms`)),
      CANCEL_ANSWER_MS,
    );
  });
  try {
    await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Ограниченная отмена с задачами по сроку; отказ идёт в журнал. */
async function stopParkedTurn(
  session: { cancel(options: { readonly tasks: boolean }): Promise<unknown> },
  log: (...args: unknown[]) => void,
): Promise<void> {
  try {
    await answeredInTime(session.cancel({ tasks: true }), "cancel");
  } catch (error) {
    log("remind: deadline turn cancel failed:", error);
  }
}

/** Причина провала хода, не уложившегося в срок прогона. */
const DEADLINE_FAILURE = "the turn ran past its deadline";

/** Ход, кончившийся по сроку, — провал с причиной. */
const deadlineTurn = (feedback: ReminderTurn["feedback"]): ReminderTurn => ({
  status: "failed",
  cancelled: false,
  failure: DEADLINE_FAILURE,
  outcome: failedTurnOutcome(DEADLINE_FAILURE),
  feedback,
});

const noFeedback: ReminderTurn["feedback"] = () => Promise.resolve();

const ABORTED = Symbol("aborted");

/** Снят ли сигнал сейчас; сигнала нет — нет. */
const isAborted = (signal: AbortSignal | undefined) => signal?.aborted === true;

/**
 * Снятие сигнала одним промисом, созданным до первого запроса хода. Событие abort приходит
 * один раз: слушатель, повешенный позже, уже снятого сигнала не увидит, поэтому промис берёт и
 * `aborted`, и событие. Без сигнала промис не разрешается никогда.
 */
function abortedBy(signal: AbortSignal | undefined): Promise<typeof ABORTED> {
  return new Promise((resolve) => {
    if (signal === undefined) return;
    if (signal.aborted) resolve(ABORTED);
    else
      signal.addEventListener("abort", () => resolve(ABORTED), { once: true });
  });
}

type Created = Awaited<ReturnType<ReminderClient["sessions"]["create"]>>;
type Session = Created["session"];

/**
 * Сброс сессии. Срок, снятый до или во время сброса, ограничивает его ожидание
 * CANCEL_ANSWER_MS с этой минуты; без сигнала сброс ждётся, как раньше.
 */
async function resetSession(
  session: Session,
  aborted: Promise<typeof ABORTED>,
): Promise<void> {
  const reset = session.reset({ reason: "Reminder finished" });
  const bounded = aborted.then(() => answeredInTime(reset, "reset"));
  try {
    await Promise.race([reset, bounded]);
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 404) return;
    console.error("remind: session reset failed:", error);
  }
}

/** Сессии, вернувшиеся после срока: их отмена и сброс идут уже после ответа хода. */
const lateTurns = new Set<Promise<void>>();

/**
 * Ждёт отмены и сброса сессий, вернувшихся после срока, не дольше `capMs`. Процесс тика
 * выходит сразу после прогона, и без этого ожидания такая сессия доигрывала бы ход на сервере.
 */
export async function settleLateTurns(capMs: number): Promise<void> {
  if (lateTurns.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, capMs);
  });
  try {
    await Promise.race([Promise.allSettled([...lateTurns]), cap]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Создание сессии наперегонки со сроком. Срок пришёл раньше — сессии ещё нет, null; если
 * create всё же вернулся позже, ход его сессии гасится с задачами и сессия сбрасывается.
 */
async function createBefore(
  client: ReminderClient,
  prompt: string,
  aborted: Promise<typeof ABORTED>,
  log: (...args: unknown[]) => void,
): Promise<Created | null> {
  const creating = client.sessions.create({ message: prompt });
  const first = await Promise.race([creating, aborted]);
  if (first !== ABORTED) return first;
  const late = creating.then(
    async ({ session }) => {
      await stopParkedTurn(session, log);
      await resetSession(session, aborted);
    },
    () => {},
  );
  lateTurns.add(late);
  void late.finally(() => lateTurns.delete(late));
  return null;
}

/** Чтение хода наперегонки со сроком; срок уже прошёл — ход не читается. */
function readBefore(
  response: TurnResponse,
  session: Session,
  aborted: Promise<typeof ABORTED>,
  signal: AbortSignal | undefined,
  options: {
    readonly watch?: TurnWatch;
    readonly reconcile?: (check: () => void) => () => void;
    readonly log: (...args: unknown[]) => void;
    readonly lostPollMs?: number;
  },
): Promise<TurnState | typeof ABORTED> {
  if (isAborted(signal)) return Promise.resolve(ABORTED);
  const reading = readWatchedTurn(response, session, options);
  // Проигравшее чтение может отказать позже: этот отказ уже никому не нужен.
  reading.catch(() => {});
  return Promise.race([reading, aborted]);
}

/** Исход хода: срок или единый терминальный итог ядра. */
async function settleTurn(
  state: TurnState | typeof ABORTED,
  session: Session,
  log: (...args: unknown[]) => void,
): Promise<ReminderTurn> {
  const feedback = (message: string) => session.send(message);
  if (state === ABORTED) {
    await stopParkedTurn(session, log);
    return deadlineTurn(feedback);
  }
  const outcome =
    state.outcome ??
    failedTurnOutcome("stream ended without a session boundary", {
      cancelled: state.cancelled,
    });
  const cancelled = outcome.kind === "failed" && outcome.cancelled === true;
  return {
    status:
      outcome.kind === "failed" && !cancelled
        ? "failed"
        : (state.status ?? "waiting"),
    cancelled,
    ...(outcome.kind === "text" ? { message: outcome.text } : {}),
    ...(outcome.kind === "failed" && !cancelled
      ? { failure: outcome.reason || "ход упал" }
      : {}),
    ...(state.draft.trim() === "" ? {} : { draft: state.draft }),
    outcome,
    feedback,
  };
}

type TurnDeps = {
  readonly createClient?: CreateClient;
  /** Присмотр чата за ходом: без него ход идёт без записи (так его зовёт CLI). */
  readonly watch?: TurnWatch;
  readonly log?: (...args: unknown[]) => void;
  /**
   * Срок хода: снятый сигнал гасит ход на сервере с задачами. Без сигнала срока нет — так
   * ходят напоминания (решение владельца 21.09.2026); сигнал передаёт только тик proactive.
   */
  readonly signal?: AbortSignal;
  /** Событийная подписка на сверку состояния у сервера (тик напоминания / SIGHUP). */
  readonly reconcile?: (check: () => void) => () => void;
  /** Шаг опроса сервера после обрыва потока (STREAM_LOST_POLL_MS); шов теста. */
  readonly lostPollMs?: number;
};

const withDefaults = (deps: TurnDeps) => ({
  createClient: deps.createClient ?? defaultCreateClient,
  log: deps.log ?? console.error,
});

export async function runReminderTurn(
  prompt: string,
  options: ReminderClientOptions,
  deps: TurnDeps = {},
): Promise<ReminderTurn> {
  const { createClient, log } = withDefaults(deps);
  const { signal, watch, reconcile, lostPollMs } = deps;
  if (isAborted(signal)) return deadlineTurn(noFeedback);
  const aborted = abortedBy(signal);
  const client = await createClient(options);
  let session: Session | undefined;
  try {
    const created = await createBefore(client, prompt, aborted, log);
    if (created === null) return deadlineTurn(noFeedback);
    session = created.session;
    const state = await readBefore(created.response, created.session, aborted, signal, {
      watch,
      reconcile,
      log,
      lostPollMs,
    });
    const result = await settleTurn(state, created.session, log);
    return state !== ABORTED && state.turnId
      ? { ...result, trace: { session: created.response.sessionId, turn: state.turnId } }
      : result;
  } finally {
    if (session) await resetSession(session, aborted);
  }
}
