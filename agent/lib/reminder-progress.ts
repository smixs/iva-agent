// Durable progress of a reminder task across interrupted turns. The model owns the
// meaning of source names and cursors; this module owns only the deterministic seam:
// one JSON document, atomic replacement, a lock around read-modify-write, and merge
// rules that never let one source erase another.
import { join } from "node:path";
import { dataDir } from "./data-dir.ts";
import {
  acquireLock,
  loadJsonStrict,
  releaseLock,
  saveJsonAtomic,
} from "./json-store.ts";

export type ReminderSourceStatus = "done" | "pending" | "failed";

export interface ReminderSourceProgress {
  readonly status: ReminderSourceStatus;
  /** Метка «докуда проверено» в терминах самого источника: id, timestamp или offset. */
  readonly cursor: string;
  readonly note?: string;
  readonly updatedAt: string;
}

export interface ReminderEffectProgress {
  readonly note?: string;
  readonly recordedAt: string;
}

export interface ReminderProgress {
  readonly schemaVersion: 1;
  readonly reminderId: string;
  readonly updatedAt: string;
  readonly sources: Readonly<Record<string, ReminderSourceProgress>>;
  readonly effects: Readonly<Record<string, ReminderEffectProgress>>;
}

type ProgressTable = {
  readonly schemaVersion: 1;
  readonly reminders: Record<string, ReminderProgress>;
};

export const reminderProgressFile = (directory = dataDir()): string =>
  join(directory, "reminder-progress.json");

const EMPTY_TABLE: ProgressTable = { schemaVersion: 1, reminders: {} };
const SHORT = 500;
/** Сколько последних ключей внешних действий держать на строку: cursor источника уже ушёл вперёд, старые ключи нужны только как ближняя защита от повтора. */
export const REMINDER_PROGRESS_EFFECTS_KEEP = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > SHORT)
    throw new Error(
      `${name} must be a non-empty string of at most ${SHORT} characters`,
    );
  return value;
}

function failMissingCursor(source: string): never {
  throw new Error(`source ${source} has no cursor for its unchecked gap`);
}

function optionalNote(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return nonEmpty(value, "note");
}

function validSource(value: unknown, name: string): ReminderSourceProgress {
  if (!isRecord(value)) throw new Error(`source ${name} must be an object`);
  if (
    value.status !== "done" &&
    value.status !== "pending" &&
    value.status !== "failed"
  )
    throw new Error(`source ${name} has unsupported status`);
  return {
    status: value.status,
    cursor: nonEmpty(value.cursor, `source ${name} cursor`),
    ...(value.note === undefined ? {} : { note: optionalNote(value.note) }),
    updatedAt: nonEmpty(value.updatedAt, `source ${name} updatedAt`),
  };
}

function pruneEffects(
  effects: Record<string, ReminderEffectProgress>,
): Record<string, ReminderEffectProgress> {
  const entries = Object.entries(effects)
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => {
      const byTime = left.entry[1].recordedAt.localeCompare(
        right.entry[1].recordedAt,
      );
      return byTime === 0 ? left.index - right.index : byTime;
    })
    .map(({ entry }) => entry);
  return Object.fromEntries(entries.slice(-REMINDER_PROGRESS_EFFECTS_KEEP));
}

function validProgress(value: unknown, id: string): ReminderProgress {
  if (!isRecord(value) || !isRecord(value.sources) || !isRecord(value.effects))
    throw new Error(`reminder progress ${id} must have sources and effects`);
  const sources: Record<string, ReminderSourceProgress> = {};
  for (const [name, source] of Object.entries(value.sources))
    sources[name] = validSource(source, name);
  const effects: Record<string, ReminderEffectProgress> = {};
  for (const [key, effect] of Object.entries(value.effects)) {
    if (!isRecord(effect)) throw new Error(`effect ${key} must be an object`);
    effects[key] = {
      ...(effect.note === undefined ? {} : { note: optionalNote(effect.note) }),
      recordedAt: nonEmpty(effect.recordedAt, `effect ${key} recordedAt`),
    };
  }
  return {
    schemaVersion: 1,
    reminderId: id,
    updatedAt: nonEmpty(value.updatedAt, "updatedAt"),
    sources,
    effects: pruneEffects(effects),
  };
}

function validTable(value: unknown): ProgressTable {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    !isRecord(value.reminders)
  )
    throw new Error("unsupported reminder progress format");
  const reminders: Record<string, ReminderProgress> = {};
  for (const [id, progress] of Object.entries(value.reminders))
    reminders[id] = validProgress(progress, id);
  return { schemaVersion: 1, reminders };
}

async function readTable(file: string): Promise<ProgressTable> {
  return validTable(await loadJsonStrict(file, EMPTY_TABLE));
}

async function mutateReminderProgress(
  reminderId: string,
  directory: string,
  update: (progress: ReminderProgress) => ReminderProgress,
): Promise<ReminderProgress> {
  const id = nonEmpty(reminderId, "reminderId");
  const file = reminderProgressFile(directory);
  const lock = `${file}.lock`;
  const token = await acquireLock(lock);
  try {
    const table = await readTable(file);
    const now = new Date().toISOString();
    const current =
      table.reminders[id] ??
      ({
        schemaVersion: 1,
        reminderId: id,
        updatedAt: now,
        sources: {},
        effects: {},
      } satisfies ReminderProgress);
    const next = update(current);
    const validated = validProgress({ ...next, updatedAt: now }, id);
    await saveJsonAtomic(
      file,
      {
        schemaVersion: 1,
        reminders: { ...table.reminders, [id]: validated },
      },
      { mode: 0o600 },
    );
    return validated;
  } finally {
    releaseLock(lock, token);
  }
}

/** Убрать прогресс строк, которых уже нет в таблице напоминаний; вызывается под чисткой строки. */
export async function sweepReminderProgress(
  keepIds: ReadonlySet<string>,
  directory = dataDir(),
): Promise<void> {
  const file = reminderProgressFile(directory);
  const lock = `${file}.lock`;
  const token = await acquireLock(lock);
  try {
    const table = await readTable(file);
    const kept = Object.fromEntries(
      Object.entries(table.reminders).filter(([id]) => keepIds.has(id)),
    );
    if (Object.keys(kept).length === Object.keys(table.reminders).length)
      return;
    await saveJsonAtomic(
      file,
      { schemaVersion: 1, reminders: kept },
      { mode: 0o600 },
    );
  } finally {
    releaseLock(lock, token);
  }
}

/** Прочитать сохранённый прогресс строки; отсутствие файла или строки — null. */
export async function readReminderProgress(
  reminderId: string,
  directory = dataDir(),
): Promise<ReminderProgress | null> {
  const table = await readTable(reminderProgressFile(directory));
  return table.reminders[reminderId] ?? null;
}

/**
 * Слить отметку одного источника. Провал не затирает прежний cursor: именно он и есть
 * граница пропуска, с которой следующий ход обязан продолжить проверку источника.
 */
export async function saveReminderSourceProgress(
  reminderId: string,
  input: {
    readonly source: string;
    readonly status: ReminderSourceStatus;
    readonly cursor?: string;
    readonly note?: string;
  },
  directory = dataDir(),
): Promise<ReminderProgress> {
  const source = nonEmpty(input.source, "source");
  const cursor =
    input.cursor === undefined ? undefined : nonEmpty(input.cursor, "cursor");
  const note = optionalNote(input.note);
  return mutateReminderProgress(reminderId, directory, (progress) => {
    const now = new Date().toISOString();
    const previous = progress.sources[source];
    const next: ReminderSourceProgress = {
      status: input.status,
      // У failed без нового cursor граница остаётся прежней; без неё записывать
      // провал нельзя: следующий ход не узнал бы, где начинается пропуск.
      cursor:
        input.status === "failed"
          ? (cursor ?? previous?.cursor ?? failMissingCursor(source))
          : (cursor ?? failMissingCursor(source)),
      ...(note === undefined ? {} : { note }),
      updatedAt: now,
    };
    return {
      ...progress,
      sources: { ...progress.sources, [source]: next },
    };
  });
}

/** Записать завершённое внешнее действие по идемпотентному ключу. Повтор не переписывает факт. */
export async function recordReminderEffect(
  reminderId: string,
  input: { readonly key: string; readonly note?: string },
  directory = dataDir(),
): Promise<{
  readonly progress: ReminderProgress;
  readonly alreadyRecorded: boolean;
}> {
  const key = nonEmpty(input.key, "effect key");
  const note = optionalNote(input.note);
  let alreadyRecorded = false;
  const progress = await mutateReminderProgress(
    reminderId,
    directory,
    (current) => {
      if (current.effects[key] !== undefined) {
        alreadyRecorded = true;
        return current;
      }
      return {
        ...current,
        effects: {
          ...current.effects,
          [key]: {
            ...(note === undefined ? {} : { note }),
            recordedAt: new Date().toISOString(),
          },
        },
      };
    },
  );
  return { progress, alreadyRecorded };
}

export type ReminderProgressBatchItem =
  | {
      readonly kind: "source";
      readonly source: string;
      readonly status: ReminderSourceStatus;
      readonly cursor?: string;
      readonly note?: string;
    }
  | {
      readonly kind: "effect";
      readonly key: string;
      readonly note?: string;
    };

/**
 * Атомарно применить пачку отметок source/effect под одним файловым замком.
 * Если любой элемент невалиден (например, нет cursor у источника), на диск не
 * записывается ни один пункт: частичной полу-записи не бывает.
 */
export async function applyReminderProgressBatch(
  reminderId: string,
  updates: readonly ReminderProgressBatchItem[],
  directory = dataDir(),
): Promise<{
  readonly progress: ReminderProgress;
  readonly sourcesApplied: number;
  readonly effectsApplied: number;
  readonly alreadyRecordedKeys: readonly string[];
}> {
  // Предварительная проверка полей до захвата замка.
  const normalized = updates.map((item) => {
    if (item.kind === "source") {
      return {
        kind: "source" as const,
        source: nonEmpty(item.source, "source"),
        status: item.status,
        cursor: item.cursor === undefined ? undefined : nonEmpty(item.cursor, "cursor"),
        note: optionalNote(item.note),
      };
    }
    return {
      kind: "effect" as const,
      key: nonEmpty(item.key, "effect key"),
      note: optionalNote(item.note),
    };
  });

  let sourcesApplied = 0;
  let effectsApplied = 0;
  const alreadyRecordedKeys: string[] = [];

  const progress = await mutateReminderProgress(reminderId, directory, (current) => {
    const now = new Date().toISOString();
    const sources: Record<string, ReminderSourceProgress> = { ...current.sources };
    const effects: Record<string, ReminderEffectProgress> = { ...current.effects };
    sourcesApplied = 0;
    effectsApplied = 0;
    alreadyRecordedKeys.length = 0;

    for (const item of normalized) {
      if (item.kind === "source") {
        const previous = sources[item.source];
        sources[item.source] = {
          status: item.status,
          cursor:
            item.status === "failed"
              ? (item.cursor ?? previous?.cursor ?? failMissingCursor(item.source))
              : (item.cursor ?? failMissingCursor(item.source)),
          ...(item.note === undefined ? {} : { note: item.note }),
          updatedAt: now,
        };
        sourcesApplied += 1;
      } else {
        if (effects[item.key] !== undefined) {
          alreadyRecordedKeys.push(item.key);
        } else {
          effects[item.key] = {
            ...(item.note === undefined ? {} : { note: item.note }),
            recordedAt: now,
          };
        }
        effectsApplied += 1;
      }
    }

    return {
      ...current,
      sources,
      effects,
    };
  });

  return { progress, sourcesApplied, effectsApplied, alreadyRecordedKeys };
}

/** Компактный машиночитаемый блок для следующего хода; смысл ключей остаётся за скиллом. */
export function formatReminderProgressForPrompt(
  progress: ReminderProgress,
): string {
  return JSON.stringify({
    sources: progress.sources,
    // Для возобновления достаточно ключей: note и recordedAt — журнал файла, а не вход модели.
    effects: Object.keys(progress.effects).sort(),
  });
}
