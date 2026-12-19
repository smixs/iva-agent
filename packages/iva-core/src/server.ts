import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Allow Node 24 native TS execution to resolve TS-convention `.js` relative specifiers to `.ts`.
let tsResolveHookInstalled = false;
function ensureTsResolveHook(): void {
  if (tsResolveHookInstalled) return;
  tsResolveHookInstalled = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
          const tsSpecifier = `${specifier.slice(0, -3)}.ts`;
          try {
            const parentDir = resolve(fileURLToPath(context.parentURL), "..");
            if (existsSync(resolve(parentDir, tsSpecifier))) {
              return nextResolve(tsSpecifier, context);
            }
          } catch {
            // fall through to original error
          }
        }
        // A plugin mount imports its package folder (`../../plugins/<name>/sh.iva/.`): its `main`.
        if ((err as { code?: string }).code === "ERR_UNSUPPORTED_DIR_IMPORT" && context.parentURL?.startsWith("file:")) {
          try {
            const dir = resolve(fileURLToPath(context.parentURL), "..", specifier);
            const { main } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { main?: unknown };
            if (typeof main === "string") return nextResolve(pathToFileURL(join(dir, main)).href, context);
          } catch {
            // fall through to original error
          }
        }
        throw err;
      }
    },
  });
}
import { Cron } from "croner";
import type { LanguageModel, ModelMessage } from "ai";
import { extractBearerToken, routeAuth } from "./auth.ts";
import {
  COMPACTION_CHECKPOINT_MARKER,
  compactMessages,
  estimateTokens,
  isLegacyBackgroundCheckpoint,
  measureContextTokensAfterCompaction,
  measureContextTokensBeforeCompaction,
} from "./compaction.ts";
import { createMcpConnectionClient } from "./mcp-client.ts";
import { SessionManager, type PendingInputRequest, type StoredSessionRecord } from "./sessions.ts";
import { ToolBroker } from "./tool-broker.ts";
import { resolveTelegramInputResponses } from "./telegram.ts";
import { defaultTurnStepPolicy, legacyTurnStepPolicy, sanitizeTurnStepPolicy } from "./step-ceiling.ts";
import {
  applyPendingBackgroundCheckpoint,
  buildModelFailurePayload,
  classifyModelCallError,
  runToolLoop,
  hasInFlightBackgroundCompaction,
  waitForInFlightBackgroundCompaction,
  type PendingToolInputCall,
  type ToolLoopStepModel,
} from "./tool-loop.ts";
import { failedTurnOutcome, outcomeFromFinalText } from "./turn-outcome.ts";
import type {
  AgentConfig,
  AuthFn,
  Channel,
  CompactSessionResult,
  DynamicResolver,
  HookContext,
  HttpRouteDefinition,
  InputResponse,
  McpConnectionDefinition,
  MessageStreamEvent,
  RouteHandlerArgs,
  ScheduleDefinition,
  Session,
  SessionAuthContext,
  SessionSendOptions,
  SkillDefinition,
  ToolDefinition,
} from "./types.ts";

interface LoadedHook {
  readonly events: Readonly<Record<string, (event: unknown, ctx: HookContext) => void | Promise<void>>>;
}

/**
 * Пульс потока событий хода. Меньше 300 с — порога, после которого fetch в Node (undici
 * `bodyTimeout`) рвёт немой ответ; `IVA_STREAM_KEEPALIVE_MS` — шов теста.
 */
export const STREAM_KEEPALIVE_MS = 30_000;
function streamKeepaliveMs(): number {
  const raw = Number(process.env.IVA_STREAM_KEEPALIVE_MS);
  return Number.isFinite(raw) && raw >= 10 ? raw : STREAM_KEEPALIVE_MS;
}

export interface LoadedAgentApp {
  readonly agentConfig: AgentConfig;
  readonly staticInstructions: string[];
  readonly dynamicInstructions: DynamicResolver<unknown>[];
  readonly tools: Map<string, ToolDefinition>;
  readonly hooks: LoadedHook[];
  readonly channels: Map<string, Channel>;
  readonly eveChannelAuth: AuthFn<Request>[];
  readonly schedules: ScheduleDefinition[];
  readonly staticSkills: Map<string, SkillDefinition>;
  readonly dynamicSkills: DynamicResolver<unknown>[];
  readonly mcpConnections: Map<string, McpConnectionDefinition>;
  readonly instrumentationSetup?: () => void | Promise<void>;
}

function parseFrontmatterSkill(raw: string, fallbackName: string): SkillDefinition {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(raw);
  if (!match) return { name: fallbackName, description: fallbackName, content: raw.trim() };
  const header = match[1];
  const body = match[2].trim();
  const descMatch = /^description:\s*(.+)$/mu.exec(header);
  const nameMatch = /^name:\s*(.+)$/mu.exec(header);
  const unquote = (s: string) => s.trim().replace(/^["']|["']$/gu, "");
  return {
    name: nameMatch ? unquote(nameMatch[1]) : fallbackName,
    description: descMatch ? unquote(descMatch[1]) : fallbackName,
    content: body,
  };
}

function listCodeFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.(?:ts|mts|mjs|js)$/u.test(f) && !f.endsWith(".test.ts") && !f.endsWith(".d.ts"))
    .sort()
    .map((f) => join(dir, f));
}

async function importDefault(filePath: string): Promise<unknown> {
  const mod = (await import(pathToFileURL(filePath).href)) as { default?: unknown };
  return mod.default;
}

export interface NormalizedInstruction {
  readonly role: "system" | "user";
  readonly content: string;
}

export function normalizeInstructionPiece(piece: unknown): NormalizedInstruction | null {
  if (typeof piece === "string") {
    const trimmed = piece.trim();
    return trimmed ? { role: "system", content: trimmed } : null;
  }
  if (!piece || typeof piece !== "object") return null;
  const obj = piece as {
    readonly content?: unknown;
    readonly markdown?: unknown;
    readonly role?: unknown;
  };
  const raw =
    typeof obj.content === "string"
      ? obj.content
      : typeof obj.markdown === "string"
        ? obj.markdown
        : null;
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const role: "system" | "user" = obj.role === "user" ? "user" : "system";
  return { role, content: trimmed };
}

/**
 * Одна форма скилла для хода: текст инструкции всегда в `content`.
 *
 * Статический скилл с диска уже несёт `content` (parseFrontmatterSkill). Динамический —
 * живые скиллы владельца и плагинов из agent/skills/custom.ts — несёт `markdown`: сырой
 * SKILL.md с frontmatter, в той форме, какую принимал eve. eve отдавал модели тело без
 * frontmatter (load-skill.ts:38 → sandbox-access.ts:53), здесь то же. Без строки текста
 * скилл не годен — null, как у normalizeInstructionPiece.
 */
export function normalizeSkillDefinition(name: string, skill: unknown): SkillDefinition | null {
  if (!skill || typeof skill !== "object") return null;
  const obj = skill as SkillDefinition & { readonly markdown?: unknown };
  if (typeof obj.content === "string") return obj;
  if (typeof obj.markdown !== "string") return null;
  const parsed = parseFrontmatterSkill(obj.markdown, name);
  const description =
    typeof obj.description === "string" && obj.description.trim()
      ? obj.description
      : parsed.description;
  return { ...obj, description, content: parsed.content };
}

export async function resolveTurnInstructions(
  app: Pick<LoadedAgentApp, "staticInstructions" | "dynamicInstructions">,
  startEvent: MessageStreamEvent,
  hookCtx: HookContext,
): Promise<{
  readonly systemParts: string[];
  readonly userMessages: ModelMessage[];
}> {
  const systemParts = [...app.staticInstructions];
  const userMessages: ModelMessage[] = [];
  for (const dyn of app.dynamicInstructions) {
    const fn = dyn.events["turn.started"] ?? dyn.events["step.started"];
    if (!fn) continue;
    const piece = await Promise.resolve(fn(startEvent, hookCtx)).catch(() => null);
    const normalized = normalizeInstructionPiece(piece);
    if (!normalized) continue;
    if (normalized.role === "user") {
      userMessages.push({ role: "user", content: normalized.content });
    } else {
      systemParts.push(normalized.content);
    }
  }
  return { systemParts, userMessages };
}

export async function loadAgentApp(rootDir: string): Promise<LoadedAgentApp> {
  ensureTsResolveHook();
  const agentDir = join(rootDir, "agent");
  const agentConfig = (await importDefault(join(agentDir, "agent.ts"))) as AgentConfig;

  const staticInstructions: string[] = [];
  const dynamicInstructions: DynamicResolver<unknown>[] = [];
  const rootMd = join(agentDir, "instructions.md");
  if (existsSync(rootMd)) staticInstructions.push(readFileSync(rootMd, "utf8").trim());
  const instrDir = join(agentDir, "instructions");
  if (existsSync(instrDir)) {
    for (const file of readdirSync(instrDir).sort()) {
      const full = join(instrDir, file);
      if (file.endsWith(".md")) {
        staticInstructions.push(readFileSync(full, "utf8").trim());
      } else if (/\.(?:ts|js)$/u.test(file) && !file.endsWith(".test.ts")) {
        const val = await importDefault(full);
        if (val && typeof val === "object" && (val as { __eveKind?: string }).__eveKind === "dynamic") {
          dynamicInstructions.push(val as DynamicResolver<unknown>);
        } else {
          const normalized = normalizeInstructionPiece(val);
          if (normalized) staticInstructions.push(normalized.content);
        }
      }
    }
  }

  const tools = new Map<string, ToolDefinition>();
  for (const file of listCodeFiles(join(agentDir, "tools"))) {
    const val = await importDefault(file);
    if (val && typeof val === "object" && (val as { __eveKind?: string }).__eveKind === "tool") {
      tools.set(basename(file, extname(file)), val as ToolDefinition);
    }
  }

  // Plugin mounts (scripts/lib/plugin-build.ts): each tool an extension carries is `<ns>__<tool>`.
  // A mount that does not load costs its plugin, not the agent.
  for (const file of listCodeFiles(join(agentDir, "extensions"))) {
    const ns = basename(file, extname(file));
    const val = await importDefault(file).catch((err: unknown) => {
      console.error(`[iva-core] extension ${ns} not loaded:`, err);
      return null;
    });
    if (!val || typeof val !== "object" || (val as { __eveKind?: string }).__eveKind !== "extension") continue;
    for (const [name, tool] of Object.entries((val as { tools?: Record<string, unknown> }).tools ?? {})) {
      if (tool && typeof tool === "object" && (tool as { __eveKind?: string }).__eveKind === "tool") {
        tools.set(`${ns}__${name}`, tool as ToolDefinition);
      }
    }
  }

  const hooks: LoadedHook[] = [];
  for (const file of listCodeFiles(join(agentDir, "hooks"))) {
    const val = await importDefault(file);
    if (val && typeof val === "object" && (val as { __eveKind?: string }).__eveKind === "hook") {
      hooks.push(val as LoadedHook);
    }
  }

  const channels = new Map<string, Channel>();
  let eveChannelAuth: AuthFn<Request>[] = [];
  for (const file of listCodeFiles(join(agentDir, "channels"))) {
    const val = await importDefault(file);
    if (!val || typeof val !== "object") continue;
    const kind = (val as { __eveKind?: string }).__eveKind;
    if (kind === "eve-channel") {
      eveChannelAuth = [...((val as { auth?: AuthFn<Request>[] }).auth ?? [])];
    } else if (kind === "channel") {
      channels.set(basename(file, extname(file)), val as Channel);
    }
  }

  const schedules: ScheduleDefinition[] = [];
  for (const file of listCodeFiles(join(agentDir, "schedules"))) {
    const val = await importDefault(file);
    if (val && typeof val === "object" && (val as { __eveKind?: string }).__eveKind === "schedule") {
      schedules.push(val as ScheduleDefinition);
    }
  }

  const staticSkills = new Map<string, SkillDefinition>();
  const dynamicSkills: DynamicResolver<unknown>[] = [];
  const skillsDir = join(agentDir, "skills");
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(skillsDir, entry.name);
      if (entry.isDirectory()) {
        const skillMd = join(full, "SKILL.md");
        if (existsSync(skillMd)) {
          const parsed = parseFrontmatterSkill(readFileSync(skillMd, "utf8"), entry.name);
          staticSkills.set(entry.name, parsed);
        }
      } else if (entry.name.endsWith(".md")) {
        const name = basename(entry.name, ".md");
        staticSkills.set(name, parseFrontmatterSkill(readFileSync(full, "utf8"), name));
      } else if (/\.(?:ts|js)$/u.test(entry.name) && !entry.name.endsWith(".test.ts")) {
        const val = await importDefault(full);
        if (val && typeof val === "object" && (val as { __eveKind?: string }).__eveKind === "dynamic") {
          dynamicSkills.push(val as DynamicResolver<unknown>);
        }
      }
    }
  }

  const mcpConnections = new Map<string, McpConnectionDefinition>();
  for (const file of listCodeFiles(join(agentDir, "connections"))) {
    const val = await importDefault(file);
    if (val && typeof val === "object" && (val as { __eveKind?: string }).__eveKind === "mcp-connection") {
      mcpConnections.set(basename(file, extname(file)), val as McpConnectionDefinition);
    }
  }

  let instrumentationSetup: (() => void | Promise<void>) | undefined;
  const instrFile = join(agentDir, "instrumentation.ts");
  if (existsSync(instrFile)) {
    const inst = (await importDefault(instrFile)) as { setup?: () => void | Promise<void> } | undefined;
    instrumentationSetup = inst?.setup;
  }

  return {
    agentConfig,
    staticInstructions,
    dynamicInstructions,
    tools,
    hooks,
    channels,
    eveChannelAuth,
    schedules,
    staticSkills,
    dynamicSkills,
    mcpConnections,
    instrumentationSetup,
  };
}

async function nodeReqToWebRequest(req: IncomingMessage, baseUrl: string): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(
      Buffer.isBuffer(chunk)
        ? chunk
        : typeof chunk === "string"
          ? Buffer.from(chunk)
          : Buffer.from(chunk as Uint8Array),
    );
  }
  const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers.set(k, v);
    else if (Array.isArray(v)) for (const item of v) headers.append(k, item);
  }
  const method = req.method ?? "GET";
  return new Request(new URL(req.url ?? "/", baseUrl), {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : body,
  });
}

async function sendWebResponse(res: ServerResponse, webRes: Response): Promise<void> {
  res.statusCode = webRes.status;
  webRes.headers.forEach((value, key) => res.setHeader(key, value));
  if (!webRes.body) {
    res.end();
    return;
  }
  const reader = webRes.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) res.write(value);
    }
  } finally {
    res.end();
  }
}

export interface StartServerOptions {
  readonly rootDir?: string;
  readonly host?: string;
  readonly port?: number;
}

export async function startIvaServer(options: StartServerOptions = {}) {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const host = options.host ?? process.env.HOST ?? "127.0.0.1";
  const port = options.port ?? Number(process.env.IVA_PORT ?? process.env.PORT ?? "8723");
  const dataDir = resolve(rootDir, process.env.ASSISTANT_DATA_DIR || "data");

  const app = await loadAgentApp(rootDir);
  if (app.instrumentationSetup) {
    await Promise.resolve(app.instrumentationSetup()).catch((err) =>
      console.error("[iva-core] instrumentation setup error:", err),
    );
  }

  const sessions = new SessionManager(join(dataDir, "sessions"));
  const broker = new ToolBroker({
    spillDir: join(dataDir, "tool-outputs"),
    mcpToolExecutor: app.agentConfig.mcpToolExecutor,
    toolExecutor: app.agentConfig.toolExecutor,
  });
  for (const [name, tool] of app.tools.entries()) broker.registerTool(name, tool);
  for (const [name, def] of app.mcpConnections.entries()) {
    broker.registerMcpServer(createMcpConnectionClient(name, def, { cacheDir: dataDir }));
  }

  let actualPort = port;
  const brokerUrl = () => `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${actualPort}`;

  const dispatchHooks = async (event: MessageStreamEvent, ctx: HookContext): Promise<void> => {
    for (const hook of app.hooks) {
      for (const key of [event.type, "*"]) {
        const fn = hook.events[key];
        if (!fn) continue;
        try {
          await fn(event, ctx);
        } catch (err) {
          console.error(`[iva-core] hook error on ${event.type}:`, err);
        }
      }
    }
  };

  const dispatchChannelEvent = async (
    channelName: string,
    record: StoredSessionRecord,
    event: MessageStreamEvent,
    turnId: string,
  ): Promise<void> => {
    const channel = app.channels.get(channelName);
    const eventsRecord = channel?.events;
    const handler = eventsRecord?.[event.type];
    if (!channel || typeof handler !== "function") return;
    const sessionHandle = {
      id: record.id,
      auth: record.auth ?? undefined,
      continuation: {
        rekey: (token: string) => sessions.rekeyContinuation(record.id, token),
      },
    };
    const channelCtx = channel.adapter.createAdapterContext({
      state: record.channelState,
      session: sessionHandle,
    });
    const ctx = {
      session: {
        id: record.id,
        turn: { id: turnId },
        auth: record.auth ?? { initiator: null, current: null },
      },
      channel: { kind: record.channelKind },
    };
    try {
      await (handler as (data: unknown, ch: unknown, c: unknown) => Promise<void>)(
        event.data,
        { ...(channelCtx as Record<string, unknown>), continuation: sessionHandle.continuation },
        ctx,
      );
      sessions.save(record);
    } catch (err) {
      console.error(`[iva-core] channel event ${event.type} failed:`, err);
    }
  };

  // Events of a session reach its channel handler and then the hooks one by one, as in eve
  // (workflow-steps.ts:395-407): a handler returns before the next event is delivered.
  const deliveries = new Map<string, Promise<void>>();
  const deliverEvent = (
    record: StoredSessionRecord,
    event: MessageStreamEvent,
    hookCtx: HookContext,
    turnId: string,
  ): void => {
    sessions.emitEvent(record.id, event);
    const channelName = record.channelKind.startsWith("channel:")
      ? record.channelKind.slice("channel:".length)
      : "";
    const tail = (deliveries.get(record.id) ?? Promise.resolve())
      .then(async () => {
        if (channelName) await dispatchChannelEvent(channelName, record, event, turnId);
        await dispatchHooks(event, hookCtx);
      })
      .catch((err: unknown) => console.error(`[iva-core] delivery of ${event.type} failed:`, err));
    deliveries.set(record.id, tail);
    void tail.finally(() => {
      if (deliveries.get(record.id) === tail) deliveries.delete(record.id);
    });
  };

  const sessionTailBudgets = new Map<string, number>();
  const pendingTurnToTurnId = new Map<string, string>();
  const recordPendingTurnMapping = (pendingTurnId: string, turnId: string): void => {
    pendingTurnToTurnId.set(pendingTurnId, turnId);
    if (pendingTurnToTurnId.size > 2_000) {
      const oldest = pendingTurnToTurnId.keys().next().value;
      if (oldest !== undefined) pendingTurnToTurnId.delete(oldest);
    }
  };

  const resolveTargetTurnId = (
    rec: StoredSessionRecord,
    pendingTurnId: string,
  ): string | undefined => {
    const inMemory = pendingTurnToTurnId.get(pendingTurnId);
    if (inMemory !== undefined) return inMemory;
    for (const ev of rec.events) {
      if (
        ev.type !== "turn.started" &&
        ev.type !== "turn.completed" &&
        ev.type !== "turn.cancelled" &&
        ev.type !== "turn.failed"
      ) {
        continue;
      }
      const data = ev.data as
        | { readonly turnId?: unknown; readonly pendingTurnIds?: unknown }
        | undefined;
      if (
        typeof data?.turnId === "string" &&
        Array.isArray(data.pendingTurnIds) &&
        data.pendingTurnIds.includes(pendingTurnId)
      ) {
        recordPendingTurnMapping(pendingTurnId, data.turnId);
        return data.turnId;
      }
    }
    return undefined;
  };

  const resolveModelForSession = async (
    turnId: string,
    stepIndex: number,
    hookCtx: HookContext,
  ): Promise<ToolLoopStepModel> => {
    const rememberTailBudget = (compactionThresholdTokens: number): void => {
      const systemTokens = Math.ceil(app.staticInstructions.join("\n\n").length / 4);
      const messageBudgetThreshold = Math.max(8_000, compactionThresholdTokens - systemTokens);
      const tailBudget = Math.max(500, Math.min(20_000, Math.floor(messageBudgetThreshold * 0.25)));
      if (hookCtx.session.id) sessionTailBudgets.set(hookCtx.session.id, tailBudget);
    };
    const m = app.agentConfig.model;
    const compactionModel = app.agentConfig.compaction?.model;
    if (m && typeof m === "object" && (m as DynamicResolver).__eveKind === "dynamic") {
      const fn = (m as DynamicResolver).events["step.started"];
      if (fn) {
        const resolved = (await fn(
          { type: "step.started", data: { turnId, stepIndex } },
          hookCtx,
        )) as {
          model: LanguageModel;
          modelContextWindowTokens?: number;
          modelCompactionThresholdPercent?: number;
        };
        const windowTokens = resolved.modelContextWindowTokens ?? 200_000;
        const rawPct = resolved.modelCompactionThresholdPercent ?? 80;
        const ratio = rawPct > 1 ? rawPct / 100 : rawPct;
        const compactionThresholdTokens = Math.min(300_000, Math.floor(windowTokens * ratio));
        rememberTailBudget(compactionThresholdTokens);
        return {
          model: resolved.model,
          contextWindowTokens: windowTokens,
          compactionThresholdTokens,
          providerModelId: typeof resolved.model === "object" && resolved.model !== null && "modelId" in resolved.model
            ? String((resolved.model as { modelId?: string }).modelId ?? "")
            : undefined,
          compactionModel,
        };
      }
    }
    rememberTailBudget(160_000);
    return {
      model: m as LanguageModel,
      contextWindowTokens: 200_000,
      compactionThresholdTokens: 160_000,
      compactionModel,
    };
  };

  const emitInputEvent = (
    record: StoredSessionRecord,
    turnId: string,
    event: MessageStreamEvent,
  ): void => {
    const hookCtx: HookContext = {
      session: {
        id: record.id,
        turn: { id: turnId },
        auth: record.auth ?? undefined,
      },
      channel: { kind: record.channelKind },
      getSandbox: () => Promise.reject(new Error("Sandbox not initialized")),
    };
    deliverEvent(record, event, hookCtx, turnId);
  };

  const inputRequestedEvent = (
    batch: readonly PendingInputRequest[],
    turnId: string,
  ): MessageStreamEvent => {
    const first = batch[0];
    return {
      type: "input.requested",
      timestamp: new Date().toISOString(),
      data: {
        turnId,
        stepIndex: first?.stepIndex ?? 0,
        requests: batch
          .filter((item) => item.response === undefined)
          .map((item) => ({
            requestId: item.requestId,
            kind: "question",
            prompt: item.prompt,
            allowFreeform: true,
            ...(item.options !== undefined ? { options: item.options } : {}),
            action: {
              callId: item.callId,
              kind: "tool-call",
              toolName: item.toolName,
              input: item.input,
            },
          })),
      },
    };
  };

  const normalizeSessionAuth = (
    auth: SessionSendOptions["auth"],
  ): SessionAuthContext | null =>
    auth == null
      ? null
      : "initiator" in auth
        ? auth
        : { initiator: auth, current: auth };

  const completeInputBatch = (
    record: StoredSessionRecord,
    batch: readonly PendingInputRequest[],
    auth?: SessionSendOptions["auth"],
  ): void => {
    const first = batch[0];
    if (!first) return;
    appendInputContinuationMessages(record, batch);
    if (auth) {
      record.auth = normalizeSessionAuth(auth);
    }
    // Keep the answered batch durable until the continuation really finishes.
    // If the process dies in between, startup schedules the idempotent continuation again.
    sessions.save(record);
    scheduleSessionTurn(
      record,
      null,
      auth ? { auth } : {},
      undefined,
      true,
      first.batchId,
    );
  };

  const hasUnfinishedPendingInput = (record: StoredSessionRecord): boolean =>
    (record.pendingInputs?.length ?? 0) > 0;

  const extractToolCallIdsFromMessage = (message: ModelMessage): string[] => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
    const ids: string[] = [];
    for (const part of message.content) {
      if (
        typeof part === "object" &&
        part !== null &&
        (part as { type?: unknown }).type === "tool-call" &&
        typeof (part as { toolCallId?: unknown }).toolCallId === "string"
      ) {
        ids.push((part as { toolCallId: string }).toolCallId);
      }
    }
    return ids;
  };

  const extractToolResultIdsFromMessage = (message: ModelMessage): string[] => {
    if (message.role !== "tool" || !Array.isArray(message.content)) return [];
    const ids: string[] = [];
    for (const part of message.content) {
      if (
        typeof part === "object" &&
        part !== null &&
        (part as { type?: unknown }).type === "tool-result" &&
        typeof (part as { toolCallId?: unknown }).toolCallId === "string"
      ) {
        ids.push((part as { toolCallId: string }).toolCallId);
      }
    }
    return ids;
  };

  /**
   * Re-place any tool-result message that was separated from its matching assistant
   * tool-call by intervening user messages, keeping all user text intact in order.
   */
  const repairInterleavedToolMessages = (messages: ModelMessage[]): boolean => {
    let changed = false;
    for (let i = 0; i < messages.length; i++) {
      const callIds = extractToolCallIdsFromMessage(messages[i]);
      if (callIds.length === 0) continue;
      let insertAt = i + 1;
      const alreadyMatched = new Set<string>();
      while (insertAt < messages.length && messages[insertAt]?.role === "tool") {
        for (const id of extractToolResultIdsFromMessage(messages[insertAt])) {
          alreadyMatched.add(id);
        }
        insertAt += 1;
      }
      const missingCallIds = new Set(callIds.filter((id) => !alreadyMatched.has(id)));
      if (missingCallIds.size === 0) continue;
      for (let j = insertAt; j < messages.length && missingCallIds.size > 0; j++) {
        const resultIds = extractToolResultIdsFromMessage(messages[j]);
        if (resultIds.length === 0) continue;
        if (!resultIds.every((id) => missingCallIds.has(id))) continue;
        const [moved] = messages.splice(j, 1);
        messages.splice(insertAt, 0, moved);
        for (const id of resultIds) missingCallIds.delete(id);
        insertAt += 1;
        changed = true;
      }
    }
    return changed;
  };

  const finishInputContinuation = (
    record: StoredSessionRecord,
    batchId: string,
  ): void => {
    if (sessions.get(record.id) !== record || record.status === "reset") return;
    const remaining = (record.pendingInputs ?? []).filter(
      (item) => item.batchId !== batchId,
    );
    if (remaining.length === (record.pendingInputs ?? []).length) return;
    if (remaining.length === 0) delete record.pendingInputs;
    else record.pendingInputs = remaining;
    sessions.save(record);
  };

  const registerPendingInputCalls = (
    record: StoredSessionRecord,
    turnId: string,
    calls: readonly PendingToolInputCall[],
    options?: { readonly onSaveFailure?: () => void },
  ): readonly PendingInputRequest[] => {
    const existing = new Set(
      (record.pendingInputs ?? []).map((item) => item.requestId),
    );
    const created: PendingInputRequest[] = [];
    for (const call of calls) {
      if (existing.has(call.requestId)) continue;
      created.push({
        requestId: call.requestId,
        batchId: `${turnId}:${String(call.stepIndex)}`,
        turnId,
        stepIndex: call.stepIndex,
        callId: call.callId,
        toolName: "ask_question",
        prompt: call.prompt,
        ...(call.options !== undefined ? { options: call.options } : {}),
        input: call.input,
        createdAt: new Date().toISOString(),
      });
    }
    if (created.length === 0) return [];
    const prevPendingInputs = record.pendingInputs;
    record.pendingInputs = [...(record.pendingInputs ?? []), ...created];
    try {
      sessions.save(record);
    } catch (error) {
      if (prevPendingInputs === undefined) delete record.pendingInputs;
      else record.pendingInputs = prevPendingInputs;
      options?.onSaveFailure?.();
      throw error;
    }
    emitInputEvent(record, turnId, inputRequestedEvent(created, turnId));
    sessions.save(record);
    return created;
  };

  const answerOutput = (pending: PendingInputRequest) => {
    const response = pending.response;
    const option = pending.options?.find(
      (item) => item.id === response?.optionId,
    );
    return {
      status: "answered",
      requestId: pending.requestId,
      ...(response?.optionId !== undefined
        ? { optionId: response.optionId }
        : {}),
      ...(option !== undefined ? { optionLabel: option.label } : {}),
      ...(response?.text !== undefined ? { text: response.text } : {}),
    };
  };

  const toJsonSafeToolOutput = (value: unknown): unknown => {
    if (value === undefined) return null;
    try {
      return JSON.parse(JSON.stringify(value)) as unknown;
    } catch {
      return typeof value === "string" ? value : null;
    }
  };

  const rehydrateTurnToolReceiptsFromEvents = (
    record: StoredSessionRecord,
    turnId: string,
    turnMessageStartIndex: number,
  ): void => {
    const requestedByCallId = new Map<
      string,
      { readonly toolName: string; readonly input: unknown }
    >();
    for (const ev of record.events) {
      if (ev.type !== "actions.requested") continue;
      const data = ev.data as
        | {
            readonly turnId?: unknown;
            readonly actions?: readonly {
              readonly callId?: unknown;
              readonly toolName?: unknown;
              readonly input?: unknown;
            }[];
          }
        | undefined;
      if (data?.turnId !== turnId || !Array.isArray(data.actions)) continue;
      for (const rawAction of data.actions as readonly unknown[]) {
        if (typeof rawAction !== "object" || rawAction === null) continue;
        const action = rawAction as {
          readonly callId?: unknown;
          readonly toolName?: unknown;
          readonly input?: unknown;
        };
        if (typeof action.callId === "string" && typeof action.toolName === "string") {
          requestedByCallId.set(action.callId, {
            toolName: action.toolName,
            input: action.input ?? {},
          });
        }
      }
    }

    const existingResultIds = new Set<string>();
    for (const message of record.messages.slice(turnMessageStartIndex)) {
      for (const id of extractToolResultIdsFromMessage(message)) {
        existingResultIds.add(id);
      }
    }

    const assistantParts: Array<{
      readonly type: "tool-call";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly input: unknown;
    }> = [];
    const toolResultParts: Array<{
      readonly type: "tool-result";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly output:
        | { readonly type: "text" | "error-text"; readonly value: string }
        | { readonly type: "json" | "error-json"; readonly value: unknown };
    }> = [];

    for (const ev of record.events) {
      if (ev.type !== "action.result") continue;
      const data = ev.data as
        | {
            readonly turnId?: unknown;
            readonly callId?: unknown;
            readonly toolName?: unknown;
            readonly status?: unknown;
            readonly isError?: unknown;
            readonly output?: unknown;
            readonly result?: {
              readonly callId?: unknown;
              readonly toolName?: unknown;
              readonly isError?: unknown;
              readonly output?: unknown;
            };
          }
        | undefined;
      if (data?.turnId !== turnId) continue;
      const callId =
        typeof data.callId === "string"
          ? data.callId
          : typeof data.result?.callId === "string"
            ? data.result.callId
            : undefined;
      if (!callId || existingResultIds.has(callId)) continue;
      const req = requestedByCallId.get(callId);
      const toolName =
        typeof data.toolName === "string"
          ? data.toolName
          : typeof data.result?.toolName === "string"
            ? data.result.toolName
            : req?.toolName;
      if (!toolName || toolName === "ask_question") continue;
      existingResultIds.add(callId);
      const rawOutput = "output" in data ? data.output : data.result?.output;
      const isError =
        data.isError === true ||
        data.result?.isError === true ||
        data.status === "failed";
      assistantParts.push({
        type: "tool-call",
        toolCallId: callId,
        toolName,
        input: req?.input ?? {},
      });
      toolResultParts.push({
        type: "tool-result",
        toolCallId: callId,
        toolName,
        output:
          typeof rawOutput === "string"
            ? { type: isError ? "error-text" : "text", value: rawOutput }
            : {
                type: isError ? "error-json" : "json",
                value: toJsonSafeToolOutput(rawOutput),
              },
      });
    }

    if (assistantParts.length > 0) {
      record.messages.push(
        { role: "assistant", content: assistantParts },
        { role: "tool", content: toolResultParts } as ModelMessage,
      );
    }
  };

  const findLastAssistantToolCallIndex = (
    record: StoredSessionRecord,
    callId: string,
  ): number => {
    for (let i = record.messages.length - 1; i >= 0; i -= 1) {
      const msg = record.messages[i];
      if (msg && extractToolCallIdsFromMessage(msg).includes(callId)) {
        return i;
      }
    }
    return -1;
  };

  const findToolResultIndexAfter = (
    record: StoredSessionRecord,
    callId: string,
    afterIndex: number,
  ): number => {
    for (let i = afterIndex + 1; i < record.messages.length; i += 1) {
      const msg = record.messages[i];
      if (msg && extractToolResultIdsFromMessage(msg).includes(callId)) {
        return i;
      }
    }
    return -1;
  };

  const appendInputContinuationMessages = (
    record: StoredSessionRecord,
    batch: readonly PendingInputRequest[],
  ): void => {
    for (const pending of batch) {
      const lastCallIdx = findLastAssistantToolCallIndex(record, pending.callId);
      const resultIdx =
        lastCallIdx >= 0
          ? findToolResultIndexAfter(record, pending.callId, lastCallIdx)
          : -1;
      const hasLaterTurnAfterResult =
        resultIdx >= 0 &&
        record.messages
          .slice(resultIdx + 1)
          .some((msg) => msg.role === "user" || msg.role === "assistant");
      const needToolCall = lastCallIdx < 0 || hasLaterTurnAfterResult;
      const needToolResult = needToolCall || resultIdx < 0;
      if (needToolCall) {
        record.messages.push({
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: pending.callId,
              toolName: pending.toolName,
              input: pending.input,
            },
          ],
        });
      }
      if (needToolResult) {
        record.messages.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: pending.callId,
              toolName: pending.toolName,
              output: { type: "json", value: answerOutput(pending) },
            },
          ],
        });
      }
    }
    repairInterleavedToolMessages(record.messages);
  };

  const resolveRecordInputResponses = (
    record: StoredSessionRecord,
    responses: readonly InputResponse[],
  ): readonly InputResponse[] => {
    if (record.channelKind === "channel:telegram") {
      return resolveTelegramInputResponses(
        record.channelState,
        responses,
      );
    }
    return responses;
  };

  const acceptInputResponses = (
    record: StoredSessionRecord,
    inputResponses: readonly InputResponse[],
    auth?: SessionSendOptions["auth"],
  ): boolean => {
    const captureInputState = () => ({
      pendingInputs: structuredClone(record.pendingInputs),
      channelState: structuredClone(record.channelState),
      auth: structuredClone(record.auth),
    });
    const restoreInputState = (
      snap: ReturnType<typeof captureInputState>,
    ): void => {
      if (snap.pendingInputs === undefined) delete record.pendingInputs;
      else record.pendingInputs = snap.pendingInputs;
      record.channelState = snap.channelState;
      record.auth = snap.auth;
    };
    let snap = captureInputState();
    const responses = resolveRecordInputResponses(record, inputResponses);
    let accepted = false;
    for (const response of responses) {
      const pending = (record.pendingInputs ?? []).find(
        (item) =>
          item.requestId === response.requestId && item.response === undefined,
      );
      if (!pending) continue;
      pending.response = {
        requestId: pending.requestId,
        ...(response.optionId !== undefined
          ? { optionId: response.optionId }
          : {}),
        ...(response.text !== undefined ? { text: response.text } : {}),
      };
      pending.resolvedAt = new Date().toISOString();
      if (auth) {
        record.auth = normalizeSessionAuth(auth);
      }
      accepted = true;
      const hitlState = record.channelState as {
        hitlCallbacks?: Record<string, InputResponse>;
        pendingFreeformReplies?: Record<string, string>;
      };
      for (const [callback, mapped] of Object.entries(
        hitlState.hitlCallbacks ?? {},
      )) {
        if (mapped.requestId === pending.requestId)
          delete hitlState.hitlCallbacks?.[callback];
      }
      for (const [messageId, requestId] of Object.entries(
        hitlState.pendingFreeformReplies ?? {},
      )) {
        if (requestId === pending.requestId)
          delete hitlState.pendingFreeformReplies?.[messageId];
      }
      try {
        sessions.save(record);
      } catch (error) {
        restoreInputState(snap);
        throw error;
      }
      snap = captureInputState();
      emitInputEvent(record, pending.turnId, {
        type: "input.resolved",
        timestamp: new Date().toISOString(),
        data: {
          turnId: pending.turnId,
          stepIndex: pending.stepIndex,
          resolutions: [
            {
              requestId: pending.requestId,
              kind: "question",
              outcome: "answered",
              ...(pending.response.optionId !== undefined
                ? { optionId: pending.response.optionId }
                : {}),
              ...(pending.response.text !== undefined
                ? { text: pending.response.text }
                : {}),
              response: pending.response,
            },
          ],
        },
      });
      sessions.save(record);

      const batch = (record.pendingInputs ?? []).filter(
        (item) => item.batchId === pending.batchId,
      );
      if (
        batch.length === 0 ||
        batch.some((item) => item.response === undefined)
      )
        continue;
      completeInputBatch(record, batch, auth);
    }
    if (!accepted) {
      try {
        sessions.save(record);
      } catch (error) {
        restoreInputState(snap);
        throw error;
      }
    }
    return accepted;
  };

  const textOfTurnMessage = (message: string | ModelMessage): string => {
    if (typeof message === "string") return message.trim();
    if (typeof message.content === "string") return message.content.trim();
    if (Array.isArray(message.content)) {
      return message.content
        .map((part) =>
          typeof part === "object" &&
          part !== null &&
          typeof (part as { text?: unknown }).text === "string"
            ? ((part as { text: string }).text ?? "")
            : "",
        )
        .join("\n")
        .trim();
    }
    return "";
  };

  const freeformAnswerForMessage = (
    record: StoredSessionRecord,
    message: string | ModelMessage,
  ): InputResponse | null => {
    const pending = (record.pendingInputs ?? []).find(
      (item) => item.response === undefined,
    );
    if (!pending) return null;
    const text = textOfTurnMessage(message);
    return text.length > 0 ? { requestId: pending.requestId, text } : null;
  };

  const runSessionTurn = async (
    record: StoredSessionRecord,
    requests: readonly SessionTurnQueueItem[],
  ): Promise<{ readonly sessionId: string; readonly turnId: string }> => {
    const first = requests[0];
    if (!first) throw new Error("session turn batch is empty");
    for (const request of requests) {
      if (request.opts.auth) {
        record.auth = normalizeSessionAuth(request.opts.auth);
      }
      if (request.opts.state && typeof request.opts.state === "object") {
        record.channelState = { ...record.channelState, ...(request.opts.state as Record<string, unknown>) };
      }
    }
    const abortController = new AbortController();
    let brokerToken = "";
    const turnId = sessions.beginTurn(record.id, abortController, () => {
      if (brokerToken) broker.revokeGrant(brokerToken);
    });
    try {
      return await executeSessionTurn(
        record,
        requests,
        abortController,
        turnId,
        (tok) => {
          brokerToken = tok;
        },
      );
    } finally {
      if (brokerToken) broker.revokeGrant(brokerToken);
      sessions.endTurn(record.id, turnId);
      if (first.inputBatchId !== undefined) finishInputContinuation(record, first.inputBatchId);
    }
  };

  const executeSessionTurn = async (
    record: StoredSessionRecord,
    requests: readonly SessionTurnQueueItem[],
    abortController: AbortController,
    turnId: string,
    setBrokerToken: (token: string) => void,
  ): Promise<{ readonly sessionId: string; readonly turnId: string }> => {
    const turnSequence = record.turnSeq;
    const first = requests[0];
    if (!first) throw new Error("session turn batch is empty");
    const continuation = first.continuation;

    const hookCtx: HookContext = {
      session: { id: record.id, turn: { id: turnId }, auth: record.auth ?? undefined },
      channel: { kind: record.channelKind },
      getSandbox: () => Promise.reject(new Error("Sandbox not initialized")),
    };

    const emit = (event: MessageStreamEvent) => deliverEvent(record, event, hookCtx, turnId);

    const pendingTurnIds: string[] = [];
    let turnMessageStartIndex = record.messages.length;
    const hasParkedInput = (): boolean =>
      (record.pendingInputs ?? []).some(
        (item) => item.turnId === turnId && item.response === undefined,
      );
    const emitInputParkedEpilogue = (steps: number): void => {
      emit({
        type: "turn.completed",
        timestamp: new Date().toISOString(),
        data: {
          turnId,
          sequence: turnSequence,
          sessionId: record.id,
          ...(pendingTurnIds.length > 0 ? { pendingTurnIds } : {}),
          finishReason: "input-required",
          steps,
          output: "",
          outcome: { kind: "none", note: "waiting for the owner's answer" },
        },
      });
      emit({
        type: "session.waiting",
        timestamp: new Date().toISOString(),
        data: { sessionId: record.id, turnId },
      });
    };

    try {
      repairInterleavedToolMessages(record.messages);
      const msgInsertIndex = record.messages.length;
      turnMessageStartIndex = msgInsertIndex;
      let hasUnreadUserInput = false;
      for (const request of requests) {
        const userMessage = request.userMessage;
        if (userMessage !== null) {
          hasUnreadUserInput = true;
          const msgObj: ModelMessage =
            typeof userMessage === "string"
              ? {
                  role: "user",
                  content: [
                    ...(request.opts.context ?? []),
                    userMessage,
                  ]
                    .filter(Boolean)
                    .join("\n\n"),
                }
              : userMessage;
          record.messages.push(msgObj);
        }
        if (request.pendingTurnId) {
          pendingTurnIds.push(request.pendingTurnId);
          recordPendingTurnMapping(request.pendingTurnId, turnId);
          sessions.removePendingTurn(record, request.pendingTurnId);
        }
      }

      const startEvent: MessageStreamEvent = {
        type: "turn.started",
        timestamp: new Date().toISOString(),
        data: {
          turnId,
          sequence: turnSequence,
          sessionId: record.id,
          ...(pendingTurnIds.length > 0 ? { pendingTurnIds } : {}),
        },
      };
      emit(startEvent);
      sessions.save(record);
      // The turn goes on once the previous turn's events and its own turn.started were handled.
      await deliveries.get(record.id);

      // Resolve dynamic skills on turn.started
      const skills = new Map(app.staticSkills);
      for (const dyn of app.dynamicSkills) {
        const fn = dyn.events["turn.started"];
        if (!fn) continue;
        const added = await Promise.resolve(fn(startEvent, hookCtx)).catch(() => null);
        if (added && typeof added === "object") {
          for (const [k, v] of Object.entries(added as Record<string, unknown>)) {
            const skill = normalizeSkillDefinition(k, v);
            if (skill) skills.set(k, skill);
          }
        }
      }

      // Resolve dynamic instructions on turn.started
      const { systemParts: instructionParts, userMessages: instructionUserMessages } =
        await resolveTurnInstructions(app, startEvent, hookCtx);
      if (!continuation && instructionUserMessages.length > 0) {
        record.messages.splice(msgInsertIndex, 0, ...instructionUserMessages);
        sessions.save(record);
      }
      if (skills.size > 0) {
        const catalog = [...skills.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, s]) => `- ${name}: ${s.description}`)
          .join("\n");
        instructionParts.push(`## Available skills (call load_skill before applying)\n${catalog}`);
      }
      const systemPrompt = instructionParts.join("\n\n");

      const grant = broker.issueGrant({
        sessionId: record.id,
        turnId,
        auth: record.auth,
        channelKind: record.channelKind,
        abortController,
        skills,
        emit,
        onAskQuestion: async ({ prompt, options, input, callId }) => {
          registerPendingInputCalls(record, turnId, [
            {
              requestId: `q_${callId}`,
              callId,
              toolName: "ask_question",
              prompt,
              ...(options !== undefined ? { options } : {}),
              input,
              stepIndex: 0,
            },
          ]);
          // ACP runs its own inner agent loop around MCP tools. The only safe way to
          // stop that loop at the question is to end this model call; the parked
          // record above carries the question and the continuation reconstructs the
          // tool call when the owner answers. User cancellation uses the same signal,
          // so the parked record — not the abort reason — is the discriminator below.
          abortController.abort(new Error("the turn is parked for owner input"));
          const abortReason = (): Error => {
            const reason: unknown = abortController.signal.reason;
            return reason instanceof Error
              ? reason
              : new Error(typeof reason === "string" ? reason : "the turn was aborted");
          };
          await new Promise<never>((_, reject) => {
            if (abortController.signal.aborted) {
              reject(abortReason());
              return;
            }
            abortController.signal.addEventListener(
              "abort",
              () => reject(abortReason()),
              { once: true },
            );
          });
        },
      });
      setBrokerToken(grant.token);

      const turnKind =
        [record.auth?.current?.attributes?.iva_turn, record.auth?.initiator?.attributes?.iva_turn].find(
          (value): value is string => typeof value === "string" && value.length > 0,
        ) ?? "chat";
      const legacyCeiling = app.agentConfig.limits?.maxStepsPerTurn;
      const fallbackStepPolicy =
        legacyCeiling !== undefined ? legacyTurnStepPolicy(legacyCeiling) : defaultTurnStepPolicy(turnKind);
      const configuredStepPolicy = app.agentConfig.limits?.turnStepPolicy;
      const stepPolicy = sanitizeTurnStepPolicy(
        typeof configuredStepPolicy === "function" ? await configuredStepPolicy(hookCtx) : configuredStepPolicy,
        fallbackStepPolicy,
      );

      const resolveStepModel = (stepIndex: number): Promise<ToolLoopStepModel> =>
        resolveModelForSession(turnId, stepIndex, hookCtx);

      const result = await runToolLoop({
        sessionId: record.id,
        turnId,
        messages: record.messages,
        systemPrompt,
        broker,
        grant,
        brokerUrl: brokerUrl(),
        compaction: record.compaction,
        resolveStepModel,
        stepPolicy,
        protectedTailStartIndex: !continuation && hasUnreadUserInput ? msgInsertIndex : undefined,
        emit,
        onSaveState: (updatedMessages) => {
          // Completed tool steps and mid-step tool receipts represent already-executed
          // actions (ask_question steps skip onSaveState and save atomically below).
          // Keep record.messages updated even if a transient disk save fails so endTurn's
          // final save still persists the receipts instead of causing duplicate side effects.
          if (updatedMessages !== undefined) record.messages = [...updatedMessages];
          sessions.save(record);
        },
        isSessionActive: () => {
          const current = sessions.get(record.id);
          return current === record && current.status !== "reset";
        },
        onProgress: (label, phase) => {
          emit({
            type: "action.partial",
            timestamp: new Date().toISOString(),
            data: { turnId, sessionId: record.id, label, phase },
          });
        },
      });
      const prevMessagesAfterLoop = record.messages;
      record.messages = result.messages;
      if ((result.inputCalls?.length ?? 0) > 0) {
        registerPendingInputCalls(record, turnId, result.inputCalls ?? [], {
          onSaveFailure: () => {
            record.messages = prevMessagesAfterLoop;
          },
        });
      } else {
        sessions.save(record);
      }
      if (hasParkedInput()) {
        emitInputParkedEpilogue(result.steps);
      } else if (result.cancelled) {
        rehydrateTurnToolReceiptsFromEvents(record, turnId, turnMessageStartIndex);
        emit({
          type: "turn.cancelled",
          timestamp: new Date().toISOString(),
          data: {
            turnId,
            sequence: turnSequence,
            sessionId: record.id,
            ...(pendingTurnIds.length > 0 ? { pendingTurnIds } : {}),
            outcome: failedTurnOutcome("the turn was cancelled", { cancelled: true }),
          },
        });
        emit({
          type: "session.waiting",
          timestamp: new Date().toISOString(),
          data: { sessionId: record.id, turnId },
        });
      } else {
        emit({
          type: "turn.completed",
          timestamp: new Date().toISOString(),
          data: {
            turnId,
            sequence: turnSequence,
            sessionId: record.id,
            ...(pendingTurnIds.length > 0 ? { pendingTurnIds } : {}),
            finishReason: result.finishReason,
            steps: result.steps,
            output: result.finalText,
            outcome: outcomeFromFinalText(result.finalText),
            ...(result.endReason ? { reason: result.endReason } : {}),
          },
        });
        emit({
          type: "session.waiting",
          timestamp: new Date().toISOString(),
          data: { sessionId: record.id, turnId },
        });
      }
    } catch (error) {
      rehydrateTurnToolReceiptsFromEvents(record, turnId, turnMessageStartIndex);
      const cancelled = abortController.signal.aborted;
      const errMsg = error instanceof Error ? error.message : String(error);
      if (cancelled && hasParkedInput()) {
        emitInputParkedEpilogue(0);
      } else if (cancelled) {
        emit({
          type: "turn.cancelled",
          timestamp: new Date().toISOString(),
          data: {
            turnId,
            sequence: turnSequence,
            sessionId: record.id,
            ...(pendingTurnIds.length > 0 ? { pendingTurnIds } : {}),
            reason: errMsg,
            outcome: failedTurnOutcome(errMsg, { cancelled: true }),
          },
        });
        emit({
          type: "session.waiting",
          timestamp: new Date().toISOString(),
          data: { sessionId: record.id, turnId },
        });
      } else {
        const failure = buildModelFailurePayload(error);
        const verdict = classifyModelCallError(error);
        const errorId = typeof failure.details.errorId === "string" ? failure.details.errorId : "";
        console.error(
          verdict === "terminal"
            ? `[iva-core] turn failed sessionId=${record.id} turnId=${turnId} code=${failure.code} errorId=${errorId} verdict=${verdict}: ${failure.message}`
            : `[iva-core] model call failed, parking session for retry by the user sessionId=${record.id} turnId=${turnId} code=${failure.code} errorId=${errorId} verdict=${verdict}: ${failure.message}`,
        );
        emit({
          type: "turn.failed",
          timestamp: new Date().toISOString(),
          data: {
            turnId,
            sequence: turnSequence,
            sessionId: record.id,
            ...(pendingTurnIds.length > 0 ? { pendingTurnIds } : {}),
            code: failure.code,
            message: failure.message,
            error: failure.error,
            details: failure.details,
            recoverable: verdict !== "terminal",
            outcome: failedTurnOutcome(failure.message),
          },
        });
        // Обещание eve (harness/emission.ts:162-198): сессию хоронит только терминальный
        // провал; временный сбой модели (429, перегрузка после повторов) паркует её.
        if (verdict === "terminal") {
          emit({
            type: "session.failed",
            timestamp: new Date().toISOString(),
            data: {
              sessionId: record.id,
              turnId,
              code: failure.code,
              message: failure.message,
              error: failure.error,
              details: failure.details,
            },
          });
        } else {
          emit({
            type: "session.waiting",
            timestamp: new Date().toISOString(),
            data: { sessionId: record.id, turnId },
          });
        }
      }
    }

    return { sessionId: record.id, turnId };
  };

  interface SessionTurnQueueItem {
    readonly kind: "turn";
    readonly record: StoredSessionRecord;
    readonly userMessage: string | ModelMessage | null;
    readonly opts: SessionSendOptions;
    readonly pendingTurnId?: string;
    readonly continuation: boolean;
    readonly inputBatchId?: string;
  }

  interface SessionCompactQueueItem {
    readonly kind: "compact";
    readonly run: () => Promise<CompactSessionResult>;
    readonly resolve: (result: CompactSessionResult) => void;
    readonly reject: (error: unknown) => void;
  }

  type SessionQueueItem = SessionTurnQueueItem | SessionCompactQueueItem;

  interface SessionQueueState {
    active: boolean;
    readonly items: SessionQueueItem[];
    readonly idle: Promise<void>;
    readonly resolveIdle: () => void;
  }

  const createSessionQueueState = (): SessionQueueState => {
    let resolveIdle!: () => void;
    const idle = new Promise<void>((resolve) => {
      resolveIdle = resolve;
    });
    return { active: false, items: [], idle, resolveIdle };
  };

  const sessionQueues = new Map<string, SessionQueueState>();
  const streamClosers = new Map<string, Set<() => void>>();
  const closeSessionStreams = (sessionId: string): void => {
    const closers = streamClosers.get(sessionId);
    if (!closers) return;
    for (const finish of [...closers]) finish();
  };

  const canCoalesceSessionTurn = (item: SessionQueueItem): item is SessionTurnQueueItem =>
    item.kind === "turn" && item.userMessage !== null && !item.continuation;

  const estimateQueueItemTokens = (item: SessionTurnQueueItem): number => {
    if (item.userMessage === null) return 0;
    const msgObj: ModelMessage =
      typeof item.userMessage === "string"
        ? {
            role: "user",
            content: [...(item.opts.context ?? []), item.userMessage].filter(Boolean).join("\n\n"),
          }
        : item.userMessage;
    return estimateTokens([msgObj]);
  };

  const takeSessionQueueBatch = (
    items: SessionQueueItem[],
    maxBatchTokens: number,
  ): SessionQueueItem[] => {
    const first = items[0];
    if (!first) return [];
    if (!canCoalesceSessionTurn(first)) return items.splice(0, 1);
    let batchTokens = estimateQueueItemTokens(first);
    let end = 1;
    while (end < items.length && canCoalesceSessionTurn(items[end])) {
      const nextTokens = estimateQueueItemTokens(items[end] as SessionTurnQueueItem);
      if (batchTokens + nextTokens > maxBatchTokens) break;
      batchTokens += nextTokens;
      end += 1;
    }
    return items.splice(0, end);
  };

  const drainParkedPendingTurns = (record: StoredSessionRecord, queue: SessionQueueState): void => {
    if (sessions.get(record.id) !== record || record.status === "reset") return;
    if (hasUnfinishedPendingInput(record)) return;
    const pending = record.pendingTurns ?? [];
    if (pending.length === 0) return;
    const alreadyQueued = new Set(
      queue.items
        .filter((item): item is SessionTurnQueueItem => item.kind === "turn" && item.pendingTurnId !== undefined)
        .map((item) => item.pendingTurnId!),
    );
    for (const item of pending) {
      if (alreadyQueued.has(item.id)) continue;
      queue.items.push(
        makeSessionTurnQueueItem(
          record,
          item.message,
          {
            ...(item.context !== undefined ? { context: item.context } : {}),
            ...(item.auth !== undefined ? { auth: item.auth } : {}),
            ...(item.state !== undefined ? { state: item.state } : {}),
          },
          item.id,
        ),
      );
    }
  };

  const finishSessionQueueItem = (
    sessionId: string,
    queue: SessionQueueState,
    drainParked = false,
  ): void => {
    queue.active = false;
    if (drainParked) {
      const rec = sessions.get(sessionId);
      if (rec) drainParkedPendingTurns(rec, queue);
    }
    if (queue.items.length === 0) {
      if (sessionQueues.get(sessionId) === queue) sessionQueues.delete(sessionId);
      queue.resolveIdle();
      return;
    }
    pumpSessionQueue(sessionId);
  };

  const runQueuedSessionTurnBatch = async (
    batch: readonly SessionTurnQueueItem[],
  ): Promise<void> => {
    const first = batch[0];
    if (!first) return;
    const record = first.record;
    // eve пропускал /new по порядку с ходами (execution/parked-delivery-wait.ts:113-115):
    // ход, ждавший за сброшенной сессией, не идёт, а кончается session.completed (I-78).
    if (sessions.get(record.id) !== record) {
      console.warn(`[iva-core] queued turn dropped: session ${record.id} was reset`);
      const hookCtx: HookContext = {
        session: { id: record.id, turn: { id: "" }, auth: record.auth ?? undefined },
        channel: { kind: record.channelKind },
        getSandbox: () => Promise.reject(new Error("Sandbox not initialized")),
      };
      const data = { sessionId: record.id };
      deliverEvent(record, { type: "session.completed", timestamp: new Date().toISOString(), data }, hookCtx, "");
      return;
    }
    await runSessionTurn(record, batch);
  };

  function pumpSessionQueue(sessionId: string): void {
    const queue = sessionQueues.get(sessionId);
    if (!queue || queue.active) return;
    const rec = sessions.get(sessionId);
    if (rec && hasUnfinishedPendingInput(rec)) {
      // Never start normal queued user messages while an ask_question input is open:
      // doing so places a user message between assistant(tool-call) and tool(tool-result).
      // Run any ready input continuation first; leave normal turns safely parked in
      // record.pendingTurns until finishInputContinuation clears pendingInputs.
      const contIdx = queue.items.findIndex((item) => item.kind === "turn" && item.continuation);
      if (contIdx < 0) {
        const remainingNonTurns = queue.items.filter((item) => item.kind !== "turn");
        queue.items.length = 0;
        queue.items.push(...remainingNonTurns);
        if (queue.items.length === 0) {
          if (sessionQueues.get(sessionId) === queue) sessionQueues.delete(sessionId);
          queue.resolveIdle();
          return;
        }
      } else if (contIdx > 0) {
        const [contItem] = queue.items.splice(contIdx, 1);
        queue.items.unshift(contItem);
      }
    }
    const maxBatchTokens = sessionTailBudgets.get(sessionId) ?? 20_000;
    const batch = takeSessionQueueBatch(queue.items, maxBatchTokens);
    if (batch.length === 0) {
      if (sessionQueues.get(sessionId) === queue) sessionQueues.delete(sessionId);
      queue.resolveIdle();
      return;
    }
    queue.active = true;
    const first = batch[0];
    if (first?.kind === "compact") {
      const result = Promise.resolve().then(() => first.run());
      void result
        .then(
          (value) => first.resolve(value),
          (error: unknown) => first.reject(error),
        )
        .finally(() => finishSessionQueueItem(sessionId, queue));
      return;
    }
    const turns = batch.filter((item): item is SessionTurnQueueItem => item.kind === "turn");
    const isContinuationBatch = turns[0]?.continuation === true;
    void runQueuedSessionTurnBatch(turns)
      .catch((err: unknown) => {
        console.error(`[iva-core] background turn failed for ${sessionId}:`, err);
      })
      .finally(() => finishSessionQueueItem(sessionId, queue, isContinuationBatch));
  }

  const enqueueSessionCompactOp = (
    sessionId: string,
    run: () => Promise<CompactSessionResult>,
  ): Promise<CompactSessionResult> => {
    let resolvePromise!: (result: CompactSessionResult) => void;
    let rejectPromise!: (error: unknown) => void;
    const resultPromise = new Promise<CompactSessionResult>((resolvePromiseArg, rejectPromiseArg) => {
      resolvePromise = resolvePromiseArg;
      rejectPromise = rejectPromiseArg;
    });
    let queue = sessionQueues.get(sessionId);
    if (!queue) {
      queue = createSessionQueueState();
      sessionQueues.set(sessionId, queue);
    }
    queue.items.push({ kind: "compact", run, resolve: resolvePromise, reject: rejectPromise });
    pumpSessionQueue(sessionId);
    return resultPromise;
  };

  const makeSessionTurnQueueItem = (
    record: StoredSessionRecord,
    userMessage: string | ModelMessage | null,
    opts: SessionSendOptions = {},
    pendingTurnId?: string,
    continuation = false,
    inputBatchId?: string,
  ): SessionTurnQueueItem => ({
    kind: "turn",
    record,
    userMessage,
    opts,
    ...(pendingTurnId !== undefined ? { pendingTurnId } : {}),
    continuation,
    ...(inputBatchId !== undefined ? { inputBatchId } : {}),
  });

  const enqueueSessionTurnItems = (items: readonly SessionTurnQueueItem[]): void => {
    const first = items[0];
    if (!first) return;
    const sessionId = first.record.id;
    let queue = sessionQueues.get(sessionId);
    if (!queue) {
      queue = createSessionQueueState();
      sessionQueues.set(sessionId, queue);
    }
    queue.items.push(...items);
    pumpSessionQueue(sessionId);
  };

  const scheduleSessionTurn = (
    record: StoredSessionRecord,
    userMessage: string | ModelMessage | null,
    opts: SessionSendOptions = {},
    pendingTurnId?: string,
    continuation = false,
    inputBatchId?: string,
  ): void => {
    enqueueSessionTurnItems([
      makeSessionTurnQueueItem(record, userMessage, opts, pendingTurnId, continuation, inputBatchId),
    ]);
  };

  const enqueueSessionTurn = (
    record: StoredSessionRecord,
    userMessage: string | ModelMessage,
    opts: SessionSendOptions = {},
  ): string | undefined => {
    const freeformAnswer = freeformAnswerForMessage(record, userMessage);
    if (
      freeformAnswer !== null &&
      acceptInputResponses(record, [freeformAnswer], opts.auth)
    ) {
      return undefined;
    }
    // Persist the incoming turn durably before acknowledging or cancelling any active work,
    // so a disk write failure rejects the request cleanly instead of dropping the message.
    const pending = sessions.enqueuePendingTurn(record, {
      message: userMessage,
      ...(opts.context !== undefined ? { context: opts.context } : {}),
      ...(opts.auth !== undefined ? { auth: opts.auth } : {}),
      ...(opts.state && typeof opts.state === "object"
        ? { state: opts.state as Record<string, unknown> }
        : {}),
    });
    if (opts.turnPolicy === undefined || opts.turnPolicy === "cancel" || opts.turnPolicy === "steer") {
      sessions.cancelTurn(record.id);
    }
    if (!hasUnfinishedPendingInput(record)) {
      scheduleSessionTurn(record, userMessage, opts, pending?.id);
    }
    return pending?.id;
  };

  const resumePendingTurns = (): void => {
    for (const record of sessions.listPendingSessions()) {
      if (hasUnfinishedPendingInput(record)) continue;
      const pending = [...(record.pendingTurns ?? [])];
      if (pending.length === 0) continue;
      console.log(
        `[iva-core] resumed ${String(pending.length)} pending turn(s) for session ${record.id} after restart`,
      );
      enqueueSessionTurnItems(
        pending.map((item) =>
          makeSessionTurnQueueItem(
            record,
            item.message,
            {
              ...(item.context !== undefined ? { context: item.context } : {}),
              ...(item.auth !== undefined ? { auth: item.auth } : {}),
              ...(item.state !== undefined ? { state: item.state } : {}),
            },
            item.id,
          ),
        ),
      );
    }
  };

  const resumePendingInputs = (): void => {
    for (const record of sessions.listPendingInputSessions()) {
      const batches = new Map<string, PendingInputRequest[]>();
      for (const item of record.pendingInputs ?? []) {
        batches.set(item.batchId, [...(batches.get(item.batchId) ?? []), item]);
      }
      for (const batch of batches.values()) {
        const first = batch[0];
        if (!first) continue;
        if (batch.every((item) => item.response !== undefined)) {
          completeInputBatch(record, batch);
          continue;
        }
        // The question is durable owner input: after a restart it is published again
        // from the session record, while the original turn is already closed.
        emitInputEvent(record, first.turnId, inputRequestedEvent(batch, first.turnId));
        sessions.save(record);
      }
    }
  };

  const isSingleCheckpointHistory = (messages: readonly ModelMessage[]): boolean =>
    (messages.length === 2 &&
      messages[0]?.role === "user" &&
      typeof messages[0].content === "string" &&
      messages[0].content.trim() === COMPACTION_CHECKPOINT_MARKER &&
      messages[1]?.role === "assistant") ||
    (messages.length === 1 && isLegacyBackgroundCheckpoint(messages[0]));

  const compactSessionNow = (sessionId: string): Promise<CompactSessionResult> => {
    const existing = sessions.get(sessionId);
    if (!existing) return Promise.resolve({ status: "no_active_session" });

    return enqueueSessionCompactOp(sessionId, async (): Promise<CompactSessionResult> => {
      const record = sessions.get(sessionId);
      if (!record || record.status === "reset") {
        return { status: "no_active_session" };
      }

      const compactAbort = new AbortController();
      sessions.beginCompaction(record.id, compactAbort);
      try {
        const recordIsActive = (): boolean => {
          const current = sessions.get(sessionId);
          return current === record && current?.status !== "reset";
        };
        const initialBeforeTokens = measureContextTokensBeforeCompaction(
          record.messages,
          record.compaction,
        );
        while (
          record.compaction.backgroundInFlight === true ||
          hasInFlightBackgroundCompaction(record.id)
        ) {
          await waitForInFlightBackgroundCompaction(record.id, compactAbort.signal);
          if (compactAbort.signal.aborted) {
            return {
              status: "failed",
              sessionId: record.id,
              beforeTokens: initialBeforeTokens,
              error: "Compaction cancelled by user",
            };
          }
          if (!recordIsActive()) {
            return { status: "no_active_session" };
          }
          if (
            record.compaction.backgroundInFlight === true &&
            !hasInFlightBackgroundCompaction(record.id)
          ) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        if (!recordIsActive()) {
          return { status: "no_active_session" };
        }

        const hookCtx: HookContext = {
          session: { id: record.id, turn: { id: "" }, auth: record.auth ?? undefined },
          channel: { kind: record.channelKind },
          getSandbox: () => Promise.reject(new Error("Sandbox not initialized")),
        };
        const emit = (event: MessageStreamEvent) => deliverEvent(record, event, hookCtx, "");

        const beforeTokens = measureContextTokensBeforeCompaction(
          record.messages,
          record.compaction,
        );
        const systemTokens =
          record.compaction.lastKnownSystemTokens ??
          Math.ceil(app.staticInstructions.join("\n\n").length / 4);

        // If background compaction already produced a ready checkpoint for the current
        // history, apply it directly instead of running a redundant second summarizer pass.
        const pendingSummary = record.compaction.pendingSummary;
        const pendingCompactedCount = record.compaction.pendingCompactedCount;
        if (
          pendingSummary &&
          pendingCompactedCount &&
          pendingCompactedCount > 0 &&
          pendingCompactedCount < record.messages.length
        ) {
          const prevMessages = record.messages;
          const nextMessages = applyPendingBackgroundCheckpoint(
            record.messages,
            record.compaction,
            systemTokens,
          );
          if (nextMessages !== prevMessages) {
            const afterTokens = measureContextTokensAfterCompaction(
              prevMessages,
              nextMessages,
              beforeTokens,
              systemTokens,
            );
            record.messages = nextMessages;
            record.compaction.lastKnownInputTokens = afterTokens;
            record.compaction.lastKnownPromptMessageCount = record.messages.length;
            sessions.save(record);
            const retainedMessageCount = Math.max(0, record.messages.length - 2);
            emit({
              type: "compaction.completed",
              timestamp: new Date().toISOString(),
              data: {
                sessionId: record.id,
                mode: "manual",
                compactedMessageCount: pendingCompactedCount,
                retainedMessageCount,
                usedFallback: false,
                compactionEpoch: record.compaction.compactionEpoch,
                summary: pendingSummary,
              },
            });
            return {
              status: "compacted",
              sessionId: record.id,
              beforeTokens,
              afterTokens,
              compactedMessageCount: pendingCompactedCount,
              retainedMessageCount,
            };
          }
        }

        const estBefore = estimateTokens(record.messages);
        if (
          record.messages.length === 0 ||
          (record.messages.length === 1 && estBefore < 1_000) ||
          (record.messages.length === 2 && estBefore < 500) ||
          isSingleCheckpointHistory(record.messages)
        ) {
          record.compaction.manualRequested = false;
          sessions.save(record);
          return {
            status: "nothing_to_compact",
            sessionId: record.id,
            beforeTokens,
            afterTokens: beforeTokens,
          };
        }

        let stepModel: ToolLoopStepModel;
        try {
          stepModel = await resolveModelForSession("", 0, hookCtx);
        } catch (err) {
          return {
            status: "failed",
            sessionId: record.id,
            beforeTokens,
            error: err instanceof Error ? err.message : String(err),
          };
        }

        emit({
          type: "compaction.requested",
          timestamp: new Date().toISOString(),
          data: { sessionId: record.id, mode: "manual" },
        });

        const effectiveThreshold = Math.max(
          8_000,
          stepModel.compactionThresholdTokens - systemTokens,
        );
        const maxTail = Math.max(
          500,
          Math.min(20_000, Math.floor(effectiveThreshold * 0.25)),
        );
        const tailBudgetTokens = Math.min(
          maxTail,
          Math.max(500, Math.floor(estBefore * 0.35)),
        );

        const messagesAtStart = [...record.messages];
        let compacted;
        try {
          compacted = await compactMessages({
            messages: messagesAtStart,
            model: stepModel.compactionModel ?? stepModel.model,
            abortSignal: compactAbort.signal,
            tailBudgetTokens,
            allowFallback: false,
            appendResumptionGuard: messagesAtStart.at(-1)?.role !== "assistant",
            alignTailToUser: true,
          });
        } catch (err) {
          return {
            status: "failed",
            sessionId: record.id,
            beforeTokens,
            error: err instanceof Error ? err.message : String(err),
          };
        }

        // Guard against /new reset that arrived while the summary call was in flight.
        const current = sessions.get(sessionId);
        if (current !== record || current.status === "reset") {
          return { status: "no_active_session" };
        }
        // Guard against concurrent history mutations (e.g., an ask_question answer accepted
        // while the summarizer model call was in flight) so we never overwrite newer messages.
        const historyChangedDuringCompaction =
          record.messages.length !== messagesAtStart.length ||
          messagesAtStart.some((msg, idx) => record.messages[idx] !== msg);
        if (historyChangedDuringCompaction) {
          record.compaction.manualRequested = false;
          sessions.save(record);
          return {
            status: "nothing_to_compact",
            sessionId: record.id,
            beforeTokens,
            afterTokens: beforeTokens,
          };
        }

        const afterTokens = measureContextTokensAfterCompaction(
          record.messages,
          compacted.messages,
          beforeTokens,
          record.compaction.lastKnownSystemTokens ?? 0,
        );
        if (
          compacted.compactedMessageCount === 0 ||
          estimateTokens(compacted.messages) >= estBefore ||
          afterTokens >= beforeTokens
        ) {
          record.compaction.manualRequested = false;
          sessions.save(record);
          return {
            status: "nothing_to_compact",
            sessionId: record.id,
            beforeTokens,
            afterTokens: beforeTokens,
          };
        }

        record.messages = compacted.messages;
        record.compaction.compactionEpoch += 1;
        record.compaction.manualRequested = false;
        record.compaction.pendingSummary = undefined;
        record.compaction.pendingCompactedCount = undefined;
        record.compaction.pendingAtMessageCount = undefined;
        record.compaction.failedAttemptInputTokens = undefined;
        record.compaction.lastKnownInputTokens = afterTokens;
        record.compaction.lastKnownPromptMessageCount = record.messages.length;
        sessions.save(record);

        emit({
          type: "compaction.completed",
          timestamp: new Date().toISOString(),
          data: {
            sessionId: record.id,
            mode: "manual",
            compactedMessageCount: compacted.compactedMessageCount,
            retainedMessageCount: compacted.retainedMessageCount,
            usedFallback: compacted.usedFallback,
            compactionEpoch: record.compaction.compactionEpoch,
            summary: compacted.summary,
          },
        });

        return {
          status: "compacted",
          sessionId: record.id,
          beforeTokens,
          afterTokens,
          compactedMessageCount: compacted.compactedMessageCount,
          retainedMessageCount: compacted.retainedMessageCount,
        };
      } finally {
        sessions.endCompaction(record.id, compactAbort);
      }
    });
  };

  const makeSessionApi = (sessionId: string): Session => ({
    id: sessionId,
    send: (msg, opts) => {
      const rec = sessions.get(sessionId);
      if (!rec) return Promise.resolve({ status: "no_active_session" });
      enqueueSessionTurn(rec, msg as string | ModelMessage, opts);
      return Promise.resolve({ status: "accepted", sessionId: rec.id });
    },
    respond: (responses, opts) => {
      const rec = sessions.get(sessionId);
      if (!rec) return Promise.resolve({ status: "no_active_session" });
      return Promise.resolve(
        acceptInputResponses(rec, responses, opts?.auth)
          ? { status: "accepted" as const, sessionId: rec.id }
          : { status: "ignored" as const, sessionId: rec.id },
      );
    },
    cancel: (opts) => Promise.resolve(sessions.cancelTurn(sessionId, opts?.turnId)),
    clear: () => Promise.resolve({ status: "cleared" }),
    reset: () => Promise.resolve(sessions.reset(sessionId)),
    compact: () => compactSessionNow(sessionId),
    snapshot: () => {
      const rec = sessions.get(sessionId);
      return Promise.resolve({ events: rec?.events ?? [], status: rec?.status ?? "idle" });
    },
  });

  const makeRouteArgs = (channelName: string): RouteHandlerArgs => ({
    from: (token) => ({
      send: (msg, opts) => {
        const normalizedAuth = normalizeSessionAuth(opts?.auth);
        const rec =
          sessions.resolveByToken(token) ??
          sessions.create({
            channelKind: `channel:${channelName}`,
            auth: normalizedAuth,
            channelState: (opts?.state as Record<string, unknown>) ?? {},
            continuationToken: token,
          });
        enqueueSessionTurn(rec, msg as string | ModelMessage, opts);
        return Promise.resolve(makeSessionApi(rec.id));
      },
      respond: (responses, opts) => {
        const existing = sessions.resolveByToken(token);
        if (!existing) {
          return Promise.resolve({
            ...makeSessionApi(""),
            status: "no_active_session",
          });
        }
        const accepted = acceptInputResponses(existing, responses, opts?.auth);
        return Promise.resolve({
          ...makeSessionApi(existing.id),
          status: accepted ? "accepted" : "ignored",
          sessionId: existing.id,
        });
      },
      clear: () => Promise.resolve({ status: "cleared" }),
      compact: () => {
        const rec = sessions.resolveByToken(token);
        return rec ? compactSessionNow(rec.id) : Promise.resolve({ status: "no_active_session" });
      },
      reset: () => {
        const rec = sessions.resolveByToken(token);
        return Promise.resolve(rec ? sessions.reset(rec.id) : { status: "no_active_session" });
      },
      cancel: (opts) => {
        const rec = sessions.resolveByToken(token);
        return Promise.resolve(rec ? sessions.cancelTurn(rec.id, opts?.turnId) : { status: "no_active_session" });
      },
    }),
    resolveSession: (token) => {
      const rec = sessions.resolveByToken(token);
      return Promise.resolve(rec ? makeSessionApi(rec.id) : undefined);
    },
    attachSession: (sessionId) => makeSessionApi(sessionId),
    waitUntil: (p) => {
      void p.catch((err) => console.error("[iva-core] waitUntil error:", err));
    },
  });

  // Collect all channel HTTP routes
  const channelRoutes: Array<{ channelName: string; route: HttpRouteDefinition }> = [];
  for (const [channelName, channel] of app.channels.entries()) {
    for (const r of channel.routes) {
      if (r.transport !== "websocket") channelRoutes.push({ channelName, route: r });
    }
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const base = brokerUrl();
    const url = new URL(req.url ?? "/", base);
    const pathname = url.pathname;
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "GET" && (pathname === "/" || pathname === "/eve/v1/health")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, runtime: "iva-core" }));
      return;
    }

    const webReq = await nodeReqToWebRequest(req, base);

    // 1. In-server Tool Broker endpoints (for ACP/MCP bridge)
    if (pathname.startsWith("/iva/v1/broker/")) {
      const token = extractBearerToken(webReq.headers.get("authorization"));
      const grant = broker.verifyGrant(token);
      if (!grant) {
        await sendWebResponse(res, new Response("unauthorized", { status: 401 }));
        return;
      }
      if (method === "POST" && pathname === "/iva/v1/broker/tools/list") {
        const body = (await webReq.json().catch(() => ({}))) as {
          compact?: boolean;
          excludeNativeHostTools?: boolean;
          excludeConnections?: unknown;
          maxToolNameLength?: unknown;
        };
        const excludeConnections = Array.isArray(body.excludeConnections)
          ? body.excludeConnections.filter((v): v is string => typeof v === "string")
          : undefined;
        const maxToolNameLength =
          typeof body.maxToolNameLength === "number" ? body.maxToolNameLength : undefined;
        const tools = await broker.listTools({
          compact: body.compact ?? true,
          excludeNativeHostTools: body.excludeNativeHostTools ?? true,
          excludeConnections,
          maxToolNameLength,
        });
        await sendWebResponse(res, Response.json({ tools }));
        return;
      }
      if (method === "POST" && pathname === "/iva/v1/broker/tools/call") {
        const body = (await webReq.json().catch(() => ({}))) as { name?: string; arguments?: unknown; callId?: string };
        if (!body.name) {
          await sendWebResponse(res, Response.json({ error: "name required" }, { status: 400 }));
          return;
        }
        const result = await broker.executeTool(grant, body.name, body.arguments ?? {}, body.callId);
        await sendWebResponse(res, Response.json(result));
        return;
      }
      await sendWebResponse(res, new Response("not found", { status: 404 }));
      return;
    }

    // 2. Authored channel routes (Telegram webhook, acceptance, cancel, compact, reset)
    for (const { channelName, route } of channelRoutes) {
      if (route.method.toUpperCase() === method && route.path === pathname) {
        const webRes = await route.handler(webReq, makeRouteArgs(channelName));
        await sendWebResponse(res, webRes);
        return;
      }
    }

    // 3. Eve HTTP API routes (/eve/v1/session*)
    if (pathname === "/eve/v1/session" || pathname.startsWith("/eve/v1/session/")) {
      const authResult = await routeAuth(webReq, app.eveChannelAuth);
      if (authResult instanceof Response) {
        await sendWebResponse(res, authResult);
        return;
      }
      const sessionAuth: SessionAuthContext = { initiator: authResult, current: authResult };

      if (method === "POST" && pathname === "/eve/v1/session") {
        const body = (await webReq.json().catch(() => ({}))) as { message?: string };
        const rec = sessions.create({ channelKind: "http", auth: sessionAuth });
        const fromEventIndex = (rec.eventOffset ?? 0) + rec.events.length;
        const pendingTurnId = enqueueSessionTurn(rec, body.message ?? "", { auth: sessionAuth });
        await sendWebResponse(
          res,
          Response.json(
            {
              sessionId: rec.id,
              fromEventIndex,
              ...(pendingTurnId !== undefined ? { pendingTurnId } : {}),
            },
            { headers: { "x-eve-session-id": rec.id } },
          ),
        );
        return;
      }

      const directSession = /^\/eve\/v1\/session\/([^/]+)$/u.exec(pathname);
      if (directSession && method === "POST") {
        const sessionId = decodeURIComponent(directSession[1]);
        const rec = sessions.get(sessionId);
        if (!rec) {
          await sendWebResponse(res, new Response("not found", { status: 404 }));
          return;
        }
        const body = (await webReq.json().catch(() => ({}))) as {
          message?: string;
          turnPolicy?: "cancel" | "queue" | "steer" | "reject";
        };
        const fromEventIndex = (rec.eventOffset ?? 0) + rec.events.length;
        const pendingTurnId = enqueueSessionTurn(rec, body.message ?? "", {
          auth: sessionAuth,
          turnPolicy: body.turnPolicy,
        });
        await sendWebResponse(
          res,
          Response.json(
            {
              status: "accepted",
              sessionId: rec.id,
              fromEventIndex,
              ...(pendingTurnId !== undefined ? { pendingTurnId } : {}),
            },
            { status: 202, headers: { "x-eve-session-id": rec.id } },
          ),
        );
        return;
      }

      const m = /^\/eve\/v1\/session\/([^/]+)\/(send|cancel|reset|compact|snapshot|stream)$/u.exec(pathname);
      if (m) {
        const sessionId = decodeURIComponent(m[1]);
        const action = m[2];
        if (action === "stream" && method === "GET") {
          const rec = sessions.get(sessionId);
          if (!rec) {
            await sendWebResponse(res, new Response("not found", { status: 404 }));
            return;
          }
          if (url.searchParams.get("includeTailIndex") === "1") {
            const payload = rec.events.map((e) => JSON.stringify(e)).join("\n") + (rec.events.length ? "\n" : "");
            res.writeHead(200, {
              "content-type": "application/x-ndjson; charset=utf-8",
              "x-eve-stream-version": "25",
              "x-eve-stream-tail-index": String(Math.max(0, (rec.eventOffset ?? 0) + rec.events.length - 1)),
            });
            res.end(payload);
            return;
          }
          const rawFrom = url.searchParams.get("fromEventIndex");
          const parsedFrom = rawFrom !== null ? Number(rawFrom) : Number.NaN;
          const fromEventIndex =
            Number.isInteger(parsedFrom) && parsedFrom >= 0 ? parsedFrom : 0;
          const pendingTurnId = url.searchParams.get("pendingTurnId") ?? undefined;
          const startSlice = Math.max(0, fromEventIndex - (rec.eventOffset ?? 0));

          const isSessionBoundary = (t: string) =>
            t === "session.waiting" || t === "session.completed" || t === "session.failed";
          const readEventTurnId = (ev: MessageStreamEvent): string | undefined => {
            const data = ev.data as { readonly turnId?: unknown } | undefined;
            return typeof data?.turnId === "string" ? data.turnId : undefined;
          };
          const shouldForwardEvent = (ev: MessageStreamEvent): boolean => {
            if (!pendingTurnId) return true;
            const evTurnId = readEventTurnId(ev);
            // Only an un-scoped session.completed (from /new reset) terminates a queued turn's stream;
            // a prior turn's session.failed carries that earlier turnId and must never close our turn.
            if (ev.type === "session.completed" && evTurnId === undefined) return true;
            const targetTurnId = resolveTargetTurnId(rec, pendingTurnId);
            if (!targetTurnId) return false;
            return evTurnId === undefined || evTurnId === targetTurnId;
          };
          const shouldCloseOnEvent = (ev: MessageStreamEvent): boolean => {
            if (!isSessionBoundary(ev.type)) return false;
            if (!pendingTurnId) return true;
            const evTurnId = readEventTurnId(ev);
            if (ev.type === "session.completed" && evTurnId === undefined) return true;
            const targetTurnId = resolveTargetTurnId(rec, pendingTurnId);
            return targetTurnId !== undefined && evTurnId === targetTurnId;
          };

          res.writeHead(200, {
            "content-type": "application/x-ndjson; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          let targetSettled = false;
          for (const ev of rec.events.slice(startSlice)) {
            if (!shouldForwardEvent(ev)) continue;
            res.write(`${JSON.stringify(ev)}\n`);
            if (shouldCloseOnEvent(ev)) {
              targetSettled = true;
              break;
            }
          }
          if (targetSettled) {
            res.end();
            return;
          }
          const isPendingStillQueued = (): boolean =>
            pendingTurnId !== undefined &&
            (rec.pendingTurns ?? []).some((item) => item.id === pendingTurnId);
          if (rec.status !== "running" && !sessionQueues.has(rec.id) && !isPendingStillQueued()) {
            res.end();
            return;
          }
          res.flushHeaders();
          await new Promise<void>((resolveStream) => {
            let closed = false;
            // Пульс потока: пустая строка раз в STREAM_KEEPALIVE_MS, читатель её пропускает.
            // Без него долгий вызов инструмента (скрипт афиши 5+ минут) оставлял поток немым,
            // и fetch в Node (undici bodyTimeout 300 с) рвал его словом «terminated»; ход
            // напоминания падал, хотя модель ещё работала (r-19bedf, 19.12.2026).
            const keepalive = setInterval(() => {
              if (!closed && !res.writableEnded) res.write("\n");
            }, streamKeepaliveMs());
            keepalive.unref?.();
            const finish = () => {
              if (closed) return;
              closed = true;
              clearInterval(keepalive);
              unsub();
              const closers = streamClosers.get(rec.id);
              closers?.delete(finish);
              if (closers?.size === 0) streamClosers.delete(rec.id);
              if (!res.writableEnded) res.end();
              resolveStream();
            };
            let closers = streamClosers.get(rec.id);
            if (!closers) {
              closers = new Set();
              streamClosers.set(rec.id, closers);
            }
            closers.add(finish);
            const unsub = sessions.subscribe(rec.id, (ev) => {
              if (closed) return;
              if (!shouldForwardEvent(ev)) return;
              res.write(`${JSON.stringify(ev)}\n`);
              if (shouldCloseOnEvent(ev)) {
                finish();
              }
            });
            const pending = sessionQueues.get(rec.id);
            if (pending) {
              void pending.idle.finally(() => {
                if (
                  !closed &&
                  rec.status !== "running" &&
                  !sessionQueues.has(rec.id) &&
                  !isPendingStillQueued()
                ) {
                  finish();
                }
              });
            }
            req.on("close", () => {
              finish();
            });
          });
          return;
        }
        if (action === "snapshot" && method === "GET") {
          const rec = sessions.get(sessionId);
          await sendWebResponse(
            res,
            rec
              ? Response.json({
                  id: rec.id,
                  status: sessionQueues.has(rec.id) ? "running" : rec.status,
                  events: rec.events,
                })
              : new Response("not found", { status: 404 }),
          );
          return;
        }
        if (action === "cancel" && method === "POST") {
          const body = (await webReq.json().catch(() => ({}))) as { turnId?: string };
          await sendWebResponse(res, Response.json(sessions.cancelTurn(sessionId, body.turnId)));
          return;
        }
        if (action === "reset" && method === "POST") {
          const resetResult = sessions.reset(sessionId);
          closeSessionStreams(sessionId);
          await sendWebResponse(res, Response.json(resetResult));
          return;
        }
        if (action === "compact" && method === "POST") {
          const result = await compactSessionNow(sessionId);
          await sendWebResponse(
            res,
            Response.json(result, { status: 200 }),
          );
          return;
        }
        if (action === "send" && method === "POST") {
          const rec = sessions.get(sessionId);
          if (!rec) {
            await sendWebResponse(res, new Response("not found", { status: 404 }));
            return;
          }
          const body = (await webReq.json().catch(() => ({}))) as {
            message?: string;
            turnPolicy?: "cancel" | "queue" | "steer" | "reject";
          };
          const fromEventIndex = (rec.eventOffset ?? 0) + rec.events.length;
          const pendingTurnId = enqueueSessionTurn(rec, body.message ?? "", {
            auth: sessionAuth,
            turnPolicy: body.turnPolicy,
          });
          await sendWebResponse(
            res,
            Response.json({
              sessionId: rec.id,
              status: "accepted",
              fromEventIndex,
              ...(pendingTurnId !== undefined ? { pendingTurnId } : {}),
            }),
          );
          return;
        }
      }
    }

    await sendWebResponse(res, new Response("not found", { status: 404 }));
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      console.error("[iva-core] request error:", err);
      if (!res.headersSent) res.writeHead(500);
      res.end("internal error");
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, () => {
      const addr = server.address();
      if (addr && typeof addr === "object") actualPort = addr.port;
      resumePendingInputs();
      resumePendingTurns();
      resolveListen();
    });
  });

  // Start schedules via croner (skip during update health probes). Like Nitro, one named
  // schedule has one live task: a firing that arrives while run() or any waitUntil promise
  // is still unsettled merges into that live task instead of starting a sibling.
  const jobs: Cron[] = [];
  const scheduleInFlight = new Map<ScheduleDefinition, Promise<void>>();
  if (!process.env.IVA_HEALTH_PROBE) {
    for (const sched of app.schedules) {
      const job = new Cron(sched.cron, () => {
        if (scheduleInFlight.has(sched)) return;
        const pending: Promise<unknown>[] = [];
        let direct: void | Promise<void>;
        try {
          direct = sched.run({
            waitUntil: (p) => {
              pending.push(p);
              void p.catch((e) => console.error("[iva-core] schedule waitUntil error:", e));
            },
          });
        } catch (err) {
          console.error("[iva-core] schedule run error:", err);
          return;
        }
        const inFlight = (async () => {
          try {
            await direct;
          } catch (err) {
            console.error("[iva-core] schedule run error:", err);
          }
          await Promise.allSettled(pending);
        })();
        scheduleInFlight.set(sched, inFlight);
        void inFlight.finally(() => {
          if (scheduleInFlight.get(sched) === inFlight) scheduleInFlight.delete(sched);
        });
      });
      jobs.push(job);
    }
  }

  const close = async () => {
    for (const job of jobs) job.stop();
    await new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    });
  };

  return { server, port: actualPort, host, broker, sessions, app, close };
}
