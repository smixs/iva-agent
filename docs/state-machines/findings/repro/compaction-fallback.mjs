// Повтор находки свода D-C1 (docs/state-machines/FINDINGS.md): сбой или отмена
// модели-пересказчика молча заменяет историю сессии грубой выжимкой.
//
// Гоняет НАСТОЯЩИЙ runToolLoop (packages/iva-core/src/tool-loop.ts) и compactMessages
// (compaction.ts). Подменён только пакет `ai` — заглушкой specs/limit-compaction-ai-stub.mjs
// (той же, что у specs/limit-compaction-replay.mjs); код iva-core не меняется.
//
// Запуск: node docs/state-machines/findings/repro/compaction-fallback.mjs  (Node 23.6+)
// Вывод: строка "FINDING <id>: …" — находка есть на коде, "HOLDS <id>: …" — нет.
// Выход 1, если хоть одна находка есть (как replay-*.ts в delivery-auth-hooks), иначе 0.
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../..");
const stubUrl = pathToFileURL(
  path.join(root, "specs/limit-compaction-ai-stub.mjs"),
).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "ai")
      return { url: stubUrl, format: "module", shortCircuit: true };
    return next(specifier, context);
  },
});
const core = (file) =>
  pathToFileURL(path.join(root, "packages/iva-core/src", file)).href;
const { runToolLoop } = await import(core("tool-loop.ts"));
const { COMPACTION_CHECKPOINT_MARKER } = await import(core("compaction.ts"));

let found = 0;
const report = (ok, id, words) => {
  if (!ok) found += 1;
  console.log(`${ok ? "HOLDS" : "FINDING"} ${id}: ${words}`);
};

// Сценарий заглушки: модель хода отвечает "ok", пересказчик ведёт себя по `summarizer`.
let summarizer = null;
globalThis.__aiStub = {
  streamText: () => ({ text: "ok", finishReason: "stop" }),
  generateText: (opts) => summarizer(opts),
};

// История: прошлый пересказ (факт в середине) + 40 сообщений по ~1 000 знаков; факт
// каждого сообщения — в его конце (FACT-MSG-nnn).
function history() {
  const prior = `PRIOR-HEAD ${"a".repeat(600)} PRIOR-MIDDLE-FACT ${"b".repeat(600)} PRIOR-TAIL`;
  const msgs = [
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

async function turn(abortController) {
  const step = {
    model: {},
    contextWindowTokens: 200_000,
    compactionThresholdTokens: 8_000,
  };
  return runToolLoop({
    sessionId: "repro_fallback",
    turnId: "turn_0",
    messages: history(),
    systemPrompt: "",
    broker: { listTools: async () => [] },
    grant: { abortController, token: "repro" },
    brokerUrl: "http://127.0.0.1:0",
    compaction: { compactionEpoch: 0 },
    resolveStepModel: async () => step, // свёртка перед шагом: tool-loop.ts:270-316
    maxSteps: 2,
    emit: () => {},
  });
}

function lost(messages) {
  const text = messages
    .map((m) =>
      typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    )
    .join("\n");
  const missing = [];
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
    `summarizer threw; history replaced by deterministic summary=${l.fallback}; prior checkpoint middle fact kept=${l.priorFact}; ` +
      `message facts gone from history ${l.missing.length} of 40` +
      (l.missing.length ? ` (${l.missing[0]}..${l.missing.at(-1)})` : "") +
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
    `stop during pre-step compaction; history replaced by deterministic summary=${l.fallback}; prior middle fact kept=${l.priorFact}; ` +
      `message facts gone ${l.missing.length} of 40; turn finishReason=${res.finishReason}`,
  );
}

// Контроль: пересказчик ответил — выжимки нет.
{
  summarizer = () =>
    Promise.resolve({ text: "GOOD-SUMMARY PRIOR-MIDDLE-FACT" });
  const res = await turn(new AbortController());
  const l = lost(res.messages);
  console.log(
    `CONTROL summarizer ok: deterministic summary=${l.fallback}, prior fact in summary=${l.priorFact}`,
  );
}

process.exitCode = found > 0 ? 1 : 0;
