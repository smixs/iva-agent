import type { LanguageModel, ModelMessage } from "ai";
import type { TurnStepPolicy } from "./step-ceiling.ts";
import type { McpToolExecutor, ToolExecutor } from "./tool-broker.ts";
import type { TurnOutcome } from "./turn-outcome.ts";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue | undefined };

export interface AuthPrincipal {
  readonly authenticator: string;
  readonly principalId: string;
  readonly principalType?: string;
  readonly issuer?: string;
  readonly attributes: Readonly<Record<string, string | readonly string[]>>;
}

export interface SessionAuthContext {
  readonly initiator: AuthPrincipal | null;
  readonly current: AuthPrincipal | null;
}

export type AuthFn<TRequest = Request> = (
  request: TRequest,
) => AuthPrincipal | null | Promise<AuthPrincipal | null>;

export interface InputOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface InputRequest {
  readonly requestId: string;
  readonly prompt: string;
  readonly kind?: string;
  readonly display?: string;
  readonly allowFreeform?: boolean;
  readonly action?: Readonly<Record<string, unknown>>;
  readonly title?: string;
  readonly options?: readonly InputOption[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface InputResponse {
  readonly requestId: string;
  readonly optionId?: string;
  readonly text?: string;
}

export type ValidatedInputResponse = InputResponse;

export interface SessionParentInfo {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly subagentName?: string;
}

export interface TurnRef {
  readonly id: string;
  readonly sequence?: number;
}

export interface SessionContext {
  readonly session: {
    readonly id: string;
    readonly turn: TurnRef;
    readonly auth: SessionAuthContext;
    readonly parent?: SessionParentInfo;
    readonly metadata?: Readonly<Record<string, unknown>>;
  };
  readonly channel?: {
    readonly kind?: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  };
}

export interface ToolContext extends SessionContext {
  readonly abortSignal: AbortSignal;
  readonly callId?: string;
  readonly toolName?: string;
  readonly getSandbox?: () => Promise<unknown>;
  readonly getSkill?: (name: string) => Promise<unknown>;
  readonly getToken?: (name?: string) => Promise<string | null>;
  readonly requireAuth?: () => Promise<unknown>;
  readonly emitPartial?: (partial: unknown) => void;
}

export type InferSchemaOutput<TSchema> = TSchema extends {
  readonly "~standard": { readonly types?: { readonly output: infer TOutput } };
}
  ? TOutput
  : TSchema extends { readonly _output: infer TOutput }
    ? TOutput
    : unknown;

export interface ToolDefinition<TInput = unknown, TOutput = unknown> {
  readonly __eveKind: "tool";
  readonly description: string;
  readonly inputSchema: unknown;
  readonly outputSchema?: unknown;
  execute: (input: TInput, ctx: ToolContext) => TOutput | Promise<TOutput>;
}

export interface DisabledToolSentinel {
  readonly __eveKind: "disabled-tool";
}

export type TurnPolicy = "cancel" | "queue" | "steer" | "reject";

export interface ChannelContinuationOps {
  readonly continuation?: {
    rekey(token: string): void;
  };
}

export interface SessionSendOptions {
  readonly auth?: SessionAuthContext | AuthPrincipal | null;
  readonly context?: readonly string[];
  readonly state?: unknown;
  readonly title?: string;
  readonly attachments?: readonly unknown[];
  readonly turnPolicy?: TurnPolicy;
  readonly outputSchema?: unknown;
}

export interface SessionRespondOptions {
  readonly auth?: SessionAuthContext | AuthPrincipal | null;
  readonly context?: readonly string[];
  readonly state?: unknown;
  readonly outputSchema?: unknown;
}

export type SendTurnResult =
  | {
      readonly status: "accepted";
      readonly sessionId: string;
      readonly turnId?: string;
      readonly accepted?: boolean;
    }
  | {
      readonly status?:
        | "rejected"
        | "ignored"
        | "no_active_session"
        | "session_not_active"
        | "queued"
        | "busy"
        | "cancelled";
      readonly sessionId?: string;
      readonly turnId?: string;
      readonly accepted?: boolean;
    };

export interface CancelTurnResult {
  readonly status: string;
  readonly sessionId?: string;
  readonly turnId?: string;
}

export interface ResetSessionResult {
  readonly status: string;
  readonly previousSessionId?: string;
}

export interface CompactSessionResult {
  readonly status:
    | "compacted"
    | "nothing_to_compact"
    | "no_active_session"
    | "failed"
    | "accepted";
  readonly sessionId?: string;
  readonly beforeTokens?: number;
  readonly afterTokens?: number;
  readonly compactedMessageCount?: number;
  readonly retainedMessageCount?: number;
  readonly error?: string;
}

export interface ClearSessionResult {
  readonly status: string;
}

export interface Session {
  readonly id: string;
  send?(
    message: string | ModelMessage | Record<string, unknown>,
    options?: SessionSendOptions,
  ): Promise<SendTurnResult>;
  respond(
    responses: readonly InputResponse[],
    options?: SessionRespondOptions,
  ): Promise<SendTurnResult>;
  cancel(options?: {
    readonly turnId?: string;
    readonly tasks?: boolean;
    readonly reason?: string;
  }): Promise<CancelTurnResult>;
  clear?(options?: { readonly reason?: string }): Promise<ClearSessionResult>;
  reset(options?: { readonly reason?: string }): Promise<ResetSessionResult>;
  compact?(options?: { readonly reason?: string }): Promise<CompactSessionResult>;
  getEventStream?(opts?: { readonly startIndex?: number }): Promise<ReadableStream<MessageStreamEvent>> | AsyncIterable<MessageStreamEvent>;
  getStreamTailIndex?(): Promise<number>;
  snapshot?(): Promise<{
    readonly events: readonly MessageStreamEvent[];
    readonly status?: string;
  }>;
}

export interface SessionHandle extends ChannelContinuationOps {
  readonly id: string;
  readonly auth?: SessionAuthContext;
}

export interface ChannelRespondResult extends Session {
  /** Newer cores may say `ignored`/`no_active_session`; absence preserves the legacy fire-and-forget meaning. */
  readonly status?: "accepted" | "ignored" | "no_active_session";
  readonly sessionId?: string;
}

export interface ChannelSource<TState = unknown> {
  send(
    message: string | ModelMessage | Record<string, unknown>,
    options?: SessionSendOptions & { readonly state?: TState },
  ): Promise<Session>;
  respond(
    responses: readonly InputResponse[],
    options: SessionRespondOptions & { readonly state?: TState },
  ): Promise<ChannelRespondResult>;
  compact(options?: { readonly reason?: string }): Promise<CompactSessionResult>;
  clear(options?: { readonly reason?: string }): Promise<ClearSessionResult>;
  reset(options?: { readonly reason?: string }): Promise<ResetSessionResult>;
  cancel(options?: {
    readonly turnId?: string;
    readonly tasks?: boolean;
  }): Promise<CancelTurnResult>;
}

export type ChannelFrom<TState = unknown> = (token: string) => ChannelSource<TState>;
export type ChannelResolveSession = (token: string) => Promise<Session | undefined>;
export type AttachSessionFn = (sessionId: string) => Session;

export interface RouteHandlerArgs<TState = unknown> {
  readonly from: ChannelFrom<TState>;
  readonly to?: unknown;
  readonly requestIp?: string;
  readonly resolveSession: ChannelResolveSession;
  readonly attachSession: AttachSessionFn;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly params?: Readonly<Record<string, string>>;
}

export interface HttpRouteDefinition<TState = unknown> {
  readonly transport?: "http";
  readonly method: string;
  readonly path: string;
  readonly handler: (
    request: Request,
    args: RouteHandlerArgs<TState>,
  ) => Promise<Response>;
}

export interface WebSocketRouteDefinition {
  readonly transport: "websocket";
  readonly path: string;
  readonly hooks?: Record<string, unknown>;
}

export type RouteDefinition<TState = unknown> =
  | HttpRouteDefinition<TState>
  | WebSocketRouteDefinition;

export interface InputResolution {
  readonly requestId: string;
  readonly outcome: "answered" | "approved" | "denied" | "ignored" | "invalid";
  readonly kind?: string;
  readonly status?: string;
  readonly optionId?: string;
  readonly text?: string;
  readonly value?: unknown;
  readonly response?: InputResponse;
  readonly [key: string]: unknown;
}

export interface ActionRequestedItem {
  readonly kind?: string;
  readonly callId: string;
  readonly name?: string;
  readonly toolName?: string;
  readonly input?: Record<string, unknown>;
}

export interface ActionResultItem {
  readonly callId: string;
  readonly name?: string;
  readonly toolName?: string;
  readonly status?: string;
  readonly isError?: boolean;
  readonly output?: unknown;
  readonly error?: string | { readonly code?: string; readonly message?: string };
}

export interface StepUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
  readonly reasoningTokens?: number;
  /** @deprecated Legacy SDK alias; step.completed reports cacheReadTokens. */
  readonly cachedInputTokens?: number;
  readonly noCacheInputTokens?: number;
}

export interface ChannelEventMap {
  readonly "turn.started": {
    readonly turnId: string;
    readonly sequence?: number;
    readonly sessionId?: string;
    readonly pendingTurnIds?: readonly string[];
  };
  readonly "turn.completed": {
    readonly turnId: string;
    readonly sequence?: number;
    readonly sessionId?: string;
    readonly pendingTurnIds?: readonly string[];
    readonly finishReason?: string;
    readonly steps?: number;
    readonly output?: string;
    readonly outcome?: TurnOutcome;
  };
  readonly "turn.cancelled": {
    readonly turnId: string;
    readonly sequence?: number;
    readonly sessionId?: string;
    readonly pendingTurnIds?: readonly string[];
    readonly reason?: string;
    readonly outcome?: TurnOutcome;
  };
  readonly "turn.failed": {
    readonly turnId: string;
    readonly sequence?: number;
    readonly sessionId?: string;
    readonly pendingTurnIds?: readonly string[];
    readonly code?: string;
    readonly message: string;
    readonly error?: string | { readonly code?: string; readonly message?: string; readonly retryable?: boolean };
    readonly details?: Readonly<Record<string, unknown>>;
    readonly recoverable?: boolean;
    readonly outcome?: TurnOutcome;
  };
  readonly "session.started": {
    readonly sessionId: string;
    readonly turnId?: string;
  };
  readonly "session.waiting": {
    readonly sessionId?: string;
    readonly turnId?: string;
  };
  readonly "session.completed": {
    readonly sessionId?: string;
    readonly turnId?: string;
  };
  readonly "session.failed": {
    readonly sessionId: string;
    readonly turnId?: string;
    readonly code?: string;
    readonly message: string;
    readonly error?: string | { readonly code?: string; readonly message?: string; readonly retryable?: boolean };
    readonly details?: Readonly<Record<string, unknown>>;
  };
  readonly "session.compacted": {
    readonly sessionId?: string;
    readonly turnId?: string;
    readonly summary?: string;
  };
  readonly "session.cleared": {
    readonly sessionId?: string;
  };
  readonly "session.reset": {
    readonly sessionId?: string;
  };
  readonly "step.started": {
    readonly turnId: string;
    readonly stepIndex: number;
    readonly providerModelId?: string;
    readonly modelId?: string;
  };
  readonly "step.completed": {
    readonly turnId: string;
    readonly stepIndex: number;
    readonly finishReason?: string;
    readonly usage?: StepUsage;
    readonly providerModelId?: string;
    readonly modelId?: string;
  };
  readonly "message.received": {
    readonly turnId?: string;
    readonly message?: unknown;
  };
  readonly "message.appended": {
    readonly turnId: string;
    readonly stepIndex: number;
    readonly messageDelta: string;
    readonly message?: string;
    readonly delta?: string;
  };
  readonly "message.completed": {
    readonly turnId: string;
    readonly stepIndex: number;
    readonly finishReason?: string;
    readonly message?: string;
    readonly text?: string;
  };
  readonly "message.sent": {
    readonly turnId?: string;
    readonly message?: string;
  };
  readonly "reasoning": {
    readonly turnId?: string;
    readonly stepIndex?: number;
    readonly text?: string;
    readonly delta?: string;
  };
  readonly "reasoning.appended": {
    readonly turnId: string;
    readonly stepIndex: number;
    readonly delta: string;
    readonly text?: string;
  };
  readonly "actions.requested": {
    readonly turnId: string;
    readonly stepIndex: number;
    readonly actions: readonly ActionRequestedItem[];
  };
  readonly "action.partial": {
    readonly turnId: string;
    readonly sessionId?: string;
    readonly stepIndex?: number;
    readonly callId?: string;
    readonly label?: string;
    readonly phase?: string;
    readonly partial?: unknown;
  };
  readonly "action.result": {
    readonly turnId: string;
    readonly sequence?: number;
    readonly stepIndex?: number;
    readonly callId?: string;
    readonly toolName?: string;
    readonly status?: string;
    readonly isError?: boolean;
    readonly result: ActionResultItem;
    readonly output?: unknown;
    readonly error?: string | { readonly code?: string; readonly message?: string };
  };
  readonly "input.requested": {
    readonly turnId: string;
    readonly sequence?: number;
    readonly stepIndex?: number;
    readonly requests: readonly InputRequest[];
  };
  readonly "input.resolved": {
    readonly turnId: string;
    readonly sequence?: number;
    readonly stepIndex?: number;
    readonly resolutions: readonly InputResolution[];
  };
  readonly "compaction.requested": {
    readonly sessionId?: string;
    readonly turnId?: string;
    readonly mode?: string;
  };
  readonly "compaction.completed": {
    readonly sessionId?: string;
    readonly turnId?: string;
    readonly mode?: string;
    readonly compactedMessageCount?: number;
    readonly retainedMessageCount?: number;
    readonly usedFallback?: boolean;
    readonly compactionEpoch?: number;
    readonly summary?: string;
  };
  readonly "error": {
    readonly turnId?: string;
    readonly message?: string;
    readonly error?: unknown;
  };
  readonly "authorization.required": {
    readonly turnId?: string;
    readonly requestId?: string;
    readonly url?: string;
    readonly connectionName?: string;
    readonly [key: string]: unknown;
  };
  readonly "authorization.completed": {
    readonly turnId?: string;
    readonly requestId?: string;
    readonly status?: string;
    readonly connectionName?: string;
    readonly [key: string]: unknown;
  };
  readonly "subagent.event": {
    readonly subagentName: string;
    readonly callId: string;
    readonly event: MessageStreamEvent;
    readonly turnId?: string;
  };
}

export type ChannelEventHandlers<TContext = unknown> = {
  readonly [K in keyof ChannelEventMap]?: (
    data: ChannelEventMap[K],
    channel: TContext,
    ctx: HookContext,
  ) => unknown;
};

export interface ChannelDefinition<
  TState = unknown,
  TContext = unknown,
  TReceiveTarget = unknown,
  TMetadata = Record<string, unknown>,
> {
  readonly kindHint?: string;
  readonly turnPolicy?: TurnPolicy;
  readonly state?: TState;
  readonly metadata?: (state: TState) => TMetadata;
  readonly fetchFile?: (url: string) => Promise<{ data: Uint8Array; mediaType: string }>;
  readonly context?: (state: TState, session: SessionHandle) => TContext;
  readonly routes?: readonly RouteDefinition<TState>[];
  readonly receive?: (
    input: {
      readonly message: string;
      readonly target: TReceiveTarget;
      readonly auth?: SessionAuthContext | null;
    },
    ops: { readonly from: ChannelFrom<TState> },
  ) => Promise<unknown>;
  readonly events?: ChannelEventHandlers<TContext>;
}

export interface Channel<
  TState = unknown,
  TContext = unknown,
  TReceiveTarget = unknown,
  TMetadata = Record<string, unknown>,
> extends ChannelDefinition<TState, TContext, TReceiveTarget, TMetadata> {
  readonly __eveKind: "channel";
  readonly routes: readonly RouteDefinition<TState>[];
  readonly adapter: {
    readonly state?: TState;
    readonly createAdapterContext: (base: { state: TState; session?: SessionHandle; ctx?: unknown }) => TContext;
    deliver: (payload: unknown, channelCtx?: unknown, explicitCtx?: unknown) => Promise<unknown>;
    readonly [eventName: string]: unknown;
  };
}

export interface SandboxHandleLike {
  readonly exec: (cmd: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  readonly runCommand: (cmd: string) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  readonly readTextFile: (input: string | { readonly path: string }) => Promise<string | null>;
  readonly writeTextFile: (
    input: string | { readonly path: string; readonly content: string },
    content?: string,
  ) => Promise<void>;
}

export interface HookContext {
  readonly session: {
    readonly id: string;
    readonly turn?: TurnRef;
    readonly auth?: SessionAuthContext;
    readonly parent?: SessionParentInfo;
  };
  readonly channel: {
    readonly kind?: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
  };
  readonly getSandbox: () => Promise<SandboxHandleLike>;
}

export type MessageStreamEvent = {
  readonly [K in keyof ChannelEventMap]: {
    readonly type: K;
    readonly timestamp?: string;
    readonly meta?: Readonly<Record<string, unknown>>;
    readonly data: ChannelEventMap[K];
  };
}[keyof ChannelEventMap];

export type UnstampedMessageStreamEvent = MessageStreamEvent;

export interface DynamicResolver<TResult = unknown> {
  readonly __eveKind: "dynamic";
  readonly events: Readonly<
    Record<string, (event: Partial<MessageStreamEvent> | null | undefined, ctx: HookContext) => TResult | Promise<TResult>>
  >;
}

export interface AgentConfig {
  readonly model: LanguageModel | DynamicResolver<unknown>;
  readonly reasoning?: string | boolean;
  readonly compaction?: {
    readonly thresholdPercent?: number;
    readonly thresholdTokens?: number;
    readonly model?: LanguageModel;
  };
  readonly limits?: {
    readonly sessionTimeoutMs?: number;
    /** Legacy static hard step ceiling; prefer turnStepPolicy for Iva's soft ceiling. */
    readonly maxStepsPerTurn?: number;
    readonly turnStepPolicy?:
      | TurnStepPolicy
      | ((ctx: HookContext) => TurnStepPolicy | Promise<TurnStepPolicy>);
    readonly maxInputTokensPerSession?: number | false;
    readonly maxOutputTokensPerSession?: number | false;
  };
  /** Optional policy/executor wrapping every connected MCP tool dispatch in ToolBroker. */
  readonly mcpToolExecutor?: McpToolExecutor;
  /** Optional policy/executor wrapping regular tool dispatch in ToolBroker (e.g. bash mail writes, untrusted reads). */
  readonly toolExecutor?: ToolExecutor;
}

export interface SkillDefinition {
  readonly __eveKind?: "skill";
  readonly name?: string;
  readonly description?: string;
  readonly content?: string;
  /** Соседние файлы пакета; у живых скиллов (agent/lib/custom-skills.ts) — байты. */
  readonly files?: Readonly<Record<string, string | Uint8Array>>;
  readonly [key: string]: unknown;
}

export interface ScheduleDefinition {
  readonly __eveKind: "schedule";
  readonly cron: string;
  readonly run: (ctx: { waitUntil: (p: Promise<unknown>) => void }) => void | Promise<void>;
}

/** A header of an MCP connection: a string, or a function read at each request. */
export type McpHeaderValue = string | (() => string | Promise<string>);

export interface McpConnectionDefinition {
  readonly __eveKind: "mcp-connection";
  readonly url?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly description?: string;
  readonly auth?: {
    readonly getToken?: () => Promise<{ readonly token: string } | null>;
    readonly headers?: Readonly<Record<string, string>>;
  };
  /** Sent with every request; plugin connections built by scripts/lib/plugin-build.ts carry their keys here. */
  readonly headers?: Readonly<Record<string, McpHeaderValue>>;
  /**
   * Opt-in direct tool exposure (ADR-0035, pi-mcp-adapter pattern):
   * - omitted / false: all tools stay lazy behind `connection_search` + `connection_call` + `codemode`.
   * - true: expose all tools of this server directly (still bounded by compact schema budgets).
   * - string[]: expose only the listed remote tool names directly; the rest stay on-demand.
   */
  readonly directTools?: boolean | readonly string[];
  /**
   * Optional opt-in gate: when returning a non-empty hint, the client skips network calls and logs
   * a single warning without 10-minute repeats until the connection becomes configured.
   */
  readonly unconfiguredReason?: () =>
    | string
    | null
    | undefined
    | Promise<string | null | undefined>;
}
