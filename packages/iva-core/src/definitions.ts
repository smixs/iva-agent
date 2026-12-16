import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { contextStorage, SessionKey } from "./context.ts";
import type {
  AgentConfig,
  AuthFn,
  Channel,
  ChannelDefinition,
  ChannelEventMap,
  DisabledToolSentinel,
  DynamicResolver,
  HookContext,
  HttpRouteDefinition,
  InferSchemaOutput,
  McpConnectionDefinition,
  McpHeaderValue,
  MessageStreamEvent,
  RouteHandlerArgs,
  ScheduleDefinition,
  SkillDefinition,
  ToolContext,
  ToolDefinition,
} from "./types.ts";

export function defineAgent<T extends AgentConfig>(config: T): T & { readonly __eveKind: "agent" } {
  return { __eveKind: "agent", ...config };
}

export function defineDynamic<TResult = unknown>(config: {
  readonly events: Readonly<
    Record<
      string,
      (event: Partial<MessageStreamEvent> | null | undefined, ctx: HookContext) => TResult | Promise<TResult>
    >
  >;
}): DynamicResolver<TResult> {
  return {
    __eveKind: "dynamic",
    events: config.events,
  };
}

export function defineTool<TSchema = unknown, TOutput = unknown>(config: {
  readonly description?: string;
  readonly inputSchema: TSchema;
  readonly outputSchema?: unknown;
  readonly execute: (
    input: InferSchemaOutput<TSchema>,
    ctx: ToolContext,
  ) => TOutput | Promise<TOutput>;
}): ToolDefinition<InferSchemaOutput<TSchema>, TOutput> {
  return {
    __eveKind: "tool",
    description: config.description ?? "",
    inputSchema: config.inputSchema,
    outputSchema: config.outputSchema,
    execute: config.execute,
  };
}

export function isDisabledToolSentinel(value: unknown): value is DisabledToolSentinel {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __eveKind?: unknown }).__eveKind === "disabled-tool"
  );
}

export function defineInstructions<T = string | DynamicResolver<unknown>>(
  value: T,
): T {
  return value;
}

export type HookEventHandlers = {
  readonly [K in keyof ChannelEventMap]?: (
    event: {
      readonly type: K;
      readonly timestamp?: string;
      readonly data: ChannelEventMap[K];
      readonly meta?: Readonly<Record<string, unknown>>;
    },
    ctx: HookContext,
  ) => void | Promise<void>;
} & {
  readonly "*"?: (event: MessageStreamEvent, ctx: HookContext) => void | Promise<void>;
};

export function defineHook<TEvents extends HookEventHandlers = HookEventHandlers>(config: {
  readonly events: TEvents;
}) {
  return { __eveKind: "hook" as const, ...config };
}

export function defineSchedule(config: {
  readonly cron: string;
  readonly run: (ctx: { waitUntil: (p: Promise<unknown>) => void }) => void | Promise<void>;
}): ScheduleDefinition {
  return { __eveKind: "schedule", ...config };
}

export function defineSkill<T extends Record<string, unknown> = SkillDefinition>(skill: T): T {
  return { ...skill, __eveKind: "skill" };
}

export function defineMcpClientConnection(config: {
  readonly url?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly description?: string;
  readonly auth?: {
    readonly getToken?: () => Promise<{ readonly token: string } | null>;
    readonly headers?: Readonly<Record<string, string>>;
  };
  readonly headers?: Readonly<Record<string, McpHeaderValue>>;
  readonly directTools?: boolean | readonly string[];
  readonly unconfiguredReason?: () =>
    | string
    | null
    | undefined
    | Promise<string | null | undefined>;
}): McpConnectionDefinition {
  return { __eveKind: "mcp-connection", ...config };
}

export function defineSandbox<T extends Record<string, unknown>>(
  config: T,
): T & { readonly __eveKind: "sandbox" } {
  return { __eveKind: "sandbox", ...config };
}

export function justbash(options: Record<string, unknown> = {}) {
  return {
    __eveKind: "sandbox-backend" as const,
    kind: "just-bash" as const,
    options,
    prewarm(opts?: Record<string, unknown>) {
      const appRoot =
        (opts?.runtimeContext as { readonly appRoot?: string } | undefined)?.appRoot ??
        process.cwd();
      const templateKey = typeof opts?.templateKey === "string" ? opts.templateKey : "default";
      const tplDir = join(appRoot, ".eve", "sandbox-cache", "just-bash", "templates", templateKey);
      mkdirSync(tplDir, { recursive: true });
      writeFileSync(join(tplDir, "manifest.json"), JSON.stringify({ templateKey, seededAt: new Date().toISOString() }), "utf8");
      return Promise.resolve();
    },
    async create(opts?: Record<string, unknown>) {
      const { Bash } = await import("just-bash");
      const appRoot =
        (opts?.runtimeContext as { readonly appRoot?: string } | undefined)?.appRoot;
      const sessionKey =
        typeof opts?.sessionKey === "string" && opts.sessionKey.length > 0
          ? opts.sessionKey
          : `jb_${Date.now()}`;
      const existingMeta = opts?.existingMetadata as { readonly sessionDir?: string } | undefined;
      const sessionDir =
        existingMeta?.sessionDir ??
        (appRoot
          ? join(appRoot, ".eve", "sandbox-cache", "just-bash", "sessions", sessionKey)
          : undefined);
      if (sessionDir) mkdirSync(sessionDir, { recursive: true });

      const files = new Map<string, string>();
      const bash = new Bash();
      const exec = async (cmd: string) => {
        const r = await bash.exec(cmd);
        return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
      };
      const diskPathFor = (p: string): string | undefined => {
        if (!sessionDir) return undefined;
        const rel = p.replace(/^\/+/u, "");
        return resolve(sessionDir, rel);
      };
      const readTextFile = (input: string | { readonly path: string }): Promise<string | null> => {
        const p = typeof input === "string" ? input : input.path;
        const mem = files.get(p);
        if (mem !== undefined) return Promise.resolve(mem);
        const dp = diskPathFor(p);
        if (dp && existsSync(dp)) {
          return Promise.resolve(readFileSync(dp, "utf8"));
        }
        return Promise.resolve(null);
      };
      const writeTextFile = (
        input: string | { readonly path: string; readonly content: string },
        content?: string,
      ) => {
        const p = typeof input === "string" ? input : input.path;
        const c = typeof input === "string" ? (content ?? "") : input.content;
        files.set(p, c);
        const dp = diskPathFor(p);
        if (dp) {
          mkdirSync(dirname(dp), { recursive: true });
          writeFileSync(dp, c, "utf8");
        }
        return Promise.resolve();
      };
      return {
        id: sessionKey,
        session: {
          runCommand: exec,
          exec,
          readTextFile,
          writeTextFile,
        },
        exec,
        readTextFile,
        writeTextFile,
        captureState() {
          return Promise.resolve({
            sessionKey,
            metadata: { sessionDir: sessionDir ?? null },
            files: Object.fromEntries(files),
          });
        },
        writeFiles(entries: readonly { path: string; content: string | Uint8Array }[]) {
          for (const e of entries) {
            const text =
              typeof e.content === "string" ? e.content : Buffer.from(e.content).toString("utf8");
            files.set(e.path, text);
            const dp = diskPathFor(e.path);
            if (dp) {
              mkdirSync(dirname(dp), { recursive: true });
              writeFileSync(dp, text, "utf8");
            }
          }
          return Promise.resolve();
        },
        readFile(path: string) {
          return readTextFile(path);
        },
        stop() {
          return Promise.resolve();
        },
        shutdown() {
          return Promise.resolve();
        },
      };
    },
  };
}

export function defineInstrumentation<
  T extends { readonly setup?: () => void | Promise<void> },
>(config: T): T & { readonly __eveKind: "instrumentation" } {
  return { __eveKind: "instrumentation", ...config };
}

export function defineExtension<
  T extends Record<string, unknown> = Record<string, unknown>,
>(config?: T): T & { readonly __eveKind: "extension" } {
  return { __eveKind: "extension", ...(config ?? ({} as T)) };
}

export function defineChannel<
  TState = unknown,
  TContext = unknown,
  TReceiveTarget = unknown,
  TMetadata = Record<string, unknown>,
>(
  config: ChannelDefinition<TState, TContext, TReceiveTarget, TMetadata>,
): Channel<TState, TContext, TReceiveTarget, TMetadata> {
  const buildEventCtx = (channelCtx: unknown, explicitCtx: unknown): HookContext => {
    if (explicitCtx && typeof explicitCtx === "object" && "session" in explicitCtx) {
      return explicitCtx as HookContext;
    }
    const store = contextStorage.getStore();
    const sess = store?.get(SessionKey) as
      | {
          readonly sessionId?: string;
          readonly id?: string;
          readonly auth?: HookContext["session"]["auth"];
          readonly turn?: HookContext["session"]["turn"];
          readonly parent?: HookContext["session"]["parent"];
        }
      | undefined;
    const chSess =
      channelCtx && typeof channelCtx === "object" && "session" in channelCtx
        ? (channelCtx as { readonly session?: { readonly id?: string; readonly auth?: HookContext["session"]["auth"] } }).session
        : undefined;
    return {
      session: {
        id: sess?.sessionId ?? sess?.id ?? chSess?.id ?? "",
        auth: sess?.auth ?? chSess?.auth ?? { current: null, initiator: null },
        turn: sess?.turn ?? { id: "", sequence: 0 },
        ...(sess?.parent ? { parent: sess.parent } : {}),
      },
      channel: {
        kind: config.kindHint ? `channel:${config.kindHint}` : undefined,
      },
      getSandbox: () => Promise.reject(new Error("Sandbox not initialized")),
    };
  };

  const wrappedEvents: Record<string, (...args: unknown[]) => unknown> = {};
  for (const [eventName, handler] of Object.entries(config.events ?? {})) {
    if (!handler) continue;
    wrappedEvents[eventName] = (data: unknown, channelCtx: unknown, explicitCtx?: unknown) =>
      (handler as (d: unknown, ch: unknown, c: HookContext) => unknown)(
        data,
        channelCtx,
        buildEventCtx(channelCtx, explicitCtx),
      );
  }

  return {
    __eveKind: "channel",
    ...config,
    routes: config.routes ?? [],
    adapter: {
      ...wrappedEvents,
      state: config.state,
      createAdapterContext: (base) => {
        const built = config.context
          ? config.context(base.state, base.session ?? { id: "" })
          : ({} as TContext);
        if (built && typeof built === "object") {
          const obj = built as Record<string, unknown>;
          if (!("session" in obj) && base.session) {
            obj.session = base.session;
          }
          if (!("continuation" in obj) && base.session?.continuation) {
            obj.continuation = base.session.continuation;
          }
        }
        return built;
      },
      deliver: async (payload: unknown, channelCtx?: unknown, explicitCtx?: unknown) => {
        if (payload && typeof payload === "object" && "type" in payload) {
          const ev = payload as { readonly type: string; readonly data?: unknown };
          const fn = wrappedEvents[ev.type];
          if (fn) return await fn(ev.data, channelCtx, explicitCtx);
        }
        return payload;
      },
    },
  };
}

export function eveChannel(
  config: {
    readonly auth?: readonly AuthFn<Request>[] | AuthFn<Request>;
  } = {},
) {
  return {
    __eveKind: "eve-channel" as const,
    auth: Array.isArray(config.auth)
      ? config.auth
      : config.auth
        ? [config.auth]
        : [],
  };
}

function makeRoute<TState = unknown>(
  method: string,
  path: string,
  handler: (
    request: Request,
    args: RouteHandlerArgs<TState>,
  ) => Response | Promise<Response>,
): HttpRouteDefinition<TState> {
  return {
    transport: "http",
    method,
    path,
    handler: (request, args) => Promise.resolve(handler(request, args)),
  };
}

export const GET = <TState = unknown>(
  path: string,
  handler: (
    request: Request,
    args: RouteHandlerArgs<TState>,
  ) => Response | Promise<Response>,
) => makeRoute("GET", path, handler);

export const POST = <TState = unknown>(
  path: string,
  handler: (
    request: Request,
    args: RouteHandlerArgs<TState>,
  ) => Response | Promise<Response>,
) => makeRoute("POST", path, handler);

export const PUT = <TState = unknown>(
  path: string,
  handler: (
    request: Request,
    args: RouteHandlerArgs<TState>,
  ) => Response | Promise<Response>,
) => makeRoute("PUT", path, handler);

export const PATCH = <TState = unknown>(
  path: string,
  handler: (
    request: Request,
    args: RouteHandlerArgs<TState>,
  ) => Response | Promise<Response>,
) => makeRoute("PATCH", path, handler);

export const DELETE = <TState = unknown>(
  path: string,
  handler: (
    request: Request,
    args: RouteHandlerArgs<TState>,
  ) => Response | Promise<Response>,
) => makeRoute("DELETE", path, handler);

export const HEAD = <TState = unknown>(
  path: string,
  handler: (
    request: Request,
    args: RouteHandlerArgs<TState>,
  ) => Response | Promise<Response>,
) => makeRoute("HEAD", path, handler);

export const OPTIONS = <TState = unknown>(
  path: string,
  handler: (
    request: Request,
    args: RouteHandlerArgs<TState>,
  ) => Response | Promise<Response>,
) => makeRoute("OPTIONS", path, handler);

export const WS = (path: string, hooks: Record<string, unknown> = {}) => ({
  transport: "websocket" as const,
  path,
  hooks,
});

export function disableRoute() {
  return { __eveKind: "disabled-route" as const };
}

export function isDisabledRouteSentinel(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __eveKind?: unknown }).__eveKind === "disabled-route"
  );
}

export function isChannel(
  channel: { readonly kind?: string } | null | undefined,
  target: { readonly kindHint?: string },
): boolean {
  if (!channel?.kind || !target.kindHint) return false;
  return channel.kind === `channel:${target.kindHint}`;
}
