// Модель вендора antigravity: Iva запускает официальный немодифицированный `agy acp`
// по stdio JSON-RPC 2.0 (ACP v1) и реализует LanguageModelV4 без перехвата HTTP и
// без извлечения OAuth-токенов (Google Antigravity Terms, clause 6).
//
// Инварианты жизненного цикла сессии (specs/AcpSessionLifecycle.tla):
//   1. SingleActiveTurn — вызовы с общим logical sessionId сериализуются через
//      асинхронную очередь замков и никогда не накладываются на одну ACP-сессию.
//   2. Durable session mapping — для интерактивных ходов пара
//      `eveSessionId -> { acpSessionId, model, thoughtLevel, updatedAt }` хранится в
//      `${dataDir}/acp-sessions.json` через writeFileAtomicSync (не более 100 свежих).
//   3. ResumeFallback — отказ `session/resume` (протухшая или удалённая сессия)
//      автоматически откатывается на свежий `session/new` с системными инструкциями и
//      компактной историей из prompt, обновляя запись на диске.
//   4. Ephemeral calls — вызовы без sessionId или с `responseFormat.type === "json"`
//      идут через одноразовый `session/new -> session/prompt -> session/close`.
//   5. Cancellation — на abortSignal уходит официальный `session/cancel`, после
//      короткой паузы (1500 мс) снимается вся detached-группа процесса (`SIGTERM -> SIGKILL`).

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type {
  JSONObject,
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4FinishReason,
  LanguageModelV4Message,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
  LanguageModelV4Usage,
  SharedV4FileData,
  SharedV4Warning,
} from "@ai-sdk/provider";
import {
  MAX_ATTACHED_IMAGE_BYTES,
  MAX_ATTACHED_IMAGES,
  MAX_IMAGE_BYTES,
} from "./attachment-ref.ts";
import { dataDir as defaultDataDir } from "./data-dir.ts";
import { writeFileAtomicSync } from "./fs-atomic.ts";
import { generateViaStream } from "./generate-via-stream.ts";

export const ACP_PROTOCOL_VERSION = 1;
export const ANTIGRAVITY_PROVIDER_ID = "iva-antigravity";
export const ACP_SESSIONS_FILENAME = "acp-sessions.json";
export const MAX_PERSISTED_ACP_SESSIONS = 100;

const DEFAULT_PROMPT_TIMEOUT_MS = 300_000;
const DEFAULT_CONTROL_TIMEOUT_MS = 20_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 3_000;
const DEFAULT_CANCEL_GRACE_MS = 1_500;
const DEFAULT_EXIT_GRACE_MS = 1_000;
const MAX_STDERR_CHARS = 8_000;
const MAX_HISTORY_MESSAGES = 24;
const MAX_HISTORY_CHARS = 24_000;

type JsonRecord = Record<string, unknown>;

export type AcpPermissionProfile = "autonomous" | "sandbox" | "default";
export type AcpThinkingEffort = "low" | "medium" | "high" | "xhigh";

export type AcpMcpEnvEntry = {
  readonly name: string;
  readonly value: string;
};

export type AcpMcpServer = {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly AcpMcpEnvEntry[];
};

export type AcpMcpServersOption =
  | readonly AcpMcpServer[]
  | (() => readonly AcpMcpServer[] | Promise<readonly AcpMcpServer[]>);

export type AcpImageBlock = {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
};

export type AcpTextBlock = {
  readonly type: "text";
  readonly text: string;
};

export type AcpPromptBlock = AcpTextBlock | AcpImageBlock;

export type CompactHistoryImage = {
  readonly data: Uint8Array | string;
  readonly mimeType: string;
};

export type CompactHistoryEntry = {
  readonly role: "user" | "assistant" | "tool";
  readonly text: string;
  readonly images?: readonly CompactHistoryImage[];
};

export type ExtractedPromptParts = {
  readonly systemPrompt: string;
  readonly latestUserText: string;
  readonly latestUserImages: readonly AcpImageBlock[];
  readonly history: readonly CompactHistoryEntry[];
  readonly conversationEntries: readonly CompactHistoryEntry[];
  readonly compactHistoryText: string;
};

export type AcpSessionRecord = {
  readonly acpSessionId: string;
  readonly model: string;
  readonly thoughtLevel?: string;
  readonly compactionEpoch?: number;
  readonly pendingCheckpointSummary?: string;
  readonly lastPeakInputTokens?: number;
  readonly systemPromptHash?: string;
  readonly updatedAt: string;
};

export type AcpUsage = {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly thoughtTokens?: number;
  readonly totalTokens?: number;
};

export type AntigravityAcpModelOptions = {
  /** Logical eve session ID; enables durable ACP session reuse and per-session serialization. */
  readonly sessionId?: string;
  /** Optional thinking effort (`low` | `medium` | `high` | `xhigh`). */
  readonly thinkingEffort?: AcpThinkingEffort;
  /** Optional MCP servers (or lazy factory) forwarded via official `mcpServers` on `session/new` and `session/resume`. */
  readonly mcpServers?: AcpMcpServersOption;
  /** Working directory for `agy acp` sessions (defaults to `process.cwd()`). */
  readonly cwd?: string;
  /** Directory storing `acp-sessions.json` (defaults to `dataDir()`). */
  readonly dataDir?: string;
  /** Optional pre-built session store instance (overrides `dataDir`). */
  readonly sessionStore?: AcpSessionStore;
  /** Permission profile (`autonomous` | `sandbox` | `default`), defaults to `ANTIGRAVITY_PERMISSIONS` env or `"autonomous"`. */
  readonly permissions?: AcpPermissionProfile;
  /** Override `agy` binary path/command (otherwise resolved via `ANTIGRAVITY_COMMAND` / `AGY_COMMAND` / PATH / common bin dirs). */
  readonly command?: string;
  /** Extra arguments placed before `acp` (useful for tests or wrapper commands). */
  readonly baseArgs?: readonly string[];
  /** Override inherited env passed to `buildAcpChildEnv` (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Pass `--disable-telemetry` to `agy acp`. */
  readonly disableTelemetry?: boolean;
  /** Extra `--add-dir` paths passed to `agy acp`. */
  readonly addDirs?: readonly string[];
  /** Timeout for `session/prompt` in milliseconds (default 300_000). */
  readonly promptTimeoutMs?: number;
  /** Timeout for control RPCs (`initialize`, `session/new`, `session/resume`, `session/set_config_option`) in ms (default 20_000). */
  readonly controlTimeoutMs?: number;
  /** Grace period after `session/cancel` before SIGTERM/SIGKILL (default 1_500ms). */
  readonly cancelGraceMs?: number;
  /** Grace period between SIGTERM and SIGKILL on process shutdown (default 1_000ms). */
  readonly exitGraceMs?: number;
  /** Durable compaction epoch from Iva session store (or lazy getter); forces fresh session/new when incremented. */
  readonly compactionEpoch?: number | (() => number | undefined);
  /** Per-request input-token threshold above which the ACP session rotates cleanly (default 250_000). */
  readonly compactionThresholdTokens?: number;
  /** Structured side-channel callback for ACP tool_call/plan progress (T3 Code pattern). */
  readonly onProgress?: (
    label: string,
    phase: "started" | "completed" | "failed",
    meta?: { readonly callId?: string; readonly waitMs?: number },
  ) => void;
  /** Override Antigravity brain directory for subagent liveness checks (tests only). */
  readonly brainDir?: string;
  /** Poll interval for tracked subagent transcript progress in ms (default 30_000). */
  readonly subagentPollMs?: number;
};

const VALID_PERMISSIONS: ReadonlySet<string> = new Set([
  "autonomous",
  "sandbox",
  "default",
]);

const VALID_THINKING_EFFORTS: ReadonlySet<string> = new Set([
  "low",
  "medium",
  "high",
  "xhigh",
]);

const SAMPLING_FIELDS = [
  "temperature",
  "topP",
  "topK",
  "presencePenalty",
  "frequencyPenalty",
  "seed",
  "stopSequences",
] as const;

const EXACT_CHILD_ENV_KEYS: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "TERM",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
]);

export class AntigravityAcpError extends Error {
  override readonly name = "AntigravityAcpError";
  readonly code?: number;
  readonly authRequired: boolean;
  readonly isRetryable: boolean;

  constructor(
    message: string,
    options?: {
      readonly code?: number;
      readonly authRequired?: boolean;
      readonly retryable?: boolean;
      readonly cause?: unknown;
    },
  ) {
    super(
      message,
      options?.cause === undefined ? undefined : { cause: options.cause },
    );
    this.code = options?.code;
    this.authRequired = options?.authRequired ?? false;
    this.isRetryable = options?.retryable ?? false;
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function isAllowlistedEnvKey(key: string): boolean {
  return (
    EXACT_CHILD_ENV_KEYS.has(key) ||
    key.startsWith("LC_") ||
    key.startsWith("XDG_")
  );
}

/**
 * Strict allowlist environment for the `agy acp` child process.
 * Never leaks Telegram tokens, Anthropic/OpenAI/OpenRouter keys, or other host secrets.
 */
export function buildAcpChildEnv(
  inherited: Readonly<Record<string, string | undefined>> = process.env,
  extraPathEntries: readonly string[] = [],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(inherited)) {
    if (
      key !== "PATH" &&
      isAllowlistedEnvKey(key) &&
      typeof value === "string" &&
      value.length > 0
    ) {
      out[key] = value;
    }
  }

  const pathEntries: string[] = [];
  const pushPath = (entry: string | undefined): void => {
    const trimmed = (entry ?? "").trim();
    if (trimmed.length > 0 && !pathEntries.includes(trimmed)) {
      pathEntries.push(trimmed);
    }
  };

  for (const entry of (inherited.PATH ?? "").split(delimiter)) {
    pushPath(entry);
  }
  const home = (inherited.HOME ?? "").trim();
  if (home.length > 0) {
    pushPath(join(home, ".local", "bin"));
  }
  pushPath(dirname(process.execPath));
  for (const entry of extraPathEntries) {
    pushPath(entry);
  }
  if (pathEntries.length > 0) {
    out.PATH = pathEntries.join(delimiter);
  }
  return out;
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the official `agy` CLI binary without invoking a shell.
 */
export function resolveAntigravityBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
  commandOverride?: string,
): { readonly command: string; readonly extraPathEntries: readonly string[] } {
  const explicit = (
    commandOverride ??
    env.ANTIGRAVITY_COMMAND ??
    env.AGY_COMMAND ??
    ""
  ).trim();
  if (explicit.length > 0) {
    return { command: explicit, extraPathEntries: [] };
  }

  const pathDirs = (env.PATH ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  for (const dir of pathDirs) {
    const candidate = join(dir, "agy");
    if (isExecutableFile(candidate)) {
      return { command: candidate, extraPathEntries: [] };
    }
  }

  const home = (env.HOME ?? "").trim();
  const fallbackDirs = [
    ...(home
      ? [join(home, ".local", "bin"), join(home, ".antigravity", "bin")]
      : []),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ];

  for (const dir of fallbackDirs) {
    const candidate = join(dir, "agy");
    if (isExecutableFile(candidate)) {
      return { command: candidate, extraPathEntries: [dir] };
    }
  }

  return { command: "agy", extraPathEntries: [] };
}

function parsePermissionProfile(
  explicit: AcpPermissionProfile | undefined,
  env: Readonly<Record<string, string | undefined>>,
): AcpPermissionProfile {
  if (explicit !== undefined) return explicit;
  const raw = (env.ANTIGRAVITY_PERMISSIONS ?? "").trim().toLowerCase();
  if (raw.length === 0) return "autonomous";
  if (VALID_PERMISSIONS.has(raw)) return raw as AcpPermissionProfile;
  throw new AntigravityAcpError(
    `Invalid ANTIGRAVITY_PERMISSIONS ${JSON.stringify(env.ANTIGRAVITY_PERMISSIONS)}; expected one of: autonomous, sandbox, default`,
  );
}

function resolveThinkingEffort(
  explicit: AcpThinkingEffort | undefined,
  callReasoning: LanguageModelV4CallOptions["reasoning"],
): AcpThinkingEffort | undefined {
  if (explicit !== undefined) return explicit;
  if (
    typeof callReasoning === "string" &&
    VALID_THINKING_EFFORTS.has(callReasoning)
  ) {
    return callReasoning as AcpThinkingEffort;
  }
  return undefined;
}

function buildAcpArgs(
  baseArgs: readonly string[],
  permissions: AcpPermissionProfile,
  disableTelemetry: boolean,
  addDirs: readonly string[],
): string[] {
  const args = [...baseArgs, "acp"];
  if (permissions === "autonomous") {
    args.push("--dangerously-skip-permissions");
  } else if (permissions === "sandbox") {
    args.push("--sandbox");
  }
  if (disableTelemetry) {
    args.push("--disable-telemetry");
  }
  for (const dir of addDirs) {
    args.push("--add-dir", dir);
  }
  return args;
}

function ensureDirectory(candidate: string): string {
  const resolved = isAbsolute(candidate) ? candidate : resolve(candidate);
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(resolved);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new AntigravityAcpError(
      `Antigravity ACP cwd does not exist or is unreadable (${resolved}): ${detail}`,
      { cause: error },
    );
  }
  if (!stats.isDirectory()) {
    throw new AntigravityAcpError(
      `Antigravity ACP cwd is not a directory: ${resolved}`,
    );
  }
  return resolved;
}

// ─── Prompt Extraction ───────────────────────────────────────────────────────

function base64FromFileData(mediaType: string, data: SharedV4FileData): string {
  if (data.type !== "data") {
    throw new AntigravityAcpError(
      `Antigravity ACP accepts inline image data only (got ${data.type} for ${mediaType})`,
    );
  }
  const raw = data.data;
  if (typeof raw === "string") {
    return raw.replace(/^data:[^,]*;base64,/u, "");
  }
  if (raw instanceof Uint8Array) {
    return Buffer.from(raw).toString("base64");
  }
  throw new AntigravityAcpError(
    `Antigravity ACP image payload must be bytes or base64 text`,
  );
}

function extractUserMessageContent(
  content: Extract<LanguageModelV4Message, { role: "user" }>["content"],
  imageHandling: "latest" | "history",
): { readonly text: string; readonly images: readonly CompactHistoryImage[] } {
  const textParts: string[] = [];
  const images: CompactHistoryImage[] = [];
  for (const part of content) {
    if (part.type === "text") {
      if (part.text.length > 0) textParts.push(part.text);
    } else if (part.type === "file") {
      const mimeType = part.mediaType.trim();
      if (mimeType.toLowerCase().startsWith("image/")) {
        if (imageHandling === "latest") {
          images.push({
            data: base64FromFileData(mimeType, part.data),
            mimeType,
          });
        } else if (part.data.type === "data") {
          images.push({
            data: part.data.data,
            mimeType,
          });
        }
        if (imageHandling === "history") {
          textParts.push(`[image: ${mimeType}]`);
        }
      } else if (part.data.type === "text" && part.data.text.length > 0) {
        const label = part.filename ? `[file: ${part.filename}]\n` : "";
        textParts.push(`${label}${part.data.text}`);
      }
    }
  }
  return { text: textParts.join("\n"), images };
}

function compactHistoryImageToAcpImageBlock(
  image: CompactHistoryImage,
): AcpImageBlock {
  return {
    type: "image",
    data: base64FromFileData(image.mimeType, {
      type: "data",
      data: image.data,
    }),
    mimeType: image.mimeType,
  };
}

function compactHistoryImageByteLength(image: CompactHistoryImage): number {
  if (image.data instanceof Uint8Array) return image.data.byteLength;
  const base64 = image.data.replace(/^data:[^,]*;base64,/u, "");
  return Buffer.byteLength(base64, "base64");
}

function extractAssistantMessageText(
  content: Extract<LanguageModelV4Message, { role: "assistant" }>["content"],
): string {
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === "text" && part.text.length > 0) {
      parts.push(part.text);
    } else if (part.type === "tool-call") {
      const serialized =
        typeof part.input === "string"
          ? part.input
          : JSON.stringify(part.input ?? {});
      parts.push(`[tool-call ${part.toolName}: ${serialized}]`);
    }
  }
  return parts.join("\n");
}

function extractToolMessageText(
  content: Extract<LanguageModelV4Message, { role: "tool" }>["content"],
): string {
  const parts: string[] = [];
  for (const part of content) {
    if (part.type !== "tool-result") continue;
    const output = part.output;
    let body: string;
    if (output.type === "text" || output.type === "error-text") {
      body = output.value;
    } else if (output.type === "json" || output.type === "error-json") {
      body = JSON.stringify(output.value);
    } else if (output.type === "execution-denied") {
      body = output.reason ?? "Denied";
    } else {
      body = output.value
        .map((item) =>
          item.type === "text" ? (item.text ?? "") : `[${item.type}]`,
        )
        .filter((s) => s.length > 0)
        .join("\n");
    }
    if (body.length > 0) {
      parts.push(`[tool-result ${part.toolName}: ${body}]`);
    }
  }
  return parts.join("\n");
}

function compactHistoryEntryFromMessage(
  message: Exclude<LanguageModelV4Message, { role: "system" }>,
): CompactHistoryEntry | undefined {
  if (message.role === "user") {
    const { text, images } = extractUserMessageContent(
      message.content,
      "history",
    );
    if (text.length === 0) return undefined;
    return {
      role: "user",
      text,
      ...(images.length > 0 ? { images } : {}),
    };
  }
  if (message.role === "assistant") {
    const text = extractAssistantMessageText(message.content);
    return text.length > 0 ? { role: "assistant", text } : undefined;
  }
  const text = extractToolMessageText(message.content);
  return text.length > 0 ? { role: "tool", text } : undefined;
}

function isCompactHistoryEntry(
  entry: CompactHistoryEntry | undefined,
): entry is CompactHistoryEntry {
  return entry !== undefined;
}

function formatHistoryEntry(entry: CompactHistoryEntry): string {
  const speaker =
    entry.role === "user"
      ? "User"
      : entry.role === "assistant"
        ? "Assistant"
        : "Tool";
  return `${speaker}: ${entry.text}`;
}

function wrapFormattedHistory(lines: readonly string[]): string {
  if (lines.length === 0) return "";
  return `<conversation_history>\n${lines.join("\n\n")}\n</conversation_history>`;
}

function formatCompactHistory(entries: readonly CompactHistoryEntry[]): string {
  if (entries.length === 0) return "";
  const recent = entries.slice(-MAX_HISTORY_MESSAGES);
  const formatted: string[] = [];
  let totalChars = 0;
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const line = formatHistoryEntry(recent[index]);
    if (
      formatted.length > 0 &&
      totalChars + line.length + 1 > MAX_HISTORY_CHARS
    ) {
      break;
    }
    formatted.push(line);
    totalChars += line.length + 1;
  }
  formatted.reverse();
  return wrapFormattedHistory(formatted);
}

function formatCompleteHistory(
  entries: readonly CompactHistoryEntry[],
): string {
  return wrapFormattedHistory(entries.map(formatHistoryEntry));
}

/**
 * Splits a `LanguageModelV4Prompt` into:
 * - `systemPrompt` (for official `_meta.antigravity.systemPrompt.append` on `session/new`)
 * - `latestUserText` & `latestUserImages` (trailing user turn for `session/prompt`)
 * - `history` & `compactHistoryText` (prior messages for fresh `session/new` / ResumeFallback)
 */
export function extractPromptParts(
  prompt: LanguageModelV4Prompt,
): ExtractedPromptParts {
  const systemSections: string[] = [];
  const nonSystem: Exclude<LanguageModelV4Message, { role: "system" }>[] = [];

  for (const message of prompt) {
    if (message.role === "system") {
      if (message.content.length > 0) {
        systemSections.push(message.content);
      }
    } else {
      nonSystem.push(message);
    }
  }

  // Group contiguous trailing user messages as the latest user turn (covers
  // fresh time/daily context prepended as a separate user message before the user's text).
  let trailingStart = nonSystem.length;
  if (nonSystem.length > 0) {
    const lastRole = nonSystem[nonSystem.length - 1].role;
    if (lastRole === "user" || lastRole === "tool") {
      trailingStart = nonSystem.length - 1;
      while (
        trailingStart > 0 &&
        nonSystem[trailingStart - 1].role === lastRole
      ) {
        trailingStart -= 1;
      }
    }
  }

  const entriesByIndex = nonSystem.map((message) =>
    compactHistoryEntryFromMessage(message),
  );
  const history = entriesByIndex
    .slice(0, trailingStart)
    .filter(isCompactHistoryEntry);
  const conversationEntries = entriesByIndex.filter(isCompactHistoryEntry);

  const latestTexts: string[] = [];
  const latestImages: AcpImageBlock[] = [];
  for (let index = trailingStart; index < nonSystem.length; index += 1) {
    const message = nonSystem[index];
    if (message.role === "user") {
      const { text, images } = extractUserMessageContent(
        message.content,
        "latest",
      );
      if (text.length > 0) latestTexts.push(text);
      latestImages.push(...images.map(compactHistoryImageToAcpImageBlock));
    } else if (message.role === "tool") {
      const text = extractToolMessageText(message.content);
      if (text.length > 0) latestTexts.push(text);
    }
  }

  return {
    systemPrompt: systemSections.join("\n\n"),
    latestUserText: latestTexts.join("\n\n"),
    latestUserImages: latestImages,
    history,
    conversationEntries,
    compactHistoryText: formatCompactHistory(history),
  };
}

function buildJsonFormatInstructions(
  responseFormat: Extract<
    NonNullable<LanguageModelV4CallOptions["responseFormat"]>,
    { type: "json" }
  >,
): string {
  const lines = [
    "Respond with a single valid JSON value only.",
    "Do not wrap the response in markdown code fences, prose, or extra commentary.",
  ];
  if (responseFormat.name) {
    lines.push(`Output name: ${responseFormat.name}`);
  }
  if (responseFormat.description) {
    lines.push(`Output description: ${responseFormat.description}`);
  }
  if (responseFormat.schema !== undefined) {
    lines.push(
      `The JSON output MUST strictly conform to this JSON Schema:\n${JSON.stringify(responseFormat.schema, null, 2)}`,
    );
  }
  return lines.join("\n");
}

function buildPromptBlocks(
  extracted: ExtractedPromptParts,
  options: {
    readonly includeHistory: boolean;
    readonly historyText?: string;
    readonly historyImages?: readonly AcpImageBlock[];
    readonly responseFormat?: LanguageModelV4CallOptions["responseFormat"];
  },
): AcpPromptBlock[] {
  const sections: string[] = [];
  const historyText = options.historyText ?? extracted.compactHistoryText;
  if (options.includeHistory && historyText.length > 0) {
    sections.push(historyText);
  }
  if (extracted.latestUserText.length > 0) {
    sections.push(extracted.latestUserText);
  }
  if (options.responseFormat?.type === "json") {
    sections.push(buildJsonFormatInstructions(options.responseFormat));
  }

  const blocks: AcpPromptBlock[] = [];
  const combinedText = sections.join("\n\n");
  if (combinedText.length > 0) {
    blocks.push({ type: "text", text: combinedText });
  }
  blocks.push(...(options.historyImages ?? []));
  blocks.push(...extracted.latestUserImages);

  if (blocks.length === 0) {
    throw new AntigravityAcpError(
      "Antigravity ACP prompt requires at least one non-empty text or image block",
    );
  }
  return blocks;
}

// ─── Durable Session Store ───────────────────────────────────────────────────

type PersistedSessionsFile = {
  readonly version: 1;
  readonly sessions: Record<string, AcpSessionRecord>;
};

function parsePersistedSessions(
  rawText: string,
): Record<string, AcpSessionRecord> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {};
  }
  if (!isRecord(parsed) || !isRecord(parsed.sessions)) return {};
  const result: Record<string, AcpSessionRecord> = {};
  for (const [eveSessionId, entry] of Object.entries(parsed.sessions)) {
    if (!isRecord(entry)) continue;
    const acpSessionId = asString(entry.acpSessionId);
    const model = asString(entry.model);
    const updatedAt = asString(entry.updatedAt);
    if (!acpSessionId || !model || !updatedAt) continue;
    const thoughtLevel = asString(entry.thoughtLevel);
    const compactionEpoch = asNonNegativeInt(entry.compactionEpoch);
    const pendingCheckpointSummary = asString(entry.pendingCheckpointSummary);
    const lastPeakInputTokens = asNonNegativeInt(entry.lastPeakInputTokens);
    const systemPromptHash = asString(entry.systemPromptHash);
    result[eveSessionId] = {
      acpSessionId,
      model,
      ...(thoughtLevel !== undefined ? { thoughtLevel } : {}),
      ...(compactionEpoch !== undefined ? { compactionEpoch } : {}),
      ...(pendingCheckpointSummary !== undefined
        ? { pendingCheckpointSummary }
        : {}),
      ...(lastPeakInputTokens !== undefined ? { lastPeakInputTokens } : {}),
      ...(systemPromptHash !== undefined ? { systemPromptHash } : {}),
      updatedAt,
    };
  }
  return result;
}

function pruneSessions(
  sessions: Record<string, AcpSessionRecord>,
  maxEntries: number,
): Record<string, AcpSessionRecord> {
  const entries = Object.entries(sessions);
  if (entries.length <= maxEntries) return sessions;
  entries.sort((left, right) => {
    const leftTime = Date.parse(left[1].updatedAt);
    const rightTime = Date.parse(right[1].updatedAt);
    const leftSafe = Number.isNaN(leftTime) ? 0 : leftTime;
    const rightSafe = Number.isNaN(rightTime) ? 0 : rightTime;
    return rightSafe - leftSafe;
  });
  const pruned: Record<string, AcpSessionRecord> = {};
  for (const [key, record] of entries.slice(0, maxEntries)) {
    pruned[key] = record;
  }
  return pruned;
}

/**
 * Durable `eveSessionId -> AcpSessionRecord` mapping persisted atomically
 * in `${dataDir}/acp-sessions.json` via `writeFileAtomicSync`.
 */
export class AcpSessionStore {
  readonly filePath: string;
  private readonly maxEntries: number;

  constructor(filePath: string, options?: { readonly maxEntries?: number }) {
    this.filePath = filePath;
    this.maxEntries = Math.max(
      1,
      options?.maxEntries ?? MAX_PERSISTED_ACP_SESSIONS,
    );
  }

  private readAll(): Record<string, AcpSessionRecord> {
    try {
      const content = readFileSync(this.filePath, "utf8");
      return parsePersistedSessions(content);
    } catch {
      return {};
    }
  }

  private writeAll(sessions: Record<string, AcpSessionRecord>): void {
    const payload: PersistedSessionsFile = {
      version: 1,
      sessions: pruneSessions(sessions, this.maxEntries),
    };
    writeFileAtomicSync(
      this.filePath,
      `${JSON.stringify(payload, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  get(eveSessionId: string): AcpSessionRecord | undefined {
    const sessions = this.readAll();
    return sessions[eveSessionId];
  }

  set(
    eveSessionId: string,
    record: Omit<AcpSessionRecord, "updatedAt"> & {
      readonly updatedAt?: string;
    },
  ): AcpSessionRecord {
    const sessions = this.readAll();
    const saved: AcpSessionRecord = {
      acpSessionId: record.acpSessionId,
      model: record.model,
      ...(record.thoughtLevel !== undefined && record.thoughtLevel.length > 0
        ? { thoughtLevel: record.thoughtLevel }
        : {}),
      ...(record.compactionEpoch !== undefined
        ? { compactionEpoch: record.compactionEpoch }
        : {}),
      ...(record.pendingCheckpointSummary !== undefined &&
      record.pendingCheckpointSummary.length > 0
        ? { pendingCheckpointSummary: record.pendingCheckpointSummary }
        : {}),
      ...(record.lastPeakInputTokens !== undefined
        ? { lastPeakInputTokens: record.lastPeakInputTokens }
        : {}),
      ...(record.systemPromptHash !== undefined &&
      record.systemPromptHash.length > 0
        ? { systemPromptHash: record.systemPromptHash }
        : {}),
      updatedAt: record.updatedAt ?? new Date().toISOString(),
    };
    sessions[eveSessionId] = saved;
    this.writeAll(sessions);
    return saved;
  }

  delete(eveSessionId: string): boolean {
    const sessions = this.readAll();
    if (!(eveSessionId in sessions)) return false;
    delete sessions[eveSessionId];
    this.writeAll(sessions);
    return true;
  }

  list(): Readonly<Record<string, AcpSessionRecord>> {
    return this.readAll();
  }
}

const storeCache = new Map<string, AcpSessionStore>();

function resolveSessionStore(
  options: AntigravityAcpModelOptions,
): AcpSessionStore {
  if (options.sessionStore !== undefined) return options.sessionStore;
  const dir = options.dataDir ?? defaultDataDir();
  const filePath = join(dir, ACP_SESSIONS_FILENAME);
  let store = storeCache.get(filePath);
  if (store === undefined) {
    store = new AcpSessionStore(filePath);
    storeCache.set(filePath, store);
  }
  return store;
}

// ─── Per-Session Serialization (SingleActiveTurn) ────────────────────────────

const sessionQueues = new Map<string, Promise<void>>();

function abortReasonOf(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) return reason;
  return new AntigravityAcpError("Antigravity ACP turn was aborted");
}

async function acquireSessionTurnLock(
  sessionId: string,
  signal?: AbortSignal,
): Promise<() => void> {
  if (signal?.aborted === true) {
    throw abortReasonOf(signal);
  }

  let releaseGate!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    releaseGate = resolveGate;
  });

  const previous = sessionQueues.get(sessionId) ?? Promise.resolve();
  // `tail` always waits for `previous` before `gate`, so aborting while waiting
  // never lets a later queued turn bypass the still-active turn.
  const tail = previous.then(() => gate);
  sessionQueues.set(sessionId, tail);

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    releaseGate();
    if (sessionQueues.get(sessionId) === tail) {
      sessionQueues.delete(sessionId);
    }
  };

  if (signal === undefined) {
    await previous;
    return release;
  }

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortReasonOf(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    await Promise.race([previous, aborted]);
  } catch (error) {
    release();
    throw error;
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }

  if (signal.aborted) {
    release();
    throw abortReasonOf(signal);
  }

  return release;
}

// ─── ACP JSON-RPC 2.0 Subprocess ─────────────────────────────────────────────

type PendingRpc = {
  readonly id: number;
  readonly method: string;
  readonly timeoutMs: number;
  readonly resetOnActivity: boolean;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  waitUntilMs?: number;
};

function isAuthRequiredError(code: unknown, message: string): boolean {
  return (
    code === -32000 &&
    /auth(?:entication)?\s+required|sign\s*in|not\s+logged\s+in/iu.test(message)
  );
}

function authHelpMessage(rawMessage: string): string {
  return (
    `Antigravity ACP requires authentication (${rawMessage}). ` +
    `Run: agy acp --login (or set GEMINI_API_KEY).`
  );
}

const activeProcesses = new Set<AcpProcess>();

class AcpProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly permissions: AcpPermissionProfile;
  private readonly exitGraceMs: number;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");
  private nextId = 1;
  private stdoutBuffer = "";
  private stderrTail = "";
  private closed = false;
  private exited = false;
  private exitError: Error | null = null;
  private onNotification: ((method: string, params: unknown) => void) | null =
    null;
  permissionDenials = 0;

  constructor(params: {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly permissions: AcpPermissionProfile;
    readonly exitGraceMs: number;
  }) {
    this.permissions = params.permissions;
    this.exitGraceMs = params.exitGraceMs;
    const detached = process.platform !== "win32";
    this.child = spawn(params.command, [...params.args], {
      cwd: params.cwd,
      env: { ...params.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached,
    });
    activeProcesses.add(this);

    this.child.stdin.on("error", () => undefined);
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.handleStdout(this.stdoutDecoder.write(chunk));
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      const text = this.stderrDecoder.write(chunk);
      this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_CHARS);
    });
    this.child.on("error", (error: NodeJS.ErrnoException) => {
      const message =
        error.code === "ENOENT"
          ? `Antigravity CLI (${params.command}) was not found on PATH. Install it from https://antigravity.google/download or set ANTIGRAVITY_COMMAND.`
          : `Failed to start ${params.command} acp: ${error.message}`;
      this.failAll(
        new AntigravityAcpError(message, {
          retryable: false,
          cause: error,
        }),
      );
    });
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      activeProcesses.delete(this);
      const trailing = this.stdoutDecoder.end();
      if (trailing.length > 0) this.handleStdout(trailing);
      if (!this.closed) {
        const tail = this.stderrTail.trim();
        const suffix = tail.length > 0 ? ` (stderr: ${tail.slice(-500)})` : "";
        this.failAll(
          new AntigravityAcpError(
            `Antigravity ACP server exited unexpectedly (code=${String(code)}, signal=${String(signal)})${suffix}`,
            { retryable: true },
          ),
        );
      }
    });
  }

  get isExited(): boolean {
    return this.exited;
  }

  setNotificationHandler(
    handler: ((method: string, params: unknown) => void) | null,
  ): void {
    this.onNotification = handler;
  }

  private failAll(error: Error): void {
    this.exitError = error;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }

  private writeMessage(payload: JsonRecord): void {
    if (this.exited || this.closed || !this.child.stdin.writable) {
      throw (
        this.exitError ??
        new AntigravityAcpError("Antigravity ACP process is not running", {
          retryable: true,
        })
      );
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    for (;;) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;

      const hasId =
        typeof parsed.id === "number" || typeof parsed.id === "string";
      const hasMethod = typeof parsed.method === "string";

      if (hasId && !hasMethod) {
        this.handleResponse(parsed);
      } else if (hasId && hasMethod) {
        this.touchActivity();
        this.handleServerRequest(
          parsed.id as number | string,
          parsed.method as string,
          parsed.params,
        );
      } else if (!hasId && hasMethod) {
        this.touchActivity();
        this.onNotification?.(parsed.method as string, parsed.params);
      }
    }
  }

  private handleResponse(message: JsonRecord): void {
    const id = typeof message.id === "number" ? message.id : Number(message.id);
    const entry = this.pending.get(id);
    if (entry === undefined) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);

    if (isRecord(message.error)) {
      const code =
        typeof message.error.code === "number" ? message.error.code : undefined;
      const rawMessage = asString(message.error.message) ?? "ACP RPC error";
      if (isAuthRequiredError(code, rawMessage)) {
        entry.reject(
          new AntigravityAcpError(authHelpMessage(rawMessage), {
            code,
            authRequired: true,
            retryable: false,
          }),
        );
      } else {
        entry.reject(
          new AntigravityAcpError(
            `ACP error (${code === undefined ? "unknown" : String(code)}): ${rawMessage}`,
            { code, retryable: false },
          ),
        );
      }
      return;
    }

    entry.resolve(message.result);
  }

  private handleServerRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): void {
    if (method === "session/request_permission") {
      const outcome = this.decidePermission(params);
      try {
        this.writeMessage({ jsonrpc: "2.0", id, result: { outcome } });
      } catch {
        /* process exiting */
      }
      return;
    }

    try {
      this.writeMessage({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `Client does not implement ${method}`,
        },
      });
    } catch {
      /* process exiting */
    }
  }

  private decidePermission(params: unknown): JsonRecord {
    const options =
      isRecord(params) && Array.isArray(params.options)
        ? params.options.filter(isRecord)
        : [];

    if (this.permissions === "autonomous") {
      const allow = options.find((opt) => {
        const kind = asString(opt.kind) ?? "";
        return kind === "allow_always" || kind === "allow_once";
      });
      const optionId = asString(allow?.optionId);
      if (optionId !== undefined) {
        return { outcome: "selected", optionId };
      }
    }

    this.permissionDenials += 1;
    const reject = options.find((opt) => {
      const kind = asString(opt.kind) ?? "";
      return kind === "reject_once" || kind === "reject_always";
    });
    const rejectId = asString(reject?.optionId);
    if (rejectId !== undefined) {
      return { outcome: "selected", optionId: rejectId };
    }
    return { outcome: "cancelled" };
  }

  private armTimer(
    id: number,
    method: string,
    timeoutMs: number,
    rejectPromise: (error: Error) => void,
  ): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.pending.delete(id);
      rejectPromise(
        new AntigravityAcpError(
          `Antigravity ACP ${method} timed out after ${String(Math.round(timeoutMs / 1000))}s`,
          { retryable: true },
        ),
      );
    }, timeoutMs);
    timer.unref();
    return timer;
  }

  touchActivity(extraWaitMs = 0): void {
    const now = Date.now();
    for (const entry of this.pending.values()) {
      if (!entry.resetOnActivity) continue;
      if (extraWaitMs > 0) {
        entry.waitUntilMs = Math.max(entry.waitUntilMs ?? 0, now + extraWaitMs);
      }
      const remainingWait =
        entry.waitUntilMs !== undefined && entry.waitUntilMs > now
          ? entry.waitUntilMs - now
          : 0;
      const nextTimeoutMs = Math.min(
        2_147_483_647,
        Math.max(entry.timeoutMs, remainingWait + entry.timeoutMs),
      );
      clearTimeout(entry.timer);
      entry.timer = this.armTimer(
        entry.id,
        entry.method,
        nextTimeoutMs,
        entry.reject,
      );
    }
  }

  request(
    method: string,
    params: JsonRecord,
    timeoutMs: number,
    options?: { readonly resetOnActivity?: boolean },
  ): Promise<unknown> {
    if (this.exitError !== null) return Promise.reject(this.exitError);
    const id = this.nextId++;
    const resetOnActivity = options?.resetOnActivity === true;
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const timer = this.armTimer(id, method, timeoutMs, rejectPromise);
      this.pending.set(id, {
        id,
        method,
        timeoutMs,
        resetOnActivity,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      });
      try {
        this.writeMessage({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        const entry = this.pending.get(id);
        if (entry !== undefined) clearTimeout(entry.timer);
        this.pending.delete(id);
        rejectPromise(
          error instanceof Error
            ? error
            : new AntigravityAcpError(String(error)),
        );
      }
    });
  }

  notify(method: string, params: JsonRecord): void {
    try {
      this.writeMessage({ jsonrpc: "2.0", method, params });
    } catch {
      /* best-effort notification when closing */
    }
  }

  private signalGroup(signal: NodeJS.Signals): void {
    if (this.exited) return;
    try {
      if (process.platform !== "win32" && typeof this.child.pid === "number") {
        process.kill(-this.child.pid, signal);
      } else {
        this.child.kill(signal);
      }
    } catch {
      try {
        this.child.kill(signal);
      } catch {
        /* already exited */
      }
    }
  }

  /** Immediate synchronous teardown for test cleanup. */
  forceKill(): void {
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(
        new AntigravityAcpError("Antigravity ACP connection closed"),
      );
    }
    try {
      this.child.stdin.end();
    } catch {
      /* ignore */
    }
    this.signalGroup("SIGKILL");
    activeProcesses.delete(this);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(
        new AntigravityAcpError("Antigravity ACP connection closed"),
      );
    }
    try {
      this.child.stdin.end();
    } catch {
      /* ignore */
    }
    if (this.exited) {
      activeProcesses.delete(this);
      return;
    }

    this.signalGroup("SIGTERM");
    await new Promise<void>((done) => {
      if (this.exited) {
        done();
        return;
      }
      const killTimer = setTimeout(() => {
        this.signalGroup("SIGKILL");
        const finalTimer = setTimeout(done, 250);
        finalTimer.unref();
        this.child.once("exit", () => {
          clearTimeout(finalTimer);
          done();
        });
      }, this.exitGraceMs);
      killTimer.unref();
      this.child.once("exit", () => {
        clearTimeout(killTimer);
        done();
      });
    });
    activeProcesses.delete(this);
  }
}

// ─── Usage, Finish Reason & Stream Mapping ───────────────────────────────────

function parseAcpUsage(raw: unknown): AcpUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const usage: AcpUsage = {
    inputTokens: asNonNegativeInt(raw.inputTokens),
    outputTokens: asNonNegativeInt(raw.outputTokens),
    cachedReadTokens: asNonNegativeInt(raw.cachedReadTokens),
    cachedWriteTokens: asNonNegativeInt(raw.cachedWriteTokens),
    thoughtTokens: asNonNegativeInt(raw.thoughtTokens),
    totalTokens: asNonNegativeInt(raw.totalTokens),
  };
  const hasAny = Object.values(usage).some((entry) => entry !== undefined);
  return hasAny ? usage : undefined;
}

function toLanguageModelUsage(
  usage: AcpUsage | undefined,
): LanguageModelV4Usage {
  const rawInput = usage?.inputTokens ?? 0;
  const cacheRead = usage?.cachedReadTokens ?? 0;
  const cacheWrite = usage?.cachedWriteTokens ?? 0;
  const inputIncludesCache = rawInput >= cacheRead + cacheWrite;
  const totalInput = inputIncludesCache
    ? rawInput
    : rawInput + cacheRead + cacheWrite;
  const noCacheInput = inputIncludesCache
    ? Math.max(0, rawInput - cacheRead - cacheWrite)
    : rawInput;

  const rawOutput = usage?.outputTokens ?? 0;
  const reasoning = usage?.thoughtTokens ?? 0;
  const outputIncludesReasoning = rawOutput >= reasoning;
  const totalOutput = outputIncludesReasoning
    ? rawOutput
    : rawOutput + reasoning;
  const textOutput = outputIncludesReasoning
    ? Math.max(0, rawOutput - reasoning)
    : rawOutput;

  const raw: JSONObject = {};
  if (usage?.inputTokens !== undefined) raw.inputTokens = usage.inputTokens;
  if (usage?.outputTokens !== undefined) raw.outputTokens = usage.outputTokens;
  if (usage?.cachedReadTokens !== undefined)
    raw.cachedReadTokens = usage.cachedReadTokens;
  if (usage?.cachedWriteTokens !== undefined)
    raw.cachedWriteTokens = usage.cachedWriteTokens;
  if (usage?.thoughtTokens !== undefined)
    raw.thoughtTokens = usage.thoughtTokens;
  if (usage?.totalTokens !== undefined) raw.totalTokens = usage.totalTokens;

  return {
    inputTokens: {
      total: totalInput,
      noCache: noCacheInput,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: totalOutput,
      text: textOutput,
      reasoning,
    },
    raw,
  };
}

function mapStopReason(raw: string | undefined): LanguageModelV4FinishReason {
  if (raw === "max_tokens" || raw === "max_turn_requests") {
    return { unified: "length", raw };
  }
  if (raw === "refusal" || raw === "content_filter") {
    return { unified: "content-filter", raw };
  }
  if (raw === "cancelled") {
    return { unified: "other", raw };
  }
  return { unified: "stop", raw: raw ?? "end_turn" };
}

function extractChunkText(update: JsonRecord): string {
  if (isRecord(update.content) && typeof update.content.text === "string") {
    return update.content.text;
  }
  if (typeof update.text === "string") {
    return update.text;
  }
  return "";
}

export function friendlyAcpProgressLabel(
  kind: "tool_call" | "tool_call_update" | "plan",
  update: JsonRecord,
): string {
  if (kind === "plan") return "обновляю план";
  const rawName = (
    asString(update.toolName) ??
    asString(update.title) ??
    asString(update.kind) ??
    ""
  ).toLowerCase();
  if (/update_steps|plan/u.test(rawName)) return "обновляю план";
  if (/memory_search|write_card/u.test(rawName)) return "работаю с памятью";
  if (/web_search|search_web|web_fetch/u.test(rawName)) return "ищу в интернете";
  if (/helper|invoke_subagent|subagent/u.test(rawName)) return "работаю с помощником";
  if (/remind|schedule/u.test(rawName)) return "настраиваю напоминание";
  if (/send_file/u.test(rawName)) return "отправляю файл";
  if (/load_skill/u.test(rawName)) return "читаю инструкцию";
  if (/read_file|grep|glob/u.test(rawName)) return "читаю файлы";
  if (/write_file|edit_file/u.test(rawName)) return "правлю файлы";
  if (/run_command|bash|terminal/u.test(rawName)) return "выполняю команду";
  if (/telegram/u.test(rawName)) return "проверяю Telegram";
  return "работаю над задачей";
}

function hashSystemPrompt(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function formatAcpActivityProgress(
  kind: "tool_call" | "tool_call_update" | "plan",
  update: JsonRecord,
): string {
  if (kind === "plan") {
    const entries = Array.isArray(update.entries) ? update.entries : [];
    const active = entries.find(
      (item): item is JsonRecord =>
        isRecord(item) && asString(item.status) === "in_progress",
    );
    const label =
      asString(active?.content) ??
      asString(update.title) ??
      `${String(entries.length || 1)} step(s)`;
    return `[plan] ${label.slice(0, 120)}\n`;
  }
  const title =
    asString(update.title) ??
    asString(update.toolName) ??
    asString(update.kind) ??
    asString(update.toolCallId) ??
    "tool";
  const status = asString(update.status);
  return status
    ? `[tool] ${title.slice(0, 120)} (${status})\n`
    : `[tool] ${title.slice(0, 120)}\n`;
}

const MAX_ACP_WAIT_MS = 2_147_483_647;
const DEFAULT_SUBAGENT_POLL_MS = 30_000;
const UUID_EXACT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const UUID_CONVERSATION_RE =
  /(?:"conversationId"\s*:\s*"|brain\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/giu;
const TIMER_DURATION_RE =
  /\bTimer:\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?\b/iu;

function positiveWaitMs(raw: unknown, multiplier = 1): number | undefined {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const ms = Math.round(num * multiplier);
  return ms > 0 && ms <= MAX_ACP_WAIT_MS ? ms : undefined;
}

function collectUpdateTexts(update: JsonRecord): string[] {
  const texts: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === "string" && value.length > 0) texts.push(value);
  };
  push(update.title);
  push(update.rawOutput);
  if (isRecord(update.rawOutput)) push(JSON.stringify(update.rawOutput));
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (!isRecord(item)) continue;
      push(item.text);
      if (isRecord(item.content)) push(item.content.text);
    }
  } else if (isRecord(update.content)) {
    push(update.content.text);
  }
  return texts;
}

export function extractAcpWaitMs(update: JsonRecord): number | undefined {
  const input = isRecord(update.rawInput)
    ? update.rawInput
    : isRecord(update.input)
      ? update.input
      : undefined;
  if (input !== undefined) {
    const fromSeconds =
      positiveWaitMs(input.DurationSeconds, 1_000) ??
      positiveWaitMs(input.durationSeconds, 1_000) ??
      positiveWaitMs(input.delaySeconds, 1_000);
    if (fromSeconds !== undefined) return fromSeconds;
    const fromMs =
      positiveWaitMs(input.waitMs) ??
      positiveWaitMs(input.timeoutMs) ??
      positiveWaitMs(input.delayMs);
    if (fromMs !== undefined) return fromMs;
  }
  for (const text of collectUpdateTexts(update)) {
    const match = TIMER_DURATION_RE.exec(text);
    if (match && (match[1] || match[2] || match[3])) {
      const seconds =
        Number(match[1] ?? 0) * 3600 +
        Number(match[2] ?? 0) * 60 +
        Number(match[3] ?? 0);
      const parsed = positiveWaitMs(seconds, 1_000);
      if (parsed !== undefined) return parsed;
    }
  }
  return undefined;
}

export function extractAcpSubagentIds(
  update: JsonRecord,
  selfSessionId?: string,
): string[] {
  const found = new Set<string>();
  const addId = (candidate: string | undefined): void => {
    if (!candidate) return;
    const trimmed = candidate.trim().replace(/^"|"$/gu, "");
    if (!UUID_EXACT_RE.test(trimmed)) return;
    if (selfSessionId && trimmed === selfSessionId) return;
    found.add(trimmed);
  };
  const input = isRecord(update.rawInput)
    ? update.rawInput
    : isRecord(update.input)
      ? update.input
      : undefined;
  if (input !== undefined) {
    addId(asString(input.TimerCondition));
    addId(asString(input.Recipient));
  }
  for (const text of collectUpdateTexts(update)) {
    for (const match of text.matchAll(UUID_CONVERSATION_RE)) {
      addId(match[1]);
    }
  }
  return [...found];
}

function latestBrainActivityMs(
  brainRoot: string,
  conversationId: string,
): number {
  const base = join(brainRoot, conversationId, ".system_generated");
  let latest = 0;
  const checkPath = (path: string): void => {
    try {
      const mtime = statSync(path).mtimeMs;
      if (mtime > latest) latest = mtime;
    } catch {
      /* absent or unreadable */
    }
  };
  checkPath(join(base, "logs", "transcript.jsonl"));
  checkPath(join(base, "logs", "transcript_full.jsonl"));
  const tasksDir = join(base, "tasks");
  checkPath(tasksDir);
  try {
    for (const name of readdirSync(tasksDir)) {
      checkPath(join(tasksDir, name));
    }
  } catch {
    /* tasks dir absent */
  }
  return latest;
}

const THOUGHT_LEVEL_ORDER: readonly AcpThinkingEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
];

function extractOfferedThoughtLevels(
  modelConfigResult: unknown,
): string[] | undefined {
  if (!isRecord(modelConfigResult)) return undefined;
  if (!Array.isArray(modelConfigResult.configOptions)) return undefined;
  const thoughtOption = modelConfigResult.configOptions.find(
    (entry): entry is JsonRecord =>
      isRecord(entry) &&
      (entry.id === "thought_level" || entry.category === "thought_level"),
  );
  if (thoughtOption) {
    if (!Array.isArray(thoughtOption.options)) return undefined;
    const offered: string[] = [];
    for (const opt of thoughtOption.options) {
      if (!isRecord(opt)) continue;
      const value = asString(opt.value) ?? asString(opt.id);
      if (value && !offered.includes(value)) offered.push(value);
    }
    return offered;
  }
  const hasFullSchemas = modelConfigResult.configOptions.some(
    (entry) => isRecord(entry) && Array.isArray(entry.options),
  );
  return hasFullSchemas ? [] : undefined;
}

/**
 * Reconciles the requested thinking effort against the `configOptions` returned by
 * `session/set_config_option("model", ...)`.
 * - If the model omits `thought_level` (e.g. Antigravity Orchestrator models), returns
 *   `undefined` so we never send an unsupported `thought_level` RPC.
 * - If the model offers a narrower set (e.g. `gemini-4-carbon` caps at `high`), clamps
 *   down to the closest lower offered level.
 * - If the response omitted `configOptions`, passes the requested level through.
 */
export function resolveAcpThoughtLevel(
  desired: AcpThinkingEffort | undefined,
  modelConfigResult: unknown,
): string | undefined {
  if (desired === undefined) return undefined;
  const offered = extractOfferedThoughtLevels(modelConfigResult);
  if (offered === undefined) return desired;
  if (offered.length === 0) return undefined;
  if (offered.includes(desired)) return desired;
  const desiredIndex = THOUGHT_LEVEL_ORDER.indexOf(desired);
  if (desiredIndex >= 0) {
    for (let i = desiredIndex - 1; i >= 0; i -= 1) {
      const candidate = THOUGHT_LEVEL_ORDER[i];
      if (offered.includes(candidate)) return candidate;
    }
    for (let i = desiredIndex + 1; i < THOUGHT_LEVEL_ORDER.length; i += 1) {
      const candidate = THOUGHT_LEVEL_ORDER[i];
      if (offered.includes(candidate)) return candidate;
    }
  }
  return offered[0];
}

function isUnsupportedThoughtLevelError(error: unknown): boolean {
  if (!(error instanceof AntigravityAcpError)) return false;
  return (
    error.code === -32602 &&
    /thinking level|thought_level|not offered/iu.test(error.message)
  );
}

class AcpStreamEmitter {
  private readonly controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>;
  private activeKind: "text" | "reasoning" | null = null;
  private activeId: string | null = null;

  constructor(
    controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>,
  ) {
    this.controller = controller;
  }

  pushText(delta: string): void {
    if (delta.length === 0) return;
    if (this.activeKind === "reasoning") this.closeActive();
    if (this.activeKind !== "text") {
      const id = `txt-${randomUUID()}`;
      this.activeKind = "text";
      this.activeId = id;
      this.controller.enqueue({ type: "text-start", id });
    }
    this.controller.enqueue({
      type: "text-delta",
      id: this.activeId!,
      delta,
    });
  }

  pushReasoning(delta: string): void {
    if (delta.length === 0) return;
    if (this.activeKind === "text") this.closeActive();
    if (this.activeKind !== "reasoning") {
      const id = `rsn-${randomUUID()}`;
      this.activeKind = "reasoning";
      this.activeId = id;
      this.controller.enqueue({ type: "reasoning-start", id });
    }
    this.controller.enqueue({
      type: "reasoning-delta",
      id: this.activeId!,
      delta,
    });
  }

  closeActive(): void {
    if (this.activeKind === null || this.activeId === null) return;
    const kind = this.activeKind;
    const id = this.activeId;
    this.activeKind = null;
    this.activeId = null;
    this.controller.enqueue({
      type: kind === "text" ? "text-end" : "reasoning-end",
      id,
    });
  }
}

function buildCallWarnings(
  callOptions: LanguageModelV4CallOptions,
): SharedV4Warning[] {
  const warnings: SharedV4Warning[] = [];
  for (const field of SAMPLING_FIELDS) {
    if (callOptions[field] !== undefined) {
      warnings.push({
        type: "unsupported",
        feature: field,
        details: "Antigravity ACP does not expose per-call sampling controls",
      });
    }
  }
  return warnings;
}

async function resolveMcpServers(
  option: AcpMcpServersOption | undefined,
): Promise<JsonRecord[]> {
  if (option === undefined) return [];
  const list = typeof option === "function" ? await option() : option;
  return list.map((server) => ({
    name: server.name,
    command: server.command,
    args: [...server.args],
    env: server.env.map((entry) => ({
      name: entry.name,
      value: entry.value,
    })),
  }));
}

function parseSessionId(raw: unknown, method: string): string {
  if (!isRecord(raw)) {
    throw new AntigravityAcpError(
      `Antigravity ACP ${method} returned a malformed response`,
    );
  }
  const sessionId = asString(raw.sessionId);
  if (sessionId === undefined) {
    throw new AntigravityAcpError(
      `Antigravity ACP ${method} returned no sessionId`,
    );
  }
  return sessionId;
}

function isRecoverableResumeError(error: unknown, proc: AcpProcess): boolean {
  if (proc.isExited) return false;
  if (error instanceof AntigravityAcpError && error.authRequired) return false;
  return error instanceof AntigravityAcpError;
}

const EVE_COMPACTION_SYSTEM_PREFIX =
  "You are performing a CONTEXT CHECKPOINT COMPACTION.";
const EVE_COMPACTION_CHECKPOINT_MARKER = "Summary of our conversation so far:";

function isEveCompactionCheckpoint(extracted: ExtractedPromptParts): boolean {
  return (
    extracted.systemPrompt.startsWith(EVE_COMPACTION_SYSTEM_PREFIX) &&
    extracted.latestUserText.includes("<previous-checkpoint>") &&
    extracted.latestUserText.includes("<conversation>")
  );
}

type PendingCompactionCheckpoint = {
  readonly summary: string;
  readonly preCompactionEntries: readonly CompactHistoryEntry[];
  readonly preCompactionEntriesAfterCheckpointCount: number;
};

type CompactionSnapshot = {
  readonly entries: readonly CompactHistoryEntry[];
  readonly entriesAfterCheckpointCount: number;
};

const pendingCompactionCheckpoints = new Map<
  string,
  PendingCompactionCheckpoint
>();
const appliedCompactionCheckpointSummaries = new Map<string, string>();
const COMPACTION_COMPARED_ENTRY_COUNT = 3;
const durableConversationEntriesBySession = new Map<
  string,
  CompactionSnapshot
>();

function rememberDurableConversationEntries(
  key: string,
  snapshot: CompactionSnapshot,
): void {
  if (durableConversationEntriesBySession.has(key)) {
    durableConversationEntriesBySession.delete(key);
  } else if (
    durableConversationEntriesBySession.size >= MAX_PERSISTED_ACP_SESSIONS
  ) {
    const oldest = durableConversationEntriesBySession.keys().next().value;
    if (oldest !== undefined) {
      durableConversationEntriesBySession.delete(oldest);
    }
  }
  durableConversationEntriesBySession.set(key, {
    entries: snapshot.entries.slice(),
    entriesAfterCheckpointCount: snapshot.entriesAfterCheckpointCount,
  });
}

function rememberAppliedCompactionCheckpoint(
  key: string,
  summary: string,
): void {
  if (appliedCompactionCheckpointSummaries.has(key)) {
    appliedCompactionCheckpointSummaries.delete(key);
  } else if (
    appliedCompactionCheckpointSummaries.size >= MAX_PERSISTED_ACP_SESSIONS
  ) {
    const oldest = appliedCompactionCheckpointSummaries.keys().next().value;
    if (oldest !== undefined) {
      appliedCompactionCheckpointSummaries.delete(oldest);
    }
  }
  appliedCompactionCheckpointSummaries.set(key, summary);
}

function pendingCompactionCheckpointKey(
  storeFilePath: string,
  eveSessionId: string,
): string {
  return `${storeFilePath}\0${eveSessionId}`;
}

function compactionCheckpointIndex(
  history: readonly CompactHistoryEntry[],
  summary: string,
): number {
  const expectedSummary = summary.trim();
  if (expectedSummary.length === 0) return -1;
  for (let index = 0; index < history.length - 1; index += 1) {
    const marker = history[index];
    const checkpoint = history[index + 1];
    if (
      marker.role === "user" &&
      marker.text.trim() === EVE_COMPACTION_CHECKPOINT_MARKER &&
      checkpoint.role === "assistant" &&
      checkpoint.text.trim() === expectedSummary
    ) {
      return index;
    }
  }
  return -1;
}

function compactionEvidenceEntriesAfterCheckpoint(
  entries: readonly CompactHistoryEntry[],
  summary: string,
): readonly CompactHistoryEntry[] | undefined {
  const index = compactionCheckpointIndex(entries, summary);
  return index < 0
    ? undefined
    : entries.slice(index + 2, index + 2 + COMPACTION_COMPARED_ENTRY_COUNT);
}

function compactionSnapshotEntries(
  entries: readonly CompactHistoryEntry[],
): CompactionSnapshot {
  for (let index = 0; index < entries.length - 1; index += 1) {
    const marker = entries[index];
    const checkpoint = entries[index + 1];
    if (
      marker.role === "user" &&
      marker.text.trim() === EVE_COMPACTION_CHECKPOINT_MARKER &&
      checkpoint.role === "assistant"
    ) {
      return {
        entries: entries
          .slice(index, index + 2 + COMPACTION_COMPARED_ENTRY_COUNT)
          .map((entry) => ({ role: entry.role, text: entry.text })),
        entriesAfterCheckpointCount: Math.max(0, entries.length - (index + 2)),
      };
    }
  }
  return { entries: [], entriesAfterCheckpointCount: 0 };
}

const COMPACTION_IMAGE_MARKER_LINE = /^\s*\[image: [^\]\r\n]+\]\s*$/u;

function compactHistoryTextWithoutImageMarkers(text: string): string {
  return text
    .split(/\r?\n/u)
    .filter((line) => !COMPACTION_IMAGE_MARKER_LINE.test(line))
    .join("\n");
}

function sameCompactHistoryEntry(
  left: CompactHistoryEntry,
  right: CompactHistoryEntry,
): boolean {
  return (
    left.role === right.role &&
    compactHistoryTextWithoutImageMarkers(left.text) ===
      compactHistoryTextWithoutImageMarkers(right.text)
  );
}

function compactionEntriesAfterCheckpointCount(
  entries: readonly CompactHistoryEntry[],
  summary: string,
): number | undefined {
  const index = compactionCheckpointIndex(entries, summary);
  return index < 0 ? undefined : Math.max(0, entries.length - (index + 2));
}

function preCompactionEntriesRemain(
  preCompactionEntries: readonly CompactHistoryEntry[],
  preCompactionEntriesAfterCheckpointCount: number,
  currentEntries: readonly CompactHistoryEntry[],
  summary: string,
): boolean {
  const before = compactionEvidenceEntriesAfterCheckpoint(
    preCompactionEntries,
    summary,
  );
  const current = compactionEvidenceEntriesAfterCheckpoint(
    currentEntries,
    summary,
  );
  const currentEntriesAfterCheckpointCount =
    compactionEntriesAfterCheckpointCount(currentEntries, summary);
  if (
    before === undefined ||
    current === undefined ||
    currentEntriesAfterCheckpointCount === undefined ||
    before.length === 0 ||
    current.length === 0
  ) {
    return true;
  }
  if (
    currentEntriesAfterCheckpointCount <
      preCompactionEntriesAfterCheckpointCount ||
    current.length < before.length
  ) {
    return false;
  }

  const comparedCount = Math.min(
    COMPACTION_COMPARED_ENTRY_COUNT,
    before.length,
    current.length,
  );
  for (let index = 0; index < comparedCount; index += 1) {
    if (!sameCompactHistoryEntry(before[index], current[index])) {
      return false;
    }
  }
  return true;
}

function historyWithoutCompactionCheckpoint(
  history: readonly CompactHistoryEntry[],
  summary: string,
): readonly CompactHistoryEntry[] {
  const index = compactionCheckpointIndex(history, summary);
  if (index < 0) return history;
  return [...history.slice(0, index), ...history.slice(index + 2)];
}

function acpImageByteLength(image: AcpImageBlock): number {
  return Buffer.byteLength(image.data, "base64");
}

function selectRotatedHistoryImages(
  history: readonly CompactHistoryEntry[],
  latestUserImages: readonly AcpImageBlock[],
): readonly AcpImageBlock[] {
  const remainingCount = MAX_ATTACHED_IMAGES - latestUserImages.length;
  let remainingBytes =
    MAX_ATTACHED_IMAGE_BYTES -
    latestUserImages.reduce(
      (total, image) => total + acpImageByteLength(image),
      0,
    );
  if (remainingCount <= 0 || remainingBytes <= 0) return [];

  const candidates: CompactHistoryImage[] = [];
  for (const entry of history) {
    if (entry.images !== undefined) candidates.push(...entry.images);
  }
  const newestFirst = candidates.slice(-remainingCount).reverse();
  const selectedNewestFirst: CompactHistoryImage[] = [];
  for (const image of newestFirst) {
    const byteLength = compactHistoryImageByteLength(image);
    if (byteLength === 0 || byteLength > MAX_IMAGE_BYTES) continue;
    if (byteLength > remainingBytes) break;
    remainingBytes -= byteLength;
    selectedNewestFirst.push(image);
  }
  return selectedNewestFirst.reverse().map(compactHistoryImageToAcpImageBlock);
}

function buildCheckpointSessionSystemPrompt(
  baseSystemPrompt: string,
  summary: string,
): string {
  const checkpoint = [
    "<compacted_conversation_checkpoint>",
    EVE_COMPACTION_CHECKPOINT_MARKER,
    summary,
    "</compacted_conversation_checkpoint>",
  ].join("\n");
  return baseSystemPrompt.length > 0
    ? `${baseSystemPrompt}\n\n${checkpoint}`
    : checkpoint;
}

// ─── Core Turn Execution ─────────────────────────────────────────────────────

async function runAcpTurn(params: {
  readonly model: string;
  readonly callOptions: LanguageModelV4CallOptions;
  readonly modelOptions: AntigravityAcpModelOptions;
  readonly signal: AbortSignal;
  readonly controller: ReadableStreamDefaultController<LanguageModelV4StreamPart>;
}): Promise<void> {
  const { model, callOptions, modelOptions, signal, controller } = params;
  const normalizedSessionId = (modelOptions.sessionId ?? "").trim();
  const hasLogicalSession =
    normalizedSessionId.length > 0 &&
    callOptions.responseFormat?.type !== "json";
  const extracted = extractPromptParts(callOptions.prompt);
  const isCompactionCheckpoint =
    hasLogicalSession && isEveCompactionCheckpoint(extracted);
  const isDurable = hasLogicalSession && !isCompactionCheckpoint;

  // Only durable turns share one ACP session and therefore need serialization.
  // A checkpoint compaction always creates its own ephemeral ACP session; putting
  // it behind the durable turn would reintroduce the user-visible wait this
  // queue exists to avoid.
  const releaseLock = isDurable
    ? await acquireSessionTurnLock(normalizedSessionId, signal)
    : undefined;

  let proc: AcpProcess | undefined;
  let acpSessionId: string | undefined;
  let cancelGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let subagentPollTimer: ReturnType<typeof setInterval> | undefined;
  let onAbort: (() => void) | undefined;

  try {
    if (signal.aborted) throw abortReasonOf(signal);

    const inheritedEnv = modelOptions.env ?? process.env;
    const permissions = parsePermissionProfile(
      modelOptions.permissions,
      inheritedEnv,
    );
    const resolvedBinary = resolveAntigravityBinary(
      inheritedEnv,
      modelOptions.command,
    );
    const childEnv = buildAcpChildEnv(
      inheritedEnv,
      resolvedBinary.extraPathEntries,
    );
    const cwd = ensureDirectory(modelOptions.cwd ?? process.cwd());
    const mcpServers = await resolveMcpServers(modelOptions.mcpServers);

    if (signal.aborted) throw abortReasonOf(signal);

    const controlTimeoutMs =
      modelOptions.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    const promptTimeoutMs =
      modelOptions.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
    const cancelGraceMs = modelOptions.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    const exitGraceMs = modelOptions.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS;
    const thinkingEffort = resolveThinkingEffort(
      modelOptions.thinkingEffort,
      callOptions.reasoning,
    );

    const args = buildAcpArgs(
      modelOptions.baseArgs ?? [],
      permissions,
      modelOptions.disableTelemetry ?? false,
      modelOptions.addDirs ?? [],
    );

    proc = new AcpProcess({
      command: resolvedBinary.command,
      args,
      cwd,
      env: childEnv,
      permissions,
      exitGraceMs,
    });

    const emitter = new AcpStreamEmitter(controller);
    let streamingActive = false;
    let streamedUsage: AcpUsage | undefined;
    let peakUpdateInputTokens = 0;
    let assistantText = "";
    const home = (inheritedEnv.HOME ?? homedir()).trim();
    const brainRoot =
      modelOptions.brainDir ??
      (home ? join(home, ".gemini", "antigravity-cli", "brain") : "");
    const subagentPollMs =
      modelOptions.subagentPollMs ?? DEFAULT_SUBAGENT_POLL_MS;
    const trackedSubagents = new Map<string, number>();

    const ensureSubagentWatcher = (): void => {
      if (subagentPollTimer !== undefined || !brainRoot || subagentPollMs <= 0)
        return;
      subagentPollTimer = setInterval(() => {
        if (!streamingActive || trackedSubagents.size === 0) return;
        for (const [subId, lastMtime] of trackedSubagents) {
          const latest = latestBrainActivityMs(brainRoot, subId);
          if (latest > lastMtime) {
            trackedSubagents.set(subId, latest);
            proc?.touchActivity();
            modelOptions.onProgress?.("работаю с помощником", "started", {
              callId: `subagent:${subId}`,
            });
          }
        }
      }, subagentPollMs);
      subagentPollTimer.unref();
    };

    proc.setNotificationHandler((method, notificationParams) => {
      if (!streamingActive) return;
      if (
        method !== "session/update" ||
        !isRecord(notificationParams) ||
        !isRecord(notificationParams.update)
      ) {
        return;
      }
      const update = notificationParams.update;
      const kind = asString(update.sessionUpdate);
      if (kind === "agent_message_chunk") {
        const chunkText = extractChunkText(update);
        assistantText += chunkText;
        emitter.pushText(chunkText);
      } else if (kind === "agent_thought_chunk") {
        emitter.pushReasoning(extractChunkText(update));
      } else if (
        kind === "tool_call" ||
        kind === "tool_call_update" ||
        kind === "plan"
      ) {
        const progress = formatAcpActivityProgress(kind, update);
        if (progress.length > 0) emitter.pushReasoning(progress);
        const status = asString(update.status);
        const phase =
          status === "failed"
            ? "failed"
            : status === "completed"
              ? "completed"
              : "started";
        const callId = asString(update.toolCallId);
        const waitMs =
          kind === "plan" || phase === "failed"
            ? undefined
            : extractAcpWaitMs(update);
        if (waitMs !== undefined) {
          proc?.touchActivity(waitMs);
        }
        if (kind !== "plan" && brainRoot) {
          for (const subId of extractAcpSubagentIds(update, acpSessionId)) {
            if (!trackedSubagents.has(subId)) {
              trackedSubagents.set(
                subId,
                latestBrainActivityMs(brainRoot, subId),
              );
              ensureSubagentWatcher();
            }
          }
        }
        const meta =
          callId !== undefined || waitMs !== undefined
            ? {
                ...(callId !== undefined ? { callId } : {}),
                ...(waitMs !== undefined ? { waitMs } : {}),
              }
            : undefined;
        modelOptions.onProgress?.(
          friendlyAcpProgressLabel(kind, update),
          phase,
          meta,
        );
      } else if (kind === "usage_update") {
        const parsed = parseAcpUsage(update.usage ?? update);
        if (parsed !== undefined) {
          streamedUsage = parsed;
          const stepIn = parsed.inputTokens ?? 0;
          if (stepIn > peakUpdateInputTokens) peakUpdateInputTokens = stepIn;
        }
      }
    });

    const triggerAbort = (): void => {
      if (proc === undefined) return;
      if (acpSessionId !== undefined) {
        proc.notify("session/cancel", { sessionId: acpSessionId });
        if (cancelGraceTimer === undefined) {
          cancelGraceTimer = setTimeout(() => {
            void proc?.close();
          }, cancelGraceMs);
          cancelGraceTimer.unref();
        }
      } else {
        void proc.close();
      }
    };

    onAbort = triggerAbort;
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      triggerAbort();
      throw abortReasonOf(signal);
    }

    await proc.request(
      "initialize",
      {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "iva", version: "1.0.0" },
      },
      controlTimeoutMs,
    );
    if (signal.aborted) throw abortReasonOf(signal);

    const store = hasLogicalSession
      ? resolveSessionStore(modelOptions)
      : undefined;
    const pendingCompactionKey =
      isDurable && store !== undefined
        ? pendingCompactionCheckpointKey(store.filePath, normalizedSessionId)
        : undefined;
    const pendingCompaction =
      pendingCompactionKey === undefined
        ? undefined
        : pendingCompactionCheckpoints.get(pendingCompactionKey);
    const pendingCompactionSummary = pendingCompaction?.summary.trim();
    const isRepeatedAppliedCompaction =
      pendingCompactionKey !== undefined &&
      pendingCompactionSummary !== undefined &&
      appliedCompactionCheckpointSummaries.get(pendingCompactionKey) ===
        pendingCompactionSummary;
    const repeatedCompactionInputRemains =
      pendingCompaction !== undefined &&
      isRepeatedAppliedCompaction &&
      preCompactionEntriesRemain(
        pendingCompaction.preCompactionEntries,
        pendingCompaction.preCompactionEntriesAfterCheckpointCount,
        extracted.conversationEntries,
        pendingCompaction.summary,
      );
    const pendingCompactionCheckpointIndex =
      pendingCompaction === undefined
        ? -1
        : compactionCheckpointIndex(
            extracted.conversationEntries,
            pendingCompaction.summary,
          );
    const rotateForAppliedCompaction =
      pendingCompaction !== undefined &&
      pendingCompactionCheckpointIndex >= 0 &&
      (!isRepeatedAppliedCompaction || !repeatedCompactionInputRemains);
    let rejectedPendingSummary: string | undefined;
    if (
      pendingCompactionKey !== undefined &&
      pendingCompaction !== undefined &&
      !rotateForAppliedCompaction &&
      pendingCompactionCheckpointIndex >= 0
    ) {
      // A checkpoint visible in the prompt but rejected for rotation is spent.
      // When the checkpoint is absent, this is an intervening old-history turn
      // racing the background pass: keep the prepared summary so the next turn,
      // where Eve applies that checkpoint, can still rotate the ACP session.
      rejectedPendingSummary = pendingCompactionSummary;
      pendingCompactionCheckpoints.delete(pendingCompactionKey);
    }
    const storedBefore =
      isDurable && store !== undefined ? store.get(normalizedSessionId) : undefined;
    const diskPendingSummary =
      pendingCompactionSummary === undefined
        ? storedBefore?.pendingCheckpointSummary?.trim()
        : undefined;
    const rawCompactionEpoch =
      typeof modelOptions.compactionEpoch === "function"
        ? modelOptions.compactionEpoch()
        : modelOptions.compactionEpoch;
    const resolvedCompactionEpoch = asNonNegativeInt(rawCompactionEpoch);
    const epochChanged =
      resolvedCompactionEpoch !== undefined &&
      storedBefore !== undefined &&
      resolvedCompactionEpoch > (storedBefore.compactionEpoch ?? 0);
    const thresholdTokens = modelOptions.compactionThresholdTokens ?? 250_000;
    const contextOverThreshold =
      storedBefore !== undefined &&
      (storedBefore.lastPeakInputTokens ?? 0) >= thresholdTokens;
    const durablePendingSummary = pendingCompactionSummary ?? diskPendingSummary;
    const rotateForDurableCompaction =
      rotateForAppliedCompaction ||
      epochChanged ||
      contextOverThreshold ||
      (diskPendingSummary !== undefined &&
        compactionCheckpointIndex(extracted.conversationEntries, diskPendingSummary) >= 0);
    const savedSession =
      isDurable && store !== undefined && !rotateForDurableCompaction
        ? storedBefore
        : undefined;
    const currentSystemPromptHash = hashSystemPrompt(extracted.systemPrompt);

    const createNewSession = async (
      systemPrompt = extracted.systemPrompt,
    ): Promise<string> => {
      const newParams: JsonRecord = { cwd, mcpServers };
      if (systemPrompt.length > 0) {
        newParams._meta = {
          antigravity: {
            systemPrompt: {
              append: systemPrompt,
            },
          },
        };
      }
      const rawNew = await proc!.request(
        "session/new",
        newParams,
        controlTimeoutMs,
      );
      return parseSessionId(rawNew, "session/new");
    };

    let didResume = false;
    if (savedSession !== undefined) {
      try {
        const rawResumed = await proc.request(
          "session/resume",
          {
            sessionId: savedSession.acpSessionId,
            cwd,
            mcpServers,
          },
          controlTimeoutMs,
        );
        acpSessionId = parseSessionId(rawResumed, "session/resume");
        didResume = true;
      } catch (resumeError) {
        if (signal.aborted) throw abortReasonOf(signal);
        if (!isRecoverableResumeError(resumeError, proc)) {
          throw resumeError;
        }
        // ResumeFallback: stale or deleted ACP session falls back cleanly to a fresh session/new.
        acpSessionId = await createNewSession();
        didResume = false;
      }
    } else {
      acpSessionId = await createNewSession(
        rotateForDurableCompaction && durablePendingSummary !== undefined
          ? buildCheckpointSessionSystemPrompt(
              extracted.systemPrompt,
              durablePendingSummary,
            )
          : extracted.systemPrompt,
      );
      didResume = false;
    }

    if (signal.aborted) throw abortReasonOf(signal);

    const trimmedModel = model.trim();
    let modelConfigResult: unknown;
    if (trimmedModel.length > 0) {
      modelConfigResult = await proc.request(
        "session/set_config_option",
        {
          sessionId: acpSessionId,
          configId: "model",
          value: trimmedModel,
        },
        controlTimeoutMs,
      );
    }
    const resolvedThoughtLevel = resolveAcpThoughtLevel(
      thinkingEffort,
      modelConfigResult,
    );
    if (resolvedThoughtLevel !== undefined) {
      try {
        await proc.request(
          "session/set_config_option",
          {
            sessionId: acpSessionId,
            configId: "thought_level",
            value: resolvedThoughtLevel,
          },
          controlTimeoutMs,
        );
      } catch (error) {
        if (!isUnsupportedThoughtLevelError(error)) throw error;
      }
    }

    if (signal.aborted) throw abortReasonOf(signal);

    const saveDurableRecord = (
      sessionIdToSave: string,
      extra?: {
        readonly pendingCheckpointSummary?: string;
        readonly clearConsumedSummary?: string;
        readonly lastPeakInputTokens?: number;
      },
    ): void => {
      if (store === undefined) return;
      const latestOnDisk = store.get(normalizedSessionId);
      const existingSummary = latestOnDisk?.pendingCheckpointSummary?.trim();
      const keptPendingSummary =
        extra?.pendingCheckpointSummary !== undefined
          ? extra.pendingCheckpointSummary
          : existingSummary !== undefined &&
              existingSummary.length > 0 &&
              existingSummary !== extra?.clearConsumedSummary
            ? existingSummary
            : undefined;
      const effectiveEpoch =
        resolvedCompactionEpoch !== undefined
          ? Math.max(
              resolvedCompactionEpoch,
              latestOnDisk?.compactionEpoch ??
                storedBefore?.compactionEpoch ??
                0,
            )
          : (latestOnDisk?.compactionEpoch ?? storedBefore?.compactionEpoch);
      store.set(normalizedSessionId, {
        acpSessionId: sessionIdToSave,
        model: trimmedModel || "default",
        ...(resolvedThoughtLevel !== undefined
          ? { thoughtLevel: resolvedThoughtLevel }
          : {}),
        ...(effectiveEpoch !== undefined
          ? { compactionEpoch: effectiveEpoch }
          : {}),
        ...(keptPendingSummary !== undefined
          ? { pendingCheckpointSummary: keptPendingSummary }
          : {}),
        ...(extra?.lastPeakInputTokens !== undefined
          ? { lastPeakInputTokens: extra.lastPeakInputTokens }
          : {}),
        systemPromptHash: currentSystemPromptHash,
      });
    };

    if (isDurable && !rotateForDurableCompaction) {
      saveDurableRecord(acpSessionId, {
        clearConsumedSummary: rejectedPendingSummary,
        lastPeakInputTokens: storedBefore?.lastPeakInputTokens,
      });
    }

    const rotatedHistory =
      rotateForDurableCompaction && durablePendingSummary !== undefined
        ? historyWithoutCompactionCheckpoint(
            extracted.history,
            durablePendingSummary,
          )
        : undefined;
    const rawPromptBlocks = buildPromptBlocks(extracted, {
      includeHistory: !didResume,
      ...(rotatedHistory !== undefined
        ? {
            historyText: formatCompleteHistory(rotatedHistory),
            historyImages: selectRotatedHistoryImages(
              rotatedHistory,
              extracted.latestUserImages,
            ),
          }
        : {}),
      responseFormat: callOptions.responseFormat,
    });
    // On session/resume, if dynamic system instructions/skills changed since session/new,
    // prepend a compact update header so resumed ACP sessions never run on stale rules/skills.
    const promptBlocks: AcpPromptBlock[] =
      didResume &&
      storedBefore?.systemPromptHash !== undefined &&
      storedBefore.systemPromptHash !== currentSystemPromptHash &&
      extracted.systemPrompt.length > 0
        ? [
            {
              type: "text",
              text: `<updated_turn_context>\n${extracted.systemPrompt.slice(-6000)}\n</updated_turn_context>`,
            },
            ...rawPromptBlocks,
          ]
        : rawPromptBlocks;

    streamingActive = true;
    let rawPromptResult: unknown;
    try {
      rawPromptResult = await proc.request(
        "session/prompt",
        {
          sessionId: acpSessionId,
          prompt: promptBlocks,
        },
        promptTimeoutMs,
        { resetOnActivity: true },
      );
    } catch (error) {
      if (signal.aborted) throw abortReasonOf(signal);
      proc.notify("session/cancel", { sessionId: acpSessionId });
      throw error;
    } finally {
      streamingActive = false;
      if (cancelGraceTimer !== undefined) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = undefined;
      }
    }

    if (signal.aborted) throw abortReasonOf(signal);

    const rawStopReason =
      isRecord(rawPromptResult) &&
      typeof rawPromptResult.stopReason === "string"
        ? rawPromptResult.stopReason
        : "end_turn";
    const resultUsage = isRecord(rawPromptResult)
      ? parseAcpUsage(rawPromptResult.usage)
      : undefined;
    const usage = toLanguageModelUsage(resultUsage ?? streamedUsage);

    if (isCompactionCheckpoint && store !== undefined) {
      const summary = assistantText.trim();
      if (summary.length === 0) {
        throw new AntigravityAcpError(
          "Antigravity ACP compaction returned an empty checkpoint summary",
          { retryable: true },
        );
      }
      const compactionKey = pendingCompactionCheckpointKey(
        store.filePath,
        normalizedSessionId,
      );
      const preCompactionSnapshot =
        durableConversationEntriesBySession.get(compactionKey);
      pendingCompactionCheckpoints.set(compactionKey, {
        summary,
        preCompactionEntries: preCompactionSnapshot?.entries ?? [],
        preCompactionEntriesAfterCheckpointCount:
          preCompactionSnapshot?.entriesAfterCheckpointCount ?? 0,
      });
      // Persist checkpoint summary durably on disk so a server restart before the next
      // turn STILL rotates the ACP session instead of resuming an unbounded context.
      const existingRec = store.get(normalizedSessionId);
      if (existingRec !== undefined) {
        store.set(normalizedSessionId, {
          ...existingRec,
          pendingCheckpointSummary: summary,
        });
      }
    }

    const observedPeakTokens = Math.max(
      peakUpdateInputTokens,
      rotateForDurableCompaction ? 0 : (storedBefore?.lastPeakInputTokens ?? 0),
      // If usage_update wasn't emitted, estimate conservatively from turn usage capped
      // against total input so long single-request contexts still trigger rotation.
      peakUpdateInputTokens === 0
        ? Math.min(resultUsage?.inputTokens ?? streamedUsage?.inputTokens ?? 0, thresholdTokens)
        : 0,
    );

    if (rotateForDurableCompaction) {
      saveDurableRecord(acpSessionId, {
        clearConsumedSummary: durablePendingSummary,
        lastPeakInputTokens: 0,
      });
      if (pendingCompactionKey !== undefined && durablePendingSummary !== undefined) {
        rememberAppliedCompactionCheckpoint(
          pendingCompactionKey,
          durablePendingSummary,
        );
        if (
          pendingCompactionCheckpoints
            .get(pendingCompactionKey)
            ?.summary.trim() === durablePendingSummary
        ) {
          pendingCompactionCheckpoints.delete(pendingCompactionKey);
        }
      }
    } else if (isDurable) {
      saveDurableRecord(acpSessionId, {
        clearConsumedSummary: rejectedPendingSummary,
        lastPeakInputTokens: observedPeakTokens,
      });
    }

    if (isDurable && pendingCompactionKey !== undefined) {
      const entriesWithAssistant =
        assistantText.length > 0
          ? [
              ...extracted.conversationEntries,
              { role: "assistant" as const, text: assistantText },
            ]
          : extracted.conversationEntries;
      rememberDurableConversationEntries(
        pendingCompactionKey,
        compactionSnapshotEntries(entriesWithAssistant),
      );
    }

    if (!isDurable && !proc.isExited) {
      await proc
        .request(
          "session/close",
          { sessionId: acpSessionId },
          Math.min(controlTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS),
        )
        .catch(() => undefined);
    }

    // Close the subprocess before emitting `finish` so consumers never observe
    // lingering child processes once the stream completes.
    const permissionDenials = proc.permissionDenials;
    await proc.close();

    if (signal.aborted) throw abortReasonOf(signal);

    emitter.closeActive();
    controller.enqueue({
      type: "response-metadata",
      id: acpSessionId,
      timestamp: new Date(),
      modelId: trimmedModel || "default",
    });
    controller.enqueue({
      type: "finish",
      finishReason: mapStopReason(rawStopReason),
      usage,
      providerMetadata: {
        [ANTIGRAVITY_PROVIDER_ID]: {
          acpSessionId,
          stopReason: rawStopReason,
          resumed: didResume,
          permissionDenials,
        },
      },
    });
    controller.close();
  } finally {
    if (cancelGraceTimer !== undefined) {
      clearTimeout(cancelGraceTimer);
    }
    if (subagentPollTimer !== undefined) {
      clearInterval(subagentPollTimer);
    }
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
    try {
      await proc?.close();
    } finally {
      releaseLock?.();
    }
  }
}

function asAcpError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new AntigravityAcpError(String(error));
}

function createAcpStream(
  model: string,
  callOptions: LanguageModelV4CallOptions,
  modelOptions: AntigravityAcpModelOptions,
): LanguageModelV4StreamResult {
  const warnings = buildCallWarnings(callOptions);
  if (callOptions.abortSignal?.aborted === true) {
    return {
      stream: new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings });
          controller.error(abortReasonOf(callOptions.abortSignal));
        },
      }),
    };
  }

  const cancelled = new AbortController();
  const signal = callOptions.abortSignal
    ? AbortSignal.any([callOptions.abortSignal, cancelled.signal])
    : cancelled.signal;

  let completed = Promise.resolve();
  const stream = new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings });
      completed = runAcpTurn({
        model,
        callOptions,
        modelOptions,
        signal,
        controller,
      }).catch((error: unknown) => {
        if (!cancelled.signal.aborted) {
          controller.error(asAcpError(error));
        }
      });
    },
    async cancel(reason) {
      cancelled.abort(reason);
      await completed;
    },
  });

  return { stream };
}

/**
 * Creates a `LanguageModelV4` runtime adapter backed by the official unmodified
 * `agy acp` binary over stdio JSON-RPC 2.0 (ACP v1).
 */
export function makeAntigravityAcpModel(
  model: string,
  options: AntigravityAcpModelOptions = {},
): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: ANTIGRAVITY_PROVIDER_ID,
    modelId: model,
    supportedUrls: {},
    doStream: (callOptions: LanguageModelV4CallOptions) =>
      Promise.resolve(createAcpStream(model, callOptions, options)),
    doGenerate: (callOptions: LanguageModelV4CallOptions) =>
      generateViaStream(
        () => Promise.resolve(createAcpStream(model, callOptions, options)),
        callOptions.abortSignal,
      ),
  };
}

/** Gracefully closes all running `agy acp` subprocesses. */
export async function shutdownAllAcpProcesses(): Promise<void> {
  await Promise.allSettled([...activeProcesses].map((proc) => proc.close()));
}

/** Resets in-memory session queues, caches, and kills any active child processes (tests only). */
export function resetAcpRuntimeForTests(): void {
  for (const proc of [...activeProcesses]) {
    proc.forceKill();
  }
  activeProcesses.clear();
  sessionQueues.clear();
  storeCache.clear();
  pendingCompactionCheckpoints.clear();
  appliedCompactionCheckpointSummaries.clear();
  durableConversationEntriesBySession.clear();
}
