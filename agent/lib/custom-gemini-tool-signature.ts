import type {
  LanguageModelV4StreamPart,
  SharedV4ProviderMetadata,
} from "@ai-sdk/provider";
import type { LanguageModelMiddleware } from "ai";

const GOOGLE_OPENAI_BASE =
  "https://generativelanguage.googleapis.com/v1beta/openai";
const SIGNATURE_SCOPE = "ivaGeminiContinuation";

export function geminiToolSignatureMiddleware(
  baseURL: string,
  modelId: string,
): LanguageModelMiddleware | undefined {
  if (baseURL !== GOOGLE_OPENAI_BASE || !modelId.startsWith("gemini-")) return;

  function scopedMetadata(
    metadata: SharedV4ProviderMetadata | undefined,
  ): SharedV4ProviderMetadata | undefined {
    const signature =
      metadata?.ivaCustom?.thoughtSignature ??
      metadata?.["iva-custom"]?.thoughtSignature;
    if (typeof signature !== "string" || signature.length === 0)
      return metadata;
    return {
      ...metadata,
      [SIGNATURE_SCOPE]: { modelId, signature },
    };
  }

  return {
    specificationVersion: "v4",
    transformParams({ params }) {
      return Promise.resolve({
        ...params,
        prompt: params.prompt.map((message) => {
          if (message.role !== "assistant") return message;
          return {
            ...message,
            content: message.content.map((part) => {
              if (part.type !== "tool-call") return part;
              const scope = part.providerOptions?.[SIGNATURE_SCOPE];
              if (
                scope?.modelId !== modelId ||
                typeof scope.signature !== "string"
              )
                return part;
              // The compatible SDK captures under its provider name, but its
              // Gemini serializer reads this Google-specific namespace.
              return {
                ...part,
                providerOptions: {
                  ...part.providerOptions,
                  google: {
                    ...part.providerOptions?.google,
                    thoughtSignature: scope.signature,
                  },
                },
              };
            }),
          };
        }),
      });
    },
    async wrapGenerate({ doGenerate }) {
      const result = await doGenerate();
      return {
        ...result,
        content: result.content.map((part) =>
          part.type === "tool-call"
            ? {
                ...part,
                providerMetadata: scopedMetadata(part.providerMetadata),
              }
            : part,
        ),
      };
    },
    async wrapStream({ doStream }) {
      const result = await doStream();
      return {
        ...result,
        stream: result.stream.pipeThrough(
          new TransformStream<
            LanguageModelV4StreamPart,
            LanguageModelV4StreamPart
          >({
            transform(part, controller) {
              controller.enqueue(
                part.type === "tool-call"
                  ? {
                      ...part,
                      providerMetadata: scopedMetadata(part.providerMetadata),
                    }
                  : part,
              );
            },
          }),
        ),
      };
    },
  };
}
