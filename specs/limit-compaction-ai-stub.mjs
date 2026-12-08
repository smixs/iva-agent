// Заглушка пакета `ai` для specs/limit-compaction-replay.mjs. Подставляется хуком
// загрузчика вместо настоящего `ai`, чтобы гонять настоящий код iva-core
// (tool-loop.ts, compaction.ts) без node_modules и без сети. Поведение задаёт
// сценарий через globalThis.__aiStub.
const ctl = () => {
  const c = globalThis.__aiStub;
  if (!c) throw new Error("ai stub: globalThis.__aiStub is not set");
  return c;
};

export function jsonSchema(schema) {
  return schema;
}

export function generateText(opts) {
  return ctl().generateText(opts);
}

export function streamText(opts) {
  const { text, finishReason } = ctl().streamText(opts);
  return {
    fullStream: (async function* parts() {
      if (text) yield { type: "text-delta", text };
    })(),
    finishReason: Promise.resolve(finishReason),
    usage: Promise.resolve({ inputTokens: 0, outputTokens: 0 }),
    response: Promise.resolve({ messages: [] }),
  };
}
