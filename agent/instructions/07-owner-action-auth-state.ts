import { defineDynamic, defineInstructions } from "eve/instructions";
import {
  formatOwnerActionAuthorityStateForPrompt,
  turnModeOf,
} from "../lib/owner-action-auth.ts";

export default defineDynamic({
  events: {
    "turn.started": async (_event, ctx) =>
      defineInstructions({
        role: "user",
        markdown: await formatOwnerActionAuthorityStateForPrompt({
          mode: turnModeOf(ctx?.session?.auth),
        }),
      }),
  },
});
