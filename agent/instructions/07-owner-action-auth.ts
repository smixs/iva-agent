import { defineDynamic, defineInstructions } from "eve/instructions";
import {
  formatOwnerActionAuthorityForPrompt,
  formatOwnerActionAuthorityRulesForPrompt,
  turnModeOf,
  type TurnAuthLike,
} from "../lib/owner-action-auth.ts";

type AuthorityInstructionContext = {
  readonly session?: {
    readonly auth?: TurnAuthLike | null;
  } | null;
};

/** Единый блок полномочий владельца на внешние действия для всех 6 режимов (chat, Reminder, Brief, Watch, Signal, Helper). */
export async function ownerActionAuthorityMarkdown(
  ctx: AuthorityInstructionContext = {},
  options: { readonly directory?: string; readonly nowMs?: number } = {},
): Promise<string> {
  return formatOwnerActionAuthorityForPrompt({
    mode: turnModeOf(ctx.session?.auth),
    ...(options.directory === undefined ? {} : { directory: options.directory }),
    ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
  });
}

export default defineDynamic({
  events: {
    "turn.started": () =>
      defineInstructions({
        markdown: formatOwnerActionAuthorityRulesForPrompt(),
      }),
  },
});
