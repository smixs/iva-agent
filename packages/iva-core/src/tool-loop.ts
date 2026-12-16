import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { jsonSchema, streamText, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import {
  buildCheckpointMessages,
  compactMessages,
  estimateTokens,
  getInputTokenCount,
  measureContextTokensAfterCompaction,
  shouldCompact,
  type CompactionConfig,
  type CompactionResult,
} from "./compaction.ts";
import {
  defaultTurnStepPolicy,
  legacyTurnStepPolicy,
  runawayStepOf,
  sanitizeTurnStepPolicy,
  type TurnStepPolicy,
} from "./step-ceiling.ts";
import type { ToolBroker, TurnBrokerGrant } from "./tool-broker.ts";
import { stepUsageFromSdk } from "./usage.ts";
import { failedTurnOutcome } from "./turn-outcome.ts";
import type { InputOption, MessageStreamEvent } from "./types.ts";

export interface ActiveBrokerEnv {
  readonly brokerUrl: string;
  readonly brokerToken: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly compactionEpoch: number;
  readonly onProgress?: (label: string, phase: "started" | "completed" | "failed") => void;
}

export const activeBrokerStorage = new AsyncLocalStorage<ActiveBrokerEnv>();

const activeBackgroundCompactions = new Map<string, Promise<void>>();

function providerPeakInputTokens(metadata: unknown): number | undefined {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  for (const value of Object.values(metadata)) {
    if (typeof value !== "object" || value === null) continue;
    const peak = (value as { peakInputTokens?: unknown }).peakInputTokens;
    if (typeof peak === "number" && Number.isFinite(peak) && peak > 0) {
      return Math.ceil(peak);
    }
  }
  return undefined;
}

export function getActiveBrokerEnv(): ActiveBrokerEnv | undefined {
  return activeBrokerStorage.getStore();
}

export function applyPendingBackgroundCheckpoint(
  messages: ModelMessage[],
  compaction: SessionCompactionState,
  systemTokens: number,
  onSaveState?: (messages?: ModelMessage[]) => void,
  maxCompactedCount?: number,
): ModelMessage[] {
  const limit =
    maxCompactedCount === undefined
      ? messages.length - 1
      : Math.min(messages.length - 1, Math.max(0, maxCompactedCount));
  if (
    !compaction.pendingSummary ||
    !compaction.pendingCompactedCount ||
    compaction.pendingCompactedCount <= 0 ||
    compaction.pendingCompactedCount > limit
  ) {
    return messages;
  }
  const beforeMessages = [...messages];
  const tail = messages.slice(compaction.pendingCompactedCount);
  const nextMessages: ModelMessage[] = [
    ...buildCheckpointMessages(compaction.pendingSummary),
    ...tail,
  ];
  compaction.compactionEpoch += 1;
  compaction.pendingSummary = undefined;
  compaction.pendingCompactedCount = undefined;
  compaction.pendingAtMessageCount = undefined;
  compaction.manualRequested = false;
  compaction.failedAttemptInputTokens = undefined;
  compaction.lastKnownInputTokens = measureContextTokensAfterCompaction(
    beforeMessages,
    nextMessages,
    compaction.lastKnownInputTokens ?? estimateTokens(beforeMessages) + systemTokens,
    systemTokens,
  );
  compaction.lastKnownPromptMessageCount = nextMessages.length;
  compaction.lastKnownSystemTokens = systemTokens;
  onSaveState?.(nextMessages);
  return nextMessages;
}

export function hasInFlightBackgroundCompaction(sessionId: string): boolean {
  return activeBackgroundCompactions.has(sessionId);
}

export async function waitForInFlightBackgroundCompaction(
  sessionId: string,
  signal?: AbortSignal,
): Promise<void> {
  const inflight = activeBackgroundCompactions.get(sessionId);
  if (!inflight || signal?.aborted) return;
  if (!signal) {
    await inflight.catch(() => undefined);
    return;
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([inflight, aborted]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export interface SessionCompactionState {
  compactionEpoch: number;
  lastKnownInputTokens?: number;
  lastKnownPromptMessageCount?: number;
  lastKnownSystemTokens?: number;
  failedAttemptInputTokens?: number;
  manualRequested?: boolean;
  backgroundInFlight?: boolean;
  pendingSummary?: string;
  pendingCompactedCount?: number;
  pendingAtMessageCount?: number;
}

export interface ToolLoopStepModel {
  readonly model: LanguageModel;
  readonly contextWindowTokens: number;
  readonly compactionThresholdTokens: number;
  readonly providerModelId?: string;
  readonly compactionModel?: LanguageModel;
}

export interface RunToolLoopInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly messages: ModelMessage[];
  readonly systemPrompt: string;
  readonly broker: ToolBroker;
  readonly grant: TurnBrokerGrant;
  readonly brokerUrl: string;
  readonly compaction: SessionCompactionState;
  readonly resolveStepModel: (stepIndex: number) => Promise<ToolLoopStepModel>;
  /** New soft-ceiling policy. When absent, maxSteps keeps the legacy hard-ceiling seam of tests and embedders. */
  readonly stepPolicy?: TurnStepPolicy;
  readonly maxSteps?: number;
  /** First message index of unread user input for this turn; compaction must never summarize or clip it before step 0. */
  readonly protectedTailStartIndex?: number;
  readonly emit: (event: MessageStreamEvent) => void;
  readonly onSaveState?: (messages?: ModelMessage[]) => void;
  readonly isSessionActive?: () => boolean;
  readonly onProgress?: (label: string, phase: "started" | "completed" | "failed") => void;
}

export interface PendingToolInputCall {
  readonly requestId: string;
  readonly callId: string;
  readonly toolName: "ask_question";
  readonly prompt: string;
  readonly options?: readonly InputOption[];
  readonly input: Record<string, unknown>;
  readonly stepIndex: number;
}

export interface RunToolLoopResult {
  readonly messages: ModelMessage[];
  readonly finalText: string;
  readonly steps: number;
  readonly finishReason: string;
  readonly cancelled: boolean;
  /** Tool calls waiting for the owner; the server parks the turn on them. */
  readonly inputCalls?: readonly PendingToolInputCall[];
  /** Why the core closed the turn; today only the runaway protection closes one. */
  readonly endReason?: "runaway-protection";
}

export type ModelCallErrorVerdict = "retry" | "recoverable" | "terminal";

export class EmptyModelResponseError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("The model did not return a response. Please try again.", options);
    this.name = "EmptyModelResponseError";
  }
}

export interface ModelFailurePayload {
  readonly code: string;
  readonly message: string;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly retryable: boolean;
  };
  readonly details: Readonly<Record<string, unknown>>;
}

interface ModelCallAttemptMeta {
  readonly attempts: number;
  readonly answerStarted: boolean;
  readonly toolExecuted: boolean;
}

const modelCallAttemptMeta = new WeakMap<object, ModelCallAttemptMeta>();
const API_ERROR_SUMMARY_LIMIT = 800;

const TERMINAL_AI_ERROR_NAMES = new Set([
  "AI_InvalidPromptError",
  "AI_InvalidArgumentError",
  "AI_TypeValidationError",
  "AI_NoSuchToolError",
  "AI_InvalidToolInputError",
  "AI_UnsupportedFunctionalityError",
  "AbortError",
]);

function walkErrorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === null || cur === undefined || seen.has(cur)) continue;
    seen.add(cur);
    chain.push(cur);
    if (typeof cur === "object") {
      const rec = cur as Record<string, unknown>;
      if (rec.cause !== undefined) queue.push(rec.cause);
      if (rec.lastError !== undefined) queue.push(rec.lastError);
      if (Array.isArray(rec.errors)) {
        for (const item of rec.errors) queue.push(item);
      }
    }
  }
  return chain;
}

function readErrorName(error: unknown): string | undefined {
  if (error instanceof Error) return error.name;
  if (typeof error === "object" && error !== null && typeof (error as { name?: unknown }).name === "string") {
    return (error as { name: string }).name;
  }
  return undefined;
}

function isNoOutputGeneratedError(error: unknown): boolean {
  return walkErrorChain(error).some((link) => readErrorName(link) === "AI_NoOutputGeneratedError");
}

function hasToolExecutedError(error: unknown): boolean {
  return walkErrorChain(error).some(
    (link) =>
      typeof link === "object" &&
      link !== null &&
      (link as { toolExecuted?: unknown }).toolExecuted === true,
  );
}

function semanticErrorFor(error: unknown): { readonly id: string; readonly message?: string } | undefined {
  for (const link of walkErrorChain(error)) {
    const name = readErrorName(link);
    if (link instanceof EmptyModelResponseError || name === "EmptyModelResponseError" || name === "AI_NoOutputGeneratedError") {
      return { id: "empty-model-response", message: "The model did not return a response. Please try again." };
    }
    const msg = link instanceof Error ? link.message : typeof (link as { message?: unknown })?.message === "string" ? (link as { message: string }).message : "";
    if (name === "LoadAPIKeyError" || name === "AI_LoadAPIKeyError" || /API key is missing/iu.test(msg)) {
      return { id: "model-provider-api-key-missing" };
    }
    if (name === "AI_UnsupportedFunctionalityError") {
      return { id: "model-capability-unsupported" };
    }
  }
  return undefined;
}

function bodyObjectMessage(obj: Record<string, unknown>): string | undefined {
  const nested = typeof obj.error === "object" && obj.error !== null && !Array.isArray(obj.error)
    ? (obj.error as Record<string, unknown>)
    : undefined;
  for (const candidate of [nested?.message, obj.message, obj.error_description]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.length > API_ERROR_SUMMARY_LIMIT
        ? `${candidate.slice(0, API_ERROR_SUMMARY_LIMIT - 1)}…`
        : candidate;
    }
  }
  return undefined;
}

function extractBodyMessage(raw: unknown): string | undefined {
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const message = bodyObjectMessage(item as Record<string, unknown>);
      if (message !== undefined) return message;
    }
    return undefined;
  }
  if (typeof raw !== "object" || raw === null) return undefined;
  return bodyObjectMessage(raw as Record<string, unknown>);
}

function readApiBodyMessage(link: Record<string, unknown>): string | undefined {
  const fromData = extractBodyMessage(link.data);
  if (fromData !== undefined) return fromData;
  if (typeof link.responseBody === "string" && link.responseBody.length > 0) {
    try {
      return extractBodyMessage(JSON.parse(link.responseBody));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function buildModelFailurePayload(error: unknown): ModelFailurePayload {
  const verdict = classifyModelCallError(error);
  const semantic = semanticErrorFor(error);
  const code = "MODEL_CALL_FAILED";
  const message =
    semantic?.message ??
    (error instanceof Error ? error.message : String(error));
  const details: Record<string, unknown> = { errorId: randomUUID() };
  if (semantic !== undefined) details.semanticErrorId = semantic.id;

  let statusCode: number | undefined;
  let upstreamStatusCode: number | undefined;
  let apiErrorMessage: string | undefined;
  let upstreamMessage: string | undefined;
  let errCode: string | undefined;
  let attemptMeta: ModelCallAttemptMeta | undefined;

  for (const link of walkErrorChain(error)) {
    if (typeof link !== "object" || link === null) continue;
    const rec = link as Record<string, unknown>;
    if (attemptMeta === undefined) attemptMeta = modelCallAttemptMeta.get(link);
    if (errCode === undefined && typeof rec.code === "string" && rec.code.length > 0) {
      errCode = rec.code;
    }
    const linkStatus =
      typeof rec.statusCode === "number"
        ? rec.statusCode
        : typeof rec.status === "number"
          ? rec.status
          : undefined;
    if (statusCode === undefined && linkStatus !== undefined) statusCode = linkStatus;
    if (upstreamStatusCode === undefined && typeof rec.upstreamStatusCode === "number") {
      upstreamStatusCode = rec.upstreamStatusCode;
    }
    const isUpstreamApi =
      readErrorName(link) === "AI_APICallError" ||
      typeof rec.responseBody === "string" ||
      (typeof rec.data === "object" && rec.data !== null) ||
      (typeof rec.requestBodyValues === "object" && rec.requestBodyValues !== null);
    if (isUpstreamApi && upstreamStatusCode === undefined && linkStatus !== undefined) {
      upstreamStatusCode = linkStatus;
    }
    if (apiErrorMessage === undefined && typeof rec.apiErrorMessage === "string" && rec.apiErrorMessage.length > 0) {
      apiErrorMessage = rec.apiErrorMessage;
    }
    if (upstreamMessage === undefined && typeof rec.upstreamMessage === "string" && rec.upstreamMessage.length > 0) {
      upstreamMessage = rec.upstreamMessage;
    }
    if (isUpstreamApi && (apiErrorMessage === undefined || upstreamMessage === undefined)) {
      const bodyMsg = readApiBodyMessage(rec);
      if (bodyMsg !== undefined) {
        apiErrorMessage ??= bodyMsg;
        upstreamMessage ??= bodyMsg;
      }
    }
  }

  if (statusCode === undefined && upstreamStatusCode !== undefined) statusCode = upstreamStatusCode;
  if (statusCode !== undefined) details.statusCode = statusCode;
  if (upstreamStatusCode !== undefined) details.upstreamStatusCode = upstreamStatusCode;
  if (apiErrorMessage !== undefined) details.apiErrorMessage = apiErrorMessage;
  if (upstreamMessage !== undefined) details.upstreamMessage = upstreamMessage;
  if (errCode !== undefined) details.code = errCode;
  if (attemptMeta !== undefined) {
    details.attempts = attemptMeta.attempts;
    if (attemptMeta.answerStarted) details.answerStarted = true;
    if (attemptMeta.toolExecuted) details.toolExecuted = true;
  }

  return {
    code,
    message,
    error: { code, message, retryable: verdict === "retry" },
    details,
  };
}

function hasStepContent(stepText: string, responseMessages: readonly ModelMessage[]): boolean {
  if (stepText.trim().length > 0) return true;
  for (const msg of responseMessages) {
    if (typeof msg.content === "string" && msg.content.trim().length > 0) return true;
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== "object") continue;
        const p = part as { type?: unknown; text?: unknown };
        if (p.type === "tool-call" || p.type === "tool-result") return true;
        if (p.type === "text" && typeof p.text === "string" && p.text.trim().length > 0) return true;
      }
    }
  }
  return false;
}

export function classifyModelCallError(
  error: unknown,
  seen: Set<unknown> = new Set(),
): ModelCallErrorVerdict {
  if (!(error instanceof Error)) return "recoverable";
  if (seen.has(error)) return "recoverable";
  seen.add(error);
  if (error instanceof EmptyModelResponseError || error.name === "EmptyModelResponseError" || error.name === "AI_NoOutputGeneratedError") {
    return "recoverable";
  }
  if (
    TERMINAL_AI_ERROR_NAMES.has(error.name) ||
    /abort|cancel/iu.test(error.name)
  ) {
    return "terminal";
  }
  const anyErr = error as {
    code?: string;
    statusCode?: number;
    status?: number;
    isRetryable?: boolean;
    retryable?: boolean;
    fatal?: boolean;
    cause?: unknown;
    lastError?: unknown;
  };
  if (anyErr.code === "ABORT_ERR") return "terminal";
  const status = anyErr.statusCode ?? anyErr.status;
  if (anyErr.isRetryable === true || anyErr.retryable === true) return "retry";
  if (anyErr.fatal === true) return "terminal";
  if (typeof status === "number") {
    if (status === 408 || status === 429 || status >= 500) return "retry";
    if (status === 401 || status === 402 || status === 403 || status === 404) return "recoverable";
    if (status === 400) return "terminal";
  }
  if (/ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|terminated|fetch failed|rate limit|overloaded/iu.test(error.message)) {
    return "retry";
  }
  const nestedErr = anyErr.cause ?? anyErr.lastError;
  if (nestedErr !== undefined) {
    const nested = classifyModelCallError(nestedErr, seen);
    if (nested === "terminal" || nested === "retry") return nested;
  }
  return "recoverable";
}

function isRetryableError(error: unknown): boolean {
  return classifyModelCallError(error) === "retry";
}

interface CompletedStepTool {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly output: unknown;
  readonly isError: boolean;
}

function toJsonSafeValue(value: unknown): unknown {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return typeof value === "string" ? value : null;
  }
}

function buildAiSdkToolSet(
  broker: ToolBroker,
  grant: TurnBrokerGrant | undefined,
  specs: readonly { name: string; description: string; inputSchema: Record<string, unknown> }[],
  onToolResult?: (entry: CompletedStepTool) => void,
): ToolSet {
  const toolSet: ToolSet = {};
  for (const spec of specs) {
    const base = {
      description: spec.description,
      inputSchema: jsonSchema(spec.inputSchema),
    };
    // HITL is deliberate owner input, not a tool that can produce its own result.
    // AI SDK treats a tool without execute as a client-side call: the step ends with
    // the assistant tool-call in responseMessages, and the server parks the turn there.
    const tool =
      !grant || spec.name === "ask_question"
        ? base
        : {
            ...base,
            execute: async (input: unknown, opts: { toolCallId?: string }) => {
              const res = await broker.executeTool(grant, spec.name, input, opts?.toolCallId);
              onToolResult?.({
                toolCallId: opts?.toolCallId ?? randomUUID(),
                toolName: spec.name,
                input,
                output: res.output,
                isError: res.isError,
              });
              return res.output;
            },
          };
    toolSet[spec.name] = tool;
  }
  return toolSet;
}

function parseAskInput(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function askOptions(raw: unknown): readonly InputOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const options: InputOption[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || typeof rec.label !== "string") continue;
    options.push({
      id: rec.id,
      label: rec.label,
      ...(typeof rec.description === "string" ? { description: rec.description } : {}),
    });
  }
  return options.length > 0 ? options : undefined;
}

export function extractAskQuestionCalls(
  responseMessages: readonly ModelMessage[],
  stepIndex: number,
): readonly PendingToolInputCall[] {
  const calls: PendingToolInputCall[] = [];
  for (const message of responseMessages) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (typeof part !== "object" || part === null) continue;
      const rec = part as Record<string, unknown>;
      if (rec.type !== "tool-call" || rec.toolName !== "ask_question") continue;
      const callId = typeof rec.toolCallId === "string" ? rec.toolCallId : randomUUID();
      const input = parseAskInput(rec.input ?? rec.args);
      const prompt =
        typeof input.prompt === "string"
          ? input.prompt
          : typeof input.question === "string"
            ? input.question
            : "";
      if (prompt.trim().length === 0) continue;
      const options = askOptions(input.options);
      calls.push({
        requestId: `q_${callId}`,
        callId,
        toolName: "ask_question",
        prompt,
        ...(options !== undefined ? { options } : {}),
        input,
        stepIndex,
      });
    }
  }
  return calls;
}

export function formatTurnMeter(input: {
  readonly stepNumber: number;
  readonly hardSteps: number;
  readonly contextTokens: number;
  readonly contextWindowTokens: number;
  readonly lastInputTokens: number;
  readonly lastCacheReadTokens: number;
  readonly elapsedMs: number;
}): string {
  const fmtK = (n: number): string =>
    n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.max(0, Math.round(n)));
  const cachePct =
    input.lastInputTokens > 0
      ? Math.min(100, Math.round((input.lastCacheReadTokens / input.lastInputTokens) * 100))
      : 0;
  const elapsedSec = Math.max(0, Math.round(input.elapsedMs / 1000));
  return `[iva-meter: step ${input.stepNumber}/${input.hardSteps} · ctx ${fmtK(input.contextTokens)}/${fmtK(input.contextWindowTokens)} · cache ${cachePct}% · ${elapsedSec}s]`;
}

export async function runToolLoop(input: RunToolLoopInput): Promise<RunToolLoopResult> {
  const {
    sessionId,
    turnId,
    broker,
    grant,
    brokerUrl,
    compaction,
    resolveStepModel,
    emit,
    onSaveState,
    isSessionActive,
    onProgress,
  } = input;
  const fallbackPolicy =
    input.maxSteps !== undefined ? legacyTurnStepPolicy(input.maxSteps) : defaultTurnStepPolicy("chat");
  const stepPolicy = sanitizeTurnStepPolicy(input.stepPolicy, fallbackPolicy);
  const hardSteps = runawayStepOf(stepPolicy);

  let messages = [...input.messages];
  let protectedTailStartIndex = input.protectedTailStartIndex;
  let finalText = "";
  let finishReason = "stop";
  let steps = 0;
  let preStepCompactionFailed = false;
  const turnStartedAt = Date.now();
  let lastStepInputTokens = 0;
  let lastStepCacheReadTokens = 0;

  const systemTokens = Math.ceil(input.systemPrompt.length / 4);
  const beforeInitialApplyLen = messages.length;
  messages = applyPendingBackgroundCheckpoint(
    messages,
    compaction,
    systemTokens,
    onSaveState,
    protectedTailStartIndex,
  );
  if (protectedTailStartIndex !== undefined && messages.length !== beforeInitialApplyLen) {
    protectedTailStartIndex = Math.max(
      0,
      protectedTailStartIndex - (beforeInitialApplyLen - messages.length),
    );
  }

  for (let stepIndex = 0; stepIndex < hardSteps; stepIndex++) {
    if (grant.abortController.signal.aborted) {
      return { messages, finalText, steps, finishReason: "cancelled", cancelled: true };
    }

    const stepModel = await resolveStepModel(stepIndex);
    if (grant.abortController.signal.aborted) {
      return { messages, finalText, steps, finishReason: "cancelled", cancelled: true };
    }

    // Universal pre-step auto-compaction guard (Goal 3):
    // NEVER send an unbounded prompt on ANY provider, and NEVER halt at 40M cumulative tokens.
    const contextThreshold = Math.max(8_000, stepModel.compactionThresholdTokens);
    const messageBudgetThreshold = Math.max(
      8_000,
      stepModel.compactionThresholdTokens - systemTokens,
    );
    const compactCfg: CompactionConfig = {
      threshold: contextThreshold,
      lastKnownInputTokens: compaction.lastKnownInputTokens,
      lastKnownPromptMessageCount: compaction.lastKnownPromptMessageCount,
      lastKnownSystemTokens: systemTokens,
      failedAttemptInputTokens: compaction.failedAttemptInputTokens,
      manualRequested: compaction.manualRequested,
    };

    const scaledTailBudget = Math.max(
      500,
      Math.min(20_000, Math.floor(messageBudgetThreshold * 0.25)),
    );

    const hasPriorAssistantTurn = messages.some((m) => m.role === "assistant");
    const bgInFlight =
      compaction.backgroundInFlight === true || activeBackgroundCompactions.has(sessionId);
    const needsPreStepCompaction =
      (hasPriorAssistantTurn || compaction.manualRequested === true) &&
      shouldCompact(messages, compactCfg);

    // Never launch a second concurrent compaction for the same session, and never send
    // an over-threshold prompt while a background compaction is in flight: wait for the
    // in-flight pass to settle (respecting abortSignal) and apply its checkpoint first.
    if ((compaction.manualRequested === true || needsPreStepCompaction) && bgInFlight) {
      await waitForInFlightBackgroundCompaction(sessionId, grant.abortController.signal);
      if (grant.abortController.signal.aborted) {
        return { messages, finalText, steps, finishReason: "cancelled", cancelled: true };
      }
      const beforeWaitApplyLen = messages.length;
      messages = applyPendingBackgroundCheckpoint(
        messages,
        compaction,
        systemTokens,
        onSaveState,
        protectedTailStartIndex,
      );
      if (protectedTailStartIndex !== undefined && messages.length !== beforeWaitApplyLen) {
        protectedTailStartIndex = Math.max(
          0,
          protectedTailStartIndex - (beforeWaitApplyLen - messages.length),
        );
      }
    }

    const bgActive =
      compaction.backgroundInFlight === true || activeBackgroundCompactions.has(sessionId);
    if (
      (hasPriorAssistantTurn || compaction.manualRequested === true) &&
      !bgActive &&
      shouldCompact(messages, {
        ...compactCfg,
        lastKnownInputTokens: compaction.lastKnownInputTokens,
        lastKnownPromptMessageCount: compaction.lastKnownPromptMessageCount,
        failedAttemptInputTokens: compaction.failedAttemptInputTokens,
        manualRequested: compaction.manualRequested,
      })
    ) {
      emit({
        type: "compaction.requested",
        timestamp: new Date().toISOString(),
        data: { sessionId, turnId, mode: "pre-step" },
      });
      const beforeCompactionTokens = getInputTokenCount(messages, compactCfg);
      const messagesBeforeCompaction = [...messages];
      let compacted: CompactionResult | null = null;
      try {
        compacted = await compactMessages({
          messages,
          model: stepModel.compactionModel ?? stepModel.model,
          abortSignal: grant.abortController.signal,
          tailBudgetTokens: scaledTailBudget,
          protectedTailStartIndex: steps === 0 ? protectedTailStartIndex : undefined,
          threshold: contextThreshold,
          lastKnownInputTokens: compaction.lastKnownInputTokens,
          lastKnownPromptMessageCount: compaction.lastKnownPromptMessageCount,
          systemTokens,
          allowFallback: false,
        });
      } catch (err) {
        if (grant.abortController.signal.aborted) {
          return { messages, finalText, steps, finishReason: "cancelled", cancelled: true };
        }
        console.error(
          `[iva-core] pre-step compaction failed for ${sessionId}; keeping history:`,
          err,
        );
      }
      if (grant.abortController.signal.aborted) {
        return { messages, finalText, steps, finishReason: "cancelled", cancelled: true };
      }
      if (compacted && compacted.compactedMessageCount > 0) {
        messages = compacted.messages;
        compaction.compactionEpoch += 1;
        compaction.manualRequested = false;
        compaction.failedAttemptInputTokens = undefined;
        preStepCompactionFailed = false;
        // A ready background summary covers the pre-compaction history: drop it, as /compact does.
        compaction.pendingSummary = undefined;
        compaction.pendingCompactedCount = undefined;
        compaction.pendingAtMessageCount = undefined;
        compaction.lastKnownInputTokens = measureContextTokensAfterCompaction(
          messagesBeforeCompaction,
          messages,
          beforeCompactionTokens,
          systemTokens,
        );
        compaction.lastKnownPromptMessageCount = messages.length;
        compaction.lastKnownSystemTokens = systemTokens;
        onSaveState?.(messages);
        emit({
          type: "compaction.completed",
          timestamp: new Date().toISOString(),
          data: {
            sessionId,
            turnId,
            compactedMessageCount: compacted.compactedMessageCount,
            retainedMessageCount: compacted.retainedMessageCount,
            usedFallback: compacted.usedFallback,
            compactionEpoch: compaction.compactionEpoch,
          },
        });
      } else {
        compaction.manualRequested = false;
        compaction.failedAttemptInputTokens = beforeCompactionTokens;
        preStepCompactionFailed = true;
        onSaveState?.();
      }
    }

    emit({
      type: "step.started",
      timestamp: new Date().toISOString(),
      data: { turnId, stepIndex, providerModelId: stepModel.providerModelId },
    });

    // Only the runaway protection owns a final tool-free step. The soft ceiling itself
    // warns and leaves tools available; a fresh policy can arrive on every turn.
    const protectionStep = stepIndex + 1 >= hardSteps;
    // A provider may ignore toolChoice. Only an explicit opt-in can keep schemas
    // on the final request, and even then no tool gets an execution grant.
    const keepSchemas =
      typeof stepModel.model === "object" &&
      "supportsToolChoiceNone" in stepModel.model &&
      stepModel.model.supportsToolChoiceNone === true;
    const toolSpecs = protectionStep && !keepSchemas ? [] : await broker.listTools({ compact: true });
    let completedStepTools: CompletedStepTool[] = [];
    const aiTools = buildAiSdkToolSet(
      broker,
      protectionStep ? undefined : grant,
      toolSpecs,
      (entry) => {
        completedStepTools.push(entry);
      },
    );
    const ceilingNote = protectionStep
      ? runawayProtectionNote(stepIndex + 1)
      : stepCeilingNote(stepPolicy, stepIndex + 1);
    const meterNote =
      stepIndex >= 2
        ? formatTurnMeter({
            stepNumber: stepIndex + 1,
            hardSteps,
            contextTokens: compaction.lastKnownInputTokens ?? estimateTokens(messages) + systemTokens,
            contextWindowTokens: stepModel.contextWindowTokens,
            lastInputTokens: lastStepInputTokens,
            lastCacheReadTokens: lastStepCacheReadTokens,
            elapsedMs: Date.now() - turnStartedAt,
          })
        : null;
    const ephemeralParts = [meterNote, ceilingNote].filter(
      (part): part is string => part !== null && part.length > 0,
    );
    const callMessages: ModelMessage[] =
      ephemeralParts.length === 0
        ? messages
        : [...messages, { role: "user", content: ephemeralParts.join("\n") }];

    let stepText = "";
    let stepFinishReason = "stop";
    let stepUsage = stepUsageFromSdk();
    let stepContextInputTokens: number | undefined;
    let responseMessages: ModelMessage[] = [];
    let attemptError: unknown = null;

    for (let attempt = 0; attempt < 3; attempt++) {
      if (grant.abortController.signal.aborted) {
        return { messages, finalText, steps, finishReason: "cancelled", cancelled: true };
      }
      stepText = "";
      attemptError = null;
      completedStepTools = [];
      let answerStarted = false;
      let toolExecuted = false;
      const toolCallsBeforeAttempt = grant.executedToolCalls;
      try {
        await activeBrokerStorage.run(
          {
            brokerUrl,
            brokerToken: grant.token,
            sessionId,
            turnId,
            compactionEpoch: compaction.compactionEpoch,
            onProgress,
          },
          async () => {
            const stream = streamText({
              model: stepModel.model,
              system: input.systemPrompt,
              messages: callMessages,
              tools: aiTools,
              toolChoice: protectionStep && keepSchemas ? "none" : "auto",
              maxRetries: 0,
              abortSignal: grant.abortController.signal,
              onToolExecutionStart: () => {
                toolExecuted = true;
              },
            });
            for await (const part of stream.fullStream) {
              if (grant.abortController.signal.aborted) break;
              if (part.type === "error") {
                const streamErr = (part as { error?: unknown }).error;
                if (streamErr instanceof Error) throw streamErr;
                const msg =
                  typeof streamErr === "string"
                    ? streamErr
                    : typeof (streamErr as { message?: unknown } | null)?.message === "string"
                      ? (streamErr as { message: string }).message
                      : "Model stream error";
                throw new Error(msg, { cause: streamErr });
              }
              if (part.type === "text-delta") {
                const delta =
                  typeof (part as unknown as { text?: string }).text === "string"
                    ? (part as unknown as { text: string }).text
                    : typeof (part as unknown as { textDelta?: string }).textDelta === "string"
                      ? (part as unknown as { textDelta: string }).textDelta
                      : "";
                if (delta) {
                  answerStarted = true;
                  stepText += delta;
                  emit({
                    type: "message.appended",
                    timestamp: new Date().toISOString(),
                    data: { turnId, stepIndex, messageDelta: delta, delta },
                  });
                }
              } else if (part.type === "reasoning-delta") {
                const delta =
                  typeof (part as { text?: string }).text === "string"
                    ? (part as { text: string }).text
                    : "";
                if (delta) {
                  emit({
                    type: "reasoning.appended",
                    timestamp: new Date().toISOString(),
                    data: { turnId, stepIndex, delta },
                  });
                }
              }
            }
            const [resFinish, resUsage, resResp, resProviderMetadata] = await Promise.all([
              stream.finishReason,
              stream.usage,
              stream.response,
              stream.providerMetadata,
            ]);
            stepFinishReason = String(resFinish ?? "stop");
            stepUsage = stepUsageFromSdk(resUsage);
            stepContextInputTokens = providerPeakInputTokens(resProviderMetadata);
            responseMessages = resResp?.messages ?? [];
            if (
              !grant.abortController.signal.aborted &&
              stepFinishReason !== "tool-calls" &&
              !hasStepContent(stepText, responseMessages)
            ) {
              throw new EmptyModelResponseError();
            }
          },
        );
        break;
      } catch (err) {
        const normalized = isNoOutputGeneratedError(err)
          ? new EmptyModelResponseError({ cause: err })
          : err instanceof Error
            ? err
            : new Error(typeof err === "string" ? err : "Model step failed", { cause: err });
        const executedTool =
          toolExecuted ||
          grant.executedToolCalls > toolCallsBeforeAttempt ||
          hasToolExecutedError(normalized);
        modelCallAttemptMeta.set(normalized, {
          attempts: attempt + 1,
          answerStarted,
          toolExecuted: executedTool,
        });
        attemptError = normalized;
        if (grant.abortController.signal.aborted || attempt === 2 || executedTool || !isRetryableError(normalized)) {
          // If one or more tools already completed inside this failed stream step,
          // persist their call/result pairs before throwing so the next turn sees the
          // executed receipt instead of repeating the side effect.
          if (completedStepTools.length > 0) {
            const assistantParts: Array<
              | { readonly type: "text"; readonly text: string }
              | {
                  readonly type: "tool-call";
                  readonly toolCallId: string;
                  readonly toolName: string;
                  readonly input: unknown;
                }
            > = [];
            if (stepText) {
              assistantParts.push({ type: "text", text: stepText });
            }
            for (const entry of completedStepTools) {
              assistantParts.push({
                type: "tool-call",
                toolCallId: entry.toolCallId,
                toolName: entry.toolName,
                input: entry.input,
              });
            }
            const toolResultParts = completedStepTools.map((entry) => ({
              type: "tool-result" as const,
              toolCallId: entry.toolCallId,
              toolName: entry.toolName,
              output:
                typeof entry.output === "string"
                  ? ({ type: entry.isError ? "error-text" : "text", value: entry.output } as const)
                  : ({
                      type: entry.isError ? "error-json" : "json",
                      value: toJsonSafeValue(entry.output) as never,
                    } as const),
            }));
            messages = [
              ...messages,
              { role: "assistant", content: assistantParts },
              { role: "tool", content: toolResultParts },
            ];
            try {
              onSaveState?.(messages);
            } catch (saveErr) {
              console.error(
                `[iva-core] failed to persist mid-step tool results for ${sessionId}:`,
                saveErr,
              );
            }
          }
          throw normalized;
        }
        // «Стоп» или steer в паузе между повторами завершают ход сразу, таймер снимается (I-76).
        const delayMs = 5_000 * (attempt + 1);
        console.warn(
          `[iva-core] model call failed transiently, retrying (sessionId=${sessionId} turnId=${turnId} attempt=${attempt + 1}, delayMs: ${delayMs}): ${normalized.message}`,
        );
        const signal = grant.abortController.signal;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, delayMs);
          signal.addEventListener("abort", done, { once: true });
          function done() {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          }
        });
      }
    }

    if (attemptError != null) {
      throw attemptError instanceof Error
        ? attemptError
        : new Error(typeof attemptError === "string" ? attemptError : "Model step failed");
    }

    steps += 1;
    protectedTailStartIndex = undefined;
    lastStepInputTokens = stepUsage.inputTokens;
    lastStepCacheReadTokens = stepUsage.cacheReadTokens;
    if (responseMessages.length > 0) {
      messages = [...messages, ...responseMessages];
    } else if (stepText) {
      messages = [...messages, { role: "assistant", content: stepText }];
    }

    // Track single-step context size accurately: cap tracked estimate against real
    // message estimate so multi-round cumulative ACP usage does not distort non-ACP logic,
    // while still triggering background compaction promptly when context grows large.
    const estimatedNow = estimateTokens(messages) + systemTokens;
    compaction.lastKnownInputTokens =
      stepContextInputTokens !== undefined
        ? stepContextInputTokens
        : stepUsage.inputTokens > 0
          ? Math.min(stepUsage.inputTokens, Math.max(estimatedNow * 2, stepModel.contextWindowTokens))
          : estimatedNow;
    compaction.lastKnownPromptMessageCount = messages.length;
    compaction.lastKnownSystemTokens = systemTokens;

    finishReason = stepFinishReason;
    const inputCalls =
      stepFinishReason === "tool-calls" ? extractAskQuestionCalls(responseMessages, stepIndex) : [];

    // For normal steps, persist assistant/tool messages immediately so a failure on a
    // subsequent step cannot erase already-executed tool effects. For ask_question steps,
    // defer persistence to server.ts so messages and pendingInputs are written atomically.
    if (inputCalls.length === 0) {
      onSaveState?.(messages);
    }

    emit({
      type: "step.completed",
      timestamp: new Date().toISOString(),
      data: {
        turnId,
        stepIndex,
        finishReason: stepFinishReason,
        providerModelId: stepModel.providerModelId,
        usage: stepUsage,
      },
    });

    if (stepText) {
      finalText = stepText;
      emit({
        type: "message.completed",
        timestamp: new Date().toISOString(),
        data: {
          turnId,
          stepIndex,
          finishReason: stepFinishReason,
          message: stepText,
        },
      });
    }

    if (inputCalls.length > 0) {
      return { messages, finalText, steps, finishReason, cancelled: false, inputCalls };
    }
    if (stepFinishReason !== "tool-calls") {
      // Schedule non-blocking background compaction when approaching 80% of threshold
      const bgThreshold = Math.floor(contextThreshold * 0.85);
      const bgCfg: CompactionConfig = {
        threshold: bgThreshold,
        lastKnownInputTokens: compaction.lastKnownInputTokens,
        lastKnownPromptMessageCount: compaction.lastKnownPromptMessageCount,
        lastKnownSystemTokens: systemTokens,
        failedAttemptInputTokens: compaction.failedAttemptInputTokens,
      };
      if (
        !preStepCompactionFailed &&
        !compaction.pendingSummary &&
        !compaction.backgroundInFlight &&
        !activeBackgroundCompactions.has(sessionId) &&
        shouldCompact(messages, bgCfg)
      ) {
        const snapshotMsgs = [...messages];
        const bgInputTokens = getInputTokenCount(snapshotMsgs, bgCfg);
        const bgEpoch = compaction.compactionEpoch;
        compaction.backgroundInFlight = true;
        emit({
          type: "compaction.requested",
          timestamp: new Date().toISOString(),
          data: { sessionId, turnId, mode: "background" },
        });
        const bgPromise = compactMessages({
          messages: snapshotMsgs,
          model: stepModel.compactionModel ?? stepModel.model,
          tailBudgetTokens: scaledTailBudget,
          threshold: contextThreshold,
          lastKnownInputTokens: compaction.lastKnownInputTokens,
          lastKnownPromptMessageCount: compaction.lastKnownPromptMessageCount,
          systemTokens,
          allowFallback: false,
          allowPruneOnly: false,
        })
          .then((bg) => {
            if (compaction.compactionEpoch !== bgEpoch) return;
            if (isSessionActive && !isSessionActive()) return;
            if (bg.compactedMessageCount > 0 && bg.summary) {
              compaction.pendingSummary = bg.summary;
              compaction.pendingCompactedCount = bg.compactedMessageCount;
              compaction.pendingAtMessageCount = snapshotMsgs.length;
              compaction.failedAttemptInputTokens = undefined;
              onSaveState?.();
              emit({
                type: "compaction.completed",
                timestamp: new Date().toISOString(),
                data: {
                  sessionId,
                  turnId,
                  mode: "background",
                  compactedMessageCount: bg.compactedMessageCount,
                  retainedMessageCount: bg.retainedMessageCount,
                },
              });
            } else {
              compaction.failedAttemptInputTokens = bgInputTokens;
              onSaveState?.();
            }
          })
          .catch((err) => {
            if (compaction.compactionEpoch === bgEpoch) {
              compaction.failedAttemptInputTokens = bgInputTokens;
              onSaveState?.();
            }
            console.error(
              `[iva-core] background compaction failed for ${sessionId}; keeping history:`,
              err,
            );
          })
          .finally(() => {
            compaction.backgroundInFlight = false;
            if (activeBackgroundCompactions.get(sessionId) === bgPromise) {
              activeBackgroundCompactions.delete(sessionId);
            }
          });
        activeBackgroundCompactions.set(sessionId, bgPromise);
      }
      break;
    }
  }

  return {
    messages,
    finalText,
    steps,
    finishReason,
    cancelled: false,
    ...(steps >= hardSteps ? { endReason: "runaway-protection" as const } : {}),
  };
}

function stepCeilingNote(policy: TurnStepPolicy, nextStep: number): string | null {
  const hardStep = runawayStepOf(policy);
  if (nextStep > policy.ceilingSteps) {
    const coyoteStep = nextStep - policy.ceilingSteps;
    if (coyoteStep <= policy.coyoteSteps) {
      return (
        `Step ceiling exceeded (${policy.ceilingSteps} steps). Coyote step ${coyoteStep} of ${policy.coyoteSteps}: ` +
        "tools remain available; finish current work and summarize. The ceiling itself does not stop the turn."
      );
    }
    return (
      `Coyote time is over after ${policy.coyoteSteps} extra steps. Finish as soon as possible; ` +
      `runaway protection ends this turn at step ${hardStep}.`
    );
  }
  const remaining = policy.ceilingSteps - nextStep + 1;
  const noticeSteps = Math.min(policy.coyoteSteps, 10);
  if (remaining > noticeSteps) return null;
  return (
    `Step ceiling notice: this turn has a soft ceiling of ${policy.ceilingSteps} steps; ` +
    `${remaining} step${remaining === 1 ? "" : "s"} remain before it. After the ceiling you still have ` +
    `${policy.coyoteSteps} coyote steps with tools; use them to finish.`
  );
}

function runawayProtectionNote(steps: number): string {
  return (
    `Runaway protection for this turn triggered at step ${steps}; tools are off now. Reply in the owner's language: ` +
    "first say that runaway protection stopped this turn, then give what is done and what is left from what you already have. " +
    "Never answer QUIET."
  );
}

/** Lightweight adapter exposing the legacy `createToolLoopHarness` test seam over `runToolLoop`. */
export async function emitRecoverableFailedTurn(
  emit: (event: MessageStreamEvent) => void | Promise<void>,
  input: {
    readonly turnId?: string;
    readonly message?: string;
    readonly error?: unknown;
    readonly sequence?: number;
    readonly sessionStarted?: boolean;
    readonly details?: Readonly<Record<string, unknown>>;
    readonly [k: string]: unknown;
  },
  errorInfo?: {
    readonly code?: string;
    readonly message?: string;
    readonly continuationToken?: string;
  },
): Promise<void> {
  const msg =
    errorInfo?.message ??
    input.message ??
    (input.error instanceof Error
      ? input.error.message
      : typeof input.error === "string"
        ? input.error
        : "Turn failed");
  await emit({
    type: "turn.failed",
    timestamp: new Date().toISOString(),
    data: {
      turnId: input.turnId ?? "turn_0",
      sequence: input.sequence ?? 1,
      message: msg,
      error: {
        code: errorInfo?.code ?? "TURN_FAILED",
        message: msg,
      },
      recoverable: true,
      outcome: failedTurnOutcome(msg),
      ...(errorInfo?.continuationToken ? { continuationToken: errorInfo.continuationToken } : {}),
      ...(input.details ? { details: input.details } : {}),
    },
  });
}

export function createToolLoopHarness(config: {
  readonly mode?: string;
  readonly tools?: ReadonlyMap<string, unknown>;
  readonly resolveModel: (ref: unknown) => Promise<LanguageModel>;
  readonly handleEvent?: (event: MessageStreamEvent) => void | Promise<void>;
}) {
  return async (
    session: {
      readonly agent: {
        readonly system?: string;
        readonly tools?: readonly unknown[];
        readonly modelReference?: unknown;
      };
      readonly compaction?: {
        readonly threshold?: number;
        readonly recentWindowTokens?: number;
        readonly summaryMaxOutputTokens?: number;
        readonly manualRequested?: boolean;
      };
      readonly continuationToken?: string;
      readonly sessionId?: string;
      readonly history?: readonly ModelMessage[];
    },
    input: { readonly message?: string },
  ) => {
    const model = await config.resolveModel(session.agent.modelReference);
    const { ToolBroker } = await import("./tool-broker.ts");
    const broker = new ToolBroker({ spillDir: "/tmp/iva-test-spill" });
    const ac = new AbortController();
    const events: MessageStreamEvent[] = [];
    const emit = (ev: MessageStreamEvent) => {
      events.push(ev);
      void config.handleEvent?.(ev);
    };
    const grant = broker.issueGrant({
      sessionId: session.sessionId ?? "test",
      turnId: "turn_0",
      auth: null,
      channelKind: "http",
      abortController: ac,
      skills: new Map(),
      emit,
    });
    const compactionState: SessionCompactionState = {
      compactionEpoch: 0,
      manualRequested: session.compaction?.manualRequested,
    };
    const messages: ModelMessage[] = [
      ...(session.history ?? []),
      ...(input.message ? [{ role: "user" as const, content: input.message }] : []),
    ];
    try {
      const res = await runToolLoop({
        sessionId: session.sessionId ?? "test",
        turnId: "turn_0",
        messages,
        systemPrompt: session.agent.system ?? "",
        broker,
        grant,
        brokerUrl: "http://127.0.0.1:0",
        compaction: compactionState,
        resolveStepModel: () =>
          Promise.resolve({
            model,
            contextWindowTokens: 200_000,
            compactionThresholdTokens: session.compaction?.threshold ?? 160_000,
          }),
        maxSteps: 10,
        emit,
      });
      return {
        settledTurn: { output: res.finalText, finishReason: res.finishReason },
        messages: res.messages,
        events,
      };
    } finally {
      broker.revokeGrant(grant.token);
    }
  };
}
