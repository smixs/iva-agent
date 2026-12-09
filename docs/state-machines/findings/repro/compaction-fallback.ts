// Повтор находки свода D-C1 (docs/state-machines/FINDINGS.md): сбой или отмена
// модели-пересказчика молча заменяет историю сессии грубой выжимкой.
//
// Гоняет НАСТОЯЩИЙ runToolLoop (packages/iva-core/src/tool-loop.ts) и compactMessages
// (compaction.ts). Подменён только пакет `ai` — заглушкой specs/limit-compaction-ai-stub.ts
// (той же, что у specs/limit-compaction-replay.ts); код iva-core не меняется.
//
// Запуск: node docs/state-machines/findings/repro/compaction-fallback.ts  (Node 23.6+)
// Вывод: строка "FINDING <id>: …" — находка есть на коде, "HOLDS <id>: …" — нет.
// Выход 1, если хоть одна находка есть (как replay-*.ts в delivery-auth-hooks), иначе 0.
import type { ModelMessage } from "ai";
import { registerHooks } from "node:module";
import type { ToolLoopStepModel } from "../../../../packages/iva-core/src/tool-loop.ts";
import type { AiStub } from "../../../../specs/limit-compaction-ai-stub.ts";

const stubUrl = new URL(
  "../../../../specs/limit-compaction-ai-stub.ts",
  import.meta.url,
).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "ai")
      return { url: stubUrl, format: "module-typescript", shortCircuit: true };
    return next(specifier, context);
  },
});
// Импорт после хука: tool-loop.ts и compaction.ts должны получить заглушку `ai`.
const { runToolLoop } =
  await import("../../../../packages/iva-core/src/tool-loop.ts");
const { COMPACTION_CHECKPOINT_MARKER } =
  await import("../../../../packages/iva-core/src/compaction.ts");
// Модель, брокер и грант хода заглушка `ai` не трогает: им хватает пустых объектов.
const fake = <T>(value: object) => value as T;

let found = 0;
const report = (ok: boolean, id: string, words: string) => {
  if (!ok) found += 1;
  console.log(`${ok ? "HOLDS" : "FINDING"} ${id}: ${words}`);
};

// Сценарий заглушки: модель хода отвечает "ok", пересказчик ведёт себя по `summarizer`.
let summarizer: AiStub["generateText"] = () =>
  Promise.reject(new Error("summarizer is not set"));
const stub: AiStub = {
  streamText: () => ({ text: "ok", finishReason: "stop" }),
  generateText: (opts) => summarizer(opts),
};
Object.assign(globalThis, { __aiStub: stub });

// История: прошлый пересказ (факт в середине) + 40 сообщений по ~1 000 знаков; факт
// каждого сообщения — в его конце (FACT-MSG-nnn).
function history(): ModelMessage[] {
  const prior = `PRIOR-HEAD ${"a".repeat(600)} PRIOR-MIDDLE-FACT ${"b".repeat(600)} PRIOR-TAIL`;
  const msgs: ModelMessage[] = [
    { role: "user", content: COMPACTION_CHECKPOINT_MARKER },
    { role: "assistant", content: prior },
  ];
  for (let i = 1; i <= 40; i++) {
    const id = `MSG-${String(i).padStart(3, "0")}`;
    msgs.push({
      role: i % 2 ? "user" : "assistant",
      content: `${id} ${"y".repeat(960)} FACT-${id}`,
    });
  }
  msgs.push({ role: "user", content: "NEW-QUESTION" });
  return msgs;
}

async function turn(abortController: AbortController) {
  const step: ToolLoopStepModel = {
    model: fake({}),
    contextWindowTokens: 200_000,
    compactionThresholdTokens: 8_000,
  };
  return runToolLoop({
    sessionId: "repro_fallback",
    turnId: "turn_0",
    messages: history(),
    systemPrompt: "",
    broker: fake({ listTools: () => Promise.resolve([]) }),
    grant: fake({ abortController, token: "repro" }),
    brokerUrl: "http://127.0.0.1:0",
    compaction: { compactionEpoch: 0 },
    resolveStepModel: () => Promise.resolve(step), // свёртка перед шагом: tool-loop.ts:270-316
    maxSteps: 2,
    emit: () => {},
  });
}

function lost(messages: readonly ModelMessage[]) {
  const text = messages
    .map((m) =>
      typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    )
    .join("\n");
  const missing: string[] = [];
  for (let i = 1; i <= 40; i++) {
    const id = `MSG-${String(i).padStart(3, "0")}`;
    if (!text.includes(`FACT-${id}`)) missing.push(id);
  }
  return {
    fallback: text.includes("deterministic summary"),
    priorFact: text.includes("PRIOR-MIDDLE-FACT"),
    missing,
  };
}

// C1a. Пересказчик падает (429, перегрузка, таймаут): автоматическая свёртка идёт с
// allowFallback по умолчанию (compaction.ts:374), ошибка глотается (:448-451), историю
// заменяет deterministicFallbackSummary (:265-283, :454-457) — первые 260 знаков каждого
// сообщения, пока не наберётся 8 000.
{
  summarizer = () => Promise.reject(new Error("529 overloaded"));
  const res = await turn(new AbortController());
  const l = lost(res.messages);
  report(
    !(l.fallback && (!l.priorFact || l.missing.length > 0)),
    "SummarizerFailureKeepsHistory",
    `summarizer threw; history replaced by deterministic summary=${String(l.fallback)}; prior checkpoint middle fact kept=${String(l.priorFact)}; ` +
      `message facts gone from history ${String(l.missing.length)} of 40` +
      (l.missing.length
        ? ` (${l.missing[0]}..${l.missing.at(-1) ?? ""})`
        : "") +
      `; turn finishReason=${res.finishReason}`,
  );
}

// C1b. Владелец жмёт «Стоп», пока идёт пересказ перед шагом: abortSignal хода уходит в
// generateText (tool-loop.ts:288-293), отказ глотается так же — история заменяется выжимкой.
{
  const ac = new AbortController();
  summarizer = (opts) =>
    new Promise((_, reject) => {
      opts.abortSignal?.addEventListener(
        "abort",
        () => reject(new Error("aborted")),
        { once: true },
      );
      setTimeout(() => ac.abort(), 10);
    });
  const res = await turn(ac);
  const l = lost(res.messages);
  report(
    !(l.fallback && (!l.priorFact || l.missing.length > 0)),
    "CancelDuringCompactionKeepsHistory",
    `stop during pre-step compaction; history replaced by deterministic summary=${String(l.fallback)}; prior middle fact kept=${String(l.priorFact)}; ` +
      `message facts gone ${String(l.missing.length)} of 40; turn finishReason=${res.finishReason}`,
  );
}

// Контроль: пересказчик ответил — выжимки нет.
{
  summarizer = () =>
    Promise.resolve({ text: "GOOD-SUMMARY PRIOR-MIDDLE-FACT" });
  const res = await turn(new AbortController());
  const l = lost(res.messages);
  console.log(
    `CONTROL summarizer ok: deterministic summary=${String(l.fallback)}, prior fact in summary=${String(l.priorFact)}`,
  );
}

process.exitCode = found > 0 ? 1 : 0;
