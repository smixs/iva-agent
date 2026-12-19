import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import {
  ABANDONED_RETRY_LIMIT,
  claimAbandonedRetry,
  clearAbandonedRetry,
  commandFile,
  commandLog,
  list,
  needsAbandonedRetry,
  recordDelivery,
  ReminderNotFoundError,
  shouldSkipAbandonedRetry,
  COMMAND_TIMEOUT_MS,
  commandTimeoutMs,
  clearCommandAlert,
} from "#lib/reminder-store.ts";
import { dataDir } from "#lib/data-dir.ts";
import { alertOnce, alertResolved } from "../lib/notice-policy.ts";
import { wakeAgent, type AgentWakeInput } from "#lib/agent-wake.ts";
import { isEntrypoint } from "../lib/version-layout.ts";

const MAX_LOG = 32_000;
export async function runCommand(
  command: string,
  root: string,
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<{ ok: boolean; error: string | null; output: string }> {
  if (timeoutMs <= 0) return { ok: false, error: "timeout", output: "" };
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(command, {
      cwd: root,
      shell:
        ["/bin/bash", "/usr/bin/bash"].find((path) => existsSync(path)) ?? true,
      env: { ...process.env, IVA_AGENT_TURN: "1" },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      if (child.pid)
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          output = `${output}\nprocess group: ${String(error)}`.slice(-MAX_LOG);
        }
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ ok: false, error: "timeout", output });
    }, timeoutMs);
    for (const stream of [child.stdout, child.stderr])
      stream?.on("data", (chunk: Buffer) => {
        output = (output + chunk.toString()).slice(-MAX_LOG);
      });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, error: error.message, output });
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      const error = code === 0 ? null : `exit ${code ?? signal}`;
      resolve({ ok: error === null, error, output });
    });
  });
}

function appendCommandLog(
  log: string,
  id: string,
  error: string | null,
  output: string,
): void {
  let previous = "";
  try {
    previous = readFileSync(log, "utf8");
  } catch (readError) {
    if ((readError as NodeJS.ErrnoException).code !== "ENOENT") throw readError;
  }
  writeFileSync(
    log,
    (
      previous +
      `\n${new Date().toISOString()} ${id} ${error ?? "ok"}\n${output}`
    ).slice(-MAX_LOG),
    { mode: 0o600 },
  );
}

export async function runCommandFire(
  id: string,
  options: {
    root?: string;
    timeoutMs?: number;
    firedAt?: number;
    /** Сбой команды будит агента (ADR-0040); владельцу система не пишет. */
    wake?: (input: AgentWakeInput) => unknown;
    now?: () => number;
    log?: (...args: unknown[]) => void;
    /** Тик закрыл запуск без исхода: команда молча повторяется без системного Alert. */
    abandoned?: boolean;
  } = {},
): Promise<number> {
  const file = commandFile();
  const row = (await list(file)).find((candidate) => candidate.id === id);
  if (
    !row ||
    row.firedAt === null ||
    (options.firedAt !== undefined && row.firedAt !== options.firedAt)
  )
    return 2;
  const key = `schedule-${id}`;
  const log = commandLog(id);
  const logLine = options.log ?? ((...args: unknown[]) => console.log(...args));
  // Сбой регулярной команды получает агент (ADR-0040): он читает журнал, разбирается и
  // пишет владельцу сам. Недельный дроссель по существу сбоя прежний (ADR-0007).
  const alert = (essence: string, what: string) =>
    alertOnce(
      dataDir(),
      key,
      essence,
      async () =>
        (await (options.wake ?? wakeAgent)({
          key,
          source: "schedule",
          where: `Scheduled command ${id}: ${row.text.replace(/\s+/gu, " ").slice(0, 200)}`,
          reason: what,
          done: `log: ${log}`,
        })) !== null,
    );
  if (options.abandoned) {
    // Брошенный запуск не шлёт владельцу системного Alert и текста команды никогда:
    // близкий cron пропускается, иначе команда молча повторяется (до 3 попыток).
    if (!needsAbandonedRetry(row)) {
      await clearAbandonedRetry(id, file);
      return 0;
    }
    const nowMs = (options.now ?? Date.now)();
    if (shouldSkipAbandonedRetry(row, nowMs)) {
      logLine(
        `reminders: ${id} abandoned command retry skipped: next scheduled run is closer than half its interval`,
      );
      try {
        await recordDelivery(
          id,
          {
            firedAt: row.firedAt,
            delivered: false,
            error: null,
            quietNote: "abandoned firing skipped: next scheduled run is soon",
          },
          { file },
        );
      } catch (error) {
        if (error instanceof ReminderNotFoundError) {
          await clearAbandonedRetry(id, file);
          return 0;
        }
        throw error;
      }
      await clearAbandonedRetry(id, file);
      return 0;
    }
    const claim = await claimAbandonedRetry(id, row.firedAt, file);
    if (claim.exhausted) {
      const reasonText = `abandoned: failed after ${ABANDONED_RETRY_LIMIT} retries`;
      logLine(`reminders: ${id} ${reasonText}`);
      try {
        await recordDelivery(
          id,
          { firedAt: row.firedAt, delivered: false, error: reasonText },
          { file },
        );
      } catch (error) {
        if (!(error instanceof ReminderNotFoundError)) throw error;
      }
      await clearAbandonedRetry(id, file);
      return 1;
    }
    const result = await runCommand(
      row.text,
      options.root ?? process.cwd(),
      options.timeoutMs ?? commandTimeoutMs(row),
    );
    if (result.ok) {
      try {
        const fact = await recordDelivery(
          id,
          { firedAt: row.firedAt, delivered: true, error: null },
          {
            file,
            onRecord: () => appendCommandLog(log, id, null, result.output),
          },
        );
        if (fact.firedAt !== row.firedAt) {
          await clearAbandonedRetry(id, file);
          return 0;
        }
      } catch (error) {
        if (error instanceof ReminderNotFoundError) {
          await clearAbandonedRetry(id, file);
          return 0;
        }
        throw error;
      }
      alertResolved(dataDir(), key);
      await clearAbandonedRetry(id, file);
      if (!(await list(file)).some((candidate) => candidate.id === id))
        clearCommandAlert(id);
      return 0;
    }
    const failure = result.error ?? "error";
    logLine(
      `reminders: ${id} abandoned command retry ${claim.attempt}/${ABANDONED_RETRY_LIMIT} failed: ${failure}`,
    );
    if (claim.attempt < ABANDONED_RETRY_LIMIT) {
      appendCommandLog(log, id, failure, result.output);
      return 1;
    }
    const reasonText = `abandoned: failed after ${ABANDONED_RETRY_LIMIT} retries (${failure})`;
    try {
      await recordDelivery(
        id,
        { firedAt: row.firedAt, delivered: false, error: reasonText },
        {
          file,
          onRecord: () => appendCommandLog(log, id, reasonText, result.output),
        },
      );
    } catch (error) {
      if (!(error instanceof ReminderNotFoundError)) throw error;
    }
    await clearAbandonedRetry(id, file);
    return 1;
  }
  const result = await runCommand(
    row.text,
    options.root ?? process.cwd(),
    options.timeoutMs ??
      (options.firedAt === undefined
        ? commandTimeoutMs(row)
        : row.firedAt + commandTimeoutMs(row) - Date.now()),
  );
  try {
    const fact = await recordDelivery(
      id,
      { firedAt: row.firedAt, delivered: result.ok, error: result.error },
      {
        file,
        onRecord: () => appendCommandLog(log, id, result.error, result.output),
      },
    );
    if (fact.firedAt !== row.firedAt) return 0;
  } catch (error) {
    if (error instanceof ReminderNotFoundError) return 0;
    throw error;
  }
  if (result.ok) alertResolved(dataDir(), key);
  else
    await alert(
      result.error ?? "error",
      result.error?.startsWith("timeout")
        ? `the command did not finish within ${commandTimeoutMs(row) / 60_000} min`
        : `the command failed: ${result.error ?? "error"}`,
    );
  if (!(await list(file)).some((candidate) => candidate.id === id))
    clearCommandAlert(id);
  return 0;
}
if (isEntrypoint(import.meta.url))
  process.exit(
    await runCommandFire(process.argv[2] ?? "", {
      firedAt: Number(process.argv[3]),
      abandoned: process.argv[4] === "abandoned",
    }),
  );
