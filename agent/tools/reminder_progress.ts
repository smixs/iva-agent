import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  recordReminderEffect,
  readReminderProgress,
  saveReminderSourceProgress,
} from "../lib/reminder-progress.ts";

const text = z.string().min(1).max(500);

const ACTION_FIELDS = {
  read: ["reminderId"],
  source: ["reminderId", "source", "status", "cursor", "note"],
  effect: ["reminderId", "key", "note"],
} as const satisfies Record<string, readonly string[]>;

const REQUIRED_FIELDS = {
  read: ["reminderId"],
  source: ["reminderId", "source", "status"],
  effect: ["reminderId", "key"],
} as const satisfies Record<keyof typeof ACTION_FIELDS, readonly string[]>;

type ReminderProgressToolInput =
  | { action: "read"; reminderId: string }
  | {
      action: "source";
      reminderId: string;
      source: string;
      status: "done" | "pending" | "failed";
      cursor?: string;
      note?: string;
    }
  | { action: "effect"; reminderId: string; key: string; note?: string };

// Провод требует плоский объект в корне (scripts/tool-wire-schema.test.ts): oneOf
// отвергают провайдеры. Правила по action - здесь же, тем же zod до execute.
const inputSchema = z
  .strictObject({
    action: z.enum(["read", "source", "effect"]),
    reminderId: text.optional().describe("reminder id, required"),
    source: text.optional().describe("source: checked source"),
    status: z
      .enum(["done", "pending", "failed"])
      .optional()
      .describe("source: source status"),
    cursor: text.optional().describe("source: checked up to"),
    key: text.optional().describe("effect: idempotency key"),
    note: text.optional().describe("source/effect: note"),
  })
  .superRefine((value, ctx) => {
    const allowed: readonly string[] = ACTION_FIELDS[value.action];
    for (const key of Object.keys(value)) {
      if (key === "action" || allowed.includes(key)) continue;
      if ((value as Record<string, unknown>)[key] === undefined) continue;
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: `Field ${key} is not allowed for action=${value.action}`,
      });
    }
    for (const key of REQUIRED_FIELDS[value.action]) {
      if ((value as Record<string, unknown>)[key] !== undefined) continue;
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: `Invalid input: ${key} is required for action=${value.action}`,
      });
    }
  });

function reminderTurn(ctx: unknown): boolean {
  const session = (
    ctx as {
      session?: {
        auth?: {
          current?: {
            authenticator?: string;
            attributes?: Record<string, unknown> | null;
          } | null;
          initiator?: {
            authenticator?: string;
            attributes?: Record<string, unknown> | null;
          } | null;
        } | null;
      };
    }
  )?.session;
  return [session?.auth?.current, session?.auth?.initiator].some(
    (auth) =>
      auth?.authenticator === "iva-bearer" &&
      (auth.attributes?.iva_turn === "reminder" ||
        auth.attributes?.iva_turn === "signal"),
  );
}

export default defineTool({
  description:
    "Сохранить или прочитать durable прогресс напоминания между прерванными ходами: source — отметка источника и cursor «докуда проверено», effect — завершённое внешнее действие по идемпотентному ключу, read — текущее состояние.",
  inputSchema,
  async execute(raw, ctx) {
    const input = raw as ReminderProgressToolInput;
    if (!reminderTurn(ctx))
      return {
        ok: false,
        error: "reminder_progress is available only inside a reminder turn",
      };
    if (input.action === "read") {
      const progress = await readReminderProgress(input.reminderId);
      return { ok: true, progress };
    }
    if (input.action === "source") {
      const progress = await saveReminderSourceProgress(input.reminderId, {
        source: input.source,
        status: input.status,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.note === undefined ? {} : { note: input.note }),
      });
      return {
        ok: true,
        source: progress.sources[input.source],
      };
    }
    const result = await recordReminderEffect(input.reminderId, {
      key: input.key,
      ...(input.note === undefined ? {} : { note: input.note }),
    });
    return {
      ok: true,
      key: input.key,
      alreadyRecorded: result.alreadyRecorded,
    };
  },
});
