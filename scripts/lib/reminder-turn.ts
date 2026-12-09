import type { MessageStreamEvent } from "eve/client";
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
// too — the turn has no wall-clock cap, and only the silence watchdog or the owner ends it.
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

/** Заголовки вида хода и бота-коллеги; пустой набор заголовков опускается. */
function turnHeaders(
  turn: ReminderTurnKind | undefined,
  botId: string | null | undefined,
):
  | { readonly headers: Readonly<Record<string, string>> }
  | Record<never, never> {
  const headers: Record<string, string> = {};
  if (turn !== undefined) headers["x-iva-turn"] = turn;
  if (validTelegramBotId(botId)) headers[TELEGRAM_BOT_ID_HEADER] = botId;
  return Object.keys(headers).length === 0 ? {} : { headers };
}

export function reminderClientOptions(
  env: NodeJS.ProcessEnv,
  turn?: ReminderTurnKind,
  options?: { readonly botId?: string | null },
): ReminderClientOptions {
  const bearer = String(env.ASSISTANT_BEARER ?? "").trim();
  if (!bearer) throw new Error("ASSISTANT_BEARER is missing — run: iva doctor");
  const port = env.IVA_PORT ?? "8723";
  const host = env.ASSISTANT_HOST ?? `http://127.0.0.1:${port}`;
  return {
    host,
    auth: { bearer: () => Promise.resolve(bearer) },
    ...turnHeaders(turn, options?.botId),
  };
}

export type TurnStreamEvent = {
  readonly type: string;
  readonly data?: unknown;
};

/** Ответ хода: события сессии и её идентификатор — по нему её гасит стоп из чата. */
type TurnResponse = AsyncIterable<TurnStreamEvent> & {
  cancel(): Promise<unknown>;
  readonly sessionId: string;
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
      };
    }>;
  };
};

export type CreateClient = (
  options: ReminderClientOptions,
) => Promise<ReminderClient>;

export type ReminderTurn = {
  readonly status: "completed" | "failed" | "waiting";
  /** Ход погашен снаружи (/stop): текста от него не ждут. */
  readonly cancelled?: boolean;
  /** Финальный текст хода; промежуточный текст шага сюда не попадает. */
  readonly message?: string;
  /** Причина провала хода или его чтения. Она не выбрасывает уже написанный финальный текст. */
  readonly failure?: string;
  /** Единый итог, который ядро записало в терминальное событие хода. */
  readonly outcome: TurnOutcome;
  readonly feedback: (message: string) => Promise<unknown>;
};

export class ReminderTurnError extends Error {}

// Сколько ждать ответа eve на остановку или сброс хода после срока или тишины.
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

// Three minutes without stream events or live work means the turn is stuck. A turn that keeps
// sending events or holds an active tool/timer runs as long as the work takes, and only the
// owner's stop or that silence ends it (решение владельца 21.09.2026 — потолков длительности нет).
export const REMINDER_TURN_INACTIVITY_ENV = "IVA_REMINDER_TURN_INACTIVITY_MS";
export const REMINDER_TURN_INACTIVITY_MS = 180_000;

/** Порог тишины фонового хода из окружения (образец agent/lib/run-status.ts); по умолчанию 180 с. */
export function resolveReminderInactivityMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const value = Number(env[REMINDER_TURN_INACTIVITY_ENV]);
  return Number.isFinite(value) && value > 0
    ? value
    : REMINDER_TURN_INACTIVITY_MS;
}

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

/**
 * Промпт срабатывания: текст напоминания — инструкция самой себе, и в срок агент выполняет
 * её свежей сессией с инструментами. Финальный текст хода отправляет код, поэтому промпт
 * запрещает отправлять что-либо самому и ставить новые напоминания этим же ходом.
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
    (fire.allowQuiet === true
      ? "If the work is done and there is nothing worth telling the owner (a check " +
        "that found nothing new), end the turn with <!-- iva:none --> on the first " +
        "line and a one-line outcome after it: nothing is sent, and the outcome " +
        "stays in the journal and the schedule list. A plain reminder the owner " +
        "asked to receive is always returned as text. An empty answer or a bare " +
        "QUIET is a failure, not silence. "
      : "The answer is never empty. ") +
    `Write it ${writtenInLanguage(tr)}. ` +
    "Do not send anything yourself: no rich messages and no Telegram tool that writes " +
    "(send, reply, forward, edit, delete, react, mark read). " +
    "Reading Telegram with the read-only tools of telegram-userbot (history, search, chat list) is allowed. " +
    'Do not set new reminders in this turn (remind {action: "add"} is forbidden); ' +
    "list and remove are allowed."
  );
}

type TurnState = {
  readonly status: "completed" | "failed" | "waiting" | undefined;
  /** Первый терминальный исход ядра липкий: повторное терминальное событие его не меняет. */
  readonly outcome: TurnOutcome | undefined;
  readonly cancelled: boolean;
};

const EMPTY_TURN: TurnState = {
  status: undefined,
  outcome: undefined,
  cancelled: false,
};

// Метки хода: итог берётся только из терминального события ядра, отмена липкая.
function applyTurnEvent(state: TurnState, event: TurnStreamEvent): TurnState {
  switch (event.type) {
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
      return { ...state, outcome, cancelled };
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

type Stall = { readonly stalled: Promise<never>; readonly stop: () => void };

// A stalled turn is a turn with no events: the idle window measures the gap since the last
// event and loses the race to the stream. Ход, который шлёт события, не режется ничем:
// потолка длительности у него нет.
function stallAfter(ms: number, reason: string): Stall {
  let timer: NodeJS.Timeout | undefined;
  return {
    stalled: new Promise<never>((_resolve, reject) => {
      const arm = (left: number) => {
        timer = setTimeout(
          () =>
            left > 2_147_483_647
              ? arm(left - 2_147_483_647)
              : reject(new ReminderTurnError(reason)),
          Math.min(left, 2_147_483_647),
        );
      };
      arm(ms);
    }),
    stop: () => {
      clearTimeout(timer);
    },
  };
}

async function defaultCreateClient(
  options: ReminderClientOptions,
): Promise<ReminderClient> {
  const { Client } = await import("eve/client");
  return new Client(options);
}

const MAX_WAIT_MS = 2_147_483_647;

function validWaitMs(raw: unknown, multiplier = 1): number | undefined {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const ms = Math.round(num * multiplier);
  return ms > 0 && ms <= MAX_WAIT_MS ? ms : undefined;
}

function toolTimeout(input?: Record<string, unknown>) {
  return (
    validWaitMs(input?.timeoutMs) ??
    validWaitMs(input?.waitMs) ??
    validWaitMs(input?.DurationSeconds, 1_000) ??
    validWaitMs(input?.durationSeconds, 1_000) ??
    120_000
  );
}

function trackTool(event: TurnStreamEvent, pending: Map<string, number>) {
  const value = event as MessageStreamEvent;
  if (value.type === "action.result" && value.data?.result)
    pending.delete(value.data.result.callId);
  if (value.type === "action.partial") {
    const waitMs = validWaitMs(value.data?.waitMs);
    if (waitMs !== undefined) {
      const id =
        typeof value.data?.callId === "string" && value.data.callId.length > 0
          ? `wait:${value.data.callId}`
          : "wait:partial";
      const end = Date.now() + waitMs;
      pending.set(id, Math.max(pending.get(id) ?? 0, end));
    }
    return;
  }
  if (value.type !== "actions.requested") return;
  const actions = value.data?.actions;
  if (!Array.isArray(actions)) return;
  for (const action of value.data.actions) {
    if (action.kind !== "tool-call" || pending.has(action.callId)) continue;
    pending.set(action.callId, Date.now() + toolTimeout(action.input));
  }
}

/**
 * Чтение стрима хода: сторож тишины взводится заново на каждое событие, поэтому ход,
 * который работает, не кончается никогда; конец — только собственная граница потока.
 */
async function readTurnStream(
  response: TurnResponse,
  {
    session,
    inactivityMs,
    log,
    onEvent,
  }: {
    readonly session: Session;
    readonly inactivityMs: number;
    readonly log: (...args: unknown[]) => void;
    readonly onEvent?: () => void;
  },
): Promise<TurnState> {
  const stream = response[Symbol.asyncIterator]();
  let state = EMPTY_TURN;
  const pending = new Map<string, number>();
  for (;;) {
    const now = Date.now();
    for (const [key, end] of pending) {
      if (end <= now) pending.delete(key);
    }
    const waitMs = Math.max(
      inactivityMs,
      ...[...pending.values()].map((end) => end - now + inactivityMs),
    );
    const idle = stallAfter(waitMs, `no activity for ${inactivityMs}ms`);
    let step: IteratorResult<TurnStreamEvent>;
    try {
      step = await Promise.race([stream.next(), idle.stalled]);
    } catch (error) {
      if (error instanceof ReminderTurnError)
        await stopParkedTurn(session, log, "inactivity");
      if (state.outcome !== undefined) return state;
      throw error;
    } finally {
      idle.stop();
    }
    if (step.done) return state;
    trackTool(step.value, pending);
    state = applyTurnEvent(state, step.value);
    if (onEvent) onEvent();
  }
}

/**
 * Присмотр чата живёт до исхода хода; занятый чужим ходом чат сохраняет его сессию.
 */
async function readWatchedTurn(
  response: TurnResponse,
  {
    session,
    watch,
    inactivityMs,
    log,
  }: {
    readonly session: Session;
    readonly watch?: TurnWatch;
    readonly inactivityMs: number;
    readonly log: (...args: unknown[]) => void;
  },
): Promise<TurnState> {
  if (watch === undefined)
    return readTurnStream(response, { session, inactivityMs, log });
  const sessionId = response.sessionId;
  const claimed = await watch.claim(sessionId);
  try {
    return await readTurnStream(response, {
      session,
      inactivityMs,
      log,
      onEvent: claimed ? () => watch.pulse(sessionId) : undefined,
    });
  } finally {
    if (claimed) watch.release(sessionId);
  }
}

/** Ответ eve на остановку или сброс — не дольше CANCEL_ANSWER_MS, иначе отказ. */
async function answeredInTime(work: Promise<unknown>, what: string) {
  const deadline = stallAfter(
    CANCEL_ANSWER_MS,
    `${what} timed out after ${CANCEL_ANSWER_MS}ms`,
  );
  try {
    await Promise.race([work, deadline.stalled]);
  } finally {
    deadline.stop();
  }
}

/** Ограниченная отмена с задачами по сроку или тишине; отказ идёт в журнал. */
async function stopParkedTurn(
  session: { cancel(options: { readonly tasks: boolean }): Promise<unknown> },
  log: (...args: unknown[]) => void,
  why: "deadline" | "inactivity",
): Promise<void> {
  try {
    await answeredInTime(session.cancel({ tasks: true }), "cancel");
  } catch (error) {
    log(`remind: ${why} turn cancel failed:`, error);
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
      await stopParkedTurn(session, log, "deadline");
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
  aborted: Promise<typeof ABORTED>,
  signal: AbortSignal | undefined,
  options: Parameters<typeof readWatchedTurn>[1],
): Promise<TurnState | typeof ABORTED> {
  if (isAborted(signal)) return Promise.resolve(ABORTED);
  const reading = readWatchedTurn(response, options);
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
    await stopParkedTurn(session, log, "deadline");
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
    outcome,
    feedback,
  };
}

type TurnDeps = {
  readonly createClient?: CreateClient;
  readonly env?: NodeJS.ProcessEnv;
  readonly inactivityMs?: number;
  /** Присмотр чата за ходом: без него ход идёт без записи (так его зовёт CLI). */
  readonly watch?: TurnWatch;
  readonly log?: (...args: unknown[]) => void;
  /**
   * Срок хода: снятый сигнал гасит ход на сервере с задачами. Без сигнала срока нет — так
   * ходят напоминания (решение владельца 21.09.2026); сигнал передаёт только тик proactive.
   */
  readonly signal?: AbortSignal;
};

const withDefaults = (deps: TurnDeps) => ({
  createClient: deps.createClient ?? defaultCreateClient,
  inactivityMs: deps.inactivityMs ?? resolveReminderInactivityMs(deps.env),
  log: deps.log ?? console.error,
});

export async function runReminderTurn(
  prompt: string,
  options: ReminderClientOptions,
  deps: TurnDeps = {},
): Promise<ReminderTurn> {
  const { createClient, inactivityMs, log } = withDefaults(deps);
  const { signal, watch } = deps;
  if (isAborted(signal)) return deadlineTurn(noFeedback);
  let aborted = abortedBy(signal);
  const client = await createClient(options);
  let session: Session | undefined;
  try {
    const created = await createBefore(client, prompt, aborted, log);
    if (created === null) return deadlineTurn(noFeedback);
    session = created.session;
    const state = await readBefore(created.response, aborted, signal, {
      session: created.session,
      watch,
      inactivityMs,
      log,
    });
    return await settleTurn(state, created.session, log);
  } catch (error) {
    if (error instanceof ReminderTurnError) aborted = Promise.resolve(ABORTED);
    throw error;
  } finally {
    if (session) await resetSession(session, aborted);
  }
}
