import type { McpConnectionDefinition } from "./types.ts";

export interface McpToolMetadata {
  readonly connectionName: string;
  readonly toolName: string;
  readonly qualifiedName: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface ConnectedMcpServer {
  readonly name: string;
  readonly definition: McpConnectionDefinition;
  listTools(): Promise<readonly McpToolMetadata[]>;
  callTool(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

async function rpcPost(
  url: string,
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: signal ?? AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`MCP ${method} failed HTTP ${res.status}: ${text.slice(0, 300)}`);
  // Handle either JSON or SSE data line
  let payload: unknown;
  if (text.trimStart().startsWith("data:") || text.includes("\ndata:")) {
    const dataLine = text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("data:"))
      .pop();
    payload = JSON.parse((dataLine ?? "data: {}").slice(5).trim());
  } else {
    payload = JSON.parse(text);
  }
  const obj = payload as { result?: unknown; error?: { message?: string } };
  if (obj.error) throw new Error(obj.error.message ?? `MCP ${method} error`);
  return obj.result;
}

export function createMcpConnectionClient(
  name: string,
  definition: McpConnectionDefinition,
): ConnectedMcpServer {
  let cachedTools: McpToolMetadata[] | null = null;
  let cachedAt = 0;

  async function buildHeaders(): Promise<Record<string, string>> {
    const out: Record<string, string> = { ...(definition.auth?.headers ?? {}) };
    if (definition.auth?.getToken) {
      const tok = await definition.auth.getToken().catch(() => null);
      if (tok?.token) out.authorization = `Bearer ${tok.token}`;
    }
    return out;
  }

  return {
    name,
    definition,
    async listTools(): Promise<readonly McpToolMetadata[]> {
      if (!definition.url) return [];
      if (cachedTools && Date.now() - cachedAt < 30_000) return cachedTools;
      try {
        const headers = await buildHeaders();
        const res = (await rpcPost(definition.url, "tools/list", {}, headers)) as {
          tools?: Array<{ name?: string; description?: string; inputSchema?: Record<string, unknown> }>;
        };
        const tools = (res?.tools ?? [])
          .filter((t): t is { name: string; description?: string; inputSchema?: Record<string, unknown> } =>
            typeof t.name === "string" && t.name.length > 0,
          )
          .map((t) => ({
            connectionName: name,
            toolName: t.name,
            qualifiedName: `connection__${name}__${t.name}`,
            description: t.description ?? "",
            inputSchema: t.inputSchema ?? { type: "object", properties: {} },
          }));
        cachedTools = tools;
        cachedAt = Date.now();
        return tools;
      } catch {
        return cachedTools ?? [];
      }
    },
    async callTool(toolName, args, signal) {
      if (!definition.url) throw new Error(`MCP connection ${name} has no URL`);
      const headers = await buildHeaders();
      return rpcPost(
        definition.url,
        "tools/call",
        { name: toolName, arguments: args },
        headers,
        signal,
      );
    },
  };
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9а-яё_-]+/iu)
    .filter((t) => t.length >= 2);
}

/** Rank connection tools by lexical relevance to query (supports Russian + English queries). */
export function rankConnectionTools(
  tools: readonly McpToolMetadata[],
  query: string,
  limit = 10,
): McpToolMetadata[] {
  const qTokens = tokenize(query);
  if (qTokens.length === 0) return tools.slice(0, limit);
  const scored = tools.map((tool) => {
    const nameTokens = tokenize(`${tool.connectionName} ${tool.toolName}`);
    const descTokens = tokenize(tool.description);
    let score = 0;
    for (const qt of qTokens) {
      for (const nt of nameTokens) {
        if (nt === qt) score += 6;
        else if (nt.includes(qt) || qt.includes(nt)) score += 3;
      }
      for (const dt of descTokens) {
        if (dt === qt) score += 2;
        else if (dt.includes(qt)) score += 1;
      }
    }
    return { tool, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.tool);
}
