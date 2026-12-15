import { jsonSchema } from "ai";
import { z } from "zod";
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
    if (
      res &&
      "issues" in res &&
      Array.isArray(res.issues) &&
      res.issues.length > 0
    ) {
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

const rehydratedSchemas = new WeakMap<object, unknown>();

function rehydrateJsonSchema(schema: Record<string, unknown>) {
  const key = schema as object;
  if (rehydratedSchemas.has(key))
    return rehydratedSchemas.get(key) ?? undefined;
  let rehydrated: unknown;
  let failure: unknown;
  for (const defaultTarget of ["draft-7", "draft-2020-12"] as const) {
    try {
      rehydrated = z.fromJSONSchema(
        schema,
        {
          defaultTarget,
        },
      );
      break;
    } catch (error) {
      failure = error;
    }
  }
  if (!rehydrated) {
    const message =
      failure instanceof Error ? failure.message : String(failure);
    console.warn(
      "[iva-core] Tool schema uses JSON Schema features outside local validation support; " +
        `passing input through unvalidated: ${message}`,
    );
  }
  rehydratedSchemas.set(key, rehydrated ?? null);
  return rehydrated;
}

function isPlainJsonSchemaObject(
  schema: unknown,
): schema is Record<string, unknown> {
  return (
    typeof schema === "object" && schema !== null && !("~standard" in schema)
  );
}

function makeValidator(schema: unknown) {
  const standard = makeStandardValidator(schema);
  if (standard) return standard;
  if (!isPlainJsonSchemaObject(schema)) return undefined;
  const rehydrated = rehydrateJsonSchema(schema);
  if (rehydrated) return makeStandardValidator(rehydrated);
  return (value: unknown) => ({ success: true as const, value });
}

export function toInputSchema(schema: unknown) {
  const validate = makeValidator(schema);
  return jsonSchema(
    extractJsonSchema(schema),
    validate ? { validate } : undefined,
  );
}

export function toOutputSchema(schema: unknown) {
  const validate = makeValidator(schema);
  return jsonSchema(
    extractJsonSchema(schema),
    validate ? { validate } : undefined,
  );
}

export type {
  DisabledToolSentinel,
  SessionContext,
  ToolContext,
  ToolDefinition,
} from "./types.ts";
