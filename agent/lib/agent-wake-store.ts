// Ошибка будит агента, а не пишет пользователю (ADR-0040; владелец 19.12.2026, W1896/W1897:
// «ошибки возвращаются, и будят агента. инвариант! никакой юзер не должен получать ошибки.
// всё разбирает агент и решает»).
//
// Одна точка для любой ошибки без живого хода: упавший ход чата, фоновый ход напоминания,
// Brief/Insight, расписание, Alert ночи, Brain, обновления, плагина. Место ошибки зовёт
// `wakeAgent` — строка ложится файлом в `data/agent-wakes/`, событие `agent.error` — в Trace.
// Bridge (`scripts/poller/main.ts`) вызывает `drainAgentWakes`: кладёт системное сообщение
// в личный чат владельца тем же путём, что исход помощника (`helper-outcomes.ts`), и модель
// отвечает обычным ходом. Пользователь получает только ответ модели.
//
// Агента разбудить не удалось — повтор с отступом и `agent.wake_retry` в Trace; сутки без
// пробуждения — `agent.wake_exhausted`. Ход пробуждения снова падает — новая строка того же
// ключа; больше MAX_WAKES_PER_KEY за окно — `agent.wake_suppressed`, петли нет. Ход
// пробуждения узнаёт `isAgentWakeTurn`: только он видит «Незакрытые провалы»
// (`agent/instructions/40-open-failures.ts`). Модель `specs/NoErrorToUser.tla`.
//
// Этот модуль грузит мост (Bridge), а мост обязан стартовать без Gate
// (scripts/telegram-status-progress.test.ts): здесь Gate не импортируется, строка режет только
// значения ключей установки. Процессы с Gate пишут через `agent-wake.ts`: там к значениям
// добавляются формы ключей (API_KEY_PATTERNS).
//
// Каждая строка — отдельный файл: писателей много (ребёнок напоминания, тик proactive, ночь,
// канал агента), читатель один (Bridge), поэтому замок не нужен — запись tmp + rename.
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import secretKeyInventory from "../skills/security-defense/outbound-sensitive-keys.json" with { type: "json" };
import {
  isSecretValue,
  redactSecretValues,
  secretEntriesFromEnv,
} from "../../packages/secret-redaction/index.ts";
import {
  allTelegramBotTokens,
  liveTelegramEnv,
} from "../../packages/telegram-bots/index.ts";
import { dataDir } from "./data-dir.ts";
import { appendTrace } from "./trace.ts";

export type Translate = (english: string, russian: string) => string;

/** Что знает место ошибки. Всё, кроме ключа и источника, идёт модели словами. */
export type AgentWakeInput = {
  /** Ключ повторов: одна и та же беда — один ключ (`reminder:r-19bedf`, `turn:<chat>`). */
  readonly key: string;
  /** Кто упал: reminder, signal, turn, interrupted, brief, insight, watch, schedule, alert… */
  readonly source: string;
  /** Что и где упало, одной строкой. */
  readonly where: string;
  /** Причина. Секреты вырезаются здесь, длина ограничена. */
  readonly reason: string;
  /** На каком шаге, если известно. */
  readonly step?: string | null;
  /** Что уже сделано: черновик ответа, прогресс источников, путь к журналу. */
  readonly done?: string | null;
  /**
   * Не будить раньше (мс эпохи): модель не ответит до сброса лимита провайдера, и
   * пробуждение не должно сгореть на том же лимите.
   */
  readonly notBefore?: number | null;
};

export type AgentWakeRow = {
  readonly id: string;
  readonly key: string;
  readonly source: string;
  readonly where: string;
  readonly reason: string;
  readonly step: string | null;
  readonly done: string | null;
  readonly at: number;
  readonly attempts: number;
  readonly nextAttemptAt: number;
};

/** Исход попытки разбудить: "owned" — строка принята в чат владельца, иначе причина отказа. */
export type AgentWakeAdmit = (
  row: AgentWakeRow,
  text: string,
) => Promise<string>;

/** Сколько пробуждений одного ключа за окно: дальше упавший ход будит не агента, а Trace. */
export const MAX_WAKES_PER_KEY = 3;
export const WAKE_WINDOW_MS = 6 * 60 * 60 * 1000;
/** Отступ между пробуждениями одного ключа: 1, 5, 30 минут. */
export const WAKE_SPACING_MS = [60_000, 5 * 60_000, 30 * 60_000] as const;
/** Повтор, когда агента разбудить не удалось: 1, 5, 15 минут, дальше раз в час. */
export const WAKE_RETRY_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
] as const;
/** Сутки без пробуждения — строка уходит в Trace (Insight и сторож скажут об этом). */
export const WAKE_EXHAUST_MS = 24 * 60 * 60 * 1000;

const REASON_MAX = 1_500;
const DONE_MAX = 2_000;
const WHERE_MAX = 300;
const BUDGET_FILE = ".budget.json";

export function agentWakeDir(dir: string = dataDir()): string {
  return join(dir, "agent-wakes");
}

function cap(text: string, limit: number): string {
  const flat = text.replace(/\r/gu, "").trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

/** Вычистка текста строки пробуждения перед записью на диск и в Trace. */
export type WakeRedact = (text: string, env: NodeJS.ProcessEnv) => string;

/** Без Gate: значения ключей установки из описи и токены ботов, тем же шагом, что у Gate. */
export const redactInstallationSecrets: WakeRedact = (text, env) => {
  const liveEnv = liveTelegramEnv(env);
  const values = [
    ...secretEntriesFromEnv(liveEnv, secretKeyInventory).map(
      ({ value }) => value,
    ),
    ...allTelegramBotTokens(liveEnv).filter(isSecretValue),
  ];
  return redactSecretValues(text, values).replaceAll(
    "<redacted>",
    "[REDACTED]",
  );
};

function writeRow(dir: string, row: AgentWakeRow): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${row.id}.json`);
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(row)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}

/**
 * Ошибка без живого хода: строка пробуждения агента. Никогда не бросает — место ошибки не
 * должно падать из-за неё; не записалось — остаётся `agent.error` в Trace и строка в журнале.
 * Возвращает id строки или null.
 */
export function wakeAgent(
  input: AgentWakeInput,
  {
    dir = dataDir(),
    now = Date.now(),
    env = process.env,
    redact = redactInstallationSecrets,
  }: {
    dir?: string;
    now?: number;
    env?: NodeJS.ProcessEnv;
    redact?: WakeRedact;
  } = {},
): string | null {
  const id = `${String(now).padStart(14, "0")}-${randomUUID().slice(0, 8)}`;
  const row: AgentWakeRow = {
    id,
    key: cap(input.key, 200),
    source: cap(input.source, 40),
    where: cap(redact(input.where, env), WHERE_MAX),
    reason: cap(redact(input.reason, env), REASON_MAX),
    step: input.step ? cap(redact(input.step, env), WHERE_MAX) : null,
    done: input.done ? cap(redact(input.done, env), DONE_MAX) : null,
    at: now,
    attempts: 0,
    nextAttemptAt:
      typeof input.notBefore === "number" && Number.isFinite(input.notBefore)
        ? Math.max(now, input.notBefore)
        : now,
  };
  let written = true;
  try {
    writeRow(agentWakeDir(dir), row);
  } catch (error) {
    written = false;
    console.error("[agent-wake] wake row not written:", error);
  }
  appendTrace(
    {
      kind: "agent",
      name: "error",
      source: row.source,
      data: {
        key: row.key,
        source: row.source,
        where: row.where,
        reason: cap(row.reason, 500),
        ...(row.step === null ? {} : { step: row.step }),
        wakeId: written ? id : null,
      },
    },
    { dir },
  );
  return written ? id : null;
}

/**
 * Сбой экрана по нажатию владельца — меню, мастер, `/stop`, `/compact`, `/new`, `/update`
 * (ADR-0040, W1897: «ошибки возвращаются, и будят агента»). Причина уходит агенту строкой
 * пробуждения, а экран показывает владельцу `screenHandedText` — без текста сбоя (W1900).
 * Никогда не бросает.
 */
export function wakeOnScreenFailure(
  screen: string,
  error: unknown,
  options: { step?: string; dir?: string; now?: number } = {},
): string | null {
  const reason =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : (JSON.stringify(error) ?? "unknown");
  const dir = options.dir ?? dataDir();
  const now = options.now ?? Date.now();
  const key = screenWakeKey(screen);
  // Экран рисуется часто (карточка плагина в статусе error — на каждое открытие): пока
  // прошлая строка того же экрана ждёт агента, новая не пишется, а после бюджета ключа —
  // только след в Trace. Иначе каждая отрисовка была бы ещё одним ходом агента.
  let pending: AgentWakeRow | undefined;
  let spent = false;
  try {
    pending = listAgentWakes(dir).find((row) => row.key === key);
    spent = pending === undefined && screenWakeSpent(screen, { dir, now });
  } catch (error) {
    console.error("[agent-wake] screen wake check failed, writing the row:", error);
  }
  if (pending !== undefined) return pending.id;
  if (spent) {
    appendTrace(
      {
        kind: "agent",
        name: "wake_suppressed",
        source: "screen",
        data: {
          key,
          source: "screen",
          where: `Screen «${cap(screen, 200)}» the owner pressed in Telegram`,
          reason: cap(reason, 500),
          wakes: MAX_WAKES_PER_KEY,
        },
      },
      { dir },
    );
    return null;
  }
  return wakeAgent(
    {
      key,
      source: "screen",
      where: `Screen «${screen}» the owner pressed in Telegram`,
      reason: reason === "" ? "the screen action failed" : reason,
      step: options.step ?? null,
      done: "The screen showed the owner no error, only «I'm on it — I'll answer in the chat». Answer with the result, or ask for exactly the one step the owner must take.",
    },
    { dir, now },
  );
}

function screenWakeKey(screen: string): string {
  return cap(`screen:${screen}`, 200);
}

/** Бюджет пробуждений этого экрана за окно уже потрачен: агент по нему больше не проснётся. */
export function screenWakeSpent(
  screen: string,
  { dir = dataDir(), now = Date.now() }: { dir?: string; now?: number } = {},
): boolean {
  const history = readBudget(agentWakeDir(dir), now)[screenWakeKey(screen)];
  return (history?.length ?? 0) >= MAX_WAKES_PER_KEY;
}

/** Что экран говорит владельцу, когда его сбой ушёл агенту (W1900: без текста ошибки). */
export function screenHandedText(tr: Translate): string {
  return tr(
    "I'm on it — I'll answer in the chat.",
    "Занялась этим — отвечу в чате.",
  );
}

/**
 * Сбой экрана — агенту, а владельцу — что сказать. Пока агент может проснуться, экран обещает
 * ответ в чате. Бюджет ключа потрачен — агент уже получил этот сбой и больше не проснётся,
 * поэтому экран не обещает нового ответа.
 */
export function handScreenFailure(
  screen: string,
  error: unknown,
  tr: Translate,
  options: { step?: string; dir?: string; now?: number } = {},
): string {
  const id = wakeOnScreenFailure(screen, error, options);
  return id === null && screenWakeSpent(screen, options)
    ? tr("I'm already on it.", "Уже занимаюсь этим.")
    : screenHandedText(tr);
}

function isRow(value: unknown): value is AgentWakeRow {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === "string" &&
    typeof row.key === "string" &&
    typeof row.source === "string" &&
    typeof row.where === "string" &&
    typeof row.reason === "string" &&
    (row.step === null || typeof row.step === "string") &&
    (row.done === null || typeof row.done === "string") &&
    typeof row.at === "number" &&
    typeof row.attempts === "number" &&
    typeof row.nextAttemptAt === "number"
  );
}

/** Строки пробуждения по порядку появления; битая строка уходит в Trace и удаляется. */
export function listAgentWakes(dir: string = dataDir()): AgentWakeRow[] {
  const folder = agentWakeDir(dir);
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  const rows: AgentWakeRow[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json") || name === BUDGET_FILE) continue;
    const file = join(folder, name);
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (isRow(parsed)) {
        rows.push(parsed);
        continue;
      }
    } catch {
      /* битая строка — ниже */
    }
    appendTrace(
      {
        kind: "agent",
        name: "wake_damaged",
        source: "bridge",
        data: { file: name },
      },
      { dir },
    );
    rmSync(file, { force: true });
  }
  return rows;
}

/** Текст системного сообщения для модели: что, где, на каком шаге, причина, что сделано. */
export function agentWakePrompt(row: AgentWakeRow, tr: Translate): string {
  const lines = [
    tr(
      "[System event: an error, not a message from the owner. The system did not tell the owner anything.]",
      "[Системное событие: ошибка, а не сообщение владельца. Владельцу система ничего не писала.]",
    ),
    `${tr("Where", "Где")}: ${row.where} (${row.source})`,
    ...(row.step === null ? [] : [`${tr("Step", "Шаг")}: ${row.step}`]),
    `${tr("Cause", "Причина")}: ${row.reason}`,
    ...(row.done === null
      ? []
      : [`${tr("Already done", "Что уже сделано")}: ${row.done}`]),
    tr(
      "Figure it out yourself: retry, work around or fix it with your tools. Before repeating a write that may already have happened, check its result first. The owner gets only what the task was for, in plain words (for example the poster itself after the retry) — not the failure: no words about an error, a breakage, a repair or a retry, no raw error text, ids or log lines, no «Fix» button and no question whether to fix it. If the owner has to act (a login, a payment, a decision), ask for exactly that. Nothing useful for the owner (an internal repair, already handled) — answer exactly <!-- iva:none -->.",
      "Разберись сама: повтори, обойди или почини своими инструментами. Перед повтором записи, которая могла уже случиться, сначала проверь её результат. Владелец получает только то, ради чего была задача, простыми словами (например, саму афишу после повтора), — не сбой: ни слова об ошибке, поломке, починке или повторе, без сырого текста ошибки, id и строк журнала, без кнопки «Починить» и без вопроса, чинить ли. Если нужен шаг владельца (вход, оплата, решение), попроси ровно его. Полезного владельцу нет (починка внутри, уже сделано) — ответь ровно <!-- iva:none -->.",
    ),
  ];
  return lines.join("\n");
}

/** Начало диапазона `update_id` пробуждений по ошибке. */
const AGENT_WAKE_UPDATE_IDS = 2 ** 52 + 2 ** 33;

/**
 * `update_id` системного сообщения: помощники занимают 2^52 + 24 бита, отложенные команды —
 * 2^52 + 2^32 + 32 бита, пробуждения по ошибке — следующий диапазон, 2^52 + 2^33 + 32 бита.
 * Мост кладёт его и в `message_id` (`scripts/poller/main.ts`).
 */
export function agentWakeUpdateId(id: string): number {
  const hash = createHash("sha256").update(id).digest("hex").slice(0, 8);
  return AGENT_WAKE_UPDATE_IDS + parseInt(hash, 16);
}

type WakeTurnAuth = {
  readonly authenticator?: string;
  readonly attributes?: Readonly<Record<string, unknown>> | null;
} | null;

/**
 * Ход-пробуждение по ошибке: сообщение в чате владельца, которое собрал мост из строки
 * пробуждения (`message_id` в диапазоне `agentWakeUpdateId`). Настоящий Telegram таких
 * номеров не выдаёт. Только этот ход видит «Незакрытые провалы» (ADR-0040, W1897): ответы
 * Brief, Watch, Insight, напоминаний и обычного чата уходят владельцу, и сбоев в них нет.
 */
export function isAgentWakeTurn(
  ctx?: { readonly session?: { readonly auth?: { readonly current?: WakeTurnAuth } | null } | null } | null,
): boolean {
  const current = ctx?.session?.auth?.current;
  if (current?.authenticator !== "telegram-webhook") return false;
  const raw = current.attributes?.message_id;
  const id = typeof raw === "string" && /^\d{1,16}$/u.test(raw) ? Number(raw) : raw;
  return (
    typeof id === "number" &&
    Number.isSafeInteger(id) &&
    id >= AGENT_WAKE_UPDATE_IDS &&
    id < AGENT_WAKE_UPDATE_IDS + 2 ** 32
  );
}

type Budget = Record<string, number[]>;

function readBudget(folder: string, now: number): Budget {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(folder, BUDGET_FILE), "utf8"));
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return {};
  const budget: Budget = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!Array.isArray(value)) continue;
    const recent = value.filter(
      (at): at is number =>
        typeof at === "number" && at <= now && now - at < WAKE_WINDOW_MS,
    );
    if (recent.length > 0) budget[key] = recent;
  }
  return budget;
}

function writeBudget(folder: string, budget: Budget): void {
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = join(folder, BUDGET_FILE);
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(budget)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(tmp, file);
  } catch (error) {
    console.error("[agent-wake] wake budget not written:", error);
  }
}

export type DrainResult = {
  admitted: number;
  retried: number;
  suppressed: number;
  exhausted: number;
};

function trace(dir: string, name: string, row: AgentWakeRow, extra = {}): void {
  appendTrace(
    {
      kind: "agent",
      name,
      source: row.source,
      data: {
        key: row.key,
        source: row.source,
        where: row.where,
        wakeId: row.id,
        ...extra,
      },
    },
    { dir },
  );
}

/**
 * Bridge будит агента по каждой созревшей строке. Принятая строка удаляется; не принятая
 * ждёт повтора с отступом; сутки без пробуждения или исчерпанный лимит ключа — только Trace.
 */
export async function drainAgentWakes({
  admit,
  tr,
  dir = dataDir(),
  now = Date.now,
  log = console.error,
}: {
  admit: AgentWakeAdmit;
  tr: Translate;
  dir?: string;
  now?: () => number;
  log?: (...args: unknown[]) => void;
}): Promise<DrainResult> {
  const result: DrainResult = {
    admitted: 0,
    retried: 0,
    suppressed: 0,
    exhausted: 0,
  };
  const rows = listAgentWakes(dir);
  if (rows.length === 0) return result;
  const folder = agentWakeDir(dir);
  const budget = readBudget(folder, now());
  let budgetChanged = false;
  for (const row of rows) {
    const at = now();
    if (row.nextAttemptAt > at) continue;
    const file = join(folder, `${row.id}.json`);
    const history = budget[row.key] ?? [];
    if (history.length >= MAX_WAKES_PER_KEY) {
      rmSync(file, { force: true });
      trace(dir, "wake_suppressed", row, {
        reason: cap(row.reason, 500),
        wakes: history.length,
      });
      log(`agent-wake: ${row.key} suppressed after ${history.length} wakes`);
      result.suppressed += 1;
      continue;
    }
    const last = history.at(-1);
    if (last !== undefined) {
      const spacing =
        WAKE_SPACING_MS[
          Math.min(history.length - 1, WAKE_SPACING_MS.length - 1)
        ];
      if (at < last + spacing) {
        writeRow(folder, { ...row, nextAttemptAt: last + spacing });
        continue;
      }
    }
    let failure: string;
    try {
      const outcome = await admit(row, agentWakePrompt(row, tr));
      if (outcome === "owned") {
        rmSync(file, { force: true });
        budget[row.key] = [...history, at];
        budgetChanged = true;
        trace(dir, "wake_admitted", row);
        result.admitted += 1;
        continue;
      }
      failure = outcome;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    const attempts = row.attempts + 1;
    if (at - row.at >= WAKE_EXHAUST_MS) {
      rmSync(file, { force: true });
      trace(dir, "wake_exhausted", row, { attempts, error: cap(failure, 300) });
      log(
        `agent-wake: ${row.key} not woken for a day, left in the Trace: ${failure}`,
      );
      result.exhausted += 1;
      continue;
    }
    const delay =
      WAKE_RETRY_MS[Math.min(attempts - 1, WAKE_RETRY_MS.length - 1)];
    writeRow(folder, { ...row, attempts, nextAttemptAt: at + delay });
    trace(dir, "wake_retry", row, { attempts, error: cap(failure, 300) });
    log(`agent-wake: ${row.key} wake attempt ${attempts} failed: ${failure}`);
    result.retried += 1;
  }
  if (budgetChanged) writeBudget(folder, budget);
  return result;
}
