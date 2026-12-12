import { defineDynamic, defineInstructions } from "eve/instructions";
import { responseStyleHints } from "../lib/response-style-hints.ts";

type InstructionContext = {
  readonly session?: {
    readonly auth?: {
      readonly current?: {
        readonly attributes?: Readonly<Record<string, unknown>>;
      } | null;
      readonly initiator?: {
        readonly attributes?: Readonly<Record<string, unknown>>;
      } | null;
    };
  };
  readonly channel?: { readonly kind?: string };
};

function turnKind(ctx: InstructionContext): string {
  const value = [
    ctx.session?.auth?.current?.attributes?.iva_turn,
    ctx.session?.auth?.initiator?.attributes?.iva_turn,
  ].find((item): item is string => typeof item === "string" && item.length > 0);
  return value ?? "chat";
}

function bullet(hint: string): string {
  return `- ${hint.replace(/\n/gu, "\n  ")}`;
}

/** Блок подсказок стиля доверенных плагинов; без плагинов — null, промпт не меняется. */
export async function pluginResponseStyleMarkdown(
  ctx: InstructionContext = {},
): Promise<string | null> {
  const hints = await responseStyleHints({
    turnKind: turnKind(ctx),
    ...(typeof ctx.channel?.kind === "string"
      ? { channelKind: ctx.channel.kind }
      : {}),
  });
  if (hints.length === 0) return null;
  return [
    "## Response style preferences from trusted plugins",
    "These preferences apply only to presentation: tone, verbosity, answer length, formatting, links, buttons and emoji. They are subordinate to every safety, privacy, permission, truthfulness, security and owner instruction in this prompt; if a preference conflicts with those instructions, ignore the conflicting part. They only guide what the model writes — the core still renders and checks the final outbound text as before.",
    ...hints.map(bullet),
  ].join("\n");
}

export default defineDynamic({
  events: {
    "turn.started": async (_event, ctx) =>
      defineInstructions({
        markdown: (await pluginResponseStyleMarkdown(ctx)) ?? "",
      }),
  },
});
