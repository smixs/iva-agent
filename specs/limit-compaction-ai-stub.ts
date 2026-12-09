// Заглушка пакета `ai` для specs/limit-compaction-replay.ts. Подставляется хуком
// загрузчика вместо настоящего `ai`, чтобы гонять настоящий код iva-core
// (tool-loop.ts, compaction.ts) без node_modules и без сети. Поведение задаёт
// сценарий через globalThis.__aiStub.
export type StubCallOptions = {
  readonly prompt?: unknown;
  readonly abortSignal?: AbortSignal;
  readonly tools?: Record<string, unknown>;
};
export type StubReply = {
  readonly text: string;
  readonly finishReason: string;
};
export type AiStub = {
  readonly streamText: (opts: StubCallOptions) => StubReply;
  readonly generateText: (opts: StubCallOptions) => Promise<{ text: string }>;
};

const ctl = (): AiStub => {
  const c = (globalThis as { __aiStub?: AiStub }).__aiStub;
  if (!c) throw new Error("ai stub: globalThis.__aiStub is not set");
  return c;
};

export function jsonSchema<T>(schema: T): T {
  return schema;
}

export function generateText(opts: StubCallOptions): Promise<{ text: string }> {
  return ctl().generateText(opts);
}

export function streamText(opts: StubCallOptions) {
  const { text, finishReason } = ctl().streamText(opts);
  return {
    // Настоящий fullStream — асинхронный поток; заглушка держит ту же очерёдность.
    // eslint-disable-next-line @typescript-eslint/require-await
    fullStream: (async function* parts() {
      if (text) yield { type: "text-delta", text };
    })(),
    finishReason: Promise.resolve(finishReason),
    usage: Promise.resolve({ inputTokens: 0, outputTokens: 0 }),
    response: Promise.resolve({ messages: [] }),
  };
}
