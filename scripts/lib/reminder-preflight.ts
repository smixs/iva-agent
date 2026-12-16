import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Reminder, ReminderPreflightSpec } from "#lib/reminder-store.ts";
import { appendTrace } from "#lib/trace.ts";
import { dataDir } from "#lib/data-dir.ts";
import { resolveVaultDir } from "@iva/vault-dir";

const execFileAsync = promisify(execFile);

const DEFAULT_PREFLIGHT_TIMEOUT_MS = 60_000;
const MIN_PREFLIGHT_TIMEOUT_MS = 1_000;
const MAX_PREFLIGHT_TIMEOUT_MS = 180_000;
const MAX_PREFLIGHT_BUFFER_BYTES = 1024 * 1024;
const MAX_CONTEXT_CHARS = 20_000;
const MAX_ERROR_SNIPPET_CHARS = 2_000;

export type PreflightResult =
  | {
      readonly kind: "skip";
      readonly note: string;
      readonly elapsedMs: number;
    }
  | {
      readonly kind: "context";
      readonly context: string;
      readonly note?: string;
      readonly elapsedMs: number;
    }
  | {
      readonly kind: "failed";
      readonly reason: string;
      readonly command: string;
      readonly exitCode: number | null;
      readonly stderr: string;
      readonly stdout: string;
      readonly elapsedMs: number;
    };

function clampTimeout(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_PREFLIGHT_TIMEOUT_MS;
  }
  return Math.max(
    MIN_PREFLIGHT_TIMEOUT_MS,
    Math.min(MAX_PREFLIGHT_TIMEOUT_MS, Math.floor(raw)),
  );
}

function capSnippet(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n…[truncated ${trimmed.length - maxChars} chars]`;
}

function capPreflightContext(
  text: string,
  maxChars: number,
  spill?: { readonly spillDir: string; readonly reminderId: string },
): { readonly context: string; readonly fullContextFile?: string } {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return { context: trimmed };
  let fullContextFile: string | undefined;
  if (spill) {
    try {
      mkdirSync(spill.spillDir, { recursive: true });
      const safeId = spill.reminderId.replace(/[^a-zA-Z0-9_-]/gu, "_");
      const target = join(
        spill.spillDir,
        `preflight-${safeId}-${Date.now()}-${randomBytes(4).toString("hex")}.txt`,
      );
      writeFileSync(target, trimmed, "utf8");
      fullContextFile = target;
    } catch {
      fullContextFile = undefined;
    }
  }
  const omitted = trimmed.length - maxChars;
  const notice = fullContextFile
    ? `\n…[truncated ${omitted} chars — WARNING: full preflight bundle saved to ${fullContextFile}; read_file/grep it so no trailing items are missed]`
    : `\n…[truncated ${omitted} chars — WARNING: preflight output was incomplete; verify remaining items directly]`;
  return {
    context: `${trimmed.slice(0, maxChars)}${notice}`,
    ...(fullContextFile ? { fullContextFile } : {}),
  };
}

/**
 * Parse the last JSON object emitted on stdout (tolerates diagnostic log lines before the
 * final JSON line, while rejecting non-JSON or missing boolean `skip`).
 */
export function parsePreflightStdout(
  stdout: string,
  options: { readonly spillDir?: string; readonly reminderId?: string } = {},
):
  | { readonly ok: true; readonly skip: true; readonly note: string }
  | {
      readonly ok: true;
      readonly skip: false;
      readonly context: string;
      readonly note?: string;
      readonly fullContextFile?: string;
    }
  | { readonly ok: false; readonly reason: string } {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { ok: false, reason: "preflight returned empty stdout (expected JSON with boolean skip)" };
  }
  const candidates: string[] = [trimmed];
  const lines = trimmed.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 1) {
    candidates.push(lines[lines.length - 1]);
  }
  let parsed: unknown = null;
  let parseErr = "";
  for (const candidate of candidates) {
    try {
      parsed = JSON.parse(candidate);
      parseErr = "";
      break;
    } catch (err) {
      parseErr = err instanceof Error ? err.message : String(err);
    }
  }
  if (parseErr || typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: `preflight stdout is not a JSON object${parseErr ? `: ${parseErr}` : ""}`,
    };
  }
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.skip !== "boolean") {
    return {
      ok: false,
      reason: 'preflight JSON must include boolean "skip" (true or false)',
    };
  }
  const note = typeof rec.note === "string" ? rec.note.trim() : "";
  if (rec.skip === true) {
    return { ok: true, skip: true, note: note || "preflight: nothing new" };
  }
  const rawContext =
    typeof rec.context === "string"
      ? rec.context
      : rec.context !== undefined
        ? JSON.stringify(rec.context, null, 2)
        : "";
  const capped = capPreflightContext(
    rawContext,
    MAX_CONTEXT_CHARS,
    options.spillDir && options.reminderId
      ? { spillDir: options.spillDir, reminderId: options.reminderId }
      : undefined,
  );
  return {
    ok: true,
    skip: false,
    context: capped.context,
    ...(capped.fullContextFile ? { fullContextFile: capped.fullContextFile } : {}),
    ...(note ? { note } : {}),
  };
}

export function formatPreflightFailureForPrompt(
  failure: Extract<PreflightResult, { readonly kind: "failed" }>,
): string {
  const parts = [
    `Deterministic preflight script failed before this turn (command: ${failure.command}, exit: ${String(failure.exitCode ?? "error")}, reason: ${failure.reason}).`,
  ];
  if (failure.stderr) parts.push(`stderr:\n${failure.stderr}`);
  if (failure.stdout) parts.push(`stdout:\n${failure.stdout}`);
  parts.push(
    "Recovery protocol (ADR-0035): 1) Complete the reminder goal via your normal fallback tools so nothing is missed; 2) If this preflight script lives in data/custom/, inspect and repair it so the next tick succeeds cleanly (otherwise mention the failure once in your summary).",
  );
  return parts.join("\n");
}

export interface RunPreflightOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly trace?: typeof appendTrace;
}

/**
 * Run a deterministic preflight script before waking the LLM for a Reminder/Routine (ADR-0035).
 * Never throws: any spawn/timeout/exit/JSON error becomes `{ kind: "failed" }` and is
 * recorded to Trace so both the woken LLM (immediate recovery) and Insight (repeated failures)
 * observe it cleanly.
 */
export async function runReminderPreflight(
  row: Pick<Reminder, "id" | "firedAt" | "nextRunAtMs">,
  spec: ReminderPreflightSpec,
  options: RunPreflightOptions = {},
): Promise<PreflightResult> {
  const startedAt = Date.now();
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const writeTrace = options.trace ?? appendTrace;
  const timeoutMs = clampTimeout(spec.timeoutMs);
  const args = spec.args ? [...spec.args] : [];
  const commandLabel = [spec.command, ...args].join(" ");
  const resolvedData = dataDir();
  const resolvedVault = resolveVaultDir(cwd);

  try {
    const { stdout, stderr } = await execFileAsync(spec.command, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: MAX_PREFLIGHT_BUFFER_BYTES,
      encoding: "utf8",
      env: {
        ...env,
        IVA_REMINDER_ID: row.id,
        IVA_REMINDER_FIRED_AT: String(row.firedAt ?? row.nextRunAtMs),
        IVA_DATA_DIR: resolvedData,
        IVA_VAULT_DIR: resolvedVault,
      },
    });
    const elapsedMs = Date.now() - startedAt;
    const parsed = parsePreflightStdout(stdout, {
      spillDir: join(resolvedData, "tool-spills"),
      reminderId: row.id,
    });
    if (!parsed.ok) {
      const failed: Extract<PreflightResult, { readonly kind: "failed" }> = {
        kind: "failed",
        reason: parsed.reason,
        command: commandLabel,
        exitCode: 0,
        stderr: capSnippet(stderr, MAX_ERROR_SNIPPET_CHARS),
        stdout: capSnippet(stdout, MAX_ERROR_SNIPPET_CHARS),
        elapsedMs,
      };
      writeTrace({
        kind: "reminder",
        name: "preflight_failed",
        source: "reminder",
        data: {
          reminderId: row.id,
          command: commandLabel,
          exitCode: 0,
          reason: failed.reason,
          elapsedMs,
        },
      });
      return failed;
    }
    if (parsed.skip) {
      writeTrace({
        kind: "reminder",
        name: "preflight_skipped",
        source: "reminder",
        data: {
          reminderId: row.id,
          command: commandLabel,
          note: parsed.note.slice(0, 300),
          elapsedMs,
        },
      });
      return { kind: "skip", note: parsed.note, elapsedMs };
    }
    writeTrace({
      kind: "reminder",
      name: "preflight_delta",
      source: "reminder",
      data: {
        reminderId: row.id,
        command: commandLabel,
        contextChars: parsed.context.length,
        elapsedMs,
      },
    });
    return {
      kind: "context",
      context: parsed.context,
      ...(parsed.note ? { note: parsed.note } : {}),
      elapsedMs,
    };
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    const e = err as {
      code?: unknown;
      killed?: unknown;
      signal?: unknown;
      stderr?: unknown;
      stdout?: unknown;
      message?: unknown;
    };
    const exitCode = typeof e.code === "number" ? e.code : null;
    const reason =
      e.killed === true || e.signal === "SIGTERM"
        ? `preflight timed out after ${timeoutMs}ms`
        : typeof e.message === "string" && e.message.trim()
          ? e.message.trim().split("\n")[0]
          : String(err);
    const failed: Extract<PreflightResult, { readonly kind: "failed" }> = {
      kind: "failed",
      reason,
      command: commandLabel,
      exitCode,
      stderr: capSnippet(typeof e.stderr === "string" ? e.stderr : "", MAX_ERROR_SNIPPET_CHARS),
      stdout: capSnippet(typeof e.stdout === "string" ? e.stdout : "", MAX_ERROR_SNIPPET_CHARS),
      elapsedMs,
    };
    writeTrace({
      kind: "reminder",
      name: "preflight_failed",
      source: "reminder",
      data: {
        reminderId: row.id,
        command: commandLabel,
        exitCode,
        reason: failed.reason,
        elapsedMs,
      },
    });
    return failed;
  }
}
