import { AsyncLocalStorage } from "node:async_hooks";
import { jsonSchema, streamText, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import {
  compactMessages,
  estimateTokens,
  getInputTokenCount,
  shouldCompact,
  type CompactionConfig,
  type CompactionResult,
} from "./compaction.ts";
import type { ToolBroker, TurnBrokerGrant } from "./tool-broker.ts";
import { failedTurnOutcome } from "./turn-outcome.ts";
import type { MessageStreamEvent } from "./types.ts";

export interface ProgressMeta {
  readonly callId?: string;
  readonly waitMs?: number;
}

export interface ActiveBrokerEnv {
  readonly brokerUrl: string;
  readonly brokerToken: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly compactionEpoch: number;
  readonly onProgress?: (
    label: string,
    phase: "started" | "completed" | "failed",
    meta?: ProgressMeta,
  ) => void;
}

export const activeBrokerStorage = new AsyncLocalStorage<ActiveBrokerEnv>();

const activeBackgroundCompactions = new Map<string, Promise<void>>();

export function getActiveBrokerEnv(): ActiveBrokerEnv | undefined {
  return activeBrokerStorage.getStore();
}

function applyPendingBackgroundCheckpoint(
  messages: ModelMessage[],
  compaction: SessionCompactionState,
  onSaveState?: () => void,
): ModelMessage[] {
  if (
    !compaction.pendingSummary ||
    !compaction.pendingCompactedCount ||
    compaction.pendingCompactedCount <= 0 ||
    compaction.pendingCompactedCount >= messages.length
  ) {
    return messages;
  }
  const tail = messages.slice(compaction.pendingCompactedCount);
  const nextMessages: ModelMessage[] = [
    {
      role: "user",
      content: [
        "<!-- eve:compaction-checkpoint -->",
        "<compacted_conversation_checkpoint>",
        compaction.pendingSummary,
        "</compacted_conversation_checkpoint>",
        "Continue the conversation naturally from the compacted checkpoint above.",
      ].join("\n"),
    },
    ...tail,
  ];
  compaction.compactionEpoch += 1;
  compaction.pendingSummary = undefined;
  compaction.pendingCompactedCount = undefined;
  compaction.manualRequested = false;
  compaction.failedAttemptInputTokens = undefined;
  compaction.lastKnownInputTokens = estimateTokens(nextMessages);
  compaction.lastKnownPromptMessageCount = nextMessages.length;
  onSaveState?.();
  return nextMessages;
}

async function waitForInFlightBackgroundCompaction(
  sessionId: string,
  signal: AbortSignal,
): Promise<void> {
  const inflight = activeBackgroundCompactions.get(sessionId);
  if (!inflight || signal.aborted) return;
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
  readonly maxSteps: number;
  readonly emit: (event: MessageStreamEvent) => void;
  readonly onSaveState?: () => void;
  readonly isSessionActive?: () => boolean;
  readonly onProgress?: (
    label: string,
    phase: "started" | "completed" | "failed",
    meta?: ProgressMeta,
  ) => void;
}

export interface RunToolLoopResult {
  readonly messages: ModelMessage[];
  readonly finalText: string;
  readonly steps: number;
  readonly finishReason: string;
  readonly cancelled: boolean;
  /** The turn spent its last allowed step (CONTEXT.md Ceiling): turn.completed names it. */
  readonly stepLimit?: boolean;
}

export type ModelCallErrorVerdict = "retry" | "recoverable" | "terminal";

const TERMINAL_AI_ERROR_NAMES = new Set([
  "AI_InvalidPromptError",
  "AI_InvalidArgumentError",
  "AI_TypeValidationError",
  "AI_NoSuchToolError",
  "AI_InvalidToolInputError",
  "AI_UnsupportedFunctionalityError",
  "AbortError",
]);

export function classifyModelCallError(
  error: unknown,
  seen: Set<unknown> = new Set(),
): ModelCallErrorVerdict {
  if (!(error instanceof Error)) return "recoverable";
  if (seen.has(error)) return "recoverable";
  seen.add(error);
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
  if (anyErr.cause !== undefined) {
    const nested = classifyModelCallError(anyErr.cause, seen);
    if (nested === "terminal" || nested === "retry") return nested;
  }
  return "recoverable";
}

function isRetryableError(error: unknown): boolean {
  return classifyModelCallError(error) === "retry";
}

function buildAiSdkToolSet(
  broker: ToolBroker,
  grant: TurnBrokerGrant,
  specs: readonly { name: string; description: string; inputSchema: Record<string, unknown> }[],
): ToolSet {
  const toolSet: ToolSet = {};
  for (const spec of specs) {
    const tool = {
      description: spec.description,
      inputSchema: jsonSchema(spec.inputSchema),
      execute: async (input: unknown, opts: { toolCallId?: string }) => {
        const res = await broker.executeTool(grant, spec.name, input, opts?.toolCallId);
        return res.output;
      },
    };
    toolSet[spec.name] = tool;
  }
  return toolSet;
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
    maxSteps,
    emit,
    onSaveState,
    isSessionActive,
    onProgress,
  } = input;

  let messages = [...input.messages];
  let finalText = "";
  let finishReason = "stop";
  let steps = 0;
  let preStepCompactionFailed = false;

  // Apply any precomputed background compaction checkpoint before step 0
  messages = applyPendingBackgroundCheckpoint(messages, compaction, onSaveState);

  for (let stepIndex = 0; stepIndex < maxSteps; stepIndex++) {
    if (grant.abortController.signal.aborted) {
      return { messages, finalText, steps, finishReason: "cancelled", cancelled: true };
    }

    const stepModel = await resolveStepModel(stepIndex);
    if (grant.abortController.signal.aborted) {
      return { messages, finalText, steps, finishReason: "cancelled", cancelled: true };
    }

    // Universal pre-step auto-compaction guard (Goal 3):
    // NEVER send an unbounded prompt on ANY provider, and NEVER halt at 40M cumulative tokens.
    const systemTokens = Math.ceil(input.systemPrompt.length / 4);
    const effectiveThreshold = Math.max(
      8_000,
      stepModel.compactionThresholdTokens - systemTokens,
    );
    const compactCfg: CompactionConfig = {
      threshold: effectiveThreshold,
      lastKnownInputTokens: compaction.lastKnownInputTokens,
      lastKnownPromptMessageCount: compaction.lastKnownPromptMessageCount,
      failedAttemptInputTokens: compaction.failedAttemptInputTokens,
      manualRequested: compaction.manualRequested,
    };

    const scaledTailBudget = Math.max(
      500,
      Math.min(20_000, Math.floor(effectiveThreshold * 0.25)),
    );

    // Never launch a second concurrent compaction for the same session:
    // if manual /compact arrives while a background compaction is in flight,
    // wait for the in-flight pass to settle (respecting abortSignal) and apply it.
    if (
      compaction.manualRequested === true &&
      (compaction.backgroundInFlight === true || activeBackgroundCompactions.has(sessionId))
    ) {
      await waitForInFlightBackgroundCompaction(sessionId, grant.abortController.signal);
      if (grant.abortController.signal.aborted) {
        return { messages, finalText, steps, finishReason: "cancelled", cancelled: true };
      }
      messages = applyPendingBackgroundCheckpoint(messages, compaction, onSaveState);
    }

    const hasPriorAssistantTurn = messages.some((m) => m.role === "assistant");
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
      let compacted: CompactionResult | null = null;
      try {
        compacted = await compactMessages({
          messages,
          model: stepModel.compactionModel ?? stepModel.model,
          abortSignal: grant.abortController.signal,
          tailBudgetTokens: scaledTailBudget,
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
        compaction.lastKnownInputTokens = estimateTokens(messages);
        compaction.lastKnownPromptMessageCount = messages.length;
        onSaveState?.();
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

    // Last allowed step: no tools, and a call-only note asks for the summary that names the ceiling.
    const lastStep = stepIndex + 1 >= maxSteps;
    const toolSpecs = lastStep ? [] : await broker.listTools({ compact: false });
    const aiTools = buildAiSdkToolSet(broker, grant, toolSpecs);
    const callMessages: ModelMessage[] = lastStep
      ? [...messages, { role: "user", content: stepLimitNote(stepIndex + 1) }]
      : messages;

    let stepText = "";
    let stepFinishReason = "stop";
    let stepUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    let responseMessages: ModelMessage[] = [];
    let attemptError: unknown = null;

    for (let attempt = 0; attempt < 3; attempt++) {
      if (grant.abortController.signal.aborted) {
        return { messages, finalText, steps, finishReason: "cancelled", cancelled: true };
      }
      stepText = "";
      attemptError = null;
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
              abortSignal: grant.abortController.signal,
            });
            for await (const part of stream.fullStream) {
              if (grant.abortController.signal.aborted) break;
              if (part.type === "error") {
                const streamErr = (part as { error?: unknown }).error;
                throw streamErr instanceof Error
                  ? streamErr
                  : new Error(typeof streamErr === "string" ? streamErr : "Model stream error");
              }
              if (part.type === "text-delta") {
                const delta =
                  typeof (part as unknown as { text?: string }).text === "string"
                    ? (part as unknown as { text: string }).text
                    : typeof (part as unknown as { textDelta?: string }).textDelta === "string"
                      ? (part as unknown as { textDelta: string }).textDelta
                      : "";
                if (delta) {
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
            const [resFinish, resUsage, resResp] = await Promise.all([
              stream.finishReason,
              stream.usage,
              stream.response,
            ]);
            stepFinishReason = String(resFinish ?? "stop");
            const u = resUsage as unknown as Record<string, number | undefined> | undefined;
            stepUsage = {
              inputTokens: u?.inputTokens ?? u?.promptTokens ?? 0,
              outputTokens: u?.outputTokens ?? u?.completionTokens ?? 0,
              cacheReadTokens: u?.cachedInputTokens ?? u?.cacheReadTokens ?? 0,
              cacheWriteTokens: u?.cacheWriteTokens ?? 0,
            };
            responseMessages = resResp?.messages ?? [];
          },
        );
        break;
      } catch (err) {
        attemptError = err;
        if (grant.abortController.signal.aborted || attempt === 2 || !isRetryableError(err)) {
          throw err;
        }
        // «Стоп» или steer в паузе между повторами завершают ход сразу, таймер снимается (I-76).
        const signal = grant.abortController.signal;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, 5_000 * (attempt + 1));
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
      stepUsage.inputTokens > 0
        ? Math.min(stepUsage.inputTokens, Math.max(estimatedNow * 2, stepModel.contextWindowTokens))
        : estimatedNow;
    compaction.lastKnownPromptMessageCount = messages.length;
    compaction.lastKnownSystemTokens = systemTokens;
    onSaveState?.();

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

    finishReason = stepFinishReason;
    if (stepFinishReason !== "tool-calls") {
      // Schedule non-blocking background compaction when approaching 80% of threshold
      const bgThreshold = Math.floor(effectiveThreshold * 0.85);
      const bgCfg: CompactionConfig = {
        threshold: bgThreshold,
        lastKnownInputTokens: compaction.lastKnownInputTokens,
        lastKnownPromptMessageCount: compaction.lastKnownPromptMessageCount,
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
          allowFallback: false,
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

  return { messages, finalText, steps, finishReason, cancelled: false, stepLimit: steps >= maxSteps };
}

function stepLimitNote(steps: number): string {
  return (
    `Step limit of this turn reached (${steps} steps); tools are off now. Reply in the owner's language: ` +
    "first say that the step limit stopped this turn, then give what is done and what is left from what you already have. " +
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
