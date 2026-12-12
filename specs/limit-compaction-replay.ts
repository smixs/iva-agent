// Повтор контрпримеров specs/AcpCompactionRotation.tla и проверка свойств пересказа
// на НАСТОЯЩЕМ коде iva-core: packages/iva-core/src/tool-loop.ts (runToolLoop) и
// compaction.ts (compactMessages). Пакет `ai` подменяется заглушкой
// specs/limit-compaction-ai-stub.ts через хук загрузчика Node; сам код iva-core не меняется.
//
// Запуск: node specs/limit-compaction-replay.ts   (Node 23.6+ — снимает типы .ts сам)
// Вывод: по строке на проверку — "FINDING <id>: …" (код нарушает обещание eve)
// или "HOLDS <id>: …" (держит). Код выхода 0, если прогон дошёл до конца;
// сверку с ожиданием делает specs/limit-compaction-check.sh.
import type { ModelMessage } from "ai";
import { registerHooks } from "node:module";
import type {
  RunToolLoopResult,
  SessionCompactionState,
  ToolLoopStepModel,
} from "../packages/iva-core/src/tool-loop.ts";
import type { AiStub, StubCallOptions } from "./limit-compaction-ai-stub.ts";

const stubUrl = new URL("limit-compaction-ai-stub.ts", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "ai")
      return { url: stubUrl, format: "module-typescript", shortCircuit: true };
    return next(specifier, context);
  },
});
// Импорт после хука: tool-loop.ts и compaction.ts должны получить заглушку `ai`.
const { runToolLoop } = await import("../packages/iva-core/src/tool-loop.ts");
const { compactMessages, COMPACTION_CHECKPOINT_MARKER, COMPACTION_RESUMPTION_MESSAGE } =
  await import("../packages/iva-core/src/compaction.ts");

const report = (ok: boolean, id: string, words: string) =>
  console.log(`${ok ? "HOLDS" : "FINDING"} ${id}: ${words}`);
const big = (tag: string) => `${tag} ${"x".repeat(3995 - tag.length)}`; // 4 000 знаков ≈ 1 004 токена
const tick = () => new Promise((resolve) => setImmediate(resolve));
const textOf = (m: ModelMessage) =>
  typeof m.content === "string" ? m.content : JSON.stringify(m.content);
// Модель, брокер и грант хода заглушка `ai` не трогает: им хватает пустых объектов.
const fake = <T>(value: object) => value as T;

// Очереди поведения заглушки: ответы модели по шагам и ответы пересказчика.
type Reply = ReturnType<AiStub["streamText"]> | AiStub["streamText"];
type Summarizer = AiStub["generateText"];
const replies: Reply[] = [];
const summaries: Summarizer[] = [];
const stub: AiStub = {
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
Object.assign(globalThis, { __aiStub: stub });

type ReplayTool = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
};

type Session = {
  id: string;
  compaction: SessionCompactionState;
  messages: ModelMessage[];
  events: { readonly type: string }[];
  turn: (
    userText: string,
    opts?: {
      resolve?: () => Promise<ToolLoopStepModel>;
      maxSteps?: number;
      tools?: readonly ReplayTool[];
    },
  ) => Promise<RunToolLoopResult>;
  text: () => string;
};

function session(id: string): Session {
  const s: Session = {
    id,
    compaction: { compactionEpoch: 0 },
    messages: [],
    events: [],
    turn: async (userText, { resolve, maxSteps = 4, tools = [] } = {}) => {
      s.messages = [...s.messages, { role: "user", content: userText }]; // server.ts:487-488
      const step: ToolLoopStepModel = {
        model: fake({}),
        contextWindowTokens: 200_000,
        compactionThresholdTokens: 8_000,
      };
      const res = await runToolLoop({
        sessionId: id,
        turnId: `turn_${String(s.events.length)}`,
        messages: s.messages,
        systemPrompt: "",
        broker: fake({ listTools: () => Promise.resolve(tools) }),
        grant: fake({
          abortController: new AbortController(),
          token: "replay",
        }),
        brokerUrl: "http://127.0.0.1:0",
        compaction: s.compaction,
        resolveStepModel: resolve ?? (() => Promise.resolve(step)),
        maxSteps,
        emit: (e) => s.events.push(e),
      });
      s.messages = res.messages; // server.ts:583
      return res;
    },
    text: () => s.messages.map(textOf).join("\n"),
  };
  return s;
}

// ── CoreKeepsNewestCheckpoint: путь TLC из AcpCompactionRotation-prestep-keeps-pending.cfg (до T2384 — FINDING)
{
  const s = session("replay_stale_checkpoint");
  for (let i = 0; i < 6; i++)
    s.messages.push({
      role: i % 2 ? "assistant" : "user",
      content: big(`H${String(i)}`),
    });
  // Ход 1: история выше 85 % порога -> фоновый пересказ S1 (tool-loop.ts:481-535), висит.
  let releaseBg = () => {};
  summaries.push(
    () =>
      new Promise((r) => {
        releaseBg = () => r({ text: "S1-BACKGROUND-SUMMARY" });
      }),
  );
  replies.push({ text: "ok", finishReason: "stop" });
  await s.turn(big("T1"));
  const bgStarted = s.compaction.backgroundInFlight === true;
  // Ход 2: пока iva-core ждёт resolveStepModel (tool-loop.ts:235), фоновый пересказ готов
  // (tool-loop.ts:507-513); затем свёртка перед шагом (tool-loop.ts:270-300) -> S2.
  summaries.push(() => Promise.resolve({ text: "S2-PRESTEP-SUMMARY" }));
  replies.push({ text: "fine", finishReason: "stop" });
  const step: ToolLoopStepModel = {
    model: fake({}),
    contextWindowTokens: 200_000,
    compactionThresholdTokens: 8_000,
  };
  await s.turn(big("T2"), {
    resolve: async () => {
      releaseBg();
      await tick();
      return step;
    },
  });
  const epochAfterT2 = s.compaction.compactionEpoch;
  const pendingAfterT2 = s.compaction.pendingSummary ?? "none";
  const staleAfterT2 =
    s.compaction.pendingSummary === "S1-BACKGROUND-SUMMARY" &&
    epochAfterT2 === 1;
  // Ходы 3 и 4: ход 3 пересказ не применяет (pendingCompactedCount >= длины истории),
  // фоновой свёртки нет (tool-loop.ts:485); ход 4 применяет S1 поверх S2 (tool-loop.ts:29-64).
  replies.push({ text: "r3", finishReason: "stop" });
  await s.turn("T3 short");
  const stillPendingAfterT3 =
    s.compaction.pendingSummary === "S1-BACKGROUND-SUMMARY";
  replies.push({ text: "r4", finishReason: "stop" });
  await s.turn("T4 short");
  const all = s.text();
  const lost =
    !all.includes("S2-PRESTEP-SUMMARY") &&
    !all.includes("T2 ") &&
    all.includes("S1-BACKGROUND-SUMMARY");
  const ok = !(bgStarted && staleAfterT2 && lost);
  report(
    ok,
    "CoreKeepsNewestCheckpoint",
    `bg started=${String(bgStarted)}; after T2 pendingSummary=${pendingAfterT2} while epoch=${String(epochAfterT2)} stale=${String(staleAfterT2)}; ` +
      `T3 left it pending=${String(stillPendingAfterT3)}; after T4 history has S1=${String(all.includes("S1-BACKGROUND-SUMMARY"))}, ` +
      `S2=${String(all.includes("S2-PRESTEP-SUMMARY"))}, T2 message=${String(all.includes("T2 "))}, messages=${String(s.messages.length)}`,
  );
}

// ── LimitTurnEndsWithText: ход упирается в maxSteps (tool-loop.ts:230); модель зовёт инструмент,
//    пока он ей дан, а без инструментов пишет итог (последний шаг, tool-loop.ts:327-332, T2385).
{
  const s = session("replay_limit");
  const toolsOrText: AiStub["streamText"] = (opts) =>
    Object.keys(opts.tools ?? {}).length > 0
      ? { text: "", finishReason: "tool-calls" }
      : { text: "step limit reached: partial result", finishReason: "stop" };
  replies.push(toolsOrText, toolsOrText);
  const noop: ReplayTool = {
    name: "noop",
    description: "noop",
    inputSchema: { type: "object" },
  };
  const res = await s.turn("do the long job", { maxSteps: 2, tools: [noop] });
  const ok = res.finalText.length > 0 && res.finishReason !== "tool-calls";
  const bgAsked = s.events.some((e) => e.type === "compaction.requested");
  report(
    ok,
    "LimitTurnEndsWithText",
    `steps=${String(res.steps)}, finishReason=${res.finishReason}, finalText=${JSON.stringify(res.finalText)}, ` +
      `message.completed events=${String(s.events.filter((e) => e.type === "message.completed").length)}, background compaction asked=${String(bgAsked)}`,
  );
}

// Пересказчик-заглушка запоминает, что ему показали.
async function promptOf(messages: ModelMessage[]) {
  let seen = "";
  summaries.push((opts: StubCallOptions) => {
    seen = typeof opts.prompt === "string" ? opts.prompt : ""; // compaction.ts:435 — строка
    return Promise.resolve({ text: "NEW-SUMMARY" });
  });
  const res = await compactMessages({
    messages,
    model: fake({}),
    tailBudgetTokens: 2_000,
  });
  return { seen, res };
}

// ── PriorCheckpointWhole: прошлый пересказ доходит до пересказчика целым
//    (eve compaction-prompt.ts:59-63, compaction.ts:370-388 на 951deb0c).
{
  const prior = `PRIOR-HEAD ${"a".repeat(4_500)} PRIOR-MIDDLE-FACT ${"b".repeat(4_500)} PRIOR-TAIL`;
  const msgs: ModelMessage[] = [
    { role: "user", content: COMPACTION_CHECKPOINT_MARKER },
    { role: "assistant", content: prior },
  ];
  for (let i = 0; i < 6; i++)
    msgs.push({
      role: i % 2 ? "assistant" : "user",
      content: big(`N${String(i)}`),
    });
  const { seen } = await promptOf(msgs);
  const ok = seen.includes(prior);
  report(
    ok,
    "PriorCheckpointWhole",
    `prior checkpoint ${String(prior.length)} chars; summarizer saw head=${String(seen.includes("PRIOR-HEAD"))}, ` +
      `middle fact=${String(seen.includes("PRIOR-MIDDLE-FACT"))}, tail=${String(seen.includes("PRIOR-TAIL"))}; ` +
      `<previous-checkpoint> block=${JSON.stringify(((seen.match(/<previous-checkpoint>\n([^\n]*)/u) ?? [])[1] ?? "").slice(0, 24))}`,
  );
}

// ── EveryOlderMessageSummarized: каждое сообщение старой части доходит до пересказчика
//    (eve compaction-prompt.ts:85-126 — режет текст с самых старых, сообщения не выкидывает).
{
  const msgs: ModelMessage[] = [];
  for (let i = 1; i <= 300; i++) {
    const id = `MSG-${String(i).padStart(4, "0")}`;
    msgs.push({
      role: i % 2 ? "user" : "assistant",
      content: `${id} ${"y".repeat(990)}`,
    });
  }
  const { seen, res } = await promptOf(msgs);
  const older = res.compactedMessageCount;
  const missing: string[] = [];
  for (let i = 1; i <= older; i++) {
    const id = `MSG-${String(i).padStart(4, "0")}`;
    if (!seen.includes(id)) missing.push(id);
  }
  const keptTail = res.messages.slice(2).map((m) => textOf(m).slice(0, 8));
  report(
    missing.length === 0,
    "EveryOlderMessageSummarized",
    `older region ${String(older)} messages; summarizer never saw ${String(missing.length)} of them` +
      (missing.length ? ` (${missing[0]}..${missing.at(-1) ?? ""})` : "") +
      `; kept tail starts at ${keptTail[0] ?? "-"}`,
  );
}

// ── Контроль: короткая беседа — пересказчик видит всё (свойства выше выполнимы).
{
  const prior = "short prior checkpoint FACT-P";
  const msgs: ModelMessage[] = [
    { role: "user", content: COMPACTION_CHECKPOINT_MARKER },
    { role: "assistant", content: prior },
  ];
  for (let i = 0; i < 6; i++)
    msgs.push({
      role: i % 2 ? "assistant" : "user",
      content: `C${String(i)} ${"z".repeat(1_400)}`,
    });
  const { seen, res } = await promptOf(msgs);
  let ok = seen.includes(prior);
  for (let i = 0; i < res.compactedMessageCount - 2; i++)
    ok = ok && seen.includes(`C${String(i)} `);
  report(
    ok,
    "ShortConversationControl",
    `older=${String(res.compactedMessageCount)}, summarizer saw prior=${String(seen.includes(prior))} and all older messages=${String(ok)}`,
  );
}

// ── UnifiedCheckpointMarker (I-72, вернули в T2434): фоновый чекпоинт пишется тем же
//    маркером COMPACTION_CHECKPOINT_MARKER, что и ручной; withResumptionGuard не путает его
//    с сообщением пользователя.
{
  const s = session("replay_unified_marker");
  for (let i = 0; i < 6; i++)
    s.messages.push({
      role: i % 2 ? "assistant" : "user",
      content: big(`U${String(i)}`),
    });
  summaries.push(() => Promise.resolve({ text: "BG-UNIFIED-SUMMARY" }));
  replies.push({ text: "ok1", finishReason: "stop" });
  await s.turn(big("UT1"));
  for (let i = 0; i < 50 && (s.compaction.backgroundInFlight || !s.compaction.pendingSummary); i++) {
    await tick();
  }
  replies.push({ text: "ok2", finishReason: "stop" });
  await s.turn("UT2 short");
  const headOk =
    s.messages[0]?.role === "user" &&
    s.messages[0]?.content === COMPACTION_CHECKPOINT_MARKER &&
    s.messages[1]?.role === "assistant" &&
    s.messages[1]?.content === "BG-UNIFIED-SUMMARY";
  summaries.push(() => Promise.resolve({ text: "NEXT-SHORT-SUMMARY" }));
  const guardRes = await compactMessages({
    messages: [
      ...s.messages.slice(0, headOk ? 2 : 1),
      { role: "assistant", content: big("FOLLOWUP") },
    ],
    model: fake({}),
    tailBudgetTokens: 100,
    appendResumptionGuard: true,
  });
  const guardLast = guardRes.messages.at(-1);
  const guardOk =
    guardLast?.role === "user" &&
    guardLast.content === COMPACTION_RESUMPTION_MESSAGE;
  report(
    headOk && guardOk,
    "UnifiedCheckpointMarker",
    `headOk=${String(headOk)}, guardOk=${String(guardOk)}, firstRole=${String(s.messages[0]?.role)}, firstHead=${JSON.stringify(textOf(s.messages[0] ?? { role: "user", content: "" }).slice(0, 42))}`,
  );
}
