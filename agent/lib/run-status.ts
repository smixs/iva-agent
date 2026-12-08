// Общее состояние «идёт ли сейчас ход» per chatKey — мост (telegram-poll.mjs) и
// канал (agent/channels/telegram.ts) читают/пишут файлы data/run-status.d/*.json.
//
// Зачем: мост решает, доставлять сообщение в eve или буферизовать (агент занят),
// пишет сюда пульс живого хода, чтобы жнец моста не снял его как протухший.
// Отдельный файл на chatKey не даёт параллельной записи одного чата потерять статус
// другого. Запись одного ключа защищена O_EXCL-локом и атомарна (unique tmp+rename).
// ЛЮБАЯ успешная запись двигает generation и updatedAt — на updatedAt держится и
// жнец, и пульс (agent/lib/telegram-turn-start.ts). Одно исключение — запись входа очереди
// (setChatStatusIf с touch: false): она не продлевает жизнь чужому ходу.
//
// chatKey = `${chatId}:${threadId ?? ""}` — тот же ключ, что chatKey() Bridge.

import { execFileSync } from "node:child_process";
import {
  closeSync,
  fstatSync,
  futimesSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  acquireFileLockSync,
  releaseFileLock,
  writeFileAtomicSync,
  type FileLock,
} from "./fs-atomic.ts";
import { dataDir } from "./data-dir.ts";

// ── Запись чата: одно объединение состояний (specs/ChatRecord.tla) ────────────────────────
// Формат файла прежний: плоский JSON с теми же именами полей. Незнакомое поле остаётся
// в файле как есть — его могла записать другая версия. Схема без внешних пакетов:
// восстановление перед стартом сервиса грузит этот файл раньше всего остального.
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const str = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): v is number =>
  typeof v === "number" && !Number.isNaN(v);
const mark = (v: unknown): v is true => v === true;
const bool = (v: unknown): v is boolean => typeof v === "boolean";
const legacy = (v: unknown): v is unknown => v !== null;

export type TelegramSessionRetirement = {
  replayMs: number;
  sessionId: string;
  turnId: string;
};
const retirement = (v: unknown): v is TelegramSessionRetirement =>
  parseTelegramSessionRetirement(v) !== null;

/** Поля хода: заполнены, только пока чат держит ход или принятый вход. */
const turnFields = {
  ingressId: text,
  ingressAt: num,
  sessionId: text,
  turnId: text,
  draftId: num,
  turnAt: num,
  firstOutputAt: num,
  latencyLogged: mark,
  silenceIncidentAt: num,
  progressClaimed: mark,
};
/** Отметки: переживают конец хода и не говорят, занят ли чат. */
const markFields = {
  status: (v: unknown): v is "idle" | "running" =>
    v === "idle" || v === "running",
  generation: (v: unknown): v is number =>
    Number.isSafeInteger(v) && Number(v) >= 0,
  updatedAt: num,
  wasCancelled: mark,
  resetAt: num,
  // Эпоха последнего успешного сброса чата (requestedAt намерения /new): durable
  // свидетель «remote за эту эпоху уже падал» и живая граница после снятия
  // намерения (specs/ResetEpoch.tla, cFence). Не падает: понизить её вернуло бы
  // помеченным ею элементам вид «после».
  resetEpoch: num,
  turnQuestion: str,
  turnQuestionMedia: bool,
  queuedIngressId: text,
  queuedIngressAt: num,
  queuedSessionId: text,
  pendingInputRequestIds: (v: unknown): v is string[] =>
    Array.isArray(v) && v.length > 0 && v.every(text),
  pendingInputSessionId: text,
  retireAfterTurn: retirement,
  retiredSessionId: text,
  restartRetryData: str,
  restartRetryUpdate: num,
  restartRetryQuestion: str,
  restartRetryMedia: bool,
  // Id сообщения-статуса долгого хода (specs/ProgressMessage.tla). Отметка, а не поле хода:
  // сброс Bridge, жнец и захват снимают поля хода другим процессом и не знают про этот id,
  // а сообщение в чате остаётся «работаю» навсегда. Пока отметка жива, её удалит retireProgressMessage.
  progressMessageId: num,
  // Следы индикаторов версий до 0.5.0: уходят, когда меняется пара хода.
  statusMessageId: legacy,
  statusAt: legacy,
  queuedStatusMessageId: legacy,
  queuedStatusAt: legacy,
};
const fieldChecks: Record<string, (v: unknown) => boolean> = {
  ...turnFields,
  ...markFields,
};
type Checked<T> = {
  [K in keyof T]: T[K] extends (v: unknown) => v is infer U ? U : never;
};
type TurnFields = Checked<typeof turnFields>;
type TurnField = keyof TurnFields;
type Marks = Partial<Omit<Checked<typeof markFields>, "status">>;
type Running<Own extends TurnField, Absent extends TurnField> = Marks & {
  status: "running";
} & Pick<TurnFields, Own> &
  Partial<Omit<TurnFields, Own | Absent>> & { [K in Absent]?: undefined };

// Инварианты строки (TurnFieldsOnlyWhenBusy): какие поля хода состояние обязано нести и
// каких нести не может. Свободный чат не несёт ни одного; у принятого входа есть ingressId
// и ещё нет сессии, а значит нет и хода.
const turnFieldNames = Object.keys(turnFields) as TurnField[];
const rowRules: Record<
  "free" | "accepted" | "turn",
  { own: readonly TurnField[]; absent: readonly TurnField[] }
> = {
  free: { own: [], absent: turnFieldNames },
  accepted: { own: ["ingressId"], absent: ["turnId"] },
  turn: { own: ["sessionId"], absent: [] },
};
export type ChatRecord =
  | (Marks & { status?: "idle" } & { [K in TurnField]?: undefined })
  | Running<"ingressId", "sessionId" | "turnId">
  | Running<"sessionId", never>;
type ChatRecordFields = Partial<Checked<typeof markFields> & TurnFields>;
/** Ожидание CAS: поле сравнивается с записью; `undefined` значит «поля нет». */
export type ChatRecordExpected = ChatRecordFields;
/** Частичная запись: `null` убирает поле. */
export type ChatRecordPatch = {
  [K in keyof ChatRecordFields]?: ChatRecordFields[K] | null;
};

/** Состояние чата. Занят: accepted, turn. Остальные Bridge считает свободными. */
export type ChatState =
  | "free"
  | "awaiting-owner"
  | "retry-offered"
  | "retiring"
  | "accepted"
  | "turn"
  | "stale";

type RawRecord = Record<string, unknown>;
const rowOf = (raw: RawRecord): keyof typeof rowRules =>
  raw.status !== "running"
    ? "free"
    : raw.sessionId !== undefined
      ? "turn"
      : "accepted";

/** Что в записи нарушает схему: `поле: причина`. Пусто — запись верна. */
export function chatRecordViolations(raw: RawRecord): string[] {
  const row = rowOf(raw);
  const { own, absent } = rowRules[row];
  return [
    ...Object.keys(fieldChecks)
      .filter(
        (field) => raw[field] !== undefined && !fieldChecks[field](raw[field]),
      )
      .map((field) => `${field}: wrong type`),
    ...absent
      .filter((field) => raw[field] !== undefined)
      .map((field) => `${field}: not allowed on a ${row} chat`),
    ...own
      .filter((field) => raw[field] === undefined)
      .map((field) => `${field}: required on a ${row} chat`),
  ];
}

// Запись без нарушающих полей. Чего не исправить удалением поля (running без владельца),
// остаётся как есть: такую запись снимет жнец.
function repairedRecord(raw: RawRecord): ChatRecord {
  let record = raw;
  for (let pass = 0; pass < 3; pass++) {
    const violations = chatRecordViolations(record);
    if (violations.length === 0) break;
    record = { ...record };
    for (const violation of violations) delete record[violation.split(":")[0]];
  }
  return record;
}

// Писатель, нарушивший инвариант строки: в тесте (node --test) — ошибка на записи; в живом
// процессе запись уходит без нарушающих полей, а нарушение названо в журнале сервиса.
const STRICT_RECORDS = process.env.NODE_TEST_CONTEXT !== undefined;
function enforcedRecord(chatKey: string, next: RawRecord): ChatRecord {
  const violations = chatRecordViolations(next);
  if (violations.length === 0) return next;
  const message = `chat record ${chatKey} breaks TurnFieldsOnlyWhenBusy (specs/ChatRecord.tla): ${violations.join("; ")}`;
  if (STRICT_RECORDS) throw new Error(message);
  console.error(`[run-status] ${message}; the fields are dropped`);
  return repairedRecord(next);
}

const errorCode = (error: unknown): string | undefined =>
  error !== null && typeof error === "object" && "code" in error
    ? typeof error.code === "string"
      ? error.code
      : undefined
    : undefined;

// Путь от cwd, как в usage.ts, а НЕ от import.meta.url: канал инлайнится в кэш
// authored-modules eve, откуда «две папки вверх» указывают в node_modules/.cache.
const DATA_DIR = dataDir();
const STATUS_DIR = join(DATA_DIR, "run-status.d");
const positiveMs = (raw: string | undefined, fallback: number): number => {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const LOCK_STALE_MS = positiveMs(
  process.env.IVA_RUN_STATUS_LOCK_STALE_MS,
  30_000,
);
const LOCK_TIMEOUT_MS = positiveMs(
  process.env.IVA_RUN_STATUS_LOCK_TIMEOUT_MS,
  5_000,
);
const LOCK_RETRY_MS = 10;

type ProcessIdentity = {
  started: string;
  zombie: boolean;
};

type LockOwnerProof = {
  version: 1;
  token: string;
  pid: number;
  host: string;
  boot: string;
  started: string;
};

function linuxProcessIdentity(pid: number): ProcessIdentity | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = stat.lastIndexOf(")");
    if (end < 0) return null;
    const fields = stat
      .slice(end + 2)
      .trim()
      .split(/\s+/u);
    const state = fields[0];
    const started = fields[19];
    return typeof started === "string" && /^\d+$/u.test(started)
      ? { started, zombie: /^[ZXx]/u.test(state ?? "") }
      : null;
  } catch {
    return null;
  }
}

function psProcessIdentity(pid: number): ProcessIdentity | null {
  try {
    const out = execFileSync(
      "/bin/ps",
      ["-o", "stat=,lstart=", "-p", String(pid)],
      {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C", LANG: "C" },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1_000,
      },
    ).trim();
    const match = /^(\S+)\s+(.+)$/u.exec(out);
    if (!match) return null;
    const startedMs = Date.parse(match[2]);
    return Number.isFinite(startedMs)
      ? { started: String(startedMs), zombie: /^[ZXx]/u.test(match[1]) }
      : null;
  } catch {
    return null;
  }
}

function processIdentity(pid: number): ProcessIdentity | null {
  if (process.platform === "linux") return linuxProcessIdentity(pid);
  return psProcessIdentity(pid);
}

let machineIdentity: { host: string; boot: string } | null | undefined;
function currentMachineIdentity(): { host: string; boot: string } | null {
  if (machineIdentity !== undefined) return machineIdentity;
  let boot: string;
  try {
    boot =
      process.platform === "linux"
        ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
        : process.platform === "darwin"
          ? execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootuuid"], {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "ignore"],
              timeout: 1_000,
            }).trim()
          : "";
  } catch {
    boot = "";
  }
  machineIdentity = boot ? { host: hostname(), boot } : null;
  return machineIdentity;
}

let ownProcessIdentity: ProcessIdentity | null | undefined;
function ownIdentity(): ProcessIdentity | null {
  if (ownProcessIdentity === undefined)
    ownProcessIdentity = processIdentity(process.pid);
  return ownProcessIdentity;
}

const ownerProofPath = (lock: string, token: string): string =>
  join(lock, `.owner-${token}`);

function writeOwnerProof(lock: string, token: string): void {
  const machine = currentMachineIdentity();
  const identity = ownIdentity();
  if (!machine || !identity) return;
  const proof: LockOwnerProof = {
    version: 1,
    token,
    pid: process.pid,
    host: machine.host,
    boot: machine.boot,
    started: identity.started,
  };
  try {
    writeFileSync(ownerProofPath(lock, token), JSON.stringify(proof), {
      mode: 0o600,
    });
  } catch {
    return;
  }
}

function readOwnerProof(lock: string, token: string): LockOwnerProof | null {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(ownerProofPath(lock, token), "utf8"),
    );
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return null;
    const proof = parsed as Partial<LockOwnerProof>;
    return proof.version === 1 &&
      proof.token === token &&
      Number.isSafeInteger(proof.pid) &&
      typeof proof.host === "string" &&
      typeof proof.boot === "string" &&
      typeof proof.started === "string"
      ? (proof as LockOwnerProof)
      : null;
  } catch {
    return null;
  }
}

function ownerProcessIsDead(proof: LockOwnerProof): boolean {
  try {
    process.kill(proof.pid, 0);
  } catch (error) {
    if (errorCode(error) === "ESRCH") return true;
  }
  const current = processIdentity(proof.pid);
  if (current?.zombie) return true;
  return current !== null && current.started !== proof.started;
}

function markLockDirectoryStale(
  path: string,
  expected: { dev: bigint; ino: bigint },
): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const current = fstatSync(fd, { bigint: true });
    if (current.dev !== expected.dev || current.ino !== expected.ino) return;
    futimesSync(fd, new Date(0), new Date(0));
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function reclaimDeadOwnerLock(lock: string): void {
  try {
    const stats = lstatSync(lock, { bigint: true });
    if (!stats.isDirectory()) return;
    const owners = readdirSync(lock).filter((name) =>
      name.startsWith(".owner-"),
    );
    if (owners.length !== 1) return;
    const token = owners[0].slice(".owner-".length);
    const proof = readOwnerProof(lock, token);
    const machine = currentMachineIdentity();
    if (
      !proof ||
      !machine ||
      proof.host !== machine.host ||
      proof.boot !== machine.boot ||
      proof.pid === process.pid ||
      !ownerProcessIsDead(proof)
    )
      return;
    markLockDirectoryStale(lock, stats);
  } catch {
    return;
  }
}

// Вход очереди хранит время и сессию сообщения, ожидающего живой ход.
// Следующий ход забирает свой вход; reset и захват очищают поля одним патчем.
export const QUEUED_STATUS_CLEARED = {
  queuedIngressId: null,
  queuedIngressAt: null,
  queuedSessionId: null,
} as const;

// Освобождение чата снимает все поля хода одним патчем (TurnFieldsOnlyWhenBusy,
// specs/ChatRecord.tla): писатель, перечисляющий поля сам, забывает одно из них.
export const TURN_FIELDS_CLEARED = {
  ingressId: null,
  ingressAt: null,
  sessionId: null,
  turnId: null,
  draftId: null,
  turnAt: null,
  firstOutputAt: null,
  latencyLogged: null,
  silenceIncidentAt: null,
  progressClaimed: null,
} as const satisfies Record<TurnField, null>;

// Ход длиннее этого считаем зависшим/осиротевшим (упал без terminal-события):
// мост перестаёт буферизовать, чтобы сообщения не копились вечно.
export const RUN_STALE_MS = Number(
  process.env.IVA_RUN_STALE_MS ?? 30 * 60 * 1000,
);

export function chatKeyOf(
  chatId: string | number,
  threadId?: string | number | null,
  botId?: string | null,
): string {
  const base = `${chatId}:${threadId ?? ""}`;
  return botId ? `bot:${botId}:${base}` : base;
}

function statusFileOf(chatKey: string): string {
  return join(
    STATUS_DIR,
    `${Buffer.from(chatKey, "utf8").toString("base64url")}.json`,
  );
}

function readObject(file: string): RawRecord | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      const error = new Error(`${file} does not contain a JSON object`);
      Object.assign(error, { code: "ERR_RUN_STATUS_SCHEMA" });
      throw error;
    }
    return parsed as RawRecord;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

function isCorruptStatus(error: unknown): boolean {
  return (
    error instanceof SyntaxError || errorCode(error) === "ERR_RUN_STATUS_SCHEMA"
  );
}

function readPerChat(chatKey: string): ChatRecord | null {
  const file = statusFileOf(chatKey);
  try {
    const raw = readObject(file);
    return raw === null ? null : repairedRecord(raw);
  } catch (error) {
    if (!isCorruptStatus(error)) throw error;
    const backup = `${file}.corrupt-${Date.now()}-${randomUUID()}`;
    try {
      renameSync(file, backup);
    } catch (error) {
      // Another process may have quarantined the same file after our read.
      if (errorCode(error) !== "ENOENT") throw error;
    }
    return null;
  }
}

// Статус хода — не публичные данные: и лок, и сам файл создаются под 0600.
export function acquireChatLock(
  file: string,
  staleMs = LOCK_STALE_MS,
): FileLock {
  const lock = `${file}.lock`;
  currentMachineIdentity();
  ownIdentity();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    reclaimDeadOwnerLock(lock);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`run-status lock timeout: ${lock}`);
    const held = acquireFileLockSync(lock, {
      timeoutMs: Math.min(LOCK_RETRY_MS, remaining),
      staleMs,
      retryMs: LOCK_RETRY_MS,
      mode: 0o600,
    });
    if (held !== null) {
      writeOwnerProof(lock, held.token);
      return held;
    }
    if (Date.now() >= deadline)
      throw new Error(`run-status lock timeout: ${lock}`);
  }
}

function writeCurrent(file: string, value: ChatRecord): void {
  writeFileAtomicSync(file, JSON.stringify(value), { mode: 0o600 });
}

export function getChatStatus(chatKey: string): ChatRecord | null {
  return readPerChat(chatKey);
}

// Снимок всех per-chat записей для фонового обслуживания мостом.
// Служебные lock/tmp/corrupt файлы и legacy whole-map сюда не попадают.
export function listChatStatuses(): Array<{
  chatKey: string;
  status: ChatRecord;
}> {
  let names: string[];
  try {
    names = readdirSync(STATUS_DIR);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }

  const records: Array<{ chatKey: string; status: ChatRecord }> = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const encoded = name.slice(0, -".json".length);
    if (encoded.length === 0) continue;
    const chatKey = Buffer.from(encoded, "base64url").toString("utf8");
    if (statusFileOf(chatKey) !== join(STATUS_DIR, name)) continue;
    const value = readPerChat(chatKey);
    if (value) records.push({ chatKey, status: value });
  }
  return records;
}

const pendingInputIds = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter(
        (requestId): requestId is string =>
          typeof requestId === "string" && requestId.length > 0,
      )
    : [];

export function hasTelegramPendingInputRequests(
  chatKey: string,
  sessionId: string,
): boolean {
  const status = getChatStatus(chatKey);
  return (
    status?.pendingInputSessionId === sessionId &&
    pendingInputIds(status.pendingInputRequestIds).length > 0
  );
}

export function updateTelegramPendingInputRequests(
  sessionId: string,
  {
    requested = [],
    resolved = [],
  }: { requested?: readonly string[]; resolved?: readonly string[] },
): boolean {
  let failedChatKey: string | null = null;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const records = listChatStatuses();
      for (const { chatKey, status } of records) {
        const ownsSession = status.sessionId === sessionId;
        const ownsPending = status.pendingInputSessionId === sessionId;
        if (
          (!ownsSession && !ownsPending) ||
          (resolved.length > 0 && !ownsPending)
        )
          continue;
        failedChatKey = chatKey;

        const pending = new Set(
          ownsPending ? pendingInputIds(status.pendingInputRequestIds) : [],
        );
        for (const requestId of requested) {
          if (requestId.length > 0) pending.add(requestId);
        }
        for (const requestId of resolved) pending.delete(requestId);
        const next = [...pending];
        const updated = setChatStatusIf(
          chatKey,
          { generation: status.generation },
          {
            pendingInputRequestIds: next.length > 0 ? next : null,
            pendingInputSessionId: next.length > 0 ? sessionId : null,
          },
        );
        if (updated) return true;
        break;
      }
    }
  } catch (error) {
    console.error(
      `[telegram] pending input state update failed for chatKey ${failedChatKey ?? "not-found"}, session ${sessionId}:`,
      error,
    );
    return false;
  }
  console.error(
    `[telegram] pending input state update failed for chatKey ${failedChatKey ?? "not-found"}, session ${sessionId}`,
  );
  return false;
}

/**
 * Состояние чата по записи — единственное место, где оно выводится из полей. Занятый чат
 * (ход, принятый вход) с записью старше срока — `stale`: его снимет жнец Bridge.
 * У свободного чата отметки читаются по старшинству: покой сессии, предложенный повтор,
 * открытый вопрос владельцу.
 */
export function chatState(
  record: ChatRecord | null | undefined,
  now = Date.now(),
  staleMs = RUN_STALE_MS,
): ChatState {
  if (record?.status === "running") {
    if (
      typeof record.updatedAt !== "number" ||
      now - record.updatedAt >= staleMs
    )
      return "stale";
    return record.sessionId === undefined ? "accepted" : "turn";
  }
  if (!record) return "free";
  if (record.retireAfterTurn !== undefined) return "retiring";
  if (record.restartRetryData !== undefined) return "retry-offered";
  return record.pendingInputSessionId !== undefined &&
    pendingInputIds(record.pendingInputRequestIds).length > 0
    ? "awaiting-owner"
    : "free";
}

/**
 * Сообщение-статус долгого хода по записи (specs/ProgressMessage.tla): единственное место,
 * где `progressClaimed` и `progressMessageId` становятся словом.
 *   none    — ничего не отправлено;
 *   claimed — отправка идёт, провалилась, id потерян или сообщение исчезло: в этом ходе не повторять;
 *   shown   — живой статус идущего хода;
 *   stale   — id без заявки: сообщение надо удалить.
 */
export type ProgressMessage = "none" | "claimed" | "shown" | "stale";

export function progressMessageOf(
  record:
    | {
        readonly progressClaimed?: unknown;
        readonly progressMessageId?: unknown;
      }
    | null
    | undefined,
): ProgressMessage {
  const claimed = record?.progressClaimed === true;
  const posted =
    typeof record?.progressMessageId === "number" &&
    !Number.isNaN(record.progressMessageId);
  if (claimed) return posted ? "shown" : "claimed";
  return posted ? "stale" : "none";
}

/** Чат занят: Bridge держит новые сообщения в очереди. */
export const chatBusy = (state: ChatState): boolean =>
  state === "turn" || state === "accepted";

/** Запись держит чат: занят либо завис и ждёт жнеца. */
export const chatHeld = (state: ChatState): boolean =>
  chatBusy(state) || state === "stale";

// true, когда по chatKey реально идёт ход (running и не протух).
export function isRunning(chatKey: string, now = Date.now()): boolean {
  return chatBusy(chatState(getChatStatus(chatKey), now));
}

// Чем запись метит updatedAt: обычная — временем записи, запись знака очереди — прежним.
type Stamp = (prev: ChatRecord) => number | undefined;
const stampNow: Stamp = () => Date.now();
const keepStamp: Stamp = (prev) => prev.updatedAt;

function updateChatStatus(
  chatKey: string,
  patch: ChatRecordPatch,
  expected: ChatRecordExpected | null,
  stamp: Stamp,
): ChatRecord | null {
  const file = statusFileOf(chatKey);
  const lock = acquireChatLock(file);
  try {
    // Запись читается из своего per-chat файла; общий `run-status.json` выпусков ниже
    // границы сюда не попадает: его переводит в per-chat записи ступенька обновления
    // (`repair.sh:step_converts`), до того как эта версия начнёт работать.
    const prev: RawRecord = readPerChat(chatKey) ?? {};
    if (
      expected &&
      Object.entries(expected).some(
        ([key, value]) => !Object.is(prev[key], value),
      )
    ) {
      return null;
    }
    const previousGeneration =
      typeof prev.generation === "number" &&
      Number.isSafeInteger(prev.generation) &&
      prev.generation >= 0
        ? prev.generation
        : 0;
    const next: RawRecord = {
      ...prev,
      ...patch,
      generation: previousGeneration + 1,
      updatedAt: stamp(prev),
    };
    // Keep inherited message IDs through heartbeats until the bridge can delete
    // them. A terminal record or a different pair must retire the old Stop key.
    if (
      next.status !== "running" ||
      next.sessionId !== prev.sessionId ||
      next.turnId !== prev.turnId
    )
      for (const field of [
        "statusMessageId",
        "statusAt",
        "queuedStatusMessageId",
        "queuedStatusAt",
      ])
        delete next[field];
    for (const key of Object.keys(next))
      if (next[key] === null) delete next[key];
    const record = enforcedRecord(chatKey, next);
    writeCurrent(file, record);
    return record;
  } finally {
    releaseFileLock(lock);
  }
}

// Частичное обновление записи chatKey; null-поля в patch удаляют ключ.
export function setChatStatus(
  chatKey: string,
  patch: ChatRecordPatch,
): ChatRecord {
  return updateChatStatus(chatKey, patch, null, stampNow) as ChatRecord;
}

// Atomic compare-and-set для terminal Eve events: reset может успеть удалить
// sessionId между ранним read и записью позднего события. touch: false — запись, которая не
// говорит «ход жив» (вход очереди), updatedAt не двигает: иначе запись мёртвого хода
// прожила бы ещё RUN_STALE_MS. generation растёт всегда — на нём держатся CAS.
export function setChatStatusIf(
  chatKey: string,
  expected: ChatRecordExpected,
  patch: ChatRecordPatch,
  options?: { touch?: boolean },
): ChatRecord | null {
  return updateChatStatus(
    chatKey,
    patch,
    expected,
    options?.touch === false ? keepStamp : stampNow,
  );
}

export function parseTelegramSessionRetirement(
  value: unknown,
): TelegramSessionRetirement | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const { replayMs, sessionId, turnId } = value as RawRecord;
  if (
    typeof replayMs !== "number" ||
    !Number.isFinite(replayMs) ||
    replayMs < 0 ||
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    typeof turnId !== "string" ||
    turnId.length === 0
  ) {
    return null;
  }
  return { replayMs, sessionId, turnId };
}

// Хук знает sessionId, а Bridge адресует reset по chatKey. Единственный мост между
// ними - уже существующий run-status.d, где running-сессия привязана к chatKey.
export function markTelegramSessionForRetirement(
  sessionId: string,
  turnId: string,
  replayMs: number,
  {
    listStatusesImpl = listChatStatuses,
    setStatusIfImpl = setChatStatusIf,
  }: {
    listStatusesImpl?: typeof listChatStatuses;
    setStatusIfImpl?: typeof setChatStatusIf;
  } = {},
): boolean {
  for (const { chatKey, status } of listStatusesImpl()) {
    if (
      status.status !== "running" ||
      status.sessionId !== sessionId ||
      status.turnId !== turnId ||
      status.retiredSessionId === sessionId ||
      status.retireAfterTurn !== undefined
    ) {
      continue;
    }
    const updated = setStatusIfImpl(
      chatKey,
      {
        status: "running",
        generation: status.generation,
        updatedAt: status.updatedAt,
        sessionId,
        turnId,
        retireAfterTurn: undefined,
      },
      { retireAfterTurn: { replayMs, sessionId, turnId } },
    );
    if (updated) return true;
  }
  return false;
}
