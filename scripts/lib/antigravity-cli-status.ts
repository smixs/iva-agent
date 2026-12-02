// Antigravity CLI (`agy acp`) status, model catalog, and model probe helpers.
// Talks ACP v1 JSON-RPC over stdio with a strict allowlisted child environment
// and detached process-group cleanup. Does not import `agent/` (ADR-0003).
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import {
  ANTIGRAVITY_LOGIN_HINT,
  ANTIGRAVITY_REASONING_LEVELS,
  antigravityNotFound,
  buildAntigravityChildEnv,
  isGeminiModelId,
  resolveAntigravity,
} from "../../packages/antigravity-command/index.ts";

export type AntigravityEnv = Readonly<Record<string, string | undefined>>;

export interface AntigravityModelOption {
  id: string;
  label?: string;
  reasoningLevels: string[];
}

export interface AntigravityStatus {
  installed: boolean;
  loggedIn: boolean;
  tier: string;
  version: string;
  ready: boolean;
  hint: string;
  models: AntigravityModelOption[];
}

const DEFAULT_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 1_000;
const STDERR_LIMIT = 16_384;
const AUTH_ERROR_CODE = -32000;
const AUTH_ERROR_RE = /auth|login|sign in|credential/iu;

const MODEL_LABELS: Readonly<Record<string, string>> = {
  "gemini-4-neon": "Gemini 4 Neon",
  "gemini-4-carbon": "Gemini 4 Carbon",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen",
};

class AcpRpcError extends Error {
  declare readonly code: number | undefined;

  constructor(message: string, code?: number) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
  }
}

interface PendingRequest {
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

interface AcpClient {
  request: (
    method: string,
    params: Record<string, unknown>,
    stepTimeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Human-friendly label for known Antigravity Gemini models; unknown IDs pass through. */
export function antigravityModelLabel(id: string): string {
  return MODEL_LABELS[id] ?? id;
}

const ORCHESTRATOR_MODEL_RE = /^gemini-.*orchestrator/iu;
const CARBON_MODEL_RE = /^gemini-4-carbon\b/iu;

/** Supported reasoning levels for Antigravity Gemini models. */
export function antigravityReasoningLevels(id?: string): string[] {
  const trimmed = id?.trim() ?? "";
  if (trimmed && ORCHESTRATOR_MODEL_RE.test(trimmed)) return [];
  if (trimmed && CARBON_MODEL_RE.test(trimmed)) {
    return ["low", "medium", "high"];
  }
  return [...ANTIGRAVITY_REASONING_LEVELS];
}

/**
 * Checks whether `agy` is installed and authenticated by running an ACP v1
 * `initialize` + `session/new` handshake, then extracting available Gemini models.
 */
export async function antigravityStatus(
  env: AntigravityEnv = process.env,
  options: { timeoutMs?: number } = {},
): Promise<AntigravityStatus> {
  const binary = resolveAntigravity(env);
  if (binary === null) {
    return {
      installed: false,
      loggedIn: false,
      tier: "",
      version: "",
      ready: false,
      hint: antigravityNotFound(env),
      models: [],
    };
  }

  let version = "";
  try {
    return await withAcpClient(
      binary,
      env,
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      async (client) => {
        const initResult = await client.request("initialize", {
          protocolVersion: 1,
          clientInfo: { name: "iva", version: "0.0.0" },
          clientCapabilities: {},
        });
        version = extractVersion(initResult);

        const sessionResult = await client.request("session/new", {
          cwd: tmpdir(),
          mcpServers: [],
        });

        const models = extractGeminiModels(sessionResult);
        const tier = extractTier(sessionResult);
        const sessionId =
          typeof sessionResult.sessionId === "string"
            ? sessionResult.sessionId
            : "";
        if (sessionId) {
          await closeSessionBestEffort(client, sessionId);
        }

        return {
          installed: true,
          loggedIn: true,
          tier,
          version,
          ready: true,
          hint: "",
          models,
        };
      },
    );
  } catch (error) {
    if (isAuthError(error)) {
      return {
        installed: true,
        loggedIn: false,
        tier: "",
        version,
        ready: false,
        hint: ANTIGRAVITY_LOGIN_HINT,
        models: [],
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      installed: true,
      loggedIn: false,
      tier: "",
      version,
      ready: false,
      hint: message,
      models: [],
    };
  }
}

/**
 * Lists available Gemini models from Antigravity ACP.
 * Throws a descriptive error if the CLI is missing, unauthenticated, or returns no models.
 */
export async function listAntigravityModels(
  env: AntigravityEnv = process.env,
  options: { timeoutMs?: number } = {},
): Promise<AntigravityModelOption[]> {
  const status = await antigravityStatus(env, options);
  if (!status.installed) {
    throw new Error(status.hint || antigravityNotFound(env));
  }
  if (!status.ready) {
    throw new Error(status.hint || ANTIGRAVITY_LOGIN_HINT);
  }
  if (status.models.length === 0) {
    throw new Error("Antigravity CLI returned no available Gemini models");
  }
  return status.models;
}

/**
 * Probes whether a specific model ID is accepted by Antigravity ACP via
 * `initialize` + `session/new` + `session/set_config_option` + `session/close`.
 */
export async function probeAntigravityModel(
  model: string,
  env: AntigravityEnv = process.env,
  options: { timeoutMs?: number } = {},
): Promise<{ ok: boolean; error?: string; reasoningLevels?: string[] }> {
  const candidate = model.trim();
  if (!candidate) {
    return { ok: false, error: "model id is empty" };
  }
  const binary = resolveAntigravity(env);
  if (binary === null) {
    return { ok: false, error: antigravityNotFound(env) };
  }

  try {
    return await withAcpClient(
      binary,
      env,
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      async (client) => {
        await client.request("initialize", {
          protocolVersion: 1,
          clientInfo: { name: "iva", version: "0.0.0" },
          clientCapabilities: {},
        });
        const sessionResult = await client.request("session/new", {
          cwd: tmpdir(),
          mcpServers: [],
        });
        const sessionId =
          typeof sessionResult.sessionId === "string"
            ? sessionResult.sessionId
            : "";
        if (!sessionId) {
          return {
            ok: false,
            error: "Antigravity CLI returned no sessionId from session/new",
          };
        }
        try {
          const setResult = await client.request("session/set_config_option", {
            sessionId,
            configId: "model",
            value: candidate,
          });
          const liveLevels = extractThoughtLevelsFromConfigOptions(setResult);
          return {
            ok: true,
            ...(liveLevels !== undefined
              ? { reasoningLevels: liveLevels }
              : {}),
          };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        } finally {
          await closeSessionBestEffort(client, sessionId);
        }
      },
    );
  } catch (error) {
    if (isAuthError(error)) {
      return { ok: false, error: ANTIGRAVITY_LOGIN_HINT };
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function withAcpClient<T>(
  binary: string,
  env: AntigravityEnv,
  timeoutMs: number,
  body: (client: AcpClient) => Promise<T>,
): Promise<T> {
  const child = spawn(binary, ["acp"], {
    cwd: tmpdir(),
    env: buildAntigravityChildEnv(env),
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  const pending = new Map<number, PendingRequest>();
  let nextId = 1;
  let stdoutBuffer = "";
  let stderr = "";
  let closedError: Error | null = null;

  const failAll = (error: Error): void => {
    if (closedError === null) closedError = error;
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.reject(error);
    }
  };

  const deadlineTimer = setTimeout(() => {
    killProcessGroup(child);
    failAll(new Error(`Antigravity CLI timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  child.stdin?.on("error", () => undefined);

  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < STDERR_LIMIT) {
      stderr = (stderr + chunk.toString("utf8")).slice(0, STDERR_LIMIT);
    }
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString("utf8");
    let newlineIndex = stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = stdoutBuffer.slice(0, newlineIndex).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      if (line.startsWith("{")) {
        handleRpcLine(line, pending);
      }
      newlineIndex = stdoutBuffer.indexOf("\n");
    }
  });

  child.on("error", (err) => {
    failAll(new Error(`Failed to start Antigravity CLI: ${err.message}`));
  });

  child.on("close", (code, signal) => {
    const detail = stderr.trim().slice(0, 300);
    const reason =
      detail ||
      (signal
        ? `terminated by signal ${signal}`
        : `exited with code ${code ?? "unknown"}`);
    failAll(new Error(`Antigravity CLI closed unexpectedly: ${reason}`));
  });

  const client: AcpClient = {
    request: (method, params, stepTimeoutMs) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        if (closedError !== null) {
          reject(closedError);
          return;
        }
        const stdin = child.stdin;
        if (!stdin || stdin.destroyed) {
          reject(new Error("Antigravity CLI stdin is closed"));
          return;
        }
        const id = nextId++;
        let stepTimer: ReturnType<typeof setTimeout> | undefined;
        const finishResolve = (result: Record<string, unknown>): void => {
          if (stepTimer !== undefined) clearTimeout(stepTimer);
          resolve(result);
        };
        const finishReject = (error: Error): void => {
          if (stepTimer !== undefined) clearTimeout(stepTimer);
          reject(error);
        };
        if (stepTimeoutMs !== undefined) {
          stepTimer = setTimeout(() => {
            pending.delete(id);
            finishReject(
              new Error(`ACP ${method} timed out after ${stepTimeoutMs}ms`),
            );
          }, stepTimeoutMs);
        }
        pending.set(id, { resolve: finishResolve, reject: finishReject });
        const frame = `${JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params,
        })}\n`;
        stdin.write(frame, (err) => {
          if (err) {
            pending.delete(id);
            finishReject(
              new Error(`Failed writing ACP ${method}: ${err.message}`),
            );
          }
        });
      }),
  };

  try {
    return await body(client);
  } finally {
    clearTimeout(deadlineTimer);
    failAll(new Error("Antigravity ACP session finished"));
    try {
      child.stdin?.end();
    } catch {
      // Best-effort pipe close.
    }
    killProcessGroup(child);
  }
}

function handleRpcLine(
  line: string,
  pending: Map<number, PendingRequest>,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  if (!isRecord(parsed) || typeof parsed.id !== "number") return;
  const entry = pending.get(parsed.id);
  if (!entry) return;
  pending.delete(parsed.id);

  if (isRecord(parsed.error)) {
    const code =
      typeof parsed.error.code === "number" ? parsed.error.code : undefined;
    const message =
      typeof parsed.error.message === "string" && parsed.error.message.trim()
        ? parsed.error.message.trim()
        : "ACP RPC error";
    entry.reject(new AcpRpcError(message, code));
    return;
  }

  entry.resolve(isRecord(parsed.result) ? parsed.result : {});
}

async function closeSessionBestEffort(
  client: AcpClient,
  sessionId: string,
): Promise<void> {
  try {
    await client.request("session/close", { sessionId }, CLOSE_TIMEOUT_MS);
  } catch {
    // Best-effort close; process group is terminated in `finally`.
  }
}

function killProcessGroup(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Fall through to direct child kill if group already exited or differs.
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited.
  }
}

function isAuthError(error: unknown): boolean {
  if (error instanceof AcpRpcError) {
    if (error.code === AUTH_ERROR_CODE) return true;
    return AUTH_ERROR_RE.test(error.message);
  }
  if (error instanceof Error) {
    return AUTH_ERROR_RE.test(error.message);
  }
  return false;
}

function extractVersion(initResult: Record<string, unknown>): string {
  const agentInfo = isRecord(initResult.agentInfo)
    ? initResult.agentInfo
    : null;
  return typeof agentInfo?.version === "string" ? agentInfo.version.trim() : "";
}

function extractTier(sessionResult: Record<string, unknown>): string {
  const meta = isRecord(sessionResult._meta) ? sessionResult._meta : null;
  const ag = isRecord(meta?.antigravity) ? meta.antigravity : null;
  const tier = ag?.tier;
  if (typeof tier === "string") return tier.trim();
  if (isRecord(tier)) {
    if (typeof tier.name === "string" && tier.name.trim()) {
      return tier.name.trim();
    }
    if (typeof tier.id === "string" && tier.id.trim()) {
      return tier.id.trim();
    }
  }
  return "";
}

function extractGeminiModels(
  sessionResult: Record<string, unknown>,
): AntigravityModelOption[] {
  const fromConfig = extractModelsFromConfigOptions(sessionResult);
  const rawEntries =
    fromConfig.length > 0
      ? fromConfig
      : extractModelsFromAvailableModels(sessionResult);

  const seen = new Set<string>();
  const models: AntigravityModelOption[] = [];
  for (const entry of rawEntries) {
    const id = entry.id.trim();
    if (!id || seen.has(id) || !isGeminiModelId(id)) continue;
    seen.add(id);
    const label = entry.label?.trim() || antigravityModelLabel(id);
    models.push({
      id,
      label,
      reasoningLevels: antigravityReasoningLevels(id),
    });
  }
  return models;
}

function extractModelsFromConfigOptions(
  sessionResult: Record<string, unknown>,
): Array<{ id: string; label?: string }> {
  if (!Array.isArray(sessionResult.configOptions)) return [];
  const modelConfig = sessionResult.configOptions.find(
    (item): item is Record<string, unknown> =>
      isRecord(item) && (item.id === "model" || item.category === "model"),
  );
  if (!modelConfig || !Array.isArray(modelConfig.options)) return [];
  return modelConfig.options.flatMap((option) => {
    if (!isRecord(option)) return [];
    const id = firstString(option.value, option.id, option.modelId);
    if (!id) return [];
    const label = firstString(option.name, option.label);
    return [{ id, ...(label ? { label } : {}) }];
  });
}

function extractModelsFromAvailableModels(
  sessionResult: Record<string, unknown>,
): Array<{ id: string; label?: string }> {
  const modelsObj = isRecord(sessionResult.models)
    ? sessionResult.models
    : null;
  const list = Array.isArray(modelsObj?.availableModels)
    ? modelsObj.availableModels
    : [];
  return list.flatMap((item) => {
    if (!isRecord(item)) return [];
    const id = firstString(item.modelId, item.id, item.value);
    if (!id) return [];
    const label = firstString(item.name, item.label);
    return [{ id, ...(label ? { label } : {}) }];
  });
}

export interface AntigravityAuthHandle {
  readonly url: string;
  submit(
    code: string,
  ): Promise<{ readonly ok: boolean; readonly output: string }>;
  cancel(): void;
}

const LOGIN_URL_WAIT_MS = 15_000;
const LOGIN_TOTAL_TIMEOUT_MS = 180_000;
const LOGIN_SUBMIT_TIMEOUT_MS = 30_000;
const LOGIN_URL_RE = /https:\/\/[^\s"'<>)\]]+/u;

/**
 * Starts interactive `agy acp --login` and waits for the Google OAuth URL so Telegram
 * `/model → Antigravity` can complete sign-in without SSH. Always cleans up the detached
 * process group on cancel, error, or timeout.
 */
export function startAntigravityLogin(
  env: AntigravityEnv = process.env,
  options: {
    readonly urlTimeoutMs?: number;
    readonly totalTimeoutMs?: number;
    readonly submitTimeoutMs?: number;
  } = {},
): Promise<AntigravityAuthHandle | { readonly error: string }> {
  const binary = resolveAntigravity(env);
  if (!binary) {
    return Promise.resolve({ error: antigravityNotFound(env) });
  }
  const childEnv = buildAntigravityChildEnv(env);
  const urlTimeoutMs = options.urlTimeoutMs ?? LOGIN_URL_WAIT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? LOGIN_TOTAL_TIMEOUT_MS;
  const submitTimeoutMs = options.submitTimeoutMs ?? LOGIN_SUBMIT_TIMEOUT_MS;

  return new Promise((resolveStart) => {
    const child = spawn(binary, ["acp", "--login"], {
      cwd: tmpdir(),
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    let combined = "";
    let afterSubmit = "";
    let submitted = false;
    let urlFound = false;
    let exited = false;
    let exitCode: number | null = null;
    let finishSubmit:
      | ((res: { readonly ok: boolean; readonly output: string }) => void)
      | null = null;

    const killGroup = (signal: NodeJS.Signals) => {
      if (process.platform !== "win32" && typeof child.pid === "number") {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          /* fall back to direct child kill */
        }
      }
      try {
        child.kill(signal);
      } catch {
        /* already exited */
      }
    };

    const cleanup = () => {
      clearTimeout(urlTimer);
      clearTimeout(totalTimer);
      if (!exited) {
        killGroup("SIGTERM");
        setTimeout(() => {
          if (!exited) killGroup("SIGKILL");
        }, CLOSE_TIMEOUT_MS).unref();
      }
    };

    const totalTimer = setTimeout(() => {
      cleanup();
      if (!urlFound) {
        urlFound = true;
        resolveStart({ error: "Antigravity sign-in timed out." });
      } else if (finishSubmit) {
        const done = finishSubmit;
        finishSubmit = null;
        done({
          ok: false,
          output: "Sign-in timed out waiting for confirmation.",
        });
      }
    }, totalTimeoutMs);

    const urlTimer = setTimeout(() => {
      if (urlFound) return;
      urlFound = true;
      cleanup();
      const snippet = combined.trim().slice(-300);
      resolveStart({
        error: snippet
          ? `No sign-in URL printed within ${Math.round(urlTimeoutMs / 1000)}s: ${snippet}`
          : `No sign-in URL printed within ${Math.round(urlTimeoutMs / 1000)}s.`,
      });
    }, urlTimeoutMs);

    const onChunk = (chunk: string) => {
      if (submitted) {
        if (afterSubmit.length < STDERR_LIMIT)
          afterSubmit = (afterSubmit + chunk).slice(0, STDERR_LIMIT);
        return;
      }
      if (combined.length < STDERR_LIMIT)
        combined = (combined + chunk).slice(0, STDERR_LIMIT);
      if (!urlFound) {
        const match = LOGIN_URL_RE.exec(combined);
        if (match) {
          urlFound = true;
          clearTimeout(urlTimer);
          const url = match[0].replace(/[.,;:!?]+$/u, "");
          resolveStart({
            url,
            submit: (code: string) =>
              new Promise((resolveSubmit) => {
                if (exited) {
                  resolveSubmit({
                    ok: exitCode === 0,
                    output: (afterSubmit || combined).trim().slice(-500),
                  });
                  return;
                }
                submitted = true;
                const submitTimer = setTimeout(() => {
                  if (!finishSubmit) return;
                  const done = finishSubmit;
                  finishSubmit = null;
                  cleanup();
                  done({
                    ok: false,
                    output: "Timed out waiting for sign-in confirmation.",
                  });
                }, submitTimeoutMs);
                finishSubmit = (res) => {
                  clearTimeout(submitTimer);
                  resolveSubmit(res);
                };
                try {
                  child.stdin.write(`${code.trim()}\n`);
                  child.stdin.end();
                } catch (error) {
                  const done = finishSubmit;
                  finishSubmit = null;
                  cleanup();
                  done?.({
                    ok: false,
                    output:
                      error instanceof Error ? error.message : String(error),
                  });
                }
              }),
            cancel: cleanup,
          });
        }
      }
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", onChunk);
    child.stderr.on("data", onChunk);

    child.on("error", (error: Error) => {
      exited = true;
      clearTimeout(urlTimer);
      clearTimeout(totalTimer);
      if (!urlFound) {
        urlFound = true;
        resolveStart({ error: error.message });
      } else if (finishSubmit) {
        const done = finishSubmit;
        finishSubmit = null;
        done({ ok: false, output: error.message });
      }
    });

    child.on("close", (code) => {
      exited = true;
      exitCode = code;
      clearTimeout(urlTimer);
      clearTimeout(totalTimer);
      if (!urlFound) {
        urlFound = true;
        resolveStart({
          error:
            combined.trim().slice(-400) ||
            `agy acp --login exited with code ${code ?? "?"} before printing a sign-in URL.`,
        });
      } else if (finishSubmit) {
        const done = finishSubmit;
        finishSubmit = null;
        done({
          ok: code === 0,
          output: (afterSubmit || combined).trim().slice(-500),
        });
      }
    });
  });
}

function extractThoughtLevelsFromConfigOptions(
  result: Record<string, unknown>,
): string[] | undefined {
  if (!Array.isArray(result.configOptions)) return undefined;
  const thoughtConfig = result.configOptions.find(
    (item): item is Record<string, unknown> =>
      isRecord(item) &&
      (item.id === "thought_level" || item.category === "thought_level"),
  );
  if (thoughtConfig) {
    if (!Array.isArray(thoughtConfig.options)) return undefined;
    const levels: string[] = [];
    for (const option of thoughtConfig.options) {
      if (!isRecord(option)) continue;
      const id = firstString(option.value, option.id);
      if (id && !levels.includes(id)) levels.push(id);
    }
    return levels;
  }
  const hasFullSchemas = result.configOptions.some(
    (item) => isRecord(item) && Array.isArray(item.options),
  );
  return hasFullSchemas ? [] : undefined;
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}
