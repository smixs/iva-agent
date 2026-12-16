import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  applyReminderProgressBatch,
  recordReminderEffect,
  readReminderProgress,
  saveReminderSourceProgress,
  type ReminderProgressBatchItem,
} from "../lib/reminder-progress.ts";

const text = z.string().min(1).max(500);

const ACTION_FIELDS = {
  read: ["reminderId"],
  source: ["reminderId", "source", "status", "cursor", "note"],
  effect: ["reminderId", "key", "note"],
  batch: ["reminderId", "updates"],
} as const satisfies Record<string, readonly string[]>;

const REQUIRED_FIELDS = {
  read: ["reminderId"],
  source: ["reminderId", "source", "status"],
  effect: ["reminderId", "key"],
  batch: ["reminderId", "updates"],
} as const satisfies Record<keyof typeof ACTION_FIELDS, readonly string[]>;

type BatchUpdateItem = {
  kind: "source" | "effect";
  source?: string;
  status?: "done" | "pending" | "failed";
  cursor?: string;
  key?: string;
  note?: string;
};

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
  | { action: "effect"; reminderId: string; key: string; note?: string }
  | { action: "batch"; reminderId: string; updates: readonly BatchUpdateItem[] };

const batchUpdateSchema = z
  .strictObject({
    kind: z.enum(["source", "effect"]),
    source: text.optional(),
    status: z.enum(["done", "pending", "failed"]).optional(),
    cursor: text.optional(),
    key: text.optional(),
    note: text.optional(),
  })
  .superRefine((item, ctx) => {
    if (item.kind === "source") {
      if (!item.source)
        ctx.addIssue({ code: "custom", path: ["source"], message: "source is required when kind=source" });
      if (!item.status)
        ctx.addIssue({ code: "custom", path: ["status"], message: "status is required when kind=source" });
      if (item.key !== undefined)
        ctx.addIssue({ code: "custom", path: ["key"], message: "key is not allowed when kind=source" });
    } else {
      if (!item.key)
        ctx.addIssue({ code: "custom", path: ["key"], message: "key is required when kind=effect" });
      if (item.source !== undefined)
        ctx.addIssue({ code: "custom", path: ["source"], message: "source is not allowed when kind=effect" });
      if (item.status !== undefined)
        ctx.addIssue({ code: "custom", path: ["status"], message: "status is not allowed when kind=effect" });
      if (item.cursor !== undefined)
        ctx.addIssue({ code: "custom", path: ["cursor"], message: "cursor is not allowed when kind=effect" });
    }
  });

// Провод требует плоский объект в корне (scripts/tool-wire-schema.test.ts): oneOf
// отвергают провайдеры. Правила по action - здесь же, тем же zod до execute.
const inputSchema = z
  .strictObject({
    action: z.enum(["read", "source", "effect", "batch"]),
    reminderId: text.optional().describe("reminder id, required"),
    source: text.optional().describe("source: checked source"),
    status: z
      .enum(["done", "pending", "failed"])
      .optional()
      .describe("source: source status"),
    cursor: text.optional().describe("source: checked up to"),
    key: text.optional().describe("effect: idempotency key"),
    note: text.optional().describe("source/effect: note"),
    updates: z
      .array(batchUpdateSchema)
      .min(1)
      .max(50)
      .optional()
      .describe("batch: list of source/effect updates to record in one call"),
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
    "Сохранить или прочитать durable прогресс напоминания между прерванными ходами: source — отметка источника и cursor «докуда проверено», effect — завершённое внешнее действие по идемпотентному ключу, batch — пачка до 50 обновлений source/effect за один вызов, read — текущее состояние.",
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
    if (input.action === "batch") {
      const items: ReminderProgressBatchItem[] = [];
      for (const item of input.updates) {
        if (item.kind === "source" && item.source && item.status) {
          items.push({
            kind: "source",
            source: item.source,
            status: item.status,
            ...(item.cursor === undefined ? {} : { cursor: item.cursor }),
            ...(item.note === undefined ? {} : { note: item.note }),
          });
        } else if (item.kind === "effect" && item.key) {
          items.push({
            kind: "effect",
            key: item.key,
            ...(item.note === undefined ? {} : { note: item.note }),
          });
        }
      }
      const res = await applyReminderProgressBatch(input.reminderId, items);
      return {
        ok: true,
        applied: res.sourcesApplied + res.effectsApplied,
        sourcesApplied: res.sourcesApplied,
        effectsApplied: res.effectsApplied,
        ...(res.alreadyRecordedKeys.length > 0
          ? { alreadyRecordedKeys: res.alreadyRecordedKeys }
          : {}),
      };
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
