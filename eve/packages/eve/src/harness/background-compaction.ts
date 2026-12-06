import { createHash } from "node:crypto";

import type { LanguageModel, ModelMessage } from "ai";

import type { SessionAuthContext } from "#channel/types.js";
import { resolveProviderHeaders } from "#internal/gateway.js";
import { createLogger } from "#internal/logging.js";
import { formatLanguageModelGatewayId } from "#internal/runtime-model.js";
import {
  compactMessages,
  resolveCompactionModel,
} from "#harness/compaction.js";
import { mergeProviderSafetyIdentifier } from "#harness/provider-safety.js";
import {
  requireSessionModelReference,
  type HarnessSession,
  type ToolLoopHarnessConfig,
} from "#harness/types.js";
import type { HistoryViewProjector } from "#shared/history-view.js";
import { canonicalizeMemoryRecords } from "#shared/memory-state.js";

export type BackgroundCompactionOutcome = {
  compactedMessages?: readonly ModelMessage[];
  inputTokenCount: number;
  manualRequested: boolean;
  modelId: string;
  rejected: boolean;
  sessionId: string;
  snapshotHash: string;
  snapshotLength: number;
};

type BackgroundCompactionEntry = BackgroundCompactionOutcome & {
  error?: unknown;
  promise?: Promise<void>;
  status: "pending" | "ready" | "failed";
};

const backgroundCompactions = new Map<string, BackgroundCompactionEntry>();
const MAX_BACKGROUND_COMPACTIONS = 200;
const log = createLogger("compaction");

function stableSerialize(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (value instanceof Uint8Array) {
    return `bytes:${String(value.byteLength)}:${createHash("sha256").update(value).digest("hex")}`;
  }
  if (value instanceof ArrayBuffer) {
    return stableSerialize(new Uint8Array(value));
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableSerialize(entry)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .filter((key) => record[key] !== undefined && typeof record[key] !== "function")
    .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
    .join(",")}}`;
}

export function fingerprintCompactionMessages(
  messages: readonly ModelMessage[],
): string {
  return createHash("sha256").update(stableSerialize(messages)).digest("hex");
}

function rememberEntry(entry: BackgroundCompactionEntry): void {
  if (backgroundCompactions.has(entry.sessionId)) {
    backgroundCompactions.delete(entry.sessionId);
  } else if (backgroundCompactions.size >= MAX_BACKGROUND_COMPACTIONS) {
    const oldest = backgroundCompactions.keys().next().value;
    if (oldest !== undefined) backgroundCompactions.delete(oldest);
  }
  backgroundCompactions.set(entry.sessionId, entry);
}

export function takeBackgroundCompaction(
  sessionId: string,
): BackgroundCompactionOutcome | undefined {
  const entry = backgroundCompactions.get(sessionId);
  if (entry?.status !== "ready") return undefined;
  backgroundCompactions.delete(sessionId);
  return entry;
}

export function dropBackgroundCompaction(sessionId: string): void {
  backgroundCompactions.delete(sessionId);
}

/**
 * Gives an already running detached pass one short scheduler grace period to
 * publish its result. A still-running summarizer loses this race immediately;
 * the turn then proceeds on the old history as required.
 */
export async function settleBackgroundCompaction(
  sessionId: string,
  timeoutMs = 25,
): Promise<void> {
  const entry = backgroundCompactions.get(sessionId);
  if (entry?.status !== "pending") return;
  await Promise.race([
    entry.promise,
    new Promise<void>((resolve) => {
      setTimeout(resolve, timeoutMs);
    }),
  ]);
}

function gatewayAttributionHeaders(
  model: LanguageModel,
  runtimeIdentity: ToolLoopHarnessConfig["runtimeIdentity"],
): Record<string, string> | undefined {
  const providerHeaders = resolveProviderHeaders(model);
  if (providerHeaders === undefined) return undefined;

  const title = runtimeIdentity?.agentName ?? runtimeIdentity?.agentId;
  const deploymentHost =
    process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
  const referer = deploymentHost ? `https://${deploymentHost}` : undefined;

  const headers: Record<string, string> = { ...providerHeaders };
  if (title) headers["x-title"] = title;
  if (referer) headers["http-referer"] = referer;
  return headers;
}

/**
 * Starts one detached compaction pass over an immutable snapshot of the
 * durable history. The caller never awaits the pass: a later step applies the
 * prepared replacement only when the snapshot is still the prefix of the
 * then-current history.
 */
export function startBackgroundCompaction(input: {
  readonly auth: SessionAuthContext | null;
  readonly historyProjector?: HistoryViewProjector;
  readonly inputTokenCount: number;
  readonly manualRequested: boolean;
  readonly messages: readonly ModelMessage[];
  readonly model: LanguageModel;
  readonly onReady?: (
    outcome: Readonly<BackgroundCompactionOutcome>,
  ) => Promise<void>;
  readonly resolveModel: ToolLoopHarnessConfig["resolveModel"];
  readonly runtimeIdentity?: ToolLoopHarnessConfig["runtimeIdentity"];
  readonly session: HarnessSession;
}): { readonly inputTokenCount: number; readonly modelId: string } | undefined {
  const existing = backgroundCompactions.get(input.session.sessionId);
  if (existing?.status === "pending" || existing?.status === "ready") {
    return undefined;
  }

  const snapshot = [...input.messages];
  const modelReference = requireSessionModelReference(input.session);
  const entry: BackgroundCompactionEntry = {
    inputTokenCount: input.inputTokenCount,
    manualRequested: input.manualRequested,
    modelId: modelReference.id,
    rejected: false,
    sessionId: input.session.sessionId,
    snapshotHash: fingerprintCompactionMessages(snapshot),
    snapshotLength: snapshot.length,
    status: "pending",
  };
  rememberEntry(entry);

  entry.promise = (async () => {
    try {
      const compaction = await resolveCompactionModel({
        compactionModelReference: input.session.agent.compactionModelReference,
        model: input.model,
        modelReference,
        resolveModel: input.resolveModel,
      });
      const compactionModelReference =
        input.session.agent.compactionModelReference ?? modelReference;
      const providerOptions = mergeProviderSafetyIdentifier(
        compactionModelReference,
        compaction.providerOptions,
        input.auth,
      ) as Parameters<typeof compactMessages>[3];
      const canonical = canonicalizeMemoryRecords(snapshot);
      const ordinary =
        input.historyProjector?.({
          messages: canonical.ordinary,
          state: input.session.state,
        }) ?? canonical.ordinary;
      const compactedOrdinary = await compactMessages(
        [...ordinary],
        compaction.model,
        input.session.compaction,
        providerOptions,
        undefined,
        gatewayAttributionHeaders(compaction.model, input.runtimeIdentity),
        undefined,
      );
      entry.compactedMessages =
        compactedOrdinary === null
          ? undefined
          : [...canonical.memory, ...compactedOrdinary];
      entry.rejected = compactedOrdinary === null;
      try {
        entry.modelId = formatLanguageModelGatewayId(compaction.model);
      } catch {
        entry.modelId = compactionModelReference.id;
      }
      entry.status = "ready";
      if (input.onReady !== undefined) {
        try {
          await input.onReady({
            compactedMessages: entry.compactedMessages,
            inputTokenCount: entry.inputTokenCount,
            manualRequested: entry.manualRequested,
            modelId: entry.modelId,
            rejected: entry.rejected,
            sessionId: entry.sessionId,
            snapshotHash: entry.snapshotHash,
            snapshotLength: entry.snapshotLength,
          });
        } catch (error) {
          log.error("Background compaction completion event failed.", {
            error,
            sessionId: input.session.sessionId,
          });
        }
      }
    } catch (error) {
      entry.error = error;
      entry.status = "failed";
      log.error("Background compaction failed; the next step may retry it.", {
        error,
        sessionId: input.session.sessionId,
      });
    }
  })();

  return { inputTokenCount: entry.inputTokenCount, modelId: entry.modelId };
}
