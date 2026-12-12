import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  recordReminderEffect,
  readReminderProgress,
  saveReminderSourceProgress,
} from "../lib/reminder-progress.ts";

const reminderId = z.string().min(1).max(500);
const note = z.string().min(1).max(500).optional();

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
  inputSchema: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("read"),
      reminderId,
    }),
    z.object({
      action: z.literal("source"),
      reminderId,
      source: z.string().min(1).max(500),
      status: z.enum(["done", "pending", "failed"]),
      cursor: z.string().min(1).max(500).optional(),
      note,
    }),
    z.object({
      action: z.literal("effect"),
      reminderId,
      key: z.string().min(1).max(500),
      note,
    }),
  ]),
  async execute(input, ctx) {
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
