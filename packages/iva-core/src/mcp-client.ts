import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { McpConnectionDefinition } from "./types.ts";

export interface McpToolMetadata {
  readonly connectionName: string;
  readonly toolName: string;
  readonly qualifiedName: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  /** `readOnlyHint`/`destructiveHint` из `tools/list`, когда сервер их дал: подсказка для журнала внешних записей. */
  readonly annotations?: { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean };
}

export interface ConnectedMcpServer {
  readonly name: string;
  readonly definition: McpConnectionDefinition;
  listTools(): Promise<readonly McpToolMetadata[]>;
  callTool(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

/** Revision offered in `initialize`; the server may answer with another it supports, and that one is used. */
const MCP_PROTOCOL_VERSION = "2025-06-18";
const REQUEST_TIMEOUT_MS = 30_000;
const TOOLS_CACHE_MS = 30_000;
/** The same tools/list failure is logged again only after this long: the list is read at every model step. */
const FAILURE_LOG_INTERVAL_MS = 10 * 60_000;

/** The MCP server refused a request at the HTTP level; `status` is the HTTP code. */
export class McpHttpError extends Error {
  readonly status: number;

  constructor(method: string, status: number, body: string) {
    super(`MCP ${method} failed HTTP ${status}: ${body.slice(0, 300)}`);
    this.name = "McpHttpError";
    this.status = status;
  }
}

/**
 * An MCP session opened by `initialize`. `id` is the server's `Mcp-Session-Id`, null when the
 * server is stateless and gave none.
 */
interface McpSession {
  readonly id: string | null;
  readonly protocolVersion: string;
}

function sessionHeaders(session: McpSession): Record<string, string> {
  return {
    ...(session.id === null ? {} : { "mcp-session-id": session.id }),
    "mcp-protocol-version": session.protocolVersion,
  };
}

async function post(
  url: string,
  message: Record<string, unknown>,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<{ readonly text: string; readonly sessionId: string | null }> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(message),
    signal,
  });
  const text = await res.text();
  if (!res.ok) throw new McpHttpError(String(message.method), res.status, text);
  return { text, sessionId: res.headers.get("mcp-session-id") };
}

/** JSON-RPC messages of a reply: a JSON body, or the `data:` of each SSE event. */
function replyMessages(text: string): unknown[] {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return [JSON.parse(trimmed) as unknown].flat();
  const out: unknown[] = [];
  for (const event of text.split(/\r?\n\r?\n/u)) {
    const data = event
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /u, ""))
      .join("\n");
    if (!data.trim()) continue;
    try {
      out.push(JSON.parse(data));
    } catch {
      // Not a JSON-RPC message (an SSE priming event, say): the reply is another event.
    }
  }
  return out;
}

function readResult(text: string, id: number, method: string): unknown {
  const messages = replyMessages(text).filter(
    (m): m is { id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } } =>
      typeof m === "object" && m !== null,
  );
  const reply = messages.find((m) => m.id === id) ?? messages.find((m) => m.error !== undefined);
  if (!reply) throw new Error(`MCP ${method}: no reply to request ${id}`);
  if (reply.error) {
    const code = typeof reply.error.code === "number" ? ` ${reply.error.code}` : "";
    const message = typeof reply.error.message === "string" ? reply.error.message : "error";
    throw new Error(`MCP ${method} error${code}: ${message}`);
  }
  return reply.result;
}

/**
 * A session the server no longer knows: 404 per the MCP spec (and the SDK transport), 400 «Server
 * not initialized» from `services/mcp-proxy/proxy.ts` after a restart.
 */
function isSessionLost(error: unknown): boolean {
  return error instanceof McpHttpError && (error.status === 404 || error.status === 400);
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause as { code?: unknown; message?: unknown } | undefined;
  const why = typeof cause?.code === "string" ? cause.code : typeof cause?.message === "string" ? cause.message : "";
  return why ? `${error.message} (${why})` : error.message;
}

/** Только булевы `readOnlyHint` и `destructiveHint`; прочие аннотации журналу записей не нужны. */
function toolHints(
  raw: unknown,
): { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean } | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { readOnlyHint, destructiveHint } = raw as Record<string, unknown>;
  const hints = {
    ...(typeof readOnlyHint === "boolean" ? { readOnlyHint } : {}),
    ...(typeof destructiveHint === "boolean" ? { destructiveHint } : {}),
  };
  return Object.keys(hints).length > 0 ? hints : undefined;
}

export interface McpConnectionClientOptions {
  /** Optional directory for persistent tool metadata cache (`mcp-tools-cache.json`, ADR-0035). */
  readonly cacheDir?: string;
}

interface DiskMcpCacheEntry {
  readonly url: string;
  readonly updatedAt: number;
  readonly tools: readonly McpToolMetadata[];
}

function readDiskToolsCache(
  cacheFile: string,
  name: string,
  url: string,
): McpToolMetadata[] | null {
  try {
    const parsed = JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, DiskMcpCacheEntry>;
    const entry = parsed?.[name];
    if (!entry || entry.url !== url || !Array.isArray(entry.tools)) return null;
    return entry.tools.filter((t: unknown): t is McpToolMetadata => {
      if (typeof t !== "object" || t === null) return false;
      const rec = t as Record<string, unknown>;
      return typeof rec.toolName === "string" && typeof rec.qualifiedName === "string";
    });
  } catch {
    return null;
  }
}

function writeDiskToolsCache(
  cacheFile: string,
  name: string,
  url: string,
  tools: readonly McpToolMetadata[],
): void {
  try {
    let existing: Record<string, DiskMcpCacheEntry> = {};
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, "utf8")) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        existing = parsed as Record<string, DiskMcpCacheEntry>;
      }
    } catch {
      existing = {};
    }
    existing[name] = { url, updatedAt: Date.now(), tools };
    mkdirSync(dirname(cacheFile), { recursive: true });
    const tmp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(existing), { mode: 0o600 });
    renameSync(tmp, cacheFile);
  } catch {
    // Disk metadata cache is strictly best-effort and never breaks MCP calls.
  }
}

function sameHeaders(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key])
  );
}

export function createMcpConnectionClient(
  name: string,
  definition: McpConnectionDefinition,
  options: McpConnectionClientOptions = {},
): ConnectedMcpServer {
  const cacheFile = options.cacheDir ? join(options.cacheDir, "mcp-tools-cache.json") : null;
  let cachedTools: McpToolMetadata[] | null = null;
  let cachedAt = 0;
  let nextId = 1;
  /**
   * The one `tools/list` reply in flight: concurrent readers of the same session, URL and actual
   * headers share it; a changed key, another client, a changed URL or a lost session get their
   * own request, and `tools/call` never joins. It lives only until the reply settles, so a failed
   * request leaves nothing behind and the next reader starts a fresh one. The reply carries the
   * moment its request started, and the 30 s cache is dated from that moment rather than from
   * the answer, so a reader that joined mid-request gets no more staleness than the original
   * reader did.
   */
  let listing: {
    readonly current: McpSession;
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly reply: Promise<{ readonly result: unknown; readonly startedAt: number }>;
  } | null = null;
  let session: Promise<McpSession> | null = null;
  let lastFailure: { readonly text: string; readonly at: number } | null = null;
  let warnedUnconfigured: string | null = null;

  async function buildHeaders(): Promise<Record<string, string>> {
    const out: Record<string, string> = { ...(definition.auth?.headers ?? {}) };
    // Plugin connections carry their keys here as functions read at each request
    // (scripts/lib/plugin-build.ts), so a changed key needs no restart.
    for (const [key, value] of Object.entries(definition.headers ?? {})) {
      out[key] = typeof value === "function" ? await value() : value;
    }
    if (definition.auth?.getToken) {
      const tok = await definition.auth.getToken().catch(() => null);
      if (tok?.token) out.authorization = `Bearer ${tok.token}`;
    }
    return out;
  }

  /** `initialize` → `notifications/initialized`, as the MCP lifecycle requires before any other request. */
  async function handshake(url: string, headers: Record<string, string>): Promise<McpSession> {
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const id = nextId++;
    const opened = await post(
      url,
      {
        jsonrpc: "2.0",
        id,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "iva-core", version: "1.0.0" },
        },
      },
      headers,
      signal,
    );
    const result = readResult(opened.text, id, "initialize") as { protocolVersion?: unknown } | undefined;
    const opening: McpSession = {
      id: opened.sessionId,
      protocolVersion: typeof result?.protocolVersion === "string" ? result.protocolVersion : MCP_PROTOCOL_VERSION,
    };
    await post(url, { jsonrpc: "2.0", method: "notifications/initialized" }, { ...headers, ...sessionHeaders(opening) }, signal);
    return opening;
  }

  /** One session per connection; concurrent callers share the handshake, a failed one is forgotten. */
  function openSession(url: string, headers: Record<string, string>): Promise<McpSession> {
    if (session) return session;
    const pending = handshake(url, headers);
    session = pending;
    pending.catch(() => {
      if (session === pending) session = null;
    });
    return pending;
  }

  async function request(
    url: string,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ readonly result: unknown; readonly startedAt: number }> {
    const headers = await buildHeaders();
    const postRequest = async (current: McpSession): Promise<{ readonly result: unknown; readonly startedAt: number }> => {
      const startedAt = Date.now();
      const id = nextId++;
      const reply = await post(
        url,
        { jsonrpc: "2.0", id, method, params },
        { ...headers, ...sessionHeaders(current) },
        signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      );
      return { result: readResult(reply.text, id, method), startedAt };
    };
    const send = async (current: McpSession): Promise<{ readonly result: unknown; readonly startedAt: number }> => {
      if (method !== "tools/list") return postRequest(current);
      const active = listing;
      if (
        active &&
        active.current === current &&
        active.url === url &&
        sameHeaders(active.headers, headers)
      ) {
        return active.reply;
      }
      const pending = postRequest(current);
      const entry = { current, url, headers, reply: pending };
      listing = entry;
      try {
        return await pending;
      } finally {
        if (listing === entry) listing = null;
      }
    };
    const opening = openSession(url, headers);
    const current = await opening;
    try {
      return await send(current);
    } catch (error) {
      // The server dropped the session (restart, or another client took the proxy):
      // the spec says start a new one, once.
      if (current.id === null || !isSessionLost(error)) throw error;
      if (session === opening) session = null;
    }
    return send(await openSession(url, headers));
  }

  function reportListFailure(error: unknown): void {
    const text = describeError(error);
    const now = Date.now();
    if (lastFailure?.text === text && now - lastFailure.at < FAILURE_LOG_INTERVAL_MS) return;
    lastFailure = { text, at: now };
    console.error(`[iva-core] MCP connection "${name}": tools/list failed: ${text}`);
  }

  return {
    name,
    definition,
    async listTools(): Promise<readonly McpToolMetadata[]> {
      const url = definition.url;
      if (!url) return [];
      const unconfigured = await definition.unconfiguredReason?.();
      if (unconfigured) {
        cachedTools = null;
        cachedAt = 0;
        session = null;
        lastFailure = null;
        if (warnedUnconfigured !== unconfigured) {
          warnedUnconfigured = unconfigured;
          console.warn(`[iva-core] MCP connection "${name}": ${unconfigured}`);
        }
        return [];
      }
      warnedUnconfigured = null;
      if (cachedTools && Date.now() - cachedAt < TOOLS_CACHE_MS) return cachedTools;
      try {
        type ListedTool = {
          name?: string;
          description?: string;
          inputSchema?: Record<string, unknown>;
          annotations?: { readOnlyHint?: unknown; destructiveHint?: unknown };
        };
        const { result, startedAt } = await request(url, "tools/list", {});
        const res = result as { tools?: ListedTool[] };
        const tools = (res?.tools ?? [])
          .filter((t): t is ListedTool & { name: string } =>
            typeof t.name === "string" && t.name.length > 0,
          )
          .map((t): McpToolMetadata => {
            const hints = toolHints(t.annotations);
            return {
              connectionName: name,
              toolName: t.name,
              qualifiedName: `connection__${name}__${t.name}`,
              description: t.description ?? "",
              inputSchema: t.inputSchema ?? { type: "object", properties: {} },
              ...(hints ? { annotations: hints } : {}),
            };
          });
        cachedTools = tools;
        // Dated from the start of the shared request, not from its reply: a reader that joined
        // mid-request keeps the same 30 s window as the first reader would have had.
        cachedAt = startedAt;
        lastFailure = null;
        if (cacheFile) writeDiskToolsCache(cacheFile, name, url, tools);
        return tools;
      } catch (error) {
        // A dead connection must not take the whole tool list down, but it must be seen.
        reportListFailure(error);
        if (cachedTools) return cachedTools;
        if (cacheFile) {
          const fromDisk = readDiskToolsCache(cacheFile, name, url);
          if (fromDisk) return fromDisk;
        }
        return [];
      }
    },
    async callTool(toolName, args, signal) {
      if (!definition.url) throw new Error(`MCP connection ${name} has no URL`);
      const unconfigured = await definition.unconfiguredReason?.();
      if (unconfigured) throw new Error(`MCP connection "${name}": ${unconfigured}`);
      return (await request(definition.url, "tools/call", { name: toolName, arguments: args }, signal)).result;
    },
  };
}

function tokenize(text: string): string[] {
  return text
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9а-яё]+/iu)
    .filter((t) => t.length >= 2);
}

// Compact RU -> EN stem expansion so natural Russian queries ("создать картинку",
// "улучшить фото", "баланс") match English MCP tool catalogs without requiring
// English tool hints.
const RU_TO_EN_STEMS: readonly (readonly [RegExp, readonly string[]])[] = [
  [/^(?:картинк|изображ|фот|рисун|иллюстрац)/iu, ["image", "images", "photo"]],
  [/^(?:созда|сгенер|генер|нарис|сдела)/iu, ["create", "generate"]],
  [/^(?:улучш|апскейл|повыс|увелич)/iu, ["upscale", "enhance"]],
  [/^(?:ретуш|отретуш)/iu, ["retouch"]],
  [/^(?:стил|перестил|рестайл)/iu, ["style", "restyle"]],
  [/^(?:видео|ролик|клип)/iu, ["video"]],
  [/^(?:голос|озвуч|аудио|звук|реч)/iu, ["voice", "audio", "speak"]],
  [/^(?:баланс|кредит|счет|счёт|аккаунт|остаток)/iu, ["balance", "account", "credits", "quota"]],
  [/^(?:удал|убра|сотр|стере)/iu, ["remove", "delete", "erase"]],
  [/^(?:фон)/iu, ["background", "bg"]],
  [/^(?:3d|3д|модел)/iu, ["models3d", "model", "models"]],
  [/^(?:дизайн|макет)/iu, ["design", "designs"]],
  [/^(?:скач|загруз|экспорт)/iu, ["download", "export", "upload"]],
  [/^(?:проект|папк)/iu, ["project", "projects", "folder", "folders"]],
  [/^(?:список|показ|получи|статус)/iu, ["list", "get", "status"]],
  [/^(?:поиск|найд|иска)/iu, ["search", "find"]],
  [/^(?:сообщен|чат|диалог|письм|почт)/iu, ["message", "messages", "chat", "chats", "mail", "email"]],
  [/^(?:отправ|напис)/iu, ["send", "reply", "post"]],
  [/^(?:календар|встреч|событ)/iu, ["calendar", "event", "events"]],
  [/^(?:сток|библиотек)/iu, ["stock", "library"]],
];

function expandQueryTokens(rawTokens: readonly string[]): readonly string[] {
  const expanded = new Set<string>(rawTokens);
  for (const token of rawTokens) {
    for (const [pattern, synonyms] of RU_TO_EN_STEMS) {
      if (pattern.test(token)) {
        for (const syn of synonyms) expanded.add(syn);
      }
    }
  }
  return [...expanded];
}

/** Rank connection tools by exact name priority + lexical & RU/EN relevance. */
export function rankConnectionTools(
  tools: readonly McpToolMetadata[],
  query: string,
  limit = 10,
): McpToolMetadata[] {
  const qNorm = query.trim().toLowerCase();
  const rawTokens = tokenize(query);
  if (!qNorm || rawTokens.length === 0) return tools.slice(0, limit);
  const qTokens = expandQueryTokens(rawTokens);

  const scored = tools.map((tool) => {
    const toolLower = tool.toolName.toLowerCase();
    const qualifiedLower = tool.qualifiedName.toLowerCase();
    const nameTokens = tokenize(`${tool.connectionName} ${tool.toolName}`);
    const descTokens = tokenize(tool.description);

    let score = 0;
    if (toolLower === qNorm || qualifiedLower === qNorm) {
      score += 120;
    } else if (toolLower.startsWith(`${qNorm}_`) || toolLower.startsWith(`${qNorm}-`)) {
      score += 24;
    } else if (toolLower.includes(qNorm) && qNorm.length >= 3) {
      score += 12;
    }

    for (const qt of qTokens) {
      const isDirect = rawTokens.includes(qt);
      const nameExact = isDirect ? 8 : 5;
      const namePartial = isDirect ? 3 : 2;
      const descExact = isDirect ? 3 : 2;
      const descPartial = 1;

      let bestName = 0;
      for (const nt of nameTokens) {
        if (nt === qt) bestName = Math.max(bestName, nameExact);
        else if (nt.includes(qt) || qt.includes(nt)) bestName = Math.max(bestName, namePartial);
      }
      score += bestName;

      let bestDesc = 0;
      for (const dt of descTokens) {
        if (dt === qt) bestDesc = Math.max(bestDesc, descExact);
        else if (dt.includes(qt)) bestDesc = Math.max(bestDesc, descPartial);
      }
      score += bestDesc;
    }

    // Prefer shorter/simpler tool names on score ties (e.g. `video_speak` over longer variants).
    return { tool, score, nameLen: tool.toolName.length };
  });

  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.nameLen - b.nameLen)
    .slice(0, limit)
    .map((s) => s.tool);
}
