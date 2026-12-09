// Повтор контрпримеров specs/AcpCompactionRotation.tla и проверка свойств пересказа
// на НАСТОЯЩЕМ коде iva-core: packages/iva-core/src/tool-loop.ts (runToolLoop) и
// compaction.ts (compactMessages). Пакет `ai` подменяется заглушкой
// specs/limit-compaction-ai-stub.mjs через хук загрузчика Node; сам код iva-core не меняется.
//
// Запуск: node specs/limit-compaction-replay.mjs   (Node 23.6+ — снимает типы .ts сам)
// Вывод: по строке на проверку — "FINDING <id>: …" (код нарушает обещание eve)
// или "HOLDS <id>: …" (держит). Код выхода 0, если прогон дошёл до конца;
// сверку с ожиданием делает specs/limit-compaction-check.sh.
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const stubUrl = pathToFileURL(path.join(here, "limit-compaction-ai-stub.mjs")).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "ai") return { url: stubUrl, format: "module", shortCircuit: true };
    return next(specifier, context);
  },
});
const core = (file) => pathToFileURL(path.join(root, "packages/iva-core/src", file)).href;
const { runToolLoop } = await import(core("tool-loop.ts"));
const { compactMessages, COMPACTION_CHECKPOINT_MARKER } = await import(core("compaction.ts"));

const report = (ok, id, words) => console.log(`${ok ? "HOLDS" : "FINDING"} ${id}: ${words}`);
const big = (tag) => `${tag} ${"x".repeat(3995 - tag.length)}`; // 4 000 знаков ≈ 1 004 токена
const tick = () => new Promise((resolve) => setImmediate(resolve));

// Очереди поведения заглушки: ответы модели по шагам и ответы пересказчика.
const replies = [];
const summaries = [];
globalThis.__aiStub = {
  streamText: (opts) => {
    const r = replies.shift();
    if (!r) throw new Error("replay: unexpected model call");
    return typeof r === "function" ? r(opts) : r;
  },
  generateText: (opts) => {
    const h = summaries.shift();
    if (!h) throw new Error("replay: unexpected compaction call");
    return h(opts);
  },
};

function session(id) {
  const s = { id, compaction: { compactionEpoch: 0 }, messages: [], events: [] };
  s.turn = async (userText, { resolve, maxSteps = 4, tools = [] } = {}) => {
    s.messages = [...s.messages, { role: "user", content: userText }]; // server.ts:487-488
    const step = { model: {}, contextWindowTokens: 200_000, compactionThresholdTokens: 8_000 };
    const res = await runToolLoop({
      sessionId: id,
      turnId: `turn_${s.events.length}`,
      messages: s.messages,
      systemPrompt: "",
      broker: { listTools: async () => tools },
      grant: { abortController: new AbortController(), token: "replay" },
      brokerUrl: "http://127.0.0.1:0",
      compaction: s.compaction,
      resolveStepModel: resolve ?? (async () => step),
      maxSteps,
      emit: (e) => s.events.push(e),
    });
    s.messages = res.messages; // server.ts:583
    return res;
  };
  s.text = () => s.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
  return s;
}

// ── CoreKeepsNewestCheckpoint: путь TLC из AcpCompactionRotation-prestep-keeps-pending.cfg (до T2384 — FINDING)
{
  const s = session("replay_stale_checkpoint");
  for (let i = 0; i < 6; i++) s.messages.push({ role: i % 2 ? "assistant" : "user", content: big(`H${i}`) });
  // Ход 1: история выше 85 % порога -> фоновый пересказ S1 (tool-loop.ts:481-535), висит.
  let releaseBg;
  summaries.push(() => new Promise((r) => { releaseBg = () => r({ text: "S1-BACKGROUND-SUMMARY" }); }));
  replies.push({ text: "ok", finishReason: "stop" });
  await s.turn(big("T1"));
  const bgStarted = s.compaction.backgroundInFlight === true;
  // Ход 2: пока iva-core ждёт resolveStepModel (tool-loop.ts:235), фоновый пересказ готов
  // (tool-loop.ts:507-513); затем свёртка перед шагом (tool-loop.ts:270-300) -> S2.
  summaries.push(() => Promise.resolve({ text: "S2-PRESTEP-SUMMARY" }));
  replies.push({ text: "fine", finishReason: "stop" });
  const step = { model: {}, contextWindowTokens: 200_000, compactionThresholdTokens: 8_000 };
  await s.turn(big("T2"), { resolve: async () => { releaseBg(); await tick(); return step; } });
  const epochAfterT2 = s.compaction.compactionEpoch;
  const pendingAfterT2 = s.compaction.pendingSummary ?? "none";
  const staleAfterT2 = s.compaction.pendingSummary === "S1-BACKGROUND-SUMMARY" && epochAfterT2 === 1;
  // Ходы 3 и 4: ход 3 пересказ не применяет (pendingCompactedCount >= длины истории),
  // фоновой свёртки нет (tool-loop.ts:485); ход 4 применяет S1 поверх S2 (tool-loop.ts:29-64).
  replies.push({ text: "r3", finishReason: "stop" });
  await s.turn("T3 short");
  const stillPendingAfterT3 = s.compaction.pendingSummary === "S1-BACKGROUND-SUMMARY";
  replies.push({ text: "r4", finishReason: "stop" });
  await s.turn("T4 short");
  const all = s.text();
  const lost = !all.includes("S2-PRESTEP-SUMMARY") && !all.includes("T2 ") && all.includes("S1-BACKGROUND-SUMMARY");
  const ok = !(bgStarted && staleAfterT2 && lost);
  report(ok, "CoreKeepsNewestCheckpoint",
    `bg started=${bgStarted}; after T2 pendingSummary=${pendingAfterT2} while epoch=${epochAfterT2} stale=${staleAfterT2}; ` +
    `T3 left it pending=${stillPendingAfterT3}; after T4 history has S1=${all.includes("S1-BACKGROUND-SUMMARY")}, ` +
    `S2=${all.includes("S2-PRESTEP-SUMMARY")}, T2 message=${all.includes("T2 ")}, messages=${s.messages.length}`);
}

// ── LimitTurnEndsWithText: ход упирается в maxSteps (tool-loop.ts:230); модель зовёт инструмент,
//    пока он ей дан, а без инструментов пишет итог (последний шаг, tool-loop.ts:327-332, T2385).
{
  const s = session("replay_limit");
  const toolsOrText = (opts) => (Object.keys(opts.tools ?? {}).length > 0
    ? { text: "", finishReason: "tool-calls" }
    : { text: "step limit reached: partial result", finishReason: "stop" });
  replies.push(toolsOrText, toolsOrText);
  const noop = { name: "noop", description: "noop", inputSchema: { type: "object" } };
  const res = await s.turn("do the long job", { maxSteps: 2, tools: [noop] });
  const ok = res.finalText.length > 0 && res.finishReason !== "tool-calls";
  const bgAsked = s.events.some((e) => e.type === "compaction.requested");
  report(ok, "LimitTurnEndsWithText",
    `steps=${res.steps}, finishReason=${res.finishReason}, finalText=${JSON.stringify(res.finalText)}, ` +
    `message.completed events=${s.events.filter((e) => e.type === "message.completed").length}, background compaction asked=${bgAsked}`);
}

// Пересказчик-заглушка запоминает, что ему показали.
async function promptOf(messages) {
  let seen = "";
  summaries.push((opts) => { seen = String(opts.prompt ?? ""); return Promise.resolve({ text: "NEW-SUMMARY" }); });
  const res = await compactMessages({ messages, model: {}, tailBudgetTokens: 2_000 });
  return { seen, res };
}

// ── PriorCheckpointWhole: прошлый пересказ доходит до пересказчика целым
//    (eve compaction-prompt.ts:59-63, compaction.ts:370-388 на 951deb0c).
{
  const prior = `PRIOR-HEAD ${"a".repeat(4_500)} PRIOR-MIDDLE-FACT ${"b".repeat(4_500)} PRIOR-TAIL`;
  const msgs = [
    { role: "user", content: COMPACTION_CHECKPOINT_MARKER },
    { role: "assistant", content: prior },
  ];
  for (let i = 0; i < 6; i++) msgs.push({ role: i % 2 ? "assistant" : "user", content: big(`N${i}`) });
  const { seen } = await promptOf(msgs);
  const ok = seen.includes(prior);
  report(ok, "PriorCheckpointWhole",
    `prior checkpoint ${prior.length} chars; summarizer saw head=${seen.includes("PRIOR-HEAD")}, ` +
    `middle fact=${seen.includes("PRIOR-MIDDLE-FACT")}, tail=${seen.includes("PRIOR-TAIL")}; ` +
    `<previous-checkpoint> block=${JSON.stringify(((seen.match(/<previous-checkpoint>\n([^\n]*)/u) ?? [])[1] ?? "").slice(0, 24))}`);
}

// ── EveryOlderMessageSummarized: каждое сообщение старой части доходит до пересказчика
//    (eve compaction-prompt.ts:85-126 — режет текст с самых старых, сообщения не выкидывает).
{
  const msgs = [];
  for (let i = 1; i <= 300; i++) {
    const id = `MSG-${String(i).padStart(4, "0")}`;
    msgs.push({ role: i % 2 ? "user" : "assistant", content: `${id} ${"y".repeat(990)}` });
  }
  const { seen, res } = await promptOf(msgs);
  const older = res.compactedMessageCount;
  const missing = [];
  for (let i = 1; i <= older; i++) {
    const id = `MSG-${String(i).padStart(4, "0")}`;
    if (!seen.includes(id)) missing.push(id);
  }
  const keptTail = res.messages.slice(2).map((m) => String(m.content).slice(0, 8));
  report(missing.length === 0, "EveryOlderMessageSummarized",
    `older region ${older} messages; summarizer never saw ${missing.length} of them` +
    (missing.length ? ` (${missing[0]}..${missing.at(-1)})` : "") +
    `; kept tail starts at ${keptTail[0] ?? "-"}`);
}

// ── Контроль: короткая беседа — пересказчик видит всё (свойства выше выполнимы).
{
  const prior = "short prior checkpoint FACT-P";
  const msgs = [
    { role: "user", content: COMPACTION_CHECKPOINT_MARKER },
    { role: "assistant", content: prior },
  ];
  for (let i = 0; i < 6; i++) msgs.push({ role: i % 2 ? "assistant" : "user", content: `C${i} ${"z".repeat(1_400)}` });
  const { seen, res } = await promptOf(msgs);
  let ok = seen.includes(prior);
  for (let i = 0; i < res.compactedMessageCount - 2; i++) ok = ok && seen.includes(`C${i} `);
  report(ok, "ShortConversationControl",
    `older=${res.compactedMessageCount}, summarizer saw prior=${seen.includes(prior)} and all older messages=${ok}`);
}
