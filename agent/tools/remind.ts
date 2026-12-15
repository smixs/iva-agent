import { randomBytes } from "node:crypto";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { notificationChat } from "../../packages/notification-chat/index.ts";
import { ownerTimeZone } from "../lib/reminder-time.ts";
import {
  add,
  list,
  remove,
  ReminderNotFoundError,
  type ReminderChat,
} from "../lib/reminder-store.ts";
import {
  addFieldsRefusal,
  planSchedule,
  removeFieldsRefusal,
  unknownIdRefusal,
} from "../lib/reminder-refusal.ts";
import {
  chatOfTurn,
  describeReminder,
  schedulerStatus,
  toolFailure,
  type ReminderView,
  type SchedulerStatus,
} from "../lib/reminder-tool.ts";
import { formatZoned } from "../lib/zoned-time.ts";

export type RemindAdded = {
  readonly ok: true;
  readonly reminder: ReminderView;
  readonly now: string;
  readonly scheduler: SchedulerStatus;
};

export type RemindListed = {
  readonly ok: true;
  readonly count: number;
  readonly now: string;
  readonly timezone: string;
  readonly reminders: readonly ReminderView[];
  readonly scheduler: SchedulerStatus;
};

export type RemindRemoved = {
  readonly ok: true;
  readonly removed: { readonly id: string; readonly text: string };
};

export type RemindFailure = { readonly ok: false; readonly error: string };

export type RemindAnswer = (
  RemindAdded | RemindListed | RemindRemoved | RemindFailure
) & { readonly warning?: string };

type Input = {
  readonly action: "add" | "list" | "remove";
  readonly text?: string;
  readonly content?: string;
  readonly at?: string;
  readonly cron?: string;
  readonly id?: string;
};

async function addReminder(
  input: Input,
  tz: string,
  nowMs: number,
  chat: ReminderChat | null,
): Promise<RemindAdded | RemindFailure> {
  if (input.content !== "text" && input.content !== "task")
    return {
      ok: false,
      error:
        'add needs content: "text" to send the text, "task" to execute it at the due time. Example: ' +
        JSON.stringify({
          action: "add",
          content: "text",
          text: input.text ?? "Call the clinic",
          ...(input.cron === undefined
            ? { at: input.at ?? "in 30m" }
            : { cron: input.cron }),
        }),
    };
  const refusal = addFieldsRefusal(input, nowMs, tz);
  if (refusal !== null) return { ok: false as const, error: refusal };
  // Напоминание возвращается туда, где его попросили (чат и тема хода). Без Telegram-хода
  // остаётся чат владельца из настроек - и тогда он обязан быть.
  if (chat === null && !notificationChat(process.env))
    return {
      ok: false as const,
      error:
        "no owner chat: set TELEGRAM_DIGEST_CHAT_ID or TELEGRAM_ALLOWED_USER_IDS",
    };
  const planned = planSchedule(input, nowMs, tz);
  if ("refusal" in planned)
    return { ok: false as const, error: planned.refusal };
  const row = await add({
    id: `r-${randomBytes(3).toString("hex")}`,
    // addFieldsRefusal пропускает только вызов с text.
    text: input.text ?? "",
    content: input.content,
    chat,
    ...planned,
  });
  return {
    ok: true as const,
    reminder: describeReminder(row, tz),
    now: formatZoned(nowMs, tz),
    scheduler: schedulerStatus(nowMs, tz),
  };
}

async function listReminders(tz: string, nowMs: number): Promise<RemindListed> {
  const rows = await list();
  return {
    ok: true as const,
    count: rows.length,
    now: formatZoned(nowMs, tz),
    timezone: tz,
    reminders: rows.map((row) => describeReminder(row, tz)),
    scheduler: schedulerStatus(nowMs, tz),
  };
}

async function removeReminder(
  input: Input,
): Promise<RemindRemoved | RemindFailure> {
  if (input.id === undefined)
    return { ok: false as const, error: removeFieldsRefusal(input) };
  try {
    const row = await remove(input.id);
    return { ok: true as const, removed: { id: row.id, text: row.text } };
  } catch (error) {
    if (!(error instanceof ReminderNotFoundError)) throw error;
    return { ok: false as const, error: unknownIdRefusal(input.id) };
  }
}

export default defineTool({
  description:
    "Напоминания: add (content, text, at или cron), list, remove (id). " +
    "Совместимый вход к schedule. Для переноса, run_now и команд используй schedule. " +
    "Читай скилл scheduling; время считает код, сообщи next_run_at.",
  inputSchema: z.object({
    action: z
      .enum(["add", "list", "remove"])
      .describe("Что сделать: поставить, показать список, снять"),
    content: z
      .enum(["text", "task"])
      .optional()
      .catch(undefined)
      .describe(
        "add: обязательно text — прислать текст сразу в срок, task — выполнить задание одним ходом",
      ),
    text: z
      .string()
      .min(1)
      .max(2000)
      .optional()
      .describe(
        "add: готовый текст напоминания для content=text; самодостаточное задание на срок для content=task",
      ),
    at: z
      .string()
      .optional()
      .describe(
        'add, разовое: "in 30m", "in 1h 30m", "14:30", "2026-09-14 09:00" (в зоне пользователя) или ISO-момент со смещением',
      ),
    cron: z
      .string()
      .optional()
      .describe(
        'add, повторяющееся: cron-выражение из 5 полей в зоне пользователя, например "0 9 * * 1-5"',
      ),
    id: z.string().optional().describe("remove: id из списка"),
  }),
  async execute(raw, ctx): Promise<RemindAnswer> {
    // Некоторые модели заполняют неиспользуемые поля пробелами.
    const input = { ...raw };
    const blank: string[] = [];
    for (const key of ["at", "cron", "id"] as const) {
      if (input[key]?.trim() !== "") continue;
      delete input[key];
      blank.push(key);
    }

    const tz = ownerTimeZone();
    const nowMs = Date.now();
    let answer: RemindAnswer;
    try {
      switch (input.action) {
        case "add":
          answer = await addReminder(input, tz, nowMs, chatOfTurn(ctx));
          break;
        case "list":
          answer = await listReminders(tz, nowMs);
          break;
        case "remove":
          answer = await removeReminder(input);
          break;
      }
    } catch (error) {
      answer = toolFailure(error);
    }
    if (!blank.length) return answer;
    return {
      ...answer,
      warning: `Ignored blank fields: ${blank.join(", ")}. Omit unused fields next time.`,
    };
  },
});
