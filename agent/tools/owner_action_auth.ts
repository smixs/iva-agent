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
  type OwnerActionKind,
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

const UNSUPPORTED_EXTERNAL_ACTION =
  "Unsupported externalAction; use e.g. telegram:send, telegram:reply, telegram:forward, telegram:edit, telegram:delete, telegram:react, telegram:mark_read, telegram:send_file, mail:send, mail:reply, or external:<connection>:<tool>";

const ACTION_FIELDS = {
  list: [],
  issue: ["externalAction", "target", "expiresAt", "conditions", "note"],
  revoke: ["id"],
} as const satisfies Record<string, readonly string[]>;

const REQUIRED_FIELDS = {
  list: [],
  issue: ["externalAction", "target", "expiresAt"],
  revoke: ["id"],
} as const satisfies Record<keyof typeof ACTION_FIELDS, readonly string[]>;

type OwnerActionToolInput =
  | { action: "list" }
  | {
      action: "issue";
      externalAction: OwnerActionKind;
      target: string;
      expiresAt: string;
      conditions?: z.infer<typeof conditionsSchema>;
      note?: string;
    }
  | { action: "revoke"; id: string };

// Провод требует плоский объект в корне (scripts/tool-wire-schema.test.ts): oneOf
// отвергают провайдеры. Правила по action - здесь же, тем же zod до execute.
const inputSchema = z
  .strictObject({
    action: z.enum(["list", "issue", "revoke"]),
    externalAction: z
      .string()
      .min(1)
      .max(120)
      .refine((v) => isValidOwnerActionKind(v), {
        message: UNSUPPORTED_EXTERNAL_ACTION,
      })
      .optional()
      .describe("issue: kind of external write, e.g. telegram:send"),
    target: z
      .string()
      .min(1)
      .max(500)
      .optional()
      .describe("issue: exact recipient or object"),
    expiresAt: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe("issue: expiry time"),
    conditions: conditionsSchema,
    note: z.string().min(1).max(500).optional(),
    id: z.string().min(1).max(120).optional().describe("revoke: grant id"),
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

export default defineTool({
  description:
    "Управление подтверждёнными полномочиями владельца на внешние записывающие действия (ADR-0039): issue — выдать полномочие (только из личного chat-хода владельца), revoke — отозвать немедленно (только из chat-хода владельца), list — показать текущие полномочия и их фазы.",
  inputSchema,
  async execute(raw, ctx) {
    const input = raw as OwnerActionToolInput;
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
