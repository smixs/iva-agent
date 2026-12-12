// Live end-to-end verification of iva-core + official `agy acp` (Gemini subscription)
// over the local HTTP Client API — no Telegram bot, no Bot token, no Gemini API key.
//
// Usage (single repeatable command):
//   node scripts/smoke/iva-core-agy-live.ts
//
// Optional overrides:
//   ANTIGRAVITY_MODEL=gemini-4-neon THINKING_EFFORT=low node scripts/smoke/iva-core-agy-live.ts
import "../lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client, type MessageStreamEvent } from "eve/client";
import {
  checkPinnedCliVersion,
  PINNED_CLI_VERSIONS,
} from "../../agent/lib/cli-versions.ts";
import { formatCompactReply } from "../../agent/lib/telegram-compact-route.ts";
import {
  freePort,
  runNode,
  stopEve,
  waitForHealth,
  type EveProcess,
} from "../lib/eve-app.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const TURN_TIMEOUT_MS = 180_000;
const COMPACT_TIMEOUT_MS = 120_000;

interface AcpSessionEntry {
  readonly acpSessionId: string;
  readonly model: string;
  readonly compactionEpoch?: number;
  readonly pendingCheckpointSummary?: string;
  readonly updatedAt: string;
}

interface AcpSessionsFile {
  readonly version: number;
  readonly sessions: Record<string, AcpSessionEntry>;
}

interface TraceRow {
  readonly ts: string;
  readonly turn: string;
  readonly session: string;
  readonly source: string;
  readonly kind: string;
  readonly name: string;
  readonly data: Record<string, unknown>;
}

interface ServerHandle {
  readonly proc: EveProcess;
  readonly port: number;
  readonly baseUrl: string;
  readonly logs: string[];
}

function resolveAgyVersion(): {
  readonly binary: string;
  readonly version: string;
} {
  const candidates = [
    process.env.ANTIGRAVITY_COMMAND,
    process.env.AGY_COMMAND,
    join(process.env.HOME ?? "", ".local", "bin", "agy"),
    "agy",
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  for (const bin of candidates) {
    try {
      const out = execFileSync(bin, ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      }).trim();
      if (out) return { binary: bin, version: out };
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    "Official `agy` binary not found in PATH or ~/.local/bin/agy",
  );
}

function currentGitSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return "unknown";
  }
}

function buildIsolatedServerEnv(opts: {
  readonly port: number;
  readonly bearer: string;
  readonly dataDir: string;
  readonly vaultDir: string;
  readonly agyBinary: string;
}): NodeJS.ProcessEnv {
  const home = process.env.HOME ?? "";
  const extraBin = home ? join(home, ".local", "bin") : "";
  const basePath = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const pathVal =
    extraBin && !basePath.split(":").includes(extraBin)
      ? `${extraBin}:${basePath}`
      : basePath;

  // Strict isolated env: NO Telegram tokens, NO Gemini/OpenAI/Anthropic API keys.
  // Authentication comes solely from the local `agy` subscription login under HOME.
  return {
    PATH: pathVal,
    HOME: home,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    TMPDIR: process.env.TMPDIR,
    LANG: "en_US.UTF-8",
    NODE_ENV: "production",
    HOST: "127.0.0.1",
    PORT: String(opts.port),
    IVA_PORT: String(opts.port),
    ASSISTANT_BEARER: opts.bearer,
    ASSISTANT_DATA_DIR: opts.dataDir,
    ASSISTANT_VAULT_DIR: opts.vaultDir,
    ASSISTANT_TIMEZONE: "UTC",
    AGENT_LANGUAGE: "ru",
    MEMORY_SEARCH_MODE: "bm25",
    IVA_HEALTH_PROBE: "1",
    MODEL_PROVIDER: "antigravity",
    ANTIGRAVITY_COMMAND: opts.agyBinary,
    ANTIGRAVITY_MODEL: process.env.ANTIGRAVITY_MODEL?.trim() || "gemini-4-neon",
    ANTIGRAVITY_PERMISSIONS: "autonomous",
    THINKING_EFFORT: process.env.THINKING_EFFORT?.trim() || "low",
  };
}

async function startIvaCoreProcess(
  env: NodeJS.ProcessEnv,
  port: number,
): Promise<ServerHandle> {
  const logs: string[] = [];
  const child = spawn(
    process.execPath,
    [
      join(ROOT, "packages/iva-core/bin/eve.js"),
      "start",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
    ],
    {
      cwd: ROOT,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const attachCapture = (stream: NodeJS.ReadableStream | null) => {
    if (!stream) return;
    let pending = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line) logs.push(line);
      }
    });
    stream.on("end", () => {
      if (pending) logs.push(pending);
    });
  };
  attachCapture(child.stdout);
  attachCapture(child.stderr);
  await waitForHealth(port, child);
  return {
    proc: child,
    port,
    baseUrl: `http://127.0.0.1:${String(port)}`,
    logs,
  };
}

function listDescendantPids(rootPid: number): number[] {
  try {
    const out = execFileSync("ps", ["-eo", "pid=,ppid="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const childrenByParent = new Map<number, number[]>();
    for (const line of out.split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/u.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const list = childrenByParent.get(ppid) ?? [];
      list.push(pid);
      childrenByParent.set(ppid, list);
    }
    const result: number[] = [];
    const queue = [rootPid];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const child of childrenByParent.get(cur) ?? []) {
        result.push(child);
        queue.push(child);
      }
    }
    return result;
  } catch {
    return [];
  }
}

async function hardKillServer(handle: ServerHandle | null): Promise<number[]> {
  if (!handle) return [];
  const child = handle.proc as ChildProcess;
  const rootPid = child.pid;
  const descendants = rootPid !== undefined ? listDescendantPids(rootPid) : [];
  const killedPids: number[] = [];
  if (child.exitCode === null && rootPid !== undefined) {
    const exited = new Promise<void>((res) => child.once("exit", () => res()));
    // Kill descendants first (agy acp spawns detached so it has its own PGID),
    // then SIGKILL the server process group — strictly by PID, never by name pattern.
    for (const pid of [...descendants].reverse()) {
      try {
        process.kill(-pid, "SIGKILL");
        killedPids.push(pid);
      } catch {
        try {
          process.kill(pid, "SIGKILL");
          killedPids.push(pid);
        } catch {
          // already exited
        }
      }
    }
    try {
      process.kill(-rootPid, "SIGKILL");
      killedPids.push(rootPid);
    } catch {
      try {
        process.kill(rootPid, "SIGKILL");
        killedPids.push(rootPid);
      } catch {
        // already exited
      }
    }
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
  }
  return killedPids;
}

async function waitTurnWithEvents(
  stream: AsyncIterable<MessageStreamEvent>,
  timeoutMs = TURN_TIMEOUT_MS,
): Promise<{
  readonly message: string;
  readonly status: string;
  readonly events: MessageStreamEvent[];
}> {
  const events: MessageStreamEvent[] = [];
  let lastMessage = "";
  let lastStatus = "unknown";
  const deadline = Date.now() + timeoutMs;

  const reader = (async () => {
    for await (const ev of stream) {
      events.push(ev);
      if (
        ev.type === "message.completed" &&
        typeof ev.data?.message === "string"
      ) {
        lastMessage = ev.data.message;
      }
      if (ev.type === "turn.completed") lastStatus = "completed";
      else if (ev.type === "turn.failed") lastStatus = "failed";
      else if (ev.type === "turn.cancelled") lastStatus = "cancelled";
      if (Date.now() > deadline) {
        throw new Error(`Turn stream exceeded ${String(timeoutMs)}ms`);
      }
    }
    return { message: lastMessage.trim(), status: lastStatus, events };
  })();

  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    reader,
    new Promise<never>((_res, rej) => {
      timer = setTimeout(
        () => rej(new Error(`Turn timed out after ${String(timeoutMs)}ms`)),
        timeoutMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function readAcpSessions(dataDir: string): Record<string, AcpSessionEntry> {
  const file = join(dataDir, "acp-sessions.json");
  if (!existsSync(file)) return {};
  const parsed = JSON.parse(
    readFileSync(file, "utf8"),
  ) as Partial<AcpSessionsFile>;
  return parsed.sessions ?? {};
}

function readTraceRows(dataDir: string, sessionId?: string): TraceRow[] {
  const dir = join(dataDir, "trace");
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort();
  const rows: TraceRow[] = [];
  for (const file of files) {
    const raw = readFileSync(join(dir, file), "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as TraceRow;
        if (!sessionId || row.session === sessionId) rows.push(row);
      } catch {
        // skip partial line
      }
    }
  }
  return rows;
}

function summarizeTrace(rows: readonly TraceRow[], limit = 14): string[] {
  return rows.slice(-limit).map((r) => {
    const extras: string[] = [];
    if (typeof r.data.toolName === "string")
      extras.push(`tool=${r.data.toolName}`);
    if (typeof r.data.status === "string")
      extras.push(`status=${r.data.status}`);
    if (typeof r.data.finishReason === "string")
      extras.push(`finish=${r.data.finishReason}`);
    if (typeof r.data.compactionEpoch === "number")
      extras.push(`epoch=${String(r.data.compactionEpoch)}`);
    if (typeof r.data.compactedMessageCount === "number")
      extras.push(`compacted=${String(r.data.compactedMessageCount)}`);
    if (Array.isArray(r.data.actions) && r.data.actions.length > 0) {
      const names = r.data.actions
        .map((a) =>
          typeof a === "object" && a !== null && "name" in a
            ? String((a as { name: unknown }).name)
            : "?",
        )
        .join(",");
      extras.push(`actions=[${names}]`);
    }
    return `${r.ts} [${r.turn}] ${r.kind}/${r.name}${extras.length ? ` (${extras.join(", ")})` : ""}`;
  });
}

function seedVaultCard(vaultDir: string): void {
  const cardsDir = join(vaultDir, "cards", "projects");
  mkdirSync(cardsDir, { recursive: true });
  writeFileSync(
    join(cardsDir, "zephyr-lighthouse.md"),
    [
      "---",
      "title: Zephyr Lighthouse",
      "type: project",
      "status: active",
      "tags: [lighthouse, zephyr, smoke]",
      "---",
      "",
      "# Zephyr Lighthouse",
      "",
      "## Compiled Truth",
      "- Project name: Zephyr Lighthouse",
      "- beacon-code: AMBER-4719-FALCON",
      "- keeper: Tarek Al-Mansoor",
      "- location: Cape Finisterre Sector 7",
      "",
    ].join("\n"),
    "utf8",
  );
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  const sha = currentGitSha();
  const agy = resolveAgyVersion();
  const pinCheck = checkPinnedCliVersion("antigravity", agy.version);

  console.log("=== iva-core + agy acp LIVE SMOKE ===");
  console.log(`startedAt: ${startedAt}`);
  console.log(`gitSha: ${sha}`);
  console.log(
    `agy: ${agy.binary} ${agy.version} (pinned=${PINNED_CLI_VERSIONS.antigravity}, status=${pinCheck.status})`,
  );
  if (pinCheck.warning) console.log(`pinWarning: ${pinCheck.warning}`);

  const sandbox = await mkdtemp(join(tmpdir(), "iva-agy-live-"));
  const dataDir = join(sandbox, "data");
  const vaultDir = join(sandbox, "vault");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(vaultDir, { recursive: true });

  const bearer = randomBytes(24).toString("hex");
  let server: ServerHandle | null = null;

  try {
    // Initialize isolated Vault + seed test card
    const initLogs: string[] = [];
    await runNode(
      [join(ROOT, "scripts/init-vault.mjs")],
      ROOT,
      {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ASSISTANT_VAULT_DIR: vaultDir,
        AGENT_LANGUAGE: "ru",
      },
      (line) => initLogs.push(line),
    );
    seedVaultCard(vaultDir);

    const startFreshServer = async (): Promise<{
      readonly handle: ServerHandle;
      readonly client: Client;
    }> => {
      const port = await freePort();
      const env = buildIsolatedServerEnv({
        port,
        bearer,
        dataDir,
        vaultDir,
        agyBinary: agy.binary,
      });
      const handle = await startIvaCoreProcess(env, port);
      const client = new Client({
        host: handle.baseUrl,
        auth: { bearer },
      });
      return { handle, client };
    };

    let ctx = await startFreshServer();
    server = ctx.handle;
    console.log(
      `server1: ${ctx.handle.baseUrl} (pid=${String(ctx.handle.proc.pid)})`,
    );

    // ──────────────────────────────────────────────────────────────────────────
    // P1.1: Ход с инструментом через ToolBroker (memory_search)
    // ──────────────────────────────────────────────────────────────────────────
    const p1ToolStart = Date.now();
    const earlyFactA = "SAPPHIRE-9042-ORBIT";
    const earlyCityA = "Самарканд";
    const p1ToolPrompt =
      `Запомни два факта на весь наш разговор: кодовое слово — ${earlyFactA}, любимый город — ${earlyCityA}. ` +
      `А теперь обязательно вызови инструмент memory_search из Vault с запросом "Zephyr Lighthouse" ` +
      `и сообщи в ответе точный beacon-code и имя хранителя (keeper).`;
    const createdA = await ctx.client.sessions.create({
      message: p1ToolPrompt,
    });
    const sessionA = createdA.session;
    const p1ToolRes = await waitTurnWithEvents(createdA.response);
    const p1ToolMs = Date.now() - p1ToolStart;

    assert.equal(
      p1ToolRes.status,
      "completed",
      `P1.1 expected completed, got ${p1ToolRes.status}`,
    );
    assert.match(
      p1ToolRes.message,
      /AMBER-4719-FALCON/u,
      `P1.1 reply missing beacon-code: ${p1ToolRes.message}`,
    );
    assert.match(
      p1ToolRes.message,
      /Tarek/iu,
      `P1.1 reply missing keeper: ${p1ToolRes.message}`,
    );

    const traceA1 = readTraceRows(dataDir, sessionA.id);
    const reqEvent = traceA1.find((r) => r.name === "actions.requested");
    const resEvent = traceA1.find((r) => r.name === "action.result");
    assert.ok(reqEvent, "P1.1 trace missing actions.requested");
    assert.ok(resEvent, "P1.1 trace missing action.result");
    assert.equal(
      resEvent.data.status,
      "completed",
      "P1.1 action.result status must be completed",
    );

    const acpAfterP1Tool = readAcpSessions(dataDir)[sessionA.id];
    assert.ok(
      acpAfterP1Tool?.acpSessionId,
      "P1.1 acp-sessions.json missing sessionA entry",
    );

    console.log(
      "\n--- [PASS] P1.1: Ход с инструментом (ToolBroker / memory_search) ---",
    );
    console.log(
      `sessionId: ${sessionA.id} | acpSessionId: ${acpAfterP1Tool.acpSessionId} | durationMs: ${String(p1ToolMs)}`,
    );
    console.log(`request: ${p1ToolPrompt}`);
    console.log(`reply: ${p1ToolRes.message}`);
    console.log("trace excerpt:");
    for (const line of summarizeTrace(traceA1)) console.log(`  ${line}`);

    // ──────────────────────────────────────────────────────────────────────────
    // P1.2: /compact — немедленное сжатие, ответ «было → стало», сохранение раннего факта
    // ──────────────────────────────────────────────────────────────────────────
    const p1CompactStart = Date.now();
    // Build enough multi-turn history so LLM checkpoint summary strictly shrinks token count.
    const filler1 = await sessionA.send(
      "Распиши подробно (10 развёрнутых пунктов по 2-3 предложения каждый) инженерный чеклист " +
        "проверки надёжности HTTP-сервиса с долгими сессиями, очередями, таймаутами, логами и откатом релизов. " +
        "Инструменты сейчас вызывать не нужно.",
    );
    const filler1Res = await waitTurnWithEvents(filler1);
    assert.equal(filler1Res.status, "completed", "P1.2 filler turn 1 failed");

    const filler2 = await sessionA.send(
      "Теперь напиши вторую часть (ещё 10 развёрнутых пунктов по 2-3 предложения) — про наблюдаемость, " +
        "метрики, алерты, проверку утечек процессов и ротацию контекстного окна. Без вызова инструментов.",
    );
    const filler2Res = await waitTurnWithEvents(filler2);
    assert.equal(filler2Res.status, "completed", "P1.2 filler turn 2 failed");

    const acpBeforeCompactA = readAcpSessions(dataDir)[sessionA.id];
    assert.ok(acpBeforeCompactA, "P1.2 missing acp session before compact");

    const compactOutcomeA = await sessionA.compact({
      signal: AbortSignal.timeout(COMPACT_TIMEOUT_MS),
    });
    assert.equal(
      compactOutcomeA.status,
      "compacted",
      `P1.2 expected compacted, got ${JSON.stringify(compactOutcomeA)}`,
    );
    assert.ok(
      typeof compactOutcomeA.beforeTokens === "number" &&
        typeof compactOutcomeA.afterTokens === "number" &&
        compactOutcomeA.afterTokens < compactOutcomeA.beforeTokens,
      `P1.2 expected afterTokens < beforeTokens: ${JSON.stringify(compactOutcomeA)}`,
    );
    const compactLineA = formatCompactReply(
      {
        status: "compacted",
        beforeTokens: compactOutcomeA.beforeTokens,
        afterTokens: compactOutcomeA.afterTokens,
      },
      "ru",
    );
    assert.ok(
      !compactLineA.includes("\n"),
      `P1.2 compact reply must be single line: ${compactLineA}`,
    );
    assert.match(compactLineA, /было .+ → стало .+ токенов контекста\./u);

    const recallPromptA =
      "Без вызова инструментов: назови точное кодовое слово и любимый город из самого первого сообщения нашего разговора.";
    const recallStreamA = await sessionA.send(recallPromptA);
    const recallResA = await waitTurnWithEvents(recallStreamA);
    const p1CompactMs = Date.now() - p1CompactStart;

    assert.equal(
      recallResA.status,
      "completed",
      `P1.2 recall failed: ${recallResA.status}`,
    );
    assert.match(
      recallResA.message,
      new RegExp(earlyFactA, "u"),
      `P1.2 forgot codeword: ${recallResA.message}`,
    );
    assert.match(
      recallResA.message,
      /Самарканд/iu,
      `P1.2 forgot city: ${recallResA.message}`,
    );

    const acpAfterCompactA = readAcpSessions(dataDir)[sessionA.id];
    assert.ok(acpAfterCompactA, "P1.2 missing acp session after compact");
    assert.notEqual(
      acpAfterCompactA.acpSessionId,
      acpBeforeCompactA.acpSessionId,
      "P1.2 expected ACP session rotation after /compact",
    );
    assert.ok(
      (acpAfterCompactA.compactionEpoch ?? 0) >
        (acpBeforeCompactA.compactionEpoch ?? 0),
      `P1.2 expected compactionEpoch growth: ${String(acpBeforeCompactA.compactionEpoch)} -> ${String(acpAfterCompactA.compactionEpoch)}`,
    );

    const traceA2 = readTraceRows(dataDir, sessionA.id);
    assert.ok(
      traceA2.some((r) => r.name === "compaction.completed"),
      "P1.2 trace missing compaction.completed",
    );

    console.log(
      "\n--- [PASS] P1.2: /compact (немедленное сжатие + «было → стало» + память) ---",
    );
    console.log(
      `sessionId: ${sessionA.id} | acpSessionId: ${acpBeforeCompactA.acpSessionId} -> ${acpAfterCompactA.acpSessionId} | epoch: ${String(acpBeforeCompactA.compactionEpoch ?? 0)} -> ${String(acpAfterCompactA.compactionEpoch)} | durationMs: ${String(p1CompactMs)}`,
    );
    console.log(`compactOutcome: ${JSON.stringify(compactOutcomeA)}`);
    console.log(`compactReply: ${compactLineA}`);
    console.log(`recallRequest: ${recallPromptA}`);
    console.log(`recallReply: ${recallResA.message}`);
    console.log("trace excerpt:");
    for (const line of summarizeTrace(traceA2, 10)) console.log(`  ${line}`);

    // ──────────────────────────────────────────────────────────────────────────
    // P1.3: Перезапуск сервера посреди активного хода (во время инструмента или ответа)
    // ──────────────────────────────────────────────────────────────────────────
    const p1RestartStart = Date.now();
    const acpBeforeMidRestart = readAcpSessions(dataDir)[sessionA.id];
    const priorTurnIds = new Set(
      readTraceRows(dataDir, sessionA.id)
        .map((r) => r.turn)
        .filter((t) => t.length > 0),
    );
    const midTurnPrompt =
      'Вызови memory_search по запросу "Zephyr Lighthouse" и затем распиши 20 подробных шагов ' +
      "плана модернизации маяка с техническими деталями.";
    const midStream = await sessionA.send(midTurnPrompt);

    // Ignore replayed events from earlier completed turns; wait specifically for
    // the NEW turn to be actively running a tool call or streaming its reply.
    let activeMidTurnId = "";
    let triggerReason = "";
    const killTrigger = (async () => {
      for await (const ev of midStream) {
        const rawTurnId =
          ev.data && "turnId" in ev.data ? ev.data.turnId : undefined;
        const evTurnId = typeof rawTurnId === "string" ? rawTurnId : "";
        if (!evTurnId || priorTurnIds.has(evTurnId)) continue;
        if (!activeMidTurnId) activeMidTurnId = evTurnId;
        if (
          ev.type === "actions.requested" ||
          ev.type === "action.result" ||
          ev.type === "message.appended"
        ) {
          triggerReason = `${ev.type}@${evTurnId}`;
          break;
        }
      }
    })();

    // Safety ceiling if model spends long thinking before tool/text emission.
    await Promise.race([
      killTrigger,
      new Promise<void>((resolveWait) => {
        setTimeout(() => {
          if (!triggerReason) {
            triggerReason = `in-flight-timer@${activeMidTurnId || "unknown"}`;
          }
          resolveWait();
        }, 30_000);
      }),
    ]);

    assert.ok(
      triggerReason.startsWith("actions.requested@") ||
        triggerReason.startsWith("action.result@") ||
        triggerReason.startsWith("message.appended@"),
      `P1.3 expected kill during active tool or reply, got trigger=${triggerReason}`,
    );

    const killedPids = await hardKillServer(server);
    server = null;
    await killTrigger.catch(() => undefined);

    // Verify session file on disk was mid-flight or persisted cleanly, then restart server.
    const sessionFileBeforeRestart = JSON.parse(
      readFileSync(join(dataDir, "sessions", `${sessionA.id}.json`), "utf8"),
    ) as { status: string; messages: unknown[] };

    ctx = await startFreshServer();
    server = ctx.handle;
    console.log(
      `\nserver2 (after mid-turn kill): ${ctx.handle.baseUrl} (pid=${String(ctx.handle.proc.pid)}, killedPids=${JSON.stringify(killedPids)}, diskStatusBeforeRestart=${sessionFileBeforeRestart.status}, trigger=${triggerReason})`,
    );

    const sessionAAfterRestart = ctx.client.sessions.attach(sessionA.id);
    const postRestartPrompt =
      "Предыдущий ход оборвался из-за перезапуска сервера. Подтверди, что чат не завис, " +
      "и снова назови наше кодовое слово и любимый город из начала разговора (без инструментов).";
    const postRestartStream =
      await sessionAAfterRestart.send(postRestartPrompt);
    const postRestartRes = await waitTurnWithEvents(postRestartStream);
    const p1RestartMs = Date.now() - p1RestartStart;

    assert.equal(
      postRestartRes.status,
      "completed",
      `P1.3 post-restart turn failed: ${postRestartRes.status}`,
    );
    assert.match(
      postRestartRes.message,
      new RegExp(earlyFactA, "u"),
      `P1.3 forgot codeword after mid-turn restart: ${postRestartRes.message}`,
    );
    assert.match(
      postRestartRes.message,
      /Самарканд/iu,
      `P1.3 forgot city after mid-turn restart: ${postRestartRes.message}`,
    );

    const acpAfterMidRestart = readAcpSessions(dataDir)[sessionA.id];
    assert.ok(
      acpAfterMidRestart?.acpSessionId,
      "P1.3 missing acp session after mid-turn restart",
    );
    const traceA3 = readTraceRows(dataDir, sessionA.id);

    console.log("--- [PASS] P1.3: Перезапуск посреди хода ---");
    console.log(
      `sessionId: ${sessionA.id} | acpSessionId: ${acpBeforeMidRestart?.acpSessionId ?? "?"} -> ${acpAfterMidRestart.acpSessionId} | durationMs: ${String(p1RestartMs)}`,
    );
    console.log(`interruptedRequest: ${midTurnPrompt}`);
    console.log(`recoveryRequest: ${postRestartPrompt}`);
    console.log(`recoveryReply: ${postRestartRes.message}`);
    console.log("trace excerpt:");
    for (const line of summarizeTrace(traceA3, 10)) console.log(`  ${line}`);

    // ──────────────────────────────────────────────────────────────────────────
    // P2: Перезапуск СРАЗУ после сжатия (до следующего хода) -> session/new + compactionEpoch вырос
    // ──────────────────────────────────────────────────────────────────────────
    const p2Start = Date.now();
    const earlyFactB = "EMERALD-3188-NOVA";
    const earlyFruitB = "гранат";
    const createdB = await ctx.client.sessions.create({
      message:
        `Запомни два факта для этой новой сессии: кодовое слово — ${earlyFactB}, любимый фрукт — ${earlyFruitB}. ` +
        `Также напиши 10 развёрнутых пунктов (по 2 предложения) о том, как устроена устойчивая ротация сессий при сжатии контекста. Без инструментов.`,
    });
    const sessionB = createdB.session;
    const bTurn1 = await waitTurnWithEvents(createdB.response);
    assert.equal(bTurn1.status, "completed", "P2 turn 1 failed");

    const bTurn2Stream = await sessionB.send(
      "Добавь ещё 10 развёрнутых пунктов (по 2 предложения) про атомарную запись JSON на диск, " +
        "защиту от гонок при перезапуске и инварианты TLA+. Без инструментов.",
    );
    const bTurn2 = await waitTurnWithEvents(bTurn2Stream);
    assert.equal(bTurn2.status, "completed", "P2 turn 2 failed");

    const acpBeforeCompactB = readAcpSessions(dataDir)[sessionB.id];
    assert.ok(
      acpBeforeCompactB?.acpSessionId,
      "P2 missing acp session before compact",
    );
    const epochBeforeB = acpBeforeCompactB.compactionEpoch ?? 0;

    const compactOutcomeB = await sessionB.compact({
      signal: AbortSignal.timeout(COMPACT_TIMEOUT_MS),
    });
    assert.equal(
      compactOutcomeB.status,
      "compacted",
      `P2 expected compacted, got ${JSON.stringify(compactOutcomeB)}`,
    );
    const compactLineB = formatCompactReply(
      {
        status: "compacted",
        beforeTokens: compactOutcomeB.beforeTokens ?? 0,
        afterTokens: compactOutcomeB.afterTokens ?? 0,
      },
      "ru",
    );

    const acpRightAfterCompactB = readAcpSessions(dataDir)[sessionB.id];
    assert.equal(
      acpRightAfterCompactB?.acpSessionId,
      acpBeforeCompactB.acpSessionId,
      "P2 acpSessionId should still be old before next turn triggers session/new",
    );
    assert.ok(
      typeof acpRightAfterCompactB?.pendingCheckpointSummary === "string" &&
        acpRightAfterCompactB.pendingCheckpointSummary.length > 0,
      "P2 pendingCheckpointSummary must be durably saved on disk before restart",
    );

    // Restart server IMMEDIATELY after compaction, wiping all in-memory state!
    await stopEve(server.proc);
    server = null;

    ctx = await startFreshServer();
    server = ctx.handle;
    console.log(
      `\nserver3 (after post-compaction restart): ${ctx.handle.baseUrl} (pid=${String(ctx.handle.proc.pid)})`,
    );

    const sessionBAfterRestart = ctx.client.sessions.attach(sessionB.id);
    const p2RecallPrompt =
      "После сжатия и перезапуска сервера: назови точное кодовое слово и любимый фрукт из первого сообщения этой сессии (без инструментов).";
    const p2RecallStream = await sessionBAfterRestart.send(p2RecallPrompt);
    const p2RecallRes = await waitTurnWithEvents(p2RecallStream);
    const p2Ms = Date.now() - p2Start;

    assert.equal(
      p2RecallRes.status,
      "completed",
      `P2 recall failed: ${p2RecallRes.status}`,
    );
    assert.match(
      p2RecallRes.message,
      new RegExp(earlyFactB, "u"),
      `P2 forgot codeword: ${p2RecallRes.message}`,
    );
    assert.match(
      p2RecallRes.message,
      /гранат/iu,
      `P2 forgot fruit: ${p2RecallRes.message}`,
    );

    const acpAfterRestartB = readAcpSessions(dataDir)[sessionB.id];
    assert.ok(
      acpAfterRestartB?.acpSessionId,
      "P2 missing acp session after restart turn",
    );
    assert.notEqual(
      acpAfterRestartB.acpSessionId,
      acpBeforeCompactB.acpSessionId,
      `P2 expected new ACP session via session/new after post-compaction restart (still ${acpAfterRestartB.acpSessionId})`,
    );
    assert.ok(
      (acpAfterRestartB.compactionEpoch ?? 0) > epochBeforeB,
      `P2 expected compactionEpoch > ${String(epochBeforeB)}, got ${String(acpAfterRestartB.compactionEpoch)}`,
    );
    assert.equal(
      acpAfterRestartB.pendingCheckpointSummary,
      undefined,
      "P2 expected pendingCheckpointSummary to be cleared after session/new rotation",
    );

    const traceB = readTraceRows(dataDir, sessionB.id);

    console.log(
      "--- [PASS] P2: Перезапуск после сжатия (session/new + compactionEpoch + контекст) ---",
    );
    console.log(
      `sessionId: ${sessionB.id} | acpSessionId: ${acpBeforeCompactB.acpSessionId} -> ${acpAfterRestartB.acpSessionId} | epoch: ${String(epochBeforeB)} -> ${String(acpAfterRestartB.compactionEpoch)} | durationMs: ${String(p2Ms)}`,
    );
    console.log(`compactReply: ${compactLineB}`);
    console.log(`recallRequest: ${p2RecallPrompt}`);
    console.log(`recallReply: ${p2RecallRes.message}`);
    console.log("trace excerpt:");
    for (const line of summarizeTrace(traceB, 10)) console.log(`  ${line}`);

    console.log("\n=== ALL 4 LIVE SCENARIOS PASSED (P1.1, P1.2, P1.3, P2) ===");
  } catch (err) {
    console.error("\n=== LIVE SMOKE FAILED ===");
    console.error(err);
    if (server?.logs.length) {
      console.error("--- server logs (tail 50) ---");
      for (const line of server.logs.slice(-50)) console.error(line);
    }
    process.exitCode = 1;
  } finally {
    if (server) {
      await hardKillServer(server).catch(() => undefined);
    }
    await rm(sandbox, { recursive: true, force: true });
    console.log(
      `cleanup: removed temp dir ${sandbox} (exists=${String(existsSync(sandbox))})`,
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
