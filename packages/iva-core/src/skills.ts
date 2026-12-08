export { defineDynamic, defineSkill } from "./definitions.ts";
export type { SkillDefinition } from "./types.ts";

const VALID_SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

export function normalizeSkillPackage(
  input: {
    readonly name?: string;
    readonly files?: Readonly<Record<string, string | Uint8Array>>;
    readonly [k: string]: unknown;
  },
) {
  const name = typeof input.name === "string" ? input.name : "";
  if (!VALID_SKILL_NAME.test(name) || name.includes("..")) {
    throw new Error(`Invalid skill name: ${name}`);
  }
  for (const filePath of Object.keys(input.files ?? {})) {
    if (
      filePath === "SKILL.md" ||
      filePath.startsWith("/") ||
      filePath.includes("\\") ||
      /^[A-Za-z]:/u.test(filePath) ||
      filePath.split("/").some((p) => p === "" || p === "." || p === "..")
    ) {
      throw new Error(`Invalid skill file path: ${filePath}`);
    }
  }
  return input;
}
