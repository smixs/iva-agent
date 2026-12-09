// Проигрыш контрпримеров specs/InputQuestion.tla на настоящем коде iva-core (R280-B T2339).
// Модель говорит, что сломано; этот скрипт показывает то же на коде, шаг в шаг, без правки
// продуктового кода: сервер iva-core поднимается во временной папке с каналом telegram
// и поддельным Telegram API. Нужны зависимости проекта (node_modules в корне checkout).
//
//   node specs/input-question-replay.ts
//
// Строка REPRODUCED — находка из docs/state-machines/findings/input-question.md на месте.
// Строка GONE — код больше не воспроизводит её. Выход 0, когда все четыре находки ушли;
// 1 — хоть одна воспроизводится; 2 — сбой прогона.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startIvaServer } from "../packages/iva-core/src/server.ts";
import { telegramContinuationToken } from "../packages/iva-core/src/telegram.ts";
import { ToolBroker } from "../packages/iva-core/src/tool-broker.ts";

const core = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "packages",
  "iva-core",
  "src",
);

// Глобалы, которые пишет канал telegram из временной папки (ниже).
const g = globalThis as {
  __tgCalls?: { method: string }[];
  __inputResolved?: boolean;
};
const scratch = mkdtempSync(join(tmpdir(), "iva-input-question-"));
let gone = 0;
const verdict = (
  id: string,
  reproduced: boolean,
  words: string,
  seen: unknown,
) => {
  if (!reproduced) gone++;
  console.log(
    `${reproduced ? "REPRODUCED" : "GONE"} ${id}: ${words} — ${JSON.stringify(seen)}`,
  );
};

try {
  // F1. Модели нужен выбор владельца: ask_question есть в списке инструментов хода.
  // Конец-в-конец его парковки проверяют сценарии ниже и scripts/iva-core-input-question.test.ts;
  // прямой broker.executeTool здесь не является контрактом: у клиентского HITL-инструмента нет execute.
  const broker = new ToolBroker({ spillDir: join(scratch, "spill") });
  const names = (await broker.listTools({ compact: false })).map((t) => t.name);
  verdict(
    "F1",
    !names.includes("ask_question"),
    "ask_question виден модели в списке инструментов хода",
    { names },
  );

  // F2/F3. Сессия чата 42 с открытым вопросом — как её оставил бы input.requested:
  // eve:0 → (q1, a) в hitlCallbacks, reply на сообщение 100 → q1.
  const root = join(scratch, "root");
  mkdirSync(join(root, "agent", "channels"), { recursive: true });
  writeFileSync(
    join(root, "agent", "agent.ts"),
    `const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };\n` +
      `const model = { specificationVersion: "v3", provider: "test", modelId: "input-question-replay", supportedUrls: {},\n` +
      `  async doGenerate() { throw new Error("not used"); },\n` +
      `  async doStream() { return { stream: new ReadableStream({ start(controller) {\n` +
      `    controller.enqueue({ type: "text-start", id: "t" });\n` +
      `    controller.enqueue({ type: "text-delta", id: "t", delta: "continued" });\n` +
      `    controller.enqueue({ type: "text-end", id: "t" });\n` +
      `    controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });\n` +
      `    controller.close(); } }) }; } };\n` +
      `export default { model };\n`,
  );
  writeFileSync(
    join(root, "agent", "channels", "telegram.ts"),
    `import { telegramChannel } from ${JSON.stringify(join(core, "telegram.ts"))};\n` +
      `const g = globalThis as Record<string, unknown>; g.__tgCalls = [];\n` +
      `const fetchStub = (async (url: string | URL) => { (g.__tgCalls as { method: string }[]).push({ method: String(url).split("/").pop() ?? "" });\n` +
      `  return new Response(JSON.stringify({ ok: true, result: true }), { headers: { "content-type": "application/json" } }); }) as typeof fetch;\n` +
      `export default telegramChannel({ credentials: { webhookSecretToken: "s3cret", botToken: "1:x" }, api: { fetch: fetchStub },\n` +
      `  events: { "input.resolved": async () => { g.__inputResolved = true; } } });\n`,
  );
  process.env.ASSISTANT_DATA_DIR = join(scratch, "data");
  const srv = await startIvaServer({ rootDir: root, port: 0 });
  try {
    const rec = srv.sessions.create({
      channelKind: "channel:telegram",
      continuationToken: telegramContinuationToken({ chatId: "42" }),
      channelState: {
        chatId: "42",
        chatType: "private",
        hitlCallbacks: { "eve:0": { requestId: "q1", optionId: "a" } },
        pendingFreeformReplies: { "100": "q1" },
      },
    });
    // Легитимное открытое ожидание после input.requested: mappings Telegram указывают
    // на durable-батч в записи сессии. Сами по себе mappings вопросом не являются.
    rec.pendingInputs = [
      {
        requestId: "q1",
        batchId: "turn_0:0",
        turnId: "turn_0",
        stepIndex: 0,
        callId: "c1",
        toolName: "ask_question",
        prompt: "A или B?",
        options: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        input: { prompt: "A или B?" },
        createdAt: new Date().toISOString(),
      },
    ];
    srv.sessions.save(rec);
    const post = (update: object) =>
      fetch(`http://127.0.0.1:${String(srv.port)}/eve/v1/telegram`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "s3cret",
        },
        body: JSON.stringify(update),
      });
    const owner = { id: 7, is_bot: false, first_name: "Owner" };
    const bot = { id: 1, is_bot: true, first_name: "Iva" };
    const question = (chat: number, id: number) => ({
      message_id: id,
      date: 1,
      chat: { id: chat, type: "private" },
      from: bot,
      text: "A или B?",
    });
    // Нажатие eve:0: Bridge пропускает колбэк eve на /eve/v1/telegram (control.ts:796,
    // deliver.ts:73-75); iva-core гасит спиннер и зовёт respond() (telegram.ts:999-1008).
    await post({
      update_id: 1,
      callback_query: {
        id: "cb1",
        from: owner,
        data: "eve:0",
        chat_instance: "x",
        message: question(42, 100),
      },
    });
    // Reply текстом на вопрос: iva-core делает из него ответ и зовёт respond() (telegram.ts:955-973).
    await post({
      update_id: 2,
      message: {
        message_id: 101,
        date: 2,
        chat: { id: 42, type: "private" },
        from: owner,
        text: "вариант A",
        reply_to_message: question(42, 100),
      },
    });
    await new Promise((r) => setTimeout(r, 500));
    const after = srv.sessions.get(rec.id);
    const acks = (g.__tgCalls ?? []).filter(
      (c) => c.method === "answerCallbackQuery",
    ).length;
    const inputResolvedEvents = (after?.events ?? []).filter(
      (event) => event.type === "input.resolved",
    ).length;
    const seen = {
      acks,
      messages: after?.messages.length ?? -1,
      inputResolvedEvents,
      status: after?.status,
      inputResolved: g.__inputResolved === true,
    };
    const delivered =
      acks === 1 &&
      seen.messages >= 2 &&
      seen.inputResolvedEvents === 1 &&
      seen.inputResolved;
    verdict(
      "F2",
      !delivered,
      "нажатие дошло до сессии как ответ, input.resolved дошёл до канала",
      seen,
    );
    const mapping = after?.channelState?.hitlCallbacks;
    const freeform = after?.channelState?.pendingFreeformReplies;
    verdict(
      "F3",
      JSON.stringify(mapping) !== "{}" || JSON.stringify(freeform) !== "{}",
      "eve:0 → q1/a прочитан из состояния сессии и съеден вместе с reply-сопоставлением",
      { mapping, freeform },
    );

    // F4. Нажатие под вопросом в чате без сессии заводит пустую сессию (server.ts:903-909).
    const token43 = telegramContinuationToken({ chatId: "43" });
    const before43 = srv.sessions.resolveByToken(token43);
    await post({
      update_id: 3,
      callback_query: {
        id: "cb2",
        from: owner,
        data: "eve:0",
        chat_instance: "x",
        message: question(43, 200),
      },
    });
    await new Promise((r) => setTimeout(r, 300));
    const after43 = srv.sessions.resolveByToken(token43);
    verdict(
      "F4",
      after43 !== null,
      "нажатие в чате без сессии не заводит пустую сессию",
      { before: before43?.id ?? null, after: after43?.id ?? null },
    );
  } finally {
    await srv.close();
  }
} catch (error) {
  console.error("input-question-replay: run failed:", error);
  rmSync(scratch, { recursive: true, force: true });
  process.exit(2);
}
rmSync(scratch, { recursive: true, force: true });
console.log(
  `input-question-replay: ${String(4 - gone)} reproduced, ${String(gone)} gone`,
);
process.exit(gone === 4 ? 0 : 1);
