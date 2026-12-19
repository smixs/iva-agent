// «Незакрытые провалы» — то, что агент видит в ходе-пробуждении по ошибке
// (agent/instructions/40-open-failures.ts, только этот ход), и то, что утренний Brief отдаёт
// агенту пробуждением, если сбой ещё не передан (`markHanded`). Два источника: таблица фактов расписаний и таблица
// напоминаний. T20 напоминания не трогает, но общий источник обязан видеть и их провалы:
// сработавшая за сутки строка напоминания с причиной (error) считается открытой.
//
// Провал расписания закрыт, когда есть более поздний успешный запуск того же имени или
// владелец/агент закрыл его через `iva jobs ack <name>`. Суточного окна у него нет: непочиненный
// сбой называется каждый день до починки (ADR-0020), пока строка жива в jobs.json (ротация 7
// дней). Повторам в коде здесь места нет: открытый провал — это состояние, а не событие.
import { recordAlert } from "../../packages/alert-state/index.ts";
import { dataDir } from "./data-dir.ts";
import { jobFactsFile, readFactsSync, type JobFact } from "./job-facts.ts";
import { jobState } from "./job-state.ts";
import {
  commandFile,
  list,
  reminderFile,
  type Reminder,
} from "./reminder-store.ts";
import { isLiveSchedule } from "./schedule-table.ts";

/** Окно провала напоминания: строку разовой напоминалки уборка снимает через сутки. */
export const OPEN_FAILURES_WINDOW_MS = 24 * 60 * 60 * 1000;

export type OpenFailure = {
  readonly source: "job" | "reminder";
  readonly name: string;
  readonly at: number;
  readonly reason: string;
};

function byTime(left: OpenFailure, right: OpenFailure): number {
  return left.at - right.at;
}

export function openJobFailures(facts: readonly JobFact[]): OpenFailure[] {
  const names = [...new Set(facts.map((fact) => fact.name))].filter(
    isLiveSchedule,
  );
  const failures: OpenFailure[] = [];
  for (const name of names) {
    const latest = jobState(name, { facts }).last;
    if (!latest || latest.ok || latest.acked) continue;
    failures.push({
      source: "job",
      name,
      at: latest.finishedAt,
      reason: latest.error ?? "провал без причины",
    });
  }
  return failures.sort(byTime);
}

export function openReminderFailures(
  reminders: readonly Reminder[],
  now: number,
): OpenFailure[] {
  // Та же мера провала, что у раздела напоминаний в `iva doctor`: строка сработала и
  // назвала причину (не доехала или ход пробуждения упал). Закрывать её нечем: следующее
  // срабатывание перезапишет error, а разовую строку уборка снимет через сутки.
  const failures: OpenFailure[] = [];
  for (const row of reminders) {
    // Провал хода — открытый провал и тогда, когда запасной текст дошёл (delivered=true):
    // Ива обязана видеть свой сбой следующим ходом. Чистый отказ доставки — delivered=false.
    // Брошенное срабатывание (delivered=null, error=REMINDER_ABANDONED) молча повторяется
    // до 3 попыток и попадает сюда только после 3 неудач (когда delivered станет false).
    if (row.delivered !== false && !(row.error ?? "").startsWith("agent turn ")) continue;
    if (row.error === null || row.error.length === 0) continue;
    if (row.firedAt === null) continue;
    if (now - row.firedAt > OPEN_FAILURES_WINDOW_MS) continue;
    failures.push({
      source: "reminder",
      name: `reminder-${row.id}`,
      at: row.firedAt,
      reason: row.error,
    });
  }
  return failures.sort(byTime);
}

export function openFailuresFrom(
  facts: readonly JobFact[],
  reminders: readonly Reminder[],
  now: number,
): OpenFailure[] {
  return [
    ...openJobFailures(facts),
    ...openReminderFailures(reminders, now),
  ].sort(byTime);
}

async function readAllReminders(dir: string): Promise<Reminder[]> {
  const [reminders, commands] = await Promise.all([
    list(reminderFile(dir)),
    list(commandFile(dir)),
  ]);
  return [...reminders, ...commands];
}

/** Чтение для хода: факты обязательны (битый файл — явная ошибка), напоминания и команды рядом. */
export async function openFailures({
  dir = dataDir(),
  now = Date.now(),
  readReminders,
}: {
  readonly dir?: string;
  readonly now?: number;
  readonly readReminders?: () => Promise<readonly Reminder[]>;
} = {}): Promise<OpenFailure[]> {
  const facts = readFactsSync(jobFactsFile(dir));
  const reminders = await (readReminders ?? (() => readAllReminders(dir)))();
  return openFailuresFrom(facts, reminders, now);
}

/** Строка сбоя: так её видит Brief и так её помечает пробуждение по событию. */
export function failureLine(
  failure: Pick<OpenFailure, "source" | "name" | "reason">,
): string {
  return `${failure.source} ${failure.name}: ${failure.reason}`;
}

/** Ключ отметки «сбой передан агенту»: запись дросселя Alert `unfixed:<строка>`. */
export function handedKey(line: string): string {
  return `unfixed:${line.slice(0, 160)}`;
}

/**
 * Отметка «сбой передан агенту», одна на строку сбоя (W1897). Её ставит пробуждение по
 * событию (напоминание, ход расписания, Watch) и сам Brief; Brief по отмеченной строке второй
 * раз не будит, пока не пройдёт его срок повтора. Не записалась — false: Brief отдаст сбой
 * агенту ещё раз, это лишний ход, а не потеря.
 */
export function markHanded(
  dir: string,
  line: string,
  now: number = Date.now(),
): boolean {
  return recordAlert(dir, handedKey(line), line, now);
}

/** Потолки блока для промпта: сотни провалов по 100k знаков раздували ход (T30 №7). */
const MAX_FAILURE_LINES = 20;
const MAX_FAILURE_FIELD = 200;

function capped(value: string): string {
  return value.length > MAX_FAILURE_FIELD
    ? `${value.slice(0, MAX_FAILURE_FIELD)}…`
    : value;
}

function line(failure: OpenFailure): string {
  const when = new Date(failure.at).toISOString();
  if (failure.source === "reminder")
    return `- Напоминание ${failure.name}: ${when}, ${failure.reason}`;
  return `- Расписание ${failure.name}: ${when}, ${failure.reason} (закрыть: iva jobs ack ${failure.name})`;
}

/**
 * Источник провалов не читается: битую таблицу агент получает текстом, а не исключением
 * в ход. Он умеет bash и write_file, поэтому чинить её — его работа; хода, который
 * молча падает из-за одной испорченной строки JSON, в этой схеме быть не должно.
 */
export function brokenFailureSourceMarkdown(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return [
    "## Незакрытые провалы",
    OPEN_FAILURES_RULE,
    `- Источник провалов не читается: ${reason}. Почини сама (прочитать файл, вернуть массив строк).`,
  ].join("\n");
}

/**
 * Провалы — работа агента, а не новость для владельца (ADR-0040, W1899): ни Brief, ни Watch,
 * ни Insight, ни ответ в чате их владельцу не называют и «Починить?» не спрашивают.
 */
export const OPEN_FAILURES_RULE =
  "Это твоя работа, а не новость для владельца: разбери и почини сама (повтори, обойди, поправь). Владельцу о провалах не пиши — ни в обзоре, ни в ответе, без кнопки «Починить» и вопроса «починить?»; ему только полезный итог задачи. Нужен его шаг (вход, оплата, решение) — попроси ровно его.";

/** Блок для промпта; провалов нет — пустая строка (инструкция тогда пустая). */
export function openFailuresMarkdown(failures: readonly OpenFailure[]): string {
  if (failures.length === 0) return "";
  const shown = failures.slice(0, MAX_FAILURE_LINES).map((failure) =>
    line({
      ...failure,
      name: capped(failure.name),
      reason: capped(failure.reason),
    }),
  );
  if (failures.length > MAX_FAILURE_LINES)
    shown.push(
      `- … и ещё ${failures.length - MAX_FAILURE_LINES} провалов (полный список: последняя строка по имени в data/jobs.json с ok false и acked false)`,
    );
  return ["## Незакрытые провалы", OPEN_FAILURES_RULE, ...shown].join("\n");
}
