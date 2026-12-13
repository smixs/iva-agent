import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  authorityPhase,
  issueOwnerActionGrant,
  isValidOwnerActionKind,
  listOwnerActionGrants,
  OWNER_ACTION_WINDOWS,
  OwnerActionOriginError,
  OwnerActionStoreError,
  revokeOwnerActionGrant,
} from "../lib/owner-action-auth.ts";

const windowSchema = z.enum(OWNER_ACTION_WINDOWS);

const conditionsSchema = z
  .strictObject({
    window: windowSchema.optional(),
    windows: z.array(windowSchema).min(1).optional(),
    startHour: z.number().int().min(0).max(23).optional(),
    endHour: z.number().int().min(0).max(23).optional(),
    context: z.string().min(1).max(500).optional(),
    timeZone: z.string().min(1).max(120).optional(),
  })
  .optional();

export default defineTool({
  description:
    "Управление подтверждёнными полномочиями владельца на внешние записывающие действия (ADR-0039): issue — выдать полномочие (только из личного chat-хода владельца), revoke — отозвать немедленно (только из chat-хода владельца), list — показать текущие полномочия и их фазы.",
  inputSchema: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("list"),
    }),
    z.object({
      action: z.literal("issue"),
      externalAction: z
        .string()
        .min(1)
        .max(120)
        .refine((v) => isValidOwnerActionKind(v), {
          message:
            "Unsupported externalAction; use e.g. telegram:send, telegram:reply, telegram:forward, telegram:edit, telegram:delete, telegram:react, telegram:mark_read, telegram:send_file, mail:send, mail:reply, or external:<connection>:<tool>",
        }),
      target: z.string().min(1).max(500),
      expiresAt: z.string().min(1).max(120),
      conditions: conditionsSchema,
      note: z.string().min(1).max(500).optional(),
    }),
    z.object({
      action: z.literal("revoke"),
      id: z.string().min(1).max(120),
    }),
  ]),
  async execute(input, ctx) {
    try {
      if (input.action === "list") {
        const nowMs = Date.now();
        const grants = await listOwnerActionGrants();
        return {
          ok: true,
          grants: grants.map((grant) => ({
            ...grant,
            phase: authorityPhase(grant, nowMs),
          })),
        };
      }
      if (input.action === "issue") {
        const grant = await issueOwnerActionGrant(
          {
            action: input.externalAction,
            target: input.target,
            expiresAt: input.expiresAt,
            ...(input.conditions === undefined
              ? {}
              : { conditions: input.conditions }),
            ...(input.note === undefined ? {} : { note: input.note }),
          },
          ctx,
        );
        return {
          ok: true,
          grant,
          phase: authorityPhase(grant, Date.now()),
        };
      }
      const revoked = await revokeOwnerActionGrant(input.id, ctx);
      return {
        ok: true,
        grant: revoked,
        phase: authorityPhase(revoked, Date.now()),
      };
    } catch (error) {
      if (
        error instanceof OwnerActionOriginError ||
        error instanceof OwnerActionStoreError
      ) {
        return { ok: false, error: error.message };
      }
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },
});
