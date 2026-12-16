import type { CompactSessionResult, MessageStreamEvent, TurnPolicy } from "./types.ts";
import { failedTurnOutcome, outcomeFromFinalText, readTurnOutcome, type TurnOutcome } from "./turn-outcome.ts";

export type { MessageStreamEvent, TurnOutcome };
export { failedTurnOutcome, outcomeFromFinalText, readTurnOutcome };

export class ClientError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = "ClientError";
    this.status = status;
    this.body = body;
  }
}

export interface ClientOptions {
  readonly host: string;
  readonly auth?: { readonly bearer: string | (() => string | Promise<string>) };
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
}

export type StreamHandle = AsyncIterable<MessageStreamEvent> & {
  readonly sessionId: string;
  result(): Promise<{
    readonly outcome: TurnOutcome;
    readonly message?: string;
    readonly status?: string;
  }>;
  cancel(): Promise<Record<string, unknown>>;
  close?(): void;
};

export interface AttachedSession {
  readonly id: string;
  readonly state: { readonly sessionId: string; readonly status?: string };
  send(
    message: string,
    options?: { readonly signal?: AbortSignal; readonly turnPolicy?: TurnPolicy },
  ): Promise<StreamHandle>;
  cancel(options?: {
    readonly tasks?: boolean;
    readonly turnId?: string;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly status: string; readonly turnId?: string }>;
  reset(options?: {
    readonly reason?: string;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly status: string }>;
  compact(options?: {
    readonly reason?: string;
    readonly signal?: AbortSignal;
  }): Promise<CompactSessionResult>;
  snapshot(options?: {
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly events: readonly MessageStreamEvent[];
    readonly status: string;
    readonly tailIndex?: number;
  }>;
  status(options?: {
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly id: string;
    readonly status: string;
    readonly events: readonly MessageStreamEvent[];
  } | null>;
}

function parseNdjsonOrSseLine(line: string): MessageStreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const raw = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
  if (!raw || raw === "[DONE]") return null;
  const parsed = JSON.parse(raw) as MessageStreamEvent;
  return parsed;
}

async function* readEventStream(
  response: Response,
  signal?: AbortSignal,
): AsyncGenerator<MessageStreamEvent> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal?.aborted) {
    onAbort();
    return;
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        try {
          const ev = parseNdjsonOrSseLine(line);
          if (ev) yield ev;
        } catch {
          // ignore keepalive/comment lines
        }
      }
    }
    if (buffer.trim()) {
      try {
        const ev = parseNdjsonOrSseLine(buffer);
        if (ev) yield ev;
      } catch {
        // ignore trailing fragment
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => {});
  }
}

export class MessageResponse implements AsyncIterable<MessageStreamEvent> {
  readonly sessionId: string;
  private readonly cancelTurnFn?: () => Promise<unknown>;
  private readonly events?: AsyncIterable<MessageStreamEvent>;
  private readonly createStreamFn?: () =>
    | AsyncIterable<MessageStreamEvent>
    | Promise<AsyncIterable<MessageStreamEvent>>;

  constructor(opts: {
    readonly sessionId: string;
    readonly cancelTurn?: () => Promise<unknown>;
    readonly events?: AsyncIterable<MessageStreamEvent>;
    readonly createStream?: () =>
      | AsyncIterable<MessageStreamEvent>
      | Promise<AsyncIterable<MessageStreamEvent>>;
  }) {
    this.sessionId = opts.sessionId;
    this.cancelTurnFn = opts.cancelTurn;
    this.events = opts.events;
    this.createStreamFn = opts.createStream;
  }

  cancel(): Promise<unknown> {
    return this.cancelTurnFn ? this.cancelTurnFn() : Promise.resolve({ status: "cancelled" });
  }

  [Symbol.asyncIterator](): AsyncIterator<MessageStreamEvent> {
    if (this.events) return this.events[Symbol.asyncIterator]();
    const createStream = this.createStreamFn;
    return (async function* () {
      if (!createStream) return;
      const stream = await createStream();
      for await (const ev of stream) yield ev;
    })();
  }
}

export class Client {
  private readonly host: string;
  private readonly auth?: ClientOptions["auth"];
  private readonly extraHeaders: Readonly<Record<string, string>>;
  private readonly fetchImpl?: typeof fetch;
  readonly sessions: {
    create: (
      input: { readonly message: string; readonly signal?: AbortSignal },
      options?: { readonly signal?: AbortSignal },
    ) => Promise<{
      readonly session: AttachedSession;
      readonly response: StreamHandle;
    }>;
    attach: (sessionId: string) => AttachedSession;
  };

  constructor(options: ClientOptions) {
    this.host = options.host.replace(/\/$/u, "");
    this.auth = options.auth;
    this.extraHeaders = options.headers ?? {};
    this.fetchImpl = options.fetch;
    this.sessions = {
      create: (input, opts) => this.createSession(input, opts),
      attach: (sessionId) => this.attachSession(sessionId),
    };
  }

  private getFetch(): typeof fetch {
    return this.fetchImpl ?? globalThis.fetch;
  }

  private async buildHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...this.extraHeaders,
      ...extra,
    };
    if (this.auth?.bearer) {
      const tok =
        typeof this.auth.bearer === "function"
          ? await this.auth.bearer()
          : this.auth.bearer;
      if (tok) headers.authorization = `Bearer ${tok}`;
    }
    return headers;
  }

  private async requestJson(
    path: string,
    init: { method: string; body?: Record<string, unknown>; signal?: AbortSignal },
  ): Promise<unknown> {
    const headers = await this.buildHeaders();
    const cleanBody =
      init.body === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(init.body).filter(([, v]) => v !== undefined),
          );
    const res = await this.getFetch()(`${this.host}${path}`, {
      method: init.method,
      headers,
      body: cleanBody === undefined ? undefined : JSON.stringify(cleanBody),
      signal: init.signal,
    });
    const text = await res.text();
    let parsed: unknown = text || undefined;
    try {
      parsed = text ? (JSON.parse(text) as unknown) : undefined;
    } catch {
      // keep raw text
    }
    if (!res.ok) {
      throw new ClientError(
        `HTTP ${res.status} on ${init.method} ${path}`,
        res.status,
        parsed,
      );
    }
    return parsed;
  }

  private makeLazyStreamHandle(
    sessionId: string,
    signal?: AbortSignal,
    streamCursor?: { readonly fromEventIndex?: number; readonly pendingTurnId?: string },
  ): StreamHandle {
    const encoded = encodeURIComponent(sessionId);
    const buildHeaders = (extra?: Record<string, string>) => this.buildHeaders(extra);
    const getFetch = () => this.getFetch();
    const requestJson = (
      path: string,
      opts: { readonly method: string; readonly body?: Record<string, unknown>; readonly signal?: AbortSignal },
    ) => this.requestJson(path, opts);
    const host = this.host;
    let cachedPromise: Promise<{
      readonly outcome: TurnOutcome;
      readonly message?: string;
      readonly status?: string;
    }> | null = null;
    const controller = new AbortController();
    const streamSignal = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    async function* iterate(): AsyncGenerator<MessageStreamEvent> {
      const headers = await buildHeaders({ accept: "application/x-ndjson, text/event-stream" });
      delete headers["content-type"];
      const params = new URLSearchParams();
      if (
        streamCursor?.fromEventIndex !== undefined &&
        Number.isInteger(streamCursor.fromEventIndex) &&
        streamCursor.fromEventIndex >= 0
      ) {
        params.set("fromEventIndex", String(streamCursor.fromEventIndex));
      }
      if (streamCursor?.pendingTurnId) {
        params.set("pendingTurnId", streamCursor.pendingTurnId);
      }
      const query = params.size > 0 ? `?${params.toString()}` : "";
      const res = await getFetch()(`${host}/eve/v1/session/${encoded}/stream${query}`, {
        method: "GET",
        headers,
        signal: streamSignal,
      });
      if (!res.ok) {
        throw new ClientError(`HTTP ${res.status} on stream`, res.status, await res.text());
      }
      for await (const ev of readEventStream(res, streamSignal)) {
        yield ev;
      }
    }
    return {
      sessionId,
      close: () => {
        controller.abort();
      },
      result: () => {
        cachedPromise ??= (async () => {
          let outcome: TurnOutcome | undefined;
          let lastStatus: string | undefined;
          for await (const ev of iterate()) {
            if (ev.type !== "turn.completed" && ev.type !== "turn.failed" && ev.type !== "turn.cancelled") continue;
            lastStatus = ev.type === "turn.completed" ? "completed" : ev.type === "turn.failed" ? "failed" : "cancelled";
            outcome =
              readTurnOutcome(ev.data?.outcome) ??
              failedTurnOutcome("the turn ended without its core outcome", { cancelled: ev.type === "turn.cancelled" });
          }
          outcome ??= failedTurnOutcome("the event stream ended before the turn outcome");
          return { outcome, ...(outcome.kind === "text" ? { message: outcome.text } : {}), status: lastStatus };
        })();
        return cachedPromise;
      },
      cancel: () =>
        requestJson(`/eve/v1/session/${encoded}/cancel`, {
          method: "POST",
          body: { tasks: true },
        }) as Promise<Record<string, unknown>>,
      [Symbol.asyncIterator]: () => iterate(),
    };
  }

  private attachSession(sessionId: string): AttachedSession {
    const encoded = encodeURIComponent(sessionId);
    return {
      id: sessionId,
      state: { sessionId },
      send: async (message, opts) => {
        const data = (await this.requestJson(`/eve/v1/session/${encoded}/send`, {
          method: "POST",
          body: { message, turnPolicy: opts?.turnPolicy },
          signal: opts?.signal,
        })) as { readonly fromEventIndex?: unknown; readonly pendingTurnId?: unknown } | undefined;
        const fromEventIndex =
          typeof data?.fromEventIndex === "number" && Number.isInteger(data.fromEventIndex)
            ? data.fromEventIndex
            : undefined;
        const pendingTurnId = typeof data?.pendingTurnId === "string" ? data.pendingTurnId : undefined;
        return this.makeLazyStreamHandle(sessionId, opts?.signal, { fromEventIndex, pendingTurnId });
      },
      cancel: async (opts) => {
        const res = (await this.requestJson(`/eve/v1/session/${encoded}/cancel`, {
          method: "POST",
          body: {
            tasks: opts?.tasks ?? true,
            ...(opts?.turnId !== undefined ? { turnId: opts.turnId } : {}),
          },
          signal: opts?.signal,
        })) as Record<string, unknown> | undefined;
        const status = typeof res?.status === "string" ? res.status : "cancelled";
        return {
          status,
          ...(typeof res?.turnId === "string" ? { turnId: res.turnId } : {}),
        };
      },
      reset: (opts) =>
        this.requestJson(`/eve/v1/session/${encoded}/reset`, {
          method: "POST",
          body: opts?.reason !== undefined ? { reason: opts.reason } : {},
          signal: opts?.signal,
        }) as Promise<{ readonly status: string }>,
      compact: (opts) =>
        this.requestJson(`/eve/v1/session/${encoded}/compact`, {
          method: "POST",
          body: opts?.reason !== undefined ? { reason: opts.reason } : {},
          signal: opts?.signal,
        }) as Promise<CompactSessionResult>,
      snapshot: async (opts) => {
        const headers = await this.buildHeaders();
        delete headers["content-type"];
        const res = await this.getFetch()(
          `${this.host}/eve/v1/session/${encoded}/stream?includeTailIndex=1`,
          { method: "GET", headers, signal: opts?.signal },
        );
        const text = await res.text();
        if (!res.ok) {
          let parsed: unknown = text || undefined;
          try {
            parsed = text ? (JSON.parse(text) as unknown) : undefined;
          } catch {
            // keep text
          }
          throw new ClientError(`HTTP ${res.status} on snapshot`, res.status, parsed);
        }
        const events: MessageStreamEvent[] = [];
        for (const line of text.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const ev = parseNdjsonOrSseLine(trimmed);
          if (ev) events.push(ev);
        }
        const tailHeader = res.headers.get("x-eve-stream-tail-index");
        const tailIndex = tailHeader !== null ? Number(tailHeader) : undefined;
        return {
          events,
          status: "ok",
          ...(tailIndex !== undefined && Number.isFinite(tailIndex) ? { tailIndex } : {}),
        };
      },
      status: async (opts) => {
        try {
          const data = (await this.requestJson(`/eve/v1/session/${encoded}/snapshot`, {
            method: "GET",
            signal: opts?.signal,
          })) as { readonly id?: unknown; readonly status?: unknown; readonly events?: unknown } | undefined;
          return {
            id: typeof data?.id === "string" ? data.id : sessionId,
            status: typeof data?.status === "string" ? data.status : "unknown",
            events: Array.isArray(data?.events) ? (data.events as MessageStreamEvent[]) : [],
          };
        } catch (error) {
          if (error instanceof ClientError && error.status === 404) return null;
          throw error;
        }
      },
    };
  }

  private async createSession(
    input: { readonly message: string; readonly signal?: AbortSignal },
    opts?: { readonly signal?: AbortSignal },
  ) {
    const signal = opts?.signal ?? input.signal;
    const data = (await this.requestJson("/eve/v1/session", {
      method: "POST",
      body: { message: input.message },
      signal,
    })) as
      | {
          readonly sessionId?: string;
          readonly fromEventIndex?: unknown;
          readonly pendingTurnId?: unknown;
        }
      | undefined;
    const sessionId = typeof data?.sessionId === "string" ? data.sessionId : "";
    if (!sessionId) {
      throw new ClientError("Server returned no sessionId on session create", 500, data);
    }
    const fromEventIndex =
      typeof data?.fromEventIndex === "number" && Number.isInteger(data.fromEventIndex)
        ? data.fromEventIndex
        : undefined;
    const pendingTurnId = typeof data?.pendingTurnId === "string" ? data.pendingTurnId : undefined;
    const session = this.attachSession(sessionId);
    return {
      session,
      response: this.makeLazyStreamHandle(sessionId, undefined, { fromEventIndex, pendingTurnId }),
    };
  }
}
