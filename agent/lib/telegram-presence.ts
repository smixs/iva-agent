import { getChatStatus, setChatStatus } from "./run-status.ts";
import { traceOutbox, traceStatus } from "./trace.ts";

export const TELEGRAM_PRESENCE_TICK_MS = 10_000;
const TELEGRAM_PRESENCE_WAKE_MS = 1_000;
export const TELEGRAM_PRESENCE_ACCEPT_TEXT = "Принял.";
export const TELEGRAM_PRESENCE_FOLLOWUP_STEP = "принял ещё сообщение";

export function presenceStepOfAction(action: unknown): string {
  const value =
    typeof action === "object" && action !== null
      ? ((action as { toolName?: unknown; kind?: unknown }).toolName ??
        (action as { kind?: unknown }).kind)
      : null;
  const name = typeof value === "string" ? value.toLowerCase() : "";
  const phrases: Record<string, string> = {
    bash: "выполняю команду",
    read: "читаю",
    read_file: "читаю",
    grep: "ищу",
    glob: "ищу",
    goal: "уточняю задачу",
    search: "ищу",
    memory_search: "ищу в памяти",
    websearch: "ищу в интернете",
    web_search: "ищу в интернете",
    web_fetch: "ищу в интернете",
    write: "пишу",
    write_file: "пишу",
    edit: "пишу",
    helper: "помощник делает задачу",
    send_file: "отправляю файл",
    remind: "ставлю напоминание",
    schedule: "планирую",
    tasks: "смотрю задачи",
    write_card: "записываю",
    colleague: "передаю коллеге",
  };
  return phrases[name] ?? "работаю";
}

export type TelegramPresenceIo = {
  post: (
    text: string,
  ) => Promise<{ ok: boolean; messageId?: number; error?: string }>;
  edit: (
    messageId: number,
    text: string,
  ) => Promise<{ ok: boolean; error?: string; retryAfterMs?: number }>;
};

type PresenceEnd = "completed" | "stopped";
type PresenceStep = {
  label: string;
  at: number;
};

const active = new Map<string, TelegramPresence>();

const escapeHtml = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} с`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) return rest === 0 ? `${minutes} мин` : `${minutes} мин ${rest} с`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes === 0 ? `${hours} ч` : `${hours} ч ${restMinutes} мин`;
}

export class TelegramPresence {
  readonly chatKey: string;
  readonly messageId: number;
  readonly startedAt: number;
  sessionId: string | null = null;
  #io: TelegramPresenceIo;
  #scope: { turn: string; session?: string; source: string };
  #now: () => number;
  #step: PresenceStep;
  #timer: NodeJS.Timeout | null = null;
  #lastEditAt = 0;
  #lastText = TELEGRAM_PRESENCE_ACCEPT_TEXT;
  #pauseUntil = 0;
  #editInFlight: Promise<void> | null = null;
  #closed = false;

  constructor({
    chatKey,
    messageId,
    startedAt,
    io,
    scope,
    now = Date.now,
  }: {
    chatKey: string;
    messageId: number;
    startedAt: number;
    io: TelegramPresenceIo;
    scope: { turn: string; session?: string; source: string };
    now?: () => number;
  }) {
    this.chatKey = chatKey;
    this.messageId = messageId;
    this.startedAt = startedAt;
    this.#io = io;
    this.#scope = scope;
    this.#now = now;
    this.#step = { label: "принял", at: startedAt };
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      void this.flush();
    }, TELEGRAM_PRESENCE_WAKE_MS);
    this.#timer.unref();
  }

  bindTurn(sessionId: string, turnId: string): void {
    if (this.#closed) return;
    this.sessionId = sessionId;
    this.#scope = { ...this.#scope, session: sessionId, turn: turnId };
    this.noteStep("думаю");
  }

  noteStep(label: string): void {
    if (this.#closed) return;
    const clean = label.replace(/\s+/gu, " ").trim().slice(0, 80);
    if (!clean) return;
    this.#step = { label: clean, at: this.#now() };
    void this.flush();
  }

  noteFollowUp(): void {
    if (this.#closed) return;
    this.#step = { label: TELEGRAM_PRESENCE_FOLLOWUP_STEP, at: this.#now() };
    void this.flush(true);
  }

  elapsed(now = this.#now()): number {
    return Math.max(0, now - this.startedAt);
  }

  render(now = this.#now()): string {
    return `<b>Статус:</b> ${escapeHtml(this.#step.label)}\n<b>Время:</b> ${formatElapsed(this.elapsed(now))}`;
  }

  async flush(force = false): Promise<void> {
    if (this.#closed) return;
    if (this.#editInFlight) return this.#editInFlight;
    const now = this.#now();
    if (
      !force &&
      (now - this.#lastEditAt < TELEGRAM_PRESENCE_TICK_MS ||
        now < this.#pauseUntil)
    )
      return;
    const text = this.render(now);
    if (text === this.#lastText) return;
    this.#lastEditAt = now;
    this.#editInFlight = (async () => {
      let retryAfterMs: number | undefined;
      const result = await traceStatus(this.#scope, text, async () => {
        const ack = await this.#io.edit(this.messageId, text);
        retryAfterMs = ack.retryAfterMs;
        return {
          sent: true,
          op: "edit",
          ok: ack.ok,
          answer: ack.ok ? "ok" : (ack.error ?? "error"),
          error: ack.ok ? "" : (ack.error ?? "error"),
        };
      });
      if (result.ok) this.#lastText = text;
      else if (retryAfterMs !== undefined)
        this.#pauseUntil = this.#now() + retryAfterMs;
      else this.#lastEditAt = this.#now() + 40_000;
    })().finally(() => {
      this.#editInFlight = null;
    });
    return this.#editInFlight;
  }

  async close(end: PresenceEnd): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    if (this.#editInFlight) await this.#editInFlight.catch(() => {});
    const elapsed = formatElapsed(this.elapsed());
    const text =
      end === "completed"
        ? `<b>Готово</b> за ${elapsed}`
        : `<b>Остановлено</b> через ${elapsed}`;
    if (text !== this.#lastText) {
      for (let attempt = 0; attempt < 3; attempt++) {
        let retryAfterMs: number | undefined;
        const result = await traceStatus(this.#scope, text, async () => {
          const ack = await this.#io.edit(this.messageId, text);
          retryAfterMs = ack.retryAfterMs;
          return {
            sent: true,
            op: "edit",
            ok: ack.ok,
            answer: ack.ok ? "ok" : (ack.error ?? "error"),
            error: ack.ok ? "" : (ack.error ?? "error"),
          };
        });
        if (result.ok) break;
        if (attempt === 2) break;
        await sleep(Math.min(retryAfterMs ?? 1_000, 10_000));
      }
    }
    const current = getChatStatus(this.chatKey);
    if (current?.progressMessageId === this.messageId)
      setChatStatus(this.chatKey, {
        progressClaimed: null,
        progressMessageId: null,
      });
    if (active.get(this.chatKey) === this) active.delete(this.chatKey);
  }

  discard(): void {
    this.#closed = true;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    if (active.get(this.chatKey) === this) active.delete(this.chatKey);
  }
}

export function telegramPresence(chatKey: string): TelegramPresence | null {
  return active.get(chatKey) ?? null;
}

export async function startTelegramPresence({
  chatKey,
  updateKey,
  io,
  now = Date.now,
}: {
  chatKey: string;
  updateKey: string;
  io: TelegramPresenceIo;
  now?: () => number;
}): Promise<TelegramPresence | null> {
  const existing = active.get(chatKey);
  if (existing) {
    existing.noteFollowUp();
    return existing;
  }
  const startedAt = now();
  const result = await traceOutbox(
    { turn: updateKey, source: "telegram" },
    TELEGRAM_PRESENCE_ACCEPT_TEXT,
    async () => {
      const ack = await io.post(TELEGRAM_PRESENCE_ACCEPT_TEXT);
      return {
        ok: ack.ok,
        delivered: ack.ok ? 1 : 0,
        fellBack: false,
        error: ack.error ?? "",
        messageId: ack.messageId,
      };
    },
  );
  if (!result.ok || typeof result.messageId !== "number") return null;
  const presence = new TelegramPresence({
    chatKey,
    messageId: result.messageId,
    startedAt,
    io,
    scope: { turn: updateKey, source: "telegram" },
    now,
  });
  active.set(chatKey, presence);
  const patch = {
    progressClaimed: true as const,
    progressMessageId: result.messageId,
    firstOutputAt: startedAt,
  };
  const current = getChatStatus(chatKey);
  if (current?.status === "running") setChatStatus(chatKey, patch);
  presence.start();
  return presence;
}

export async function closeTelegramPresence(
  chatKey: string,
  end: PresenceEnd,
): Promise<boolean> {
  const presence = active.get(chatKey);
  if (!presence) return false;
  await presence.close(end);
  return true;
}
export async function closeTelegramPresenceForSession(
  sessionId: string,
  end: PresenceEnd,
): Promise<boolean> {
  let closed = false;
  for (const presence of [...active.values()])
    if (presence.sessionId === sessionId) {
      await presence.close(end);
      closed = true;
    }
  return closed;
}
