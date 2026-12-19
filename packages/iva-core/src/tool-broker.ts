import { runToolCallGuard } from "./turn-checks.ts";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCodemode } from "./codemode.ts";
import type { ConnectedMcpServer, McpToolMetadata } from "./mcp-client.ts";
import { rankConnectionTools } from "./mcp-client.ts";
import type {
  MessageStreamEvent,
  SessionAuthContext,
  SkillDefinition,
  ToolContext,
  ToolDefinition,
} from "./types.ts";

const MAX_INLINE_TOOL_OUTPUT_BYTES = 12 * 1024;
// Loaded skill instructions are executable protocols, never truncated at the 12 KB
// generic tool-output threshold (single skills like promise-trap/use-spark are 19-69 KB,
// and batched load_skill calls can reach ~160 KB).
const MAX_INLINE_SKILL_OUTPUT_BYTES = 512 * 1024;
const SPILL_HEAD_CHARS = 4_000;
const SPILL_TAIL_CHARS = 2_000;
const TOOL_OUTPUT_SPILL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// agy acp 1.5.x packs MCP tool schemas smallest-first into a ~62KB eager budget and
// drops overflow tools as unknown. In compact (ACP) mode keep per-connection and total
// eager schemas well under that limit, deferring large catalogs (e.g. 111-tool
// telegram-userbot ≈ 54KB) to on-demand connection_search + connection_call (issue #437).
const COMPACT_MAX_CONNECTION_SCHEMA_BYTES = 16_000;
const COMPACT_MAX_TOTAL_SCHEMA_BYTES = 32_000;

function cleanupToolOutputSpills(spillDir: string): number {
  const cutoff = Date.now() - TOOL_OUTPUT_SPILL_RETENTION_MS;
  let entries;
  try {
    entries = readdirSync(spillDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".txt")) continue;
    const filePath = join(spillDir, entry.name);
    try {
      if (statSync(filePath).mtimeMs >= cutoff) continue;
      rmSync(filePath, { force: true });
      removed += 1;
    } catch {
      continue;
    }
  }
  return removed;
}

export interface CompactToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface BrokerProgressEvent {
  readonly toolName: string;
  readonly callId: string;
  readonly phase: "started" | "completed" | "failed";
  readonly isError?: boolean;
}

export interface McpToolExecutionContext {
  readonly connectionName: string;
  readonly remoteTool: string;
  readonly qualifiedName: string;
  readonly args: Record<string, unknown>;
  readonly grant: TurnBrokerGrant;
  readonly callId: string;
  readonly server: ConnectedMcpServer;
  readonly invoke: (
    toolName?: string,
    args?: Record<string, unknown>,
  ) => Promise<unknown>;
}

export type McpToolExecutor = (ctx: McpToolExecutionContext) => Promise<unknown>;

export interface ToolExecutionContext {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly rawArgs: Record<string, unknown>;
  readonly grant: TurnBrokerGrant;
  readonly callId: string;
  readonly ctx: ToolContext;
  readonly invoke: () => Promise<unknown>;
}

export type ToolExecutor = (ctx: ToolExecutionContext) => Promise<unknown>;

type BrokerTodoItem = { id: string; text: string; status: string };

export interface TurnBrokerGrant {
  readonly token: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly auth: SessionAuthContext | null;
  readonly channelKind: string;
  readonly abortController: AbortController;
  readonly skills: ReadonlyMap<string, SkillDefinition>;
  readonly emit: (event: MessageStreamEvent) => void;
  readonly onProgress?: (progress: BrokerProgressEvent) => void;
  readonly onAskQuestion?: (input: {
    readonly prompt: string;
    readonly options?: readonly { readonly id: string; readonly label: string }[];
    readonly input: Record<string, unknown>;
    readonly callId: string;
  }) => Promise<unknown>;
  readonly todos: BrokerTodoItem[];
  executedToolCalls: number;
}

const COMPACT_DESCRIPTIONS: Readonly<Record<string, string>> = {
  memory_search:
    "Search Iva Vault cards and summaries (put spelling variants in one query; history=true for past facts).",
  write_card: "Update Vault Card (fact, truth, merge).",
  remind:
    "Manage reminders: add (content text|task, text, at or cron), list, remove (id).",
  reminder_progress:
    "Save/read durable reminder progress: read, source, effect, or batch (up to 50 source/effect updates in one call).",
  owner_action_auth:
    "Manage confirmed owner authorities for external write actions: issue, revoke (private owner chat only), or list.",
  schedule:
    "Manage scheduled jobs: add, move, remove, list, run_now (text|task or command, at or cron).",
  send_file:
    "Send a file or image from Vault or tmp to the current Telegram chat (optional caption, as='document').",
  web_search: "Search the web (query, optional count 1..10).",
  web_fetch: "Fetch an https:// URL and return markdown/text/html (read-only).",
  helper:
    "Hand long work (>3 steps or >60s) to a background helper: start (task, may), list, close (id), outcome (id).",
  load_skill:
    "Load full instructions of one or more skills in one call (name='...' or names=['a','b']).",
  tasks: "Manage user tasks in Vault.",
  goal: "Manage autonomous goals (start, list, update, resume, close, verdict).",
  colleague: "Manage or delegate to Telegram colleague bots.",
  todo: "Maintain a session checklist surviving compaction (list, set, add, done).",
  connection_search:
    "Search connected MCP integrations by query to get exact tool names & schemas, then call via connection_call or codemode.",
  connection_call:
    "Call any MCP connection tool found via connection_search (name='connection__<server>__<tool>', arguments={...}).",
  codemode:
    "Run a short async JS script in an isolated Worker sandbox with tools.<name>(args), mcp.search(q), mcp.call(name,args), text(s). Use to batch multi-step tool/MCP chains and filter large outputs in 1 step.",
  ask_question:
    "Ask the user a structured question with optional buttons and wait for their reply.",
  bash: "Run a shell command on the host machine.",
  read_file: "Read a file (text or image) with optional line range.",
  write_file: "Create or overwrite a file.",
  glob: "Find files matching a glob pattern.",
  grep: "Search text across files with regex.",
};

const COMPACT_STRIP_SCHEMA_KEYS = new Set([
  "$schema",
  "description",
  "pattern",
  "format",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "additionalProperties",
]);

// JSON Schema dictionary keywords whose own keys are user-defined field/definition names
// (e.g. `properties.pattern`, `properties.format`, `properties.description`) and must
// NEVER be filtered by `COMPACT_STRIP_SCHEMA_KEYS`.
const COMPACT_SCHEMA_MAP_KEYS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

function compactToolSpecBytes(spec: CompactToolSpec): number {
  return Buffer.byteLength(
    JSON.stringify({
      name: spec.name,
      description: spec.description,
      parameters: spec.inputSchema,
    }),
    "utf8",
  );
}

function formatDeferredConnectionHint(serverNames: readonly string[]): string {
  const joined = [...serverNames].sort().join(", ");
  const summary = joined.length > 100 ? `${joined.slice(0, 99)}…` : joined;
  return `Search MCP tools (servers: ${summary}) to get names & schemas; call via connection_call or codemode.`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function compactSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(compactSchemaNode);
  if (!isRecord(node)) return node;
  // Collapse Zod nullable unions (`anyOf: [{ type: "string", ... }, { type: "null" }]`)
  // into compact JSON Schema `type: ["string", "null"]`; full Zod validation still runs
  // in `executeTool` (`validateToolInput`).
  if (Array.isArray(node.anyOf) && node.anyOf.length === 2) {
    const a = compactSchemaNode(node.anyOf[0]);
    const b = compactSchemaNode(node.anyOf[1]);
    const isPureNull = (v: unknown): boolean =>
      isRecord(v) && v.type === "null" && Object.keys(v).length === 1;
    const nonNull = isPureNull(a) ? b : isPureNull(b) ? a : null;
    if (isRecord(nonNull) && typeof nonNull.type === "string") {
      return { ...nonNull, type: [nonNull.type, "null"] };
    }
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (COMPACT_SCHEMA_MAP_KEYS.has(k) && isRecord(v)) {
      const preserved: Record<string, unknown> = {};
      for (const [entryKey, entrySchema] of Object.entries(v)) {
        preserved[entryKey] = compactSchemaNode(entrySchema);
      }
      out[k] = preserved;
      continue;
    }
    if (COMPACT_STRIP_SCHEMA_KEYS.has(k)) continue;
    out[k] = compactSchemaNode(v);
  }
  return out;
}

export function extractJsonSchema(schema: unknown, compact = false): Record<string, unknown> {
  let raw: Record<string, unknown> = { type: "object", properties: {} };
  if (isRecord(schema)) {
    const std = schema["~standard"];
    if (isRecord(std) && isRecord(std.jsonSchema) && typeof std.jsonSchema.input === "function") {
      raw = (std.jsonSchema.input as (opts: { target: string }) => Record<string, unknown>)({
        target: "draft-2020-12",
      });
    } else if (typeof schema.type === "string" || isRecord(schema.properties)) {
      raw = schema;
    }
  }
  return compact ? (compactSchemaNode(raw) as Record<string, unknown>) : raw;
}

async function validateToolInput(schema: unknown, input: unknown): Promise<unknown> {
  if (isRecord(schema)) {
    const std = schema["~standard"];
    if (isRecord(std) && typeof std.validate === "function") {
      const res = (await (std.validate as (v: unknown) => Promise<{ value?: unknown; issues?: readonly { message: string }[] }>)(
        input,
      ));
      if (res.issues && res.issues.length > 0) {
        throw new Error(res.issues.map((i) => i.message).join("; "));
      }
      return res.value;
    }
  }
  return input;
}

/**
 * Cap oversized tool outputs by spilling the full payload to disk and returning a
 * compact head+tail slice with the file path (W976: compress & search, never discard).
 */
export function capToolOutputWithSpill(
  value: unknown,
  options: { readonly spillDir: string; readonly toolName: string; readonly maxBytes?: number },
): unknown {
  const maxBytes = options.maxBytes ?? MAX_INLINE_TOOL_OUTPUT_BYTES;
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  if (serialized === undefined) return value;
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes <= maxBytes) return value;

  try {
    mkdirSync(options.spillDir, { recursive: true });
    const safeTool = options.toolName.replace(/[^a-zA-Z0-9_-]/gu, "_");
    const filePath = join(options.spillDir, `${safeTool}-${Date.now()}-${randomBytes(4).toString("hex")}.txt`);
    writeFileSync(filePath, serialized, "utf8");
    const head = serialized.slice(0, SPILL_HEAD_CHARS);
    const tail = serialized.slice(-SPILL_TAIL_CHARS);
    return {
      truncated: true,
      originalBytes: bytes,
      fullOutputFile: filePath,
      hint: "Full tool output was saved to fullOutputFile. Use read_file or grep on that path to inspect specific sections.",
      head,
      tail,
    };
  } catch {
    return serialized.slice(0, maxBytes) + "\n…[truncated]";
  }
}

function parseOutputObject(output: unknown): Record<string, unknown> | null {
  if (isRecord(output)) return output;
  if (typeof output !== "string" || !output.trimStart().startsWith("{")) return null;
  try {
    const parsed = JSON.parse(output) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readOutputError(
  outObj: Record<string, unknown> | null,
): { readonly code: string; readonly message: string } | null {
  if (
    outObj !== null &&
    typeof outObj.code === "string" &&
    outObj.code.length > 0 &&
    typeof outObj.message === "string" &&
    outObj.message.length > 0
  ) {
    return { code: outObj.code, message: outObj.message };
  }
  return null;
}

export function createActionResultEvent<TResult extends Record<string, unknown>>(input: {
  readonly result: TResult;
  readonly sequence: number;
  readonly stepIndex: number;
  readonly turnId: string;
  readonly rejected?: boolean;
}) {
  const out = input.result.output;
  const outObj = parseOutputObject(out);
  const outputError = readOutputError(outObj);
  const isErr =
    input.result.isError === true ||
    outObj?.isError === true ||
    outputError !== null;
  const status = input.rejected ? "rejected" : isErr ? "failed" : "completed";
  return {
    type: "action.result" as const,
    timestamp: new Date().toISOString(),
    data: {
      turnId: input.turnId,
      sequence: input.sequence,
      stepIndex: input.stepIndex,
      callId: input.result.callId,
      toolName: input.result.toolName,
      status,
      ...(status === "failed" ? { isError: true } : {}),
      result: input.result,
      ...(isErr
        ? {
            error: outputError ?? {
              code: "ACTION_RESULT_FAILED",
              message:
                typeof out === "string"
                  ? out
                  : (() => {
                      try {
                        return JSON.stringify(out);
                      } catch {
                        return "Tool execution failed";
                      }
                    })(),
            },
          }
        : {}),
    },
  };
}

export class ToolBroker {
  readonly tools = new Map<string, ToolDefinition>();
  readonly mcpServers = new Map<string, ConnectedMcpServer>();
  private readonly grants = new Map<string, TurnBrokerGrant>();
  private readonly sessionTodos = new Map<string, BrokerTodoItem[]>();
  private readonly spillDir: string;
  private readonly mcpToolExecutor?: McpToolExecutor;
  private readonly toolExecutor?: ToolExecutor;

  constructor(options: {
    readonly spillDir: string;
    readonly mcpToolExecutor?: McpToolExecutor;
    readonly toolExecutor?: ToolExecutor;
  }) {
    this.spillDir = options.spillDir;
    this.mcpToolExecutor = options.mcpToolExecutor;
    this.toolExecutor = options.toolExecutor;
    this.cleanupSpillOutputs();
  }

  private cleanupSpillOutputs(): void {
    const removed = cleanupToolOutputSpills(this.spillDir);
    if (removed > 0) console.log(`[iva-core] tool-output spill cleanup removed ${removed} stale file(s)`);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerTool(name: string, tool: ToolDefinition<any, any>): void {
    this.tools.set(name, tool as ToolDefinition);
  }

  registerMcpServer(server: ConnectedMcpServer): void {
    this.mcpServers.set(server.name, server);
  }

  issueGrant(
    input: Omit<TurnBrokerGrant, "token" | "todos" | "executedToolCalls">,
  ): TurnBrokerGrant {
    const token = randomBytes(24).toString("base64url");
    let todos = this.sessionTodos.get(input.sessionId);
    if (!todos) {
      todos = [];
      this.sessionTodos.set(input.sessionId, todos);
    }
    const grant: TurnBrokerGrant = {
      ...input,
      token,
      todos,
      executedToolCalls: 0,
    };
    this.grants.set(token, grant);
    return grant;
  }

  revokeGrant(token: string): void {
    const grant = this.grants.get(token);
    if (grant) {
      grant.abortController.abort(new Error("Turn cancelled or ended"));
      this.grants.delete(token);
    }
  }

  verifyGrant(token: string | null | undefined): TurnBrokerGrant | null {
    if (!token) return null;
    for (const [key, grant] of this.grants.entries()) {
      const a = Buffer.from(key);
      const b = Buffer.from(token);
      if (a.length === b.length && timingSafeEqual(a, b)) {
        return grant;
      }
    }
    return null;
  }

  async listTools(
    options: {
      readonly compact?: boolean;
      readonly excludeNativeHostTools?: boolean;
      readonly excludeConnections?: readonly string[];
      readonly maxToolNameLength?: number;
    } = {},
  ): Promise<CompactToolSpec[]> {
    const compact = options.compact === true;
    const nativeSkip = options.excludeNativeHostTools
      ? new Set(["bash", "read_file", "write_file", "glob", "grep"])
      : new Set<string>();
    const excludedConnections = new Set(
      (options.excludeConnections ?? []).map((name) => name.trim()).filter(Boolean),
    );
    const maxNameLen =
      typeof options.maxToolNameLength === "number" &&
      Number.isFinite(options.maxToolNameLength) &&
      options.maxToolNameLength > 0
        ? Math.floor(options.maxToolNameLength)
        : undefined;
    const fitsNameLimit = (name: string): boolean =>
      maxNameLen === undefined || name.length <= maxNameLen;
    const specs: CompactToolSpec[] = [];

    for (const [name, tool] of this.tools.entries()) {
      if (nativeSkip.has(name) || !fitsNameLimit(name)) continue;
      specs.push({
        name,
        description: compact
          ? (COMPACT_DESCRIPTIONS[name] ?? (tool.description ?? "").slice(0, 180))
          : (tool.description ?? ""),
        inputSchema: extractJsonSchema(tool.inputSchema, compact),
      });
    }

    // Built-in universal Iva tools always available on ALL providers (including agy!)
    const builtIns: CompactToolSpec[] = [
      {
        name: "load_skill",
        description: COMPACT_DESCRIPTIONS.load_skill,
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string" },
            names: { type: "array", items: { type: "string" } },
          },
        },
      },
      {
        name: "todo",
        description: COMPACT_DESCRIPTIONS.todo,
        inputSchema: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["list", "set", "add", "done"] },
            items: { type: "array", items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" }, status: { type: "string" } } } },
            text: { type: "string" },
            id: { type: "string" },
          },
          required: ["action"],
        },
      },
      {
        name: "connection_search",
        description: COMPACT_DESCRIPTIONS.connection_search,
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            limit: { type: "number" },
          },
          required: ["query"],
        },
      },
      {
        name: "codemode",
        description: COMPACT_DESCRIPTIONS.codemode,
        inputSchema: {
          type: "object",
          properties: {
            code: { type: "string" },
            timeoutMs: { type: "number" },
          },
          required: ["code"],
        },
      },
      {
        name: "ask_question",
        description: COMPACT_DESCRIPTIONS.ask_question,
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            options: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string" },
                  label: { type: "string" },
                  description: { type: "string" },
                },
                required: ["id", "label"],
              },
            },
          },
          required: ["prompt"],
        },
      },
    ];
    for (const spec of builtIns) {
      if (fitsNameLimit(spec.name)) specs.push(spec);
    }

    const connectionCallSpec: CompactToolSpec = {
      name: "connection_call",
      description: COMPACT_DESCRIPTIONS.connection_call,
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string" },
          arguments: { type: "object" },
        },
        required: ["name"],
      },
    };

    // Universal lazy MCP broker (ADR-0035, pi-mcp-adapter + Manus KV-cache pattern):
    // By default, NO MCP server dumps its catalog into the top-level `tools` array on any
    // provider (`compact: true` or `compact: false`). Every connection stays reachable via
    // the fixed pair `connection_search` + `connection_call` (or `codemode`), keeping tool
    // schemas ~300 tokens and 100% prefix-cache stable even when remote catalogs change.
    // Only connections that explicitly opt in via `definition.directTools` expose those
    // selected tools eagerly (still bounded by compact schema budgets in ACP mode).
    type DirectCandidate = {
      readonly serverName: string;
      readonly specs: CompactToolSpec[];
      readonly bytes: number;
      readonly hasDeferredRemainder: boolean;
    };
    const directCandidates: DirectCandidate[] = [];
    const deferredServers: string[] = [];

    for (const server of this.mcpServers.values()) {
      if (excludedConnections.has(server.name)) continue;
      const directOpt = server.definition.directTools;
      const wantsDirect =
        directOpt === true || (Array.isArray(directOpt) && directOpt.length > 0);
      if (!wantsDirect) {
        deferredServers.push(server.name);
        continue;
      }
      const mcpTools = await server.listTools();
      if (mcpTools.length === 0) {
        deferredServers.push(server.name);
        continue;
      }
      const allowSet = Array.isArray(directOpt) ? new Set(directOpt) : null;
      const selectedSpecs: CompactToolSpec[] = [];
      let omittedAny = false;
      for (const mt of mcpTools) {
        if (allowSet !== null && !allowSet.has(mt.toolName)) {
          omittedAny = true;
          continue;
        }
        if (!fitsNameLimit(mt.qualifiedName)) {
          omittedAny = true;
          continue;
        }
        selectedSpecs.push({
          name: mt.qualifiedName,
          description: compact ? mt.description.slice(0, 180) : mt.description,
          inputSchema: compact
            ? (compactSchemaNode(mt.inputSchema) as Record<string, unknown>)
            : mt.inputSchema,
        });
      }
      if (selectedSpecs.length === 0) {
        deferredServers.push(server.name);
        continue;
      }
      directCandidates.push({
        serverName: server.name,
        specs: selectedSpecs,
        bytes: selectedSpecs.reduce((sum, spec) => sum + compactToolSpecBytes(spec), 0),
        hasDeferredRemainder: omittedAny,
      });
    }

    if (directCandidates.length > 0) {
      directCandidates.sort(
        (a, b) => a.bytes - b.bytes || a.serverName.localeCompare(b.serverName),
      );
      let usedBytes = specs.reduce(
        (sum, spec) => sum + compactToolSpecBytes(spec),
        compactToolSpecBytes(connectionCallSpec),
      );
      for (const candidate of directCandidates) {
        const fitsBudget =
          !compact ||
          (candidate.bytes <= COMPACT_MAX_CONNECTION_SCHEMA_BYTES &&
            usedBytes + candidate.bytes <= COMPACT_MAX_TOTAL_SCHEMA_BYTES);
        if (fitsBudget) {
          specs.push(...candidate.specs);
          usedBytes += candidate.bytes;
          if (candidate.hasDeferredRemainder) {
            deferredServers.push(candidate.serverName);
          }
        } else {
          deferredServers.push(candidate.serverName);
        }
      }
    }

    if (deferredServers.length > 0 && fitsNameLimit(connectionCallSpec.name)) {
      const searchIndex = specs.findIndex((spec) => spec.name === "connection_search");
      if (searchIndex !== -1) {
        const search = specs[searchIndex];
        const hint = {
          ...search,
          description: formatDeferredConnectionHint(deferredServers),
        };
        const currentBytes = specs.reduce((sum, spec) => sum + compactToolSpecBytes(spec), compactToolSpecBytes(connectionCallSpec));
        if (
          !compact ||
          currentBytes - compactToolSpecBytes(search) + compactToolSpecBytes(hint) <=
            COMPACT_MAX_TOTAL_SCHEMA_BYTES
        ) {
          specs[searchIndex] = hint;
        }
      }
      specs.push(connectionCallSpec);
    }

    return specs;
  }

  async executeTool(
    grant: TurnBrokerGrant,
    toolName: string,
    rawArgs: unknown,
    callId: string = randomUUID(),
    options: { readonly skipSpill?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<{ readonly output: unknown; readonly isError: boolean }> {
    if (grant.abortController.signal.aborted || options.signal?.aborted) {
      return { output: { error: "Turn was cancelled" }, isError: true };
    }
    let effectiveGrant = grant;
    let detachAbort: (() => void) | undefined;
    if (options.signal) {
      const childController = new AbortController();
      const abortChild = (reason?: unknown) => {
        if (!childController.signal.aborted) childController.abort(reason);
      };
      const onParent = () => abortChild(grant.abortController.signal.reason);
      const onExtra = () => abortChild(options.signal?.reason);
      grant.abortController.signal.addEventListener("abort", onParent, { once: true });
      options.signal.addEventListener("abort", onExtra, { once: true });
      detachAbort = () => {
        grant.abortController.signal.removeEventListener("abort", onParent);
        options.signal?.removeEventListener("abort", onExtra);
      };
      effectiveGrant = { ...grant, abortController: childController };
    }
    grant.executedToolCalls += 1;

    grant.emit({
      type: "actions.requested",
      timestamp: new Date().toISOString(),
      data: {
        turnId: grant.turnId,
        stepIndex: 0,
        actions: [
          {
            kind: "tool-call",
            callId,
            name: toolName,
            toolName,
            input:
              typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)
                ? (rawArgs as Record<string, unknown>)
                : { value: rawArgs },
          },
        ],
      },
    });
    grant.onProgress?.({ toolName, callId, phase: "started" });

    let output: unknown;
    let threw = false;
    try {
      // IVA-CHECKS-1218: owner guard before the tool runs; a refusal is the tool result.
      const refused = await runToolCallGuard({ toolName, input: rawArgs });
      if (refused !== null) {
        threw = true;
        output = { error: refused };
      } else output = await this.dispatchTool(effectiveGrant, toolName, rawArgs, callId);
    } catch (error) {
      threw = true;
      output = { error: error instanceof Error ? error.message : String(error) };
    } finally {
      detachAbort?.();
    }

    const rawOutObj = parseOutputObject(output);
    const rawOutputError = readOutputError(rawOutObj);
    const isError = threw || rawOutObj?.isError === true || rawOutputError !== null;

    this.cleanupSpillOutputs();
    const inlineCapBytes =
      toolName === "load_skill" ? MAX_INLINE_SKILL_OUTPUT_BYTES : MAX_INLINE_TOOL_OUTPUT_BYTES;
    const boundedOutput = options.skipSpill
      ? output
      : capToolOutputWithSpill(output, {
          spillDir: this.spillDir,
          toolName,
          maxBytes: inlineCapBytes,
        });

    const resultItem = {
      callId,
      name: toolName,
      toolName,
      status: isError ? "failed" : "completed",
      ...(isError ? { isError: true } : {}),
      output: boundedOutput,
    };
    const event = createActionResultEvent({
      result: resultItem,
      sequence: 0,
      stepIndex: 0,
      turnId: grant.turnId,
    });
    const spillError =
      rawOutputError !== null && boundedOutput !== output
        ? { code: rawOutputError.code, message: rawOutputError.message.slice(0, 1024) }
        : undefined;
    grant.emit({
      ...event,
      data: {
        ...event.data,
        callId,
        toolName,
        ...(spillError ? { error: spillError } : {}),
        output: boundedOutput,
      },
    });
    grant.onProgress?.({
      toolName,
      callId,
      phase: isError ? "failed" : "completed",
      isError,
    });

    return { output: boundedOutput, isError };
  }

  private async dispatchTool(
    grant: TurnBrokerGrant,
    toolName: string,
    rawArgs: unknown,
    callId: string,
  ): Promise<unknown> {
    if (toolName === "load_skill") {
      const args = isRecord(rawArgs) ? rawArgs : {};
      const batchNames = Array.isArray(args.names)
        ? [
            ...new Set(
              args.names
                .filter((item): item is string => typeof item === "string")
                .map((item) => item.trim())
                .filter(Boolean),
            ),
          ]
        : [];
      if (batchNames.length > 0) {
        const loaded: Array<{
          readonly name: string;
          readonly description?: string;
          readonly content?: string;
          readonly files?: string[];
        }> = [];
        const missing: string[] = [];
        for (const skillName of batchNames) {
          const skill = grant.skills.get(skillName);
          if (!skill) {
            missing.push(skillName);
            continue;
          }
          loaded.push({
            name: skillName,
            description: skill.description,
            content: skill.content,
            ...(skill.files ? { files: Object.keys(skill.files) } : {}),
          });
        }
        return {
          skills: loaded,
          ...(missing.length > 0
            ? { missing, availableSkills: [...grant.skills.keys()].sort() }
            : {}),
        };
      }
      const name = typeof args.name === "string" ? args.name.trim() : "";
      const skill = grant.skills.get(name);
      if (!skill) {
        return {
          error: `Skill "${name}" not found`,
          availableSkills: [...grant.skills.keys()].sort(),
        };
      }
      return {
        name,
        description: skill.description,
        content: skill.content,
        ...(skill.files ? { files: Object.keys(skill.files) } : {}),
      };
    }

    if (toolName === "codemode") {
      const args = isRecord(rawArgs) ? rawArgs : {};
      const code = typeof args.code === "string" ? args.code : "";
      const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : undefined;
      return runCodemode(
        { code, timeoutMs },
        {
          signal: grant.abortController.signal,
          // Intermediate tool results stay intact inside the sandbox so the script can
          // filter large payloads; the final codemode output itself is capped at 12 KB.
          executeTool: (innerName, innerArgs, innerSignal) =>
            this.executeTool(grant, innerName, innerArgs, undefined, {
              skipSpill: true,
              signal: innerSignal,
            }),
        },
      );
    }

    if (toolName === "todo") {
      const args = isRecord(rawArgs) ? rawArgs : {};
      const action = typeof args.action === "string" ? args.action : "list";
      if (action === "set" && Array.isArray(args.items)) {
        grant.todos.length = 0;
        for (const item of args.items) {
          if (!isRecord(item) || typeof item.text !== "string") continue;
          grant.todos.push({
            id: typeof item.id === "string" ? item.id : String(grant.todos.length + 1),
            text: item.text,
            status: typeof item.status === "string" ? item.status : "pending",
          });
        }
      } else if (action === "add" && typeof args.text === "string") {
        grant.todos.push({
          id: String(grant.todos.length + 1),
          text: args.text,
          status: "pending",
        });
      } else if (action === "done" && typeof args.id === "string") {
        const found = grant.todos.find((t) => t.id === args.id);
        if (found) found.status = "done";
      }
      return { items: grant.todos.map((item) => ({ ...item })) };
    }

    if (toolName === "connection_search") {
      const args = isRecord(rawArgs) ? rawArgs : {};
      const query = typeof args.query === "string" ? args.query : "";
      const limit = typeof args.limit === "number" ? Math.min(25, Math.max(1, args.limit)) : 10;
      const all: McpToolMetadata[] = [];
      for (const srv of this.mcpServers.values()) {
        all.push(...(await srv.listTools()));
      }
      const ranked = rankConnectionTools(all, query, limit);
      return {
        matches: ranked.map((m) => ({
          name: m.qualifiedName,
          connection: m.connectionName,
          description: m.description.slice(0, 240),
          inputSchema: compactSchemaNode(m.inputSchema) as Record<string, unknown>,
        })),
      };
    }

    if (toolName === "ask_question" && grant.onAskQuestion) {
      const args = isRecord(rawArgs) ? rawArgs : {};
      const prompt =
        typeof args.prompt === "string"
          ? args.prompt
          : typeof args.question === "string"
            ? args.question
            : "";
      if (prompt.trim().length === 0) return { error: "ask_question requires a non-empty prompt" };
      const options = Array.isArray(args.options)
        ? args.options.flatMap((item) => {
            if (!isRecord(item) || typeof item.id !== "string" || typeof item.label !== "string") return [];
            return [{
              id: item.id,
              label: item.label,
              ...(typeof item.description === "string" ? { description: item.description } : {}),
            }];
          })
        : undefined;
      return grant.onAskQuestion({
        prompt,
        ...(options !== undefined && options.length > 0 ? { options } : {}),
        input: args,
        callId,
      });
    }

    if (toolName === "connection_call") {
      const args = isRecord(rawArgs) ? rawArgs : {};
      const targetName = typeof args.name === "string" ? args.name.trim() : "";
      if (!targetName) {
        throw new Error(
          'connection_call requires a non-empty "name" (e.g. connection__<server>__<tool>). Call connection_search first to discover tool names.',
        );
      }
      const mcpTarget = await this.resolveMcpTool(targetName);
      if (!mcpTarget) {
        throw new Error(
          `MCP connection tool "${targetName}" not found. Call connection_search first to get the exact connection__<server>__<tool> name.`,
        );
      }
      const toolArgs = isRecord(args.arguments) ? args.arguments : {};
      return this.invokeMcpTarget(grant, targetName, mcpTarget, toolArgs, callId);
    }

    // Connected MCP tool: connection__<server>__<tool>
    const mcpTarget = await this.resolveMcpTool(toolName);
    if (mcpTarget) {
      const args = isRecord(rawArgs) ? rawArgs : {};
      return this.invokeMcpTarget(grant, toolName, mcpTarget, args, callId);
    }

    const tool = this.tools.get(toolName);
    if (!tool) throw new Error(`Unknown tool: ${toolName}`);
    const validated = await validateToolInput(tool.inputSchema, rawArgs);
    const ctx: ToolContext = {
      abortSignal: grant.abortController.signal,
      callId,
      session: {
        id: grant.sessionId,
        turn: { id: grant.turnId },
        auth: grant.auth ?? { initiator: null, current: null },
      },
      channel: { kind: grant.channelKind },
    };
    if (this.toolExecutor) {
      return this.toolExecutor({
        toolName,
        args: isRecord(validated) ? validated : {},
        rawArgs: isRecord(rawArgs) ? rawArgs : {},
        grant,
        callId,
        ctx,
        invoke: () => Promise.resolve(tool.execute(validated, ctx)),
      });
    }
    return tool.execute(validated, ctx);
  }

  private invokeMcpTarget(
    grant: TurnBrokerGrant,
    qualifiedName: string,
    mcpTarget: { readonly server: ConnectedMcpServer; readonly remoteTool: string },
    args: Record<string, unknown>,
    callId: string,
  ): Promise<unknown> {
    const invoke = (
      targetTool: string = mcpTarget.remoteTool,
      targetArgs: Record<string, unknown> = args,
    ) =>
      mcpTarget.server.callTool(
        targetTool,
        targetArgs,
        grant.abortController.signal,
      );
    if (this.mcpToolExecutor) {
      return this.mcpToolExecutor({
        connectionName: mcpTarget.server.name,
        remoteTool: mcpTarget.remoteTool,
        qualifiedName,
        args,
        grant,
        callId,
        server: mcpTarget.server,
        invoke,
      });
    }
    return invoke();
  }

  private async resolveMcpTool(
    toolName: string,
  ): Promise<{ readonly server: ConnectedMcpServer; readonly remoteTool: string } | null> {
    if (!toolName.startsWith("connection__")) return null;
    const rest = toolName.slice("connection__".length);
    const candidates: Array<{ readonly server: ConnectedMcpServer; readonly remoteTool: string }> = [];
    for (const [serverName, server] of this.mcpServers.entries()) {
      if (serverName.length === 0) continue;
      const prefix = `${serverName}__`;
      if (rest.startsWith(prefix) && rest.length > prefix.length) {
        candidates.push({ server, remoteTool: rest.slice(prefix.length) });
      }
    }
    const [first] = candidates;
    if (first && candidates.length === 1) return first;
    if (first) {
      candidates.sort((a, b) => b.server.name.length - a.server.name.length);
      for (const candidate of candidates) {
        const tools = await candidate.server.listTools().catch(() => []);
        if (tools.some((t) => t.toolName === candidate.remoteTool)) return candidate;
      }
      return candidates[0] ?? first;
    }
    if (this.tools.has(toolName)) return null;
    const sep = rest.indexOf("__");
    if (sep > 0 && sep + 2 < rest.length) {
      throw new Error(`MCP connection "${rest.slice(0, sep)}" is not configured`);
    }
    return null;
  }
}
