import { jsonSchema } from "ai";
import { extractJsonSchema } from "./tool-broker.ts";

export { defineTool, isDisabledToolSentinel } from "./definitions.ts";
export { extractJsonSchema as serializeInputSchema } from "./tool-broker.ts";

interface StandardSchemaLike {
  readonly "~standard"?: {
    readonly validate?: (
      value: unknown,
    ) =>
      | { readonly value: unknown; readonly issues?: undefined }
      | { readonly issues: readonly { readonly message?: string }[] }
      | Promise<
          | { readonly value: unknown; readonly issues?: undefined }
          | { readonly issues: readonly { readonly message?: string }[] }
        >;
  };
}

function makeStandardValidator(schema: unknown) {
  const std = (schema as StandardSchemaLike | null | undefined)?.["~standard"];
  const validateFn = std?.validate;
  if (!validateFn) return undefined;
  return async (value: unknown) => {
    const res = await validateFn(value);
    if (res && "issues" in res && Array.isArray(res.issues) && res.issues.length > 0) {
      const issues = res.issues as readonly { readonly message?: string }[];
      const msg = issues.map((i) => i.message ?? "Invalid input").join("; ");
      return { success: false as const, error: new Error(msg) };
    }
    return {
      success: true as const,
      value: (res as { readonly value: unknown }).value,
    };
  };
}

export function toInputSchema(schema: unknown) {
  const validate = makeStandardValidator(schema);
  return jsonSchema(extractJsonSchema(schema), validate ? { validate } : undefined);
}

export function toOutputSchema(schema: unknown) {
  const validate = makeStandardValidator(schema);
  return jsonSchema(extractJsonSchema(schema), validate ? { validate } : undefined);
}

export type {
  DisabledToolSentinel,
  SessionContext,
  ToolContext,
  ToolDefinition,
} from "./types.ts";
