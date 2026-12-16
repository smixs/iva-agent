// Тик диспетчера напоминаний: забрать созревшие строки таблицы и отдать каждую
// своему ребёнку scripts/reminders/fire.ts. Ход агента и отправка живут в
// scripts/: authored tree не может импортировать транспорт Telegram и клиента eve
// (scripts/authored-tree-guard.test.ts), поэтому тик спавнит скрипт по имени.
//
// Взятие строки — один атомарный переход pending → fired внутри fireDue: повторное
// срабатывание невозможно по построению, поэтому у тика нет ни аренды, ни повторов, ни
// ожидания ребёнка перед следующим тиком. Ребёнок только дописывает факт в строку; если он
// не запустился или умер, не сказав факта, тик пишет delivered=false с причиной по коду
// выхода — и на этом всё, второго захода у строки нет.
//
// Тик живёт в процессе агента и умирает вместе с ним. Своих идущих детей он держит в памяти
// (TickMemory): такое срабатывание срок жизни не закрывает. Строку, которую взял упавший агент,
// следующий тик закрывает причиной, когда срок жизни истёк, и молча повторяет обычным ходом
// (или пропускает близкий cron), без системного Alert владельцу. Пока повтор не завершился,
// строку не берут на новый срок и не убирают (needsAbandonedRetry, specs/ReminderLifecycle.tla).
//
// Пульс тика — mtime файла data/reminders.tick: он обновляется после удачного взятия, и по
// нему `iva doctor` и remind list говорят, жив ли диспетчер.
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "eve/client";
import { dataDir } from "./data-dir.ts";
import { nextCronRunMs } from "./reminder-time.ts";
import {
  ABANDONED_RETRY_LIMIT,
  ReminderStoreError,
  claimAbandonedRetry,
  clearAbandonedRetry,
  commandFile,
  commandTimeoutMs,
  reminderFile,
  closeAbandoned,
  fireDue,
  list,
  needsAbandonedRetry,
  recordDelivery,
  sweepFired,
  type Reminder,
} from "./reminder-store.ts";
import {
  listChatStatuses,
  setChatStatusIf,
  TURN_FIELDS_CLEARED,
} from "./run-status.ts";
import {
  runScheduledJob,
  type RunScheduledJobOptions,
  type RunScheduledJobResult,
} from "./schedule-runner.ts";

/** Строк за тик; остальное заберёт следующий тик. */
export const REMINDER_CLAIM_LIMIT = 5;
/** Тик старше этого — планировщик не жив. */
export const REMINDER_TICK_STALE_MS = 3 * 60_000;

export function tickPulseFile(dir: string = dataDir()): string {
  return join(dir, "reminders.tick");
}

/** Пульс: mtime — единственное, что важно; содержимое нужно человеку, читающему файл. */
export function touchTickPulse(nowMs: number): void {
  writeFileSync(tickPulseFile(), `${nowMs}\n`, { mode: 0o600 });
}

/**
 * Когда тик бился в последний раз; null — файла нет, то есть тик ещё не проходил.
 * Каталог данных - явный параметр для процессов, чей cwd не корень установки (doctor
 * из diagnose.sh): иначе пульс искался не там и доктор врал «ещё не тикал» (14.09.2026).
 */
export function readTickPulse(dir?: string): number | null {
  try {
    return statSync(tickPulseFile(dir)).mtimeMs;
  } catch {
    return null;
  }
}

/** Состояние сессии хода на сервере, как его видит тик напоминания. */
export type SessionCheckResult =
  | { readonly kind: "running" }
  | { readonly kind: "idle" }
  | { readonly kind: "missing" }
  | { readonly kind: "unreachable" };

type ActiveChild = {
  kill?: (signal: NodeJS.Signals) => boolean;
  nextBusyAt: number | null;
};

/**
 * Дети этого процесса агента, которые ещё идут (срабатывание или тихий повтор брошенной
 * строки), по ключу «файл, id, firedAt». Память умирает вместе с агентом; после перезапуска
 * действует срок жизни.
 */
export type TickMemory = {
  readonly firing: Set<string>;
  active?: Map<string, ActiveChild>;
  lastCheckMinute?: number | null;
};
const memory: TickMemory = { firing: new Set(), active: new Map() };
const childKey = (file: string, row: Reminder) =>
  `${file}\0${row.id}\0${row.firedAt}`;
const activeOf = (mem: TickMemory): Map<string, ActiveChild> => {
  mem.active ??= new Map<string, ActiveChild>();
  return mem.active;
};

async function defaultCheckSession(
  sessionId: string,
): Promise<SessionCheckResult> {
  const bearer = String(process.env.ASSISTANT_BEARER ?? "").trim();
  if (!bearer) return { kind: "unreachable" };
  const host =
    process.env.ASSISTANT_HOST ??
    `http://127.0.0.1:${process.env.IVA_PORT ?? "8723"}`;
  try {
    const snap = await new Client({ host, auth: { bearer } }).sessions
      .attach(sessionId)
      .status({ signal: AbortSignal.timeout(10_000) });
    if (snap === null) return { kind: "missing" };
    return snap.status === "running" ? { kind: "running" } : { kind: "idle" };
  } catch {
    return { kind: "unreachable" };
  }
}

export interface ReminderTickOptions {
  readonly command?: boolean;
  /** Finish admission before returning to the Schedule, not the child turn. */
  readonly dispatchOnly?: boolean;
  readonly nowMs?: number;
  readonly limit?: number;
  readonly root?: string;
  readonly nodeBin?: string;
  readonly runJob?: typeof runScheduledJob;
  readonly checkSession?: (sessionId: string) => Promise<SessionCheckResult>;
  readonly log?: (...args: unknown[]) => void;
  /** Шов теста: свежая память — перезапуск агента. */
  readonly memory?: TickMemory;
}

export interface ReminderTickResult {
  readonly claimed: number;
  readonly spawned: number;
  readonly filled: number;
  readonly swept: number;
  readonly error?: string;
}

/** Всё, чем живёт один тик: значения по умолчанию разбираются один раз, до работы. */
type TickWiring = {
  readonly nowMs: number;
  readonly limit: number;
  readonly root: string;
  readonly nodeBin: string;
  readonly runJob: typeof runScheduledJob;
  readonly checkSession: (sessionId: string) => Promise<SessionCheckResult>;
  readonly log: (...args: unknown[]) => void;
  readonly memory: TickMemory;
};

function tickWiring(options: ReminderTickOptions): TickWiring {
  return {
    nowMs: options.nowMs ?? Date.now(),
    limit: options.limit ?? REMINDER_CLAIM_LIMIT,
    root: options.root ?? process.cwd(),
    nodeBin: options.nodeBin ?? process.execPath,
    runJob: options.runJob ?? runScheduledJob,
    checkSession: options.checkSession ?? defaultCheckSession,
    log:
      options.log ??
      ((...args: unknown[]) => console.log(new Date().toISOString(), ...args)),
    memory: options.memory ?? memory,
  };
}

function message(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

/** Чем закончился ребёнок, по полям результата runScheduledJob. */
function fireFailure(result: RunScheduledJobResult): string {
  if (result.error !== undefined)
    return `fire process failed to start: ${message(result.error)}`;
  if (result.signal) return `fire process killed by ${result.signal}`;
  return `fire process exited ${result.code ?? "unknown"}`;
}

/**
 * Запуск ребёнка. Настоящий runScheduledJob никогда не бросает; двойник в тесте — может,
 * причём и синхронно. Любой бросок значит одно: ребёнок не сказал факта.
 */
async function fireOnce(
  options: RunScheduledJobOptions,
  runJob: typeof runScheduledJob,
): Promise<RunScheduledJobResult> {
  try {
    return await runJob(options);
  } catch (error) {
    return { skipped: false, ok: false, code: null, signal: null, error };
  }
}

/** Запись факта в строку; false — запись не сдалась, и причина осталась в журнале. */
async function recordOutcome(
  row: Reminder,
  outcome: {
    readonly delivered: boolean | null;
    readonly error: string | null;
  },
  log: (...args: unknown[]) => void,
  file: string,
): Promise<boolean> {
  try {
    await recordDelivery(
      row.id,
      { firedAt: row.firedAt, ...outcome },
      { log, file },
    );
    return true;
  } catch (error) {
    if (error instanceof ReminderStoreError) {
      log(`reminders: ${row.id} outcome not recorded: ${message(error)}`);
      return false;
    }
    throw error;
  }
}

/**
 * Снять запись хода сработавшей строки: убитый ребёнок (SIGKILL) свой `finally` не отработает,
 * и чат до получаса оставался бы «занятым» — мост буферизовал бы владельца, а потом жнец
 * сбросил бы сессию чата. Признак своей записи один — её `sessionId`: его пишет ребёнок
 * перед ходом (scripts/reminders/fire.ts). Ход владельца, забравший чат, пишет свою сессию,
 * поэтому CAS не пройдёт и чужая запись останется целой.
 */
function releaseReminderStatus(
  row: Reminder,
  log: (...args: unknown[]) => void,
): void {
  const sessionId = row.sessionId;
  if (sessionId === null || sessionId === undefined) return;
  try {
    for (const { chatKey, status } of listChatStatuses()) {
      if (status.sessionId !== sessionId) continue;
      setChatStatusIf(
        chatKey,
        { sessionId },
        { status: "idle", ...TURN_FIELDS_CLEARED },
      );
    }
  } catch (error) {
    log(`reminders: ${row.id} run-status not cleared: ${message(error)}`);
  }
}

/** Срабатывание считается идущим, пока его продолжение не дописало исход. */
async function fireRow(
  row: Reminder,
  file: string,
  command: boolean,
  wiring: TickWiring,
): Promise<"spawned" | "filled" | null> {
  const key = childKey(file, row);
  const active = activeOf(wiring.memory);
  const entry: ActiveChild = {
    nextBusyAt: row.schedule.kind === "cron" ? row.nextRunAtMs : null,
  };
  wiring.memory.firing.add(key);
  active.set(key, entry);
  try {
    return await fireAndFill(row, file, command, wiring, entry);
  } finally {
    wiring.memory.firing.delete(key);
    active.delete(key);
  }
}

async function fireAndFill(
  row: Reminder,
  file: string,
  command: boolean,
  { root, nodeBin, runJob, log }: TickWiring,
  entry: ActiveChild,
): Promise<"spawned" | "filled" | null> {
  const result = await fireOnce(
    {
      name: `reminder-${row.id}`,
      argv: command
        ? ["scripts/reminders/command.ts", row.id, String(row.firedAt)]
        : ["scripts/reminders/fire.ts", row.id],
      root,
      nodeBin,
      // Commands have a deadline; prompt turns have no wall-clock cap or silence watchdog.
      timeoutMs: command ? commandTimeoutMs(row) + 10_000 : null,
      killGraceMs: command ? 0 : undefined,
      onSpawn: (child) => {
        entry.kill = (sig) => child.kill(sig);
      },
      log,
    },
    runJob,
  );
  const after = (await list(file)).find((candidate) => candidate.id === row.id);
  if (after === undefined || after.delivered !== null) {
    log(
      `reminders: ${row.id} fired (delivered=${after?.delivered ?? "row gone"})`,
    );
    return "spawned";
  }
  // Ребёнок отработал и вышел 0, а факта нет: текст мог уйти, а запись не состояться
  // (лок таблицы занят) — сказать «не дошло» про такую строку нельзя. Факт остаётся
  // невидимым, причина названа явно, и доктор говорит о ней иначе, чем о провале.
  if (result.ok && !result.skipped) {
    const recorded = await recordOutcome(
      row,
      { delivered: null, error: "delivery fact not recorded" },
      log,
      file,
    );
    if (!recorded) return null;
    releaseReminderStatus(after, log);
    log(`reminders: ${row.id} delivery fact not recorded`);
    return "filled";
  }
  // Ребёнок не сказал факта: причина — по коду выхода. Больше за эту строку не берёмся.
  const failure =
    command && Date.now() >= (row.firedAt ?? 0) + commandTimeoutMs(row) + 10_000
      ? "timeout"
      : fireFailure(result);
  const recorded = await recordOutcome(
    row,
    { delivered: false, error: failure },
    log,
    file,
  );
  if (!recorded) return null;
  releaseReminderStatus(after, log);
  log(`reminders: ${row.id} not delivered: ${failure}`);
  return "filled";
}

/**
 * Тихий повтор брошенной строки: ребёнок перечитывает строку, запускает обычный ход (или
 * пропускает близкий cron) и дописывает исход. Пока он идёт, следующий проход второго не зовёт.
 */
async function retryAbandoned(
  row: Reminder,
  file: string,
  command: boolean,
  { root, nodeBin, runJob, log, memory: { firing } }: TickWiring,
): Promise<null> {
  const key = childKey(file, row);
  firing.add(key);
  try {
    const result = await fireOnce(
      {
        name: `reminder-${row.id}-retry`,
        argv: command
          ? [
              "scripts/reminders/command.ts",
              row.id,
              String(row.firedAt),
              "abandoned",
            ]
          : ["scripts/reminders/fire.ts", row.id, "abandoned"],
        root,
        nodeBin,
        timeoutMs: command ? commandTimeoutMs(row) + 10_000 : null,
        killGraceMs: command ? 0 : undefined,
        log,
      },
      runJob,
    );
    const after = (await list(file)).find(
      (candidate) => candidate.id === row.id,
    );
    if (
      after === undefined ||
      after.firedAt !== row.firedAt ||
      !needsAbandonedRetry(after)
    )
      return null;
    if (result.ok) return null;
    releaseReminderStatus(after, log);
    const failure = fireFailure(result);
    if (result.error !== undefined && row.firedAt !== null) {
      const claim = await claimAbandonedRetry(row.id, row.firedAt, file);
      if (claim.exhausted || claim.attempt >= ABANDONED_RETRY_LIMIT) {
        const recorded = await recordOutcome(
          row,
          {
            delivered: false,
            error: `abandoned: failed after ${ABANDONED_RETRY_LIMIT} retries (${failure})`,
          },
          log,
          file,
        );
        if (recorded) await clearAbandonedRetry(row.id, file);
      }
    }
    log(`reminders: ${row.id} abandoned retry failed: ${failure}`);
    return null;
  } finally {
    firing.delete(key);
  }
}

/**
 * Сверка открытых живых срабатываний по факту сервера (T2489, без сторожа тишины):
 * - P1: сервер говорит idle/missing -> шлём ребёнку SIGHUP, чтобы он закрыл поток и завершил ход;
 * - P2: сервер говорит running и наступил новый плановый тик -> одна строка владельцу за тик;
 * - P3: живой ход не обрываем и не дублируем.
 */
async function reconcileOpenRows(
  allRows: readonly Reminder[],
  file: string,
  wiring: TickWiring,
): Promise<void> {
  const { nowMs, root, nodeBin, runJob, checkSession, log, memory } = wiring;
  const active = activeOf(memory);
  const openFiring = allRows.filter(
    (row) =>
      row.firedAt !== null &&
      row.delivered === null &&
      row.error === null &&
      typeof row.sessionId === "string" &&
      row.sessionId.length > 0 &&
      memory.firing.has(childKey(file, row)),
  );
  if (openFiring.length === 0) return;

  const minute = Math.floor(nowMs / 60_000);
  const minuteTick = memory.lastCheckMinute !== minute;
  const notices: Promise<RunScheduledJobResult>[] = [];

  for (const row of openFiring) {
    const key = childKey(file, row);
    const entry = active.get(key);
    const dueBusy =
      row.schedule.kind === "cron" &&
      row.status === "pending" &&
      nowMs >= (entry?.nextBusyAt ?? row.nextRunAtMs);
    if (!dueBusy && !minuteTick) continue;

    const state = await checkSession(row.sessionId!);
    if (state.kind === "idle" || state.kind === "missing") {
      log(
        `reminders: ${row.id} server reports ${state.kind} for ${row.sessionId}, signalling runner`,
      );
      try {
        entry?.kill?.("SIGHUP");
      } catch {
        // child already exited
      }
      continue;
    }
    if (state.kind === "running" && dueBusy && row.schedule.kind === "cron") {
      const minutes = Math.max(
        1,
        Math.round((nowMs - (row.firedAt ?? nowMs)) / 60_000),
      );
      let nextSlot: number;
      try {
        nextSlot = nextCronRunMs(row.schedule.expr, row.schedule.tz, nowMs);
      } catch {
        nextSlot = nowMs + 60_000;
      }
      if (entry) entry.nextBusyAt = nextSlot;
      else active.set(key, { nextBusyAt: nextSlot });
      notices.push(
        fireOnce(
          {
            name: `reminder-${row.id}-running`,
            argv: ["scripts/reminders/fire.ts", row.id, "running", String(minutes)],
            root,
            nodeBin,
            timeoutMs: 60_000,
            log,
          },
          runJob,
        ),
      );
    }
  }
  if (minuteTick) memory.lastCheckMinute = minute;
  if (notices.length > 0) await Promise.allSettled(notices);
}

/** Закрытые как брошенные строки без идущего ребёнка: их нужно молча повторить сейчас. */
function pendingAbandonedRetries(
  rows: readonly Reminder[],
  file: string,
  firing: ReadonlySet<string>,
): Reminder[] {
  return rows.filter(
    (row) => needsAbandonedRetry(row) && !firing.has(childKey(file, row)),
  );
}

/**
 * Один тик. Никогда не бросает наружу: это обработчик расписания, как и runScheduledJob —
 * сбой самого тика не должен ронять ход планировщика.
 */
export async function runReminderTick(
  options: ReminderTickOptions = {},
): Promise<ReminderTickResult> {
  const wiring = tickWiring(options);
  const { nowMs, limit, log, memory } = wiring;
  const command = options.command ?? false;

  const file = options.command ? commandFile() : reminderFile();
  let rows: Reminder[];
  try {
    rows = await fireDue(nowMs, limit, file);
  } catch (error) {
    const failure = message(error);
    log(`reminders: tick failed: ${failure}`);
    return { claimed: 0, spawned: 0, filled: 0, swept: 0, error: failure };
  }

  // Метка идущего срабатывания ставится сразу за взятием, до первого ожидания тика:
  // пока продолжение тика ждёт хранилище, следующий тик не должен принять эту строку
  // за брошенную и запустить повтор рядом с её обычным ходом.
  for (const row of rows) memory.firing.add(childKey(file, row));

  // Пульс — после удачного взятия: битая таблица значит, что сроки не разносятся, и
  // «диспетчер жив» было бы враньём.
  touchTickPulse(nowMs);

  let swept = 0;
  try {
    swept = options.command ? 0 : await sweepFired(nowMs);
  } catch (error) {
    log(`reminders: sweep failed: ${message(error)}`);
  }

  // После взятия и уборки: закрытая сейчас строка доживает до следующего тика, и ребёнок
  // повтора успевает её прочитать. Ожидающие повтора строки читаются из таблицы.
  let abandoned: Reminder[] = [];
  let retries: Reminder[] = [];
  let allRows: Reminder[] = [];
  try {
    abandoned = await closeAbandoned(nowMs, file, (row) =>
      memory.firing.has(childKey(file, row)),
    );
    allRows = await list(file);
    retries = pendingAbandonedRetries(allRows, file, memory.firing);
  } catch (error) {
    log(`reminders: closing abandoned rows failed: ${message(error)}`);
  }
  if (!command && allRows.length > 0) {
    try {
      await reconcileOpenRows(allRows, file, wiring);
    } catch (error) {
      log(`reminders: reconciling open rows failed: ${message(error)}`);
    }
  }

  if (rows.length > 0)
    log(
      `reminders: tick claimed ${rows.length}: ${rows.map((row) => row.id).join(", ")}`,
    );
  if (abandoned.length > 0)
    log(
      `reminders: tick closed ${abandoned.length} abandoned: ${abandoned.map((row) => row.id).join(", ")}`,
    );

  let spawned = 0;
  let filled = 0;

  const completion = Promise.allSettled([
    ...rows.map((row) => fireRow(row, file, command, wiring)),
    ...retries.map((row) => retryAbandoned(row, file, command, wiring)),
  ]).then((outcomes) => {
    outcomes.forEach((outcome, index) => {
      if (outcome.status === "fulfilled") {
        if (outcome.value === "spawned") spawned += 1;
        if (outcome.value === "filled") filled += 1;
        return;
      }
      filled += 1;
      const id = rows[index]?.id ?? retries[index - rows.length]?.id;
      log(`reminders: ${id} tick handler threw: ${message(outcome.reason)}`);
    });
  });
  if (!options.dispatchOnly) await completion;
  return { claimed: rows.length, spawned, filled, swept };
}
