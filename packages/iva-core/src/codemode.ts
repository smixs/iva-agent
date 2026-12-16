import { Worker } from "node:worker_threads";

const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TOOL_CALLS = 40;
const MAX_OUTPUT_LINES = 200;

export interface CodemodeInput {
  readonly code: string;
  readonly timeoutMs?: number;
}

export interface CodemodeResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly output?: string;
  readonly error?: string;
  readonly toolCalls: number;
  readonly elapsedMs: number;
  /** Number of host tool calls still in flight when codemode aborted or timed out. */
  readonly inFlightAtAbort?: number;
}

export interface CodemodeOptions {
  readonly signal: AbortSignal;
  readonly executeTool: (
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ readonly output: unknown; readonly isError: boolean }>;
  readonly maxToolCalls?: number;
}

/**
 * Isolated Worker Thread script: executes model-supplied JS inside a clean `node:vm`
 * context with zero host env (`env: {}`), no `process`/`fs`/`require`/`fetch`, and
 * only async RPC proxies (`tools.*`, `mcp.search`, `mcp.call`, `text`, `console.log`).
 */
const WORKER_BOOTSTRAP = `
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");

const pending = new Map();
let nextId = 1;
const lines = [];
const maxLines = workerData.maxOutputLines;

function appendLine(value) {
  if (lines.length >= maxLines) return;
  const text = typeof value === "string" ? value : (() => {
    try { return JSON.stringify(value); } catch { return String(value); }
  })();
  lines.push(text);
}

parentPort.on("message", (msg) => {
  if (!msg || typeof msg !== "object" || typeof msg.id !== "number") return;
  const entry = pending.get(msg.id);
  if (!entry) return;
  pending.delete(msg.id);
  if (msg.ok) entry.resolve(msg.value);
  else entry.reject(new Error(msg.error || "Tool call failed"));
});

function callHost(toolName, args) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    parentPort.postMessage({
      type: "call",
      id,
      toolName: String(toolName),
      args: args && typeof args === "object" && !Array.isArray(args) ? args : {},
    });
  });
}

const toolsProxy = new Proxy(Object.create(null), {
  get(_target, prop) {
    if (typeof prop !== "string" || prop === "then" || prop === "toJSON") return undefined;
    return (args = {}) => callHost(prop, args);
  },
});

const mcpApi = Object.freeze({
  search: (query, limit) =>
    callHost("connection_search", {
      query: String(query ?? ""),
      ...(typeof limit === "number" ? { limit } : {}),
    }),
  call: (name, args = {}) =>
    callHost("connection_call", {
      name: String(name ?? ""),
      arguments: args && typeof args === "object" && !Array.isArray(args) ? args : {},
    }),
});

const safeConsole = Object.freeze({
  log: (...args) => appendLine(args.map((a) => (typeof a === "string" ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(" ")),
  warn: (...args) => appendLine(args.map((a) => String(a)).join(" ")),
  error: (...args) => appendLine(args.map((a) => String(a)).join(" ")),
});

const sandbox = Object.create(null);
sandbox.tools = toolsProxy;
sandbox.mcp = mcpApi;
sandbox.text = (value) => appendLine(value);
sandbox.console = safeConsole;
sandbox.JSON = JSON;
sandbox.Math = Math;
sandbox.Date = Date;
sandbox.URL = URL;
sandbox.URLSearchParams = URLSearchParams;
sandbox.RegExp = RegExp;
sandbox.Map = Map;
sandbox.Set = Set;
sandbox.Promise = Promise;
sandbox.Array = Array;
sandbox.Object = Object;
sandbox.String = String;
sandbox.Number = Number;
sandbox.Boolean = Boolean;
sandbox.Error = Error;
sandbox.TypeError = TypeError;
sandbox.RangeError = RangeError;
sandbox.encodeURIComponent = encodeURIComponent;
sandbox.decodeURIComponent = decodeURIComponent;
sandbox.parseInt = parseInt;
sandbox.parseFloat = parseFloat;
sandbox.isNaN = isNaN;
sandbox.isFinite = isFinite;

const context = vm.createContext(sandbox, {
  codeGeneration: { strings: false, wasm: false },
});

const wrapped = "(async () => {\\n" + String(workerData.code) + "\\n})()";

(async () => {
  try {
    const result = await vm.runInContext(wrapped, context, {
      filename: "codemode-script.js",
      timeout: workerData.syncTimeoutMs,
    });
    let safeResult = result;
    try {
      safeResult = result === undefined ? undefined : JSON.parse(JSON.stringify(result));
    } catch {
      safeResult = String(result);
    }
    parentPort.postMessage({
      type: "done",
      ok: true,
      result: safeResult,
      output: lines.join("\\n"),
    });
  } catch (err) {
    parentPort.postMessage({
      type: "done",
      ok: false,
      error: err && typeof err.message === "string" ? err.message : String(err),
      output: lines.join("\\n"),
    });
  }
})();
`;

function clampTimeout(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(raw)));
}

/**
 * Run a model-authored JS snippet in an isolated Worker Thread (`env: {}`, clean `vm`
 * context) where every tool/MCP call goes back through ToolBroker (Zod validation,
 * owner_action_auth, OAuth isolation, Trace, and `/stop` cancellation).
 */
export async function runCodemode(
  input: CodemodeInput,
  options: CodemodeOptions,
): Promise<CodemodeResult> {
  const startedAt = Date.now();
  const code = typeof input.code === "string" ? input.code.trim() : "";
  if (!code) {
    return {
      ok: false,
      error: "codemode requires a non-empty JavaScript code string",
      toolCalls: 0,
      elapsedMs: 0,
    };
  }
  if (options.signal.aborted) {
    return {
      ok: false,
      error: "Turn was cancelled",
      toolCalls: 0,
      elapsedMs: 0,
    };
  }

  const timeoutMs = clampTimeout(input.timeoutMs);
  const maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  let toolCalls = 0;
  let inFlightCalls = 0;

  return new Promise<CodemodeResult>((resolve) => {
    let settled = false;
    const runAbort = new AbortController();
    const worker = new Worker(WORKER_BOOTSTRAP, {
      eval: true,
      env: {},
      workerData: {
        code,
        syncTimeoutMs: timeoutMs,
        maxOutputLines: MAX_OUTPUT_LINES,
      },
    });

    const finish = (res: CodemodeResult, abortReason?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      if (abortReason && !runAbort.signal.aborted) {
        runAbort.abort(new Error(abortReason));
      }
      void worker.terminate().catch(() => undefined);
      resolve(res);
    };

    const onAbort = () => {
      const reason = "codemode cancelled by abort signal";
      finish(
        {
          ok: false,
          error: reason,
          toolCalls,
          elapsedMs: Date.now() - startedAt,
          ...(inFlightCalls > 0 ? { inFlightAtAbort: inFlightCalls } : {}),
        },
        reason,
      );
    };

    options.signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      const reason = `codemode timed out after ${timeoutMs}ms`;
      finish(
        {
          ok: false,
          error:
            inFlightCalls > 0
              ? `${reason} (${inFlightCalls} host tool call(s) were in flight and signalled to abort; verify state before retrying writes)`
              : reason,
          toolCalls,
          elapsedMs: Date.now() - startedAt,
          ...(inFlightCalls > 0 ? { inFlightAtAbort: inFlightCalls } : {}),
        },
        reason,
      );
    }, timeoutMs);

    worker.on("message", (msg: unknown) => {
      if (settled || typeof msg !== "object" || msg === null) return;
      const rec = msg as Record<string, unknown>;
      if (rec.type === "done") {
        const output = typeof rec.output === "string" && rec.output.length > 0 ? rec.output : undefined;
        finish({
          ok: rec.ok === true,
          ...(rec.result !== undefined ? { result: rec.result } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(typeof rec.error === "string" ? { error: rec.error } : {}),
          toolCalls,
          elapsedMs: Date.now() - startedAt,
        });
        return;
      }
      if (rec.type === "call" && typeof rec.id === "number") {
        const id = rec.id;
        const toolName = typeof rec.toolName === "string" ? rec.toolName.trim() : "";
        const args =
          typeof rec.args === "object" && rec.args !== null && !Array.isArray(rec.args)
            ? (rec.args as Record<string, unknown>)
            : {};
        if (!toolName || toolName === "codemode") {
          worker.postMessage({
            id,
            ok: false,
            error: toolName === "codemode"
              ? "Recursive codemode calls are not allowed"
              : "Tool name is required",
          });
          return;
        }
        if (toolCalls >= maxToolCalls) {
          worker.postMessage({
            id,
            ok: false,
            error: `codemode exceeded max tool calls (${maxToolCalls})`,
          });
          return;
        }
        toolCalls += 1;
        inFlightCalls += 1;
        void options
          .executeTool(toolName, args, runAbort.signal)
          .then((res) => {
            inFlightCalls = Math.max(0, inFlightCalls - 1);
            if (settled) return;
            if (res.isError) {
              const errMsg =
                typeof res.output === "object" &&
                res.output !== null &&
                "error" in res.output &&
                typeof (res.output as { error?: unknown }).error === "string"
                  ? (res.output as { error: string }).error
                  : typeof res.output === "string"
                    ? res.output
                    : JSON.stringify(res.output);
              worker.postMessage({ id, ok: false, error: errMsg });
            } else {
              worker.postMessage({ id, ok: true, value: res.output });
            }
          })
          .catch((err) => {
            inFlightCalls = Math.max(0, inFlightCalls - 1);
            if (settled) return;
            worker.postMessage({
              id,
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          });
      }
    });

    worker.on("error", (err) => {
      const reason = err instanceof Error ? err.message : String(err);
      finish(
        {
          ok: false,
          error: reason,
          toolCalls,
          elapsedMs: Date.now() - startedAt,
          ...(inFlightCalls > 0 ? { inFlightAtAbort: inFlightCalls } : {}),
        },
        reason,
      );
    });

    worker.on("exit", (exitCode) => {
      if (!settled) {
        const reason = `codemode worker exited unexpectedly (code ${exitCode})`;
        finish(
          {
            ok: false,
            error: reason,
            toolCalls,
            elapsedMs: Date.now() - startedAt,
            ...(inFlightCalls > 0 ? { inFlightAtAbort: inFlightCalls } : {}),
          },
          reason,
        );
      }
    });
  });
}
