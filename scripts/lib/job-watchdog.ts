// Дневной сторож (T20 п.4): если за сутки есть провалы расписаний, а агент ни разу не
// проснулся (wake падал или хода не было), владелец получает одно сообщение в сутки.
// Политик и повторов в коде нет: состояние одного сообщения — lastSentAt в
// data/jobs-watchdog.json, а само сообщение отправляет дневное расписание.
// Провал — последний факт имени по состоянию Job (agent/lib/job-state.ts, через
// openJobFailures, общий с Brief и ходом агента). Брони расписаний сторож не читает и не пишет.
import { readFileSync } from "node:fs";
import { writeFileAtomicSync } from "#lib/fs-atomic.ts";
import {
  jobFactsFile,
  latestFact,
  readFactsSync,
  type JobFact,
} from "#lib/job-facts.ts";
import {
  OPEN_FAILURES_WINDOW_MS,
  openJobFailures,
  type OpenFailure,
} from "#lib/open-failures.ts";
import type { Translate } from "./job-wake.ts";
import { wakeAgent, type AgentWakeInput } from "#lib/agent-wake-store.ts";

export const WATCHDOG_SEND_INTERVAL_MS = 24 * 60 * 60 * 1000;

export class JobWatchdogError extends Error {}

export interface WatchdogState {
  readonly lastSentAt: number | null;
}

export function watchdogStateFile(dataDir: string): string {
  return `${dataDir}/jobs-watchdog.json`;
}

/** Нет файла — null (ещё не отправляли); битый — явная ошибка, а не «никогда». */
export function readWatchdogState(file: string): WatchdogState | null {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new JobWatchdogError(
      `${file} unreadable: ${(error as Error).message}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new JobWatchdogError(
      `${file} damaged (invalid JSON): ${(error as Error).message}`,
    );
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    ((parsed as WatchdogState).lastSentAt !== null &&
      !Number.isSafeInteger((parsed as WatchdogState).lastSentAt))
  )
    throw new JobWatchdogError(`${file} is not a watchdog state`);
  return { lastSentAt: (parsed as WatchdogState).lastSentAt };
}

/**
 * Состоявшийся ход агента ПОСЛЕ этого момента: ответ (в том числе пустой или отложенный до утра
 * Brief — `empty` с признаком `deferred`: ход ночью был, агент жив), а не провал.
 * Сравнение идёт с временем провала, а не с суточным окном: ход, который был до провала,
 * о нём ничего не знал, а на следующем суточном тике провал уже выпадал из окна — и
 * страховка не уходила никогда (проверка T20, раунд 3).
 */
export function agentTurnSeen(
  facts: readonly JobFact[],
  since: number,
): boolean {
  return facts.some(
    (fact) =>
      fact.wake !== null &&
      fact.wake.status !== "failed" &&
      // Ход с записанной причиной (ответ не доехал) состоявшимся не считается: владелец
      // его не видел, значит страховка ещё нужна.
      fact.wake.error === null &&
      fact.wake.at >= since,
  );
}

/**
 * Агент не проснулся разобрать провал: сам он не может, поэтому владельцу — только просьба о
 * действии без текста ошибки (W1900, ADR-0040). Что упало и почему — строкой пробуждения
 * (`watchdogFailureReport`): она дождётся агента.
 */
export function watchdogMessage(tr: Translate): string {
  return tr(
    "I need your help: open /menu → System → Maintenance → Doctor, then send me «check the schedules».",
    "Нужна твоя помощь: открой /menu → Система → Обслуживание → Доктор и напиши мне «проверь расписания».",
  );
}

/** Что упало — для агента, а не для владельца: имя, время, причина, хвост журнала. */
export function watchdogFailureReport(
  failures: readonly OpenFailure[],
  facts: readonly JobFact[],
): string {
  return failures
    .map((failure) => {
      const when = new Date(failure.at)
        .toISOString()
        .replace("T", " ")
        .replace(/\.\d{3}Z$/u, " UTC");
      const tail = (latestFact(facts, failure.name)?.tail ?? "")
        .trim()
        .split("\n")
        .slice(-5)
        .join(" | ");
      return `${failure.name} — ${when}: ${failure.reason}${tail ? `; log tail: ${tail}` : ""}`;
    })
    .join("\n");
}

/**
 * Таблица фактов не читается: агент в этом состоянии тоже не просыпается (пробуждение
 * начинается со чтения строки), поэтому страховка обязана сказать владельцу — иначе она
 * мертва ровно там, где заведена (слепая приёмка T20). Только шаг владельца (W1900).
 */
export function watchdogUnreadableMessage(tr: Translate): string {
  return tr(
    "I need your help: open /menu → System → Maintenance → Doctor, then send me «check the schedule history».",
    "Нужна твоя помощь: открой /menu → Система → Обслуживание → Доктор и напиши мне «проверь историю расписаний».",
  );
}

/**
 * Текст к отправке или null. `facts === null` — таблица не читается: это отдельная причина
 * с тем же суточным дросселем. Дроссель проверяется первым: он один на обе причины.
 */
export function watchdogDecision({
  facts,
  now,
  lastSentAt,
  tr,
}: {
  readonly facts: readonly JobFact[] | null;
  readonly now: number;
  readonly lastSentAt: number | null;
  readonly tr: Translate;
}): string | null {
  // Окно считается только вперёд: метка из будущего (часы откатили) значит «не отправляли»,
  // иначе сторож молчал бы до той даты.
  const sentAge = lastSentAt === null ? null : now - lastSentAt;
  if (sentAge !== null && sentAge >= 0 && sentAge < WATCHDOG_SEND_INTERVAL_MS)
    return null;
  if (facts === null) return watchdogUnreadableMessage(tr);
  // Страховка — о провалах последних суток (её текст так и говорит); провал старше остаётся
  // открытым для Brief и doctor (ADR-0020), но второй страховки не будит.
  const failures = openJobFailures(facts).filter(
    (failure) => now - failure.at <= OPEN_FAILURES_WINDOW_MS,
  );
  if (failures.length === 0) return null;
  const latestFailureAt = Math.max(...failures.map((failure) => failure.at));
  if (agentTurnSeen(facts, latestFailureAt)) return null;
  return watchdogMessage(tr);
}

export interface WatchdogDeps {
  readonly dataDir: string;
  readonly tr: Translate;
  readonly send: (text: string) => Promise<boolean>;
  readonly now?: () => number;
  readonly log?: (...args: unknown[]) => void;
  readonly wake?: (input: AgentWakeInput) => unknown;
}

/** Один прогон сторожа: решить, отправить, отметить. Возвращает текст или null. */
export async function runJobWatchdog(
  deps: WatchdogDeps,
): Promise<string | null> {
  const now = (deps.now ?? Date.now)();
  const log =
    deps.log ??
    ((...args: unknown[]) => console.log(new Date().toISOString(), ...args));
  const stateFile = watchdogStateFile(deps.dataDir);
  // Ни таблица, ни собственное состояние не имеют права уронить страховку: нечитаемая
  // таблица — это её повод сработать, а испорченный дроссель восстанавливаем без времени отправки.
  let facts: JobFact[] | null = null;
  try {
    facts = readFactsSync(jobFactsFile(deps.dataDir));
  } catch (error) {
    log(
      `watchdog: facts table unreadable — ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let state: WatchdogState | null = null;
  try {
    state = readWatchdogState(stateFile);
  } catch (error) {
    // Сначала проверяем запись, восстановив файл без метки отправки. Если записать
    // нельзя, молчим, чтобы не отправить второе сообщение за сутки (T30 №6).
    const reason = error instanceof Error ? error.message : String(error);
    try {
      writeFileAtomicSync(
        stateFile,
        JSON.stringify({ lastSentAt: null }, null, 2),
        { mode: 0o600 },
      );
      log(`watchdog: state repaired — ${reason}`);
    } catch (writeError) {
      log(
        `watchdog: state unreadable and not writable, message suppressed — ${reason} ` +
          `(${writeError instanceof Error ? writeError.message : String(writeError)})`,
      );
      return null;
    }
  }
  const message = watchdogDecision({
    facts,
    now,
    lastSentAt: state?.lastSentAt ?? null,
    tr: deps.tr,
  });
  if (message === null) {
    log("watchdog: nothing to send");
    return null;
  }
  // Что упало — агенту: строка дождётся его, когда он снова сможет работать (ADR-0040).
  if (facts !== null)
    (deps.wake ?? ((input) => wakeAgent(input, { dir: deps.dataDir })))({
      key: "jobs-watchdog",
      source: "schedule",
      where:
        "Daily schedule watchdog: failed regular jobs the agent did not wake for",
      reason: watchdogFailureReport(
        openJobFailures(facts).filter(
          (failure) => now - failure.at <= OPEN_FAILURES_WINDOW_MS,
        ),
        facts,
      ),
      done: "The owner was asked only to run the Doctor from /menu → System → Maintenance and to send «check the schedules».",
    });
  const sent = await deps.send(message);
  if (!sent) {
    // Отказ транспорта — провал запуска, а не тихий возврат: точка входа обязана выйти
    // ненулём, иначе запуск сторожа записывается успешным, хотя владелец ничего не получил
    // (слепая приёмка T20 по v6). Метку не ставим: суточное окно считается от состоявшейся
    // отправки, и следующий запуск попробует снова.
    log("watchdog: message not sent — will retry on the next run");
    throw new Error(`watchdog: message not sent: ${message}`);
  }
  writeFileAtomicSync(stateFile, JSON.stringify({ lastSentAt: now }, null, 2), {
    mode: 0o600,
  });
  log(`watchdog: sent "${message}"`);
  return message;
}
