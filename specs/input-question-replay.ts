// Проигрыш контрпримеров specs/InputQuestion.tla на настоящем коде iva-core (R280-B T2339).
// Модель говорит, что сломано; этот скрипт показывает то же на коде, шаг в шаг, без правки
// продуктового кода: сервер iva-core поднимается во временной папке с каналом telegram
// и поддельным Telegram API. Нужны зависимости проекта (node_modules в корне checkout).
//
//   node specs/input-question-replay.ts
//
// Строка REPRODUCED — находка из docs/state-machines/findings/input-question.md на месте.
// Строка GONE — код изменился: сверить модель (константы AskParks, RespondDelivers,
// MapFromSession) и находку, затем обновить скилл specs/skills/iva-verify-input-question.
// Выход 0, когда все находки воспроизводятся; 1 — хоть одна пропала; 2 — сбой прогона.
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
  // F1. Модели нужен выбор владельца: ask_question нет в списке инструментов
  // (tool-broker.ts:301-338), грант хода без onAskQuestion (server.ts:541-549), вызов по
  // памяти — «Unknown tool» (tool-broker.ts:498, :526).
  const broker = new ToolBroker({ spillDir: join(scratch, "spill") });
  const names = (await broker.listTools({ compact: false })).map((t) => t.name);
  const grant = broker.issueGrant({
    sessionId: "s1",
    turnId: "t1",
    auth: null,
    channelKind: "channel:telegram",
    abortController: new AbortController(),
    skills: new Map(),
    emit: () => {},
  });
  const call = await broker.executeTool(
    grant,
    "ask_question",
    {
      prompt: "A или B?",
      options: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
    },
    "c1",
  );
  // Список без исполнения F1 не закрывает: ход всё равно не паркуется.
  verdict(
    "F1",
    !names.includes("ask_question") || call.isError === true,
    "ask_question не паркует ход: его нет в списке, вызов падает",
    { names, call: call.output },
  );

  // F2/F3. Сессия чата 42 с открытым вопросом — как её оставил бы input.requested:
  // eve:0 → (q1, a) в hitlCallbacks, reply на сообщение 100 → q1.
  const root = join(scratch, "root");
  mkdirSync(join(root, "agent", "channels"), { recursive: true });
  writeFileSync(
    join(root, "agent", "agent.ts"),
    `import { defineAgent } from ${JSON.stringify(join(core, "index.ts"))};\n` +
      `export default defineAgent({ model: {} as never });\n`,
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
    const seen = {
      acks,
      messages: after?.messages.length ?? -1,
      events: after?.events.length ?? -1,
      status: after?.status,
      inputResolved: g.__inputResolved === true,
    };
    verdict(
      "F2",
      acks === 1 &&
        seen.messages === 0 &&
        seen.events === 0 &&
        !seen.inputResolved,
      "нажатие подтверждено, а до сессии не дошли ни оно, ни reply (server.ts:901-910)",
      seen,
    );
    const mapping = after?.channelState?.hitlCallbacks;
    verdict(
      "F3",
      JSON.stringify(mapping) ===
        JSON.stringify({ "eve:0": { requestId: "q1", optionId: "a" } }),
      "eve:0 → q1/a в состоянии сессии никто не прочёл и не съел (telegram.ts:989-997, :1024)",
      mapping,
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
      before43 === null && after43 !== null && after43.messages.length === 0,
      "нажатие в чате без сессии заводит пустую сессию",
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
process.exit(gone === 0 ? 0 : 1);
