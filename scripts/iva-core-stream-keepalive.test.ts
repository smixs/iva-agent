// r-19bedf (19.12.2026): ход напоминания запускал скрипт афиши на 5+ минут, поток событий
// хода молчал, и fetch в Node (undici bodyTimeout 300 с) рвал его словом «terminated» —
// живой ход сбрасывался, владельцу уходила строка об ошибке. Сервер iva-core теперь шлёт в
// немой поток пустую строку раз в STREAM_KEEPALIVE_MS, читатель её пропускает. Проверка на
// настоящем сервере: модель думает дольше пульса, пустые строки доходят по проводу, а ход
// всё равно кончается ответом модели.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { startIvaServer } from "eve/core/server";

const root = mkdtempSync(join(tmpdir(), "iva-stream-keepalive-"));
process.env.ASSISTANT_DATA_DIR = join(root, "data");
mkdirSync(process.env.ASSISTANT_DATA_DIR, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));

const { runReminderTurn } = await import("./lib/reminder-turn.ts");

const ANSWER = "Афиша готова.";

void test(
  "a silent turn stream carries keepalive lines and still ends with the model's answer",
  { timeout: 20_000 },
  async (t) => {
    const app = join(root, "app");
    mkdirSync(join(app, "agent", "channels"), { recursive: true });
    symlinkSync(join(process.cwd(), "node_modules"), join(app, "node_modules"));
    writeFileSync(
      join(app, "agent", "agent.ts"),
      `import { MockLanguageModelV4 } from "ai/test";
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
export default {
  model: new MockLanguageModelV4({
    doStream: async () => {
      // Долгий инструмент в миниатюре: поток хода молчит дольше нескольких пульсов.
      await new Promise((resolve) => setTimeout(resolve, 400));
      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: "text-start", id: "a" });
            c.enqueue({ type: "text-delta", id: "a", delta: ${JSON.stringify(ANSWER)} });
            c.enqueue({ type: "text-end", id: "a" });
            c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
            c.close();
          },
        }),
      };
    },
  }),
};
`,
    );
    writeFileSync(
      join(app, "agent", "channels", "eve.ts"),
      `import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  auth: (req) => req.headers.get("authorization") === "Bearer keepalive-bearer"
    ? { authenticator: "test", attributes: {} }
    : null,
});
`,
    );

    const previous = process.env.IVA_STREAM_KEEPALIVE_MS;
    process.env.IVA_STREAM_KEEPALIVE_MS = "25";
    t.after(() => {
      if (previous === undefined) delete process.env.IVA_STREAM_KEEPALIVE_MS;
      else process.env.IVA_STREAM_KEEPALIVE_MS = previous;
    });

    // Тот же fetch, что у клиента, но тело потока хода копируется: пустые строки видны тесту.
    let blankLines = 0;
    const copies: Promise<void>[] = [];
    const realFetch = globalThis.fetch;
    t.mock.method(
      globalThis,
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const response = await realFetch(input, init);
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (!url.includes("/stream") || response.body === null) return response;
        const [mine, theirs] = response.body.tee();
        const copy = (async () => {
          const decoder = new TextDecoder();
          let text = "";
          for await (const chunk of mine)
            text += decoder.decode(chunk, { stream: true });
          blankLines += text
            .split("\n")
            .filter((line, i, all) => line === "" && i < all.length - 1).length;
        })().catch(() => {});
        copies.push(copy);
        return new Response(theirs, {
          status: response.status,
          headers: response.headers,
        });
      },
    );

    const srv = await startIvaServer({
      rootDir: app,
      host: "127.0.0.1",
      port: 0,
    });
    try {
      const turn = await runReminderTurn(
        "собери афишу",
        {
          host: `http://127.0.0.1:${String(srv.port)}`,
          auth: { bearer: () => Promise.resolve("keepalive-bearer") },
        },
        { log: () => {} },
      );
      assert.notEqual(turn.status, "failed");
      assert.equal(turn.message, ANSWER);
    } finally {
      await srv.close();
    }
    await Promise.all(copies);
    assert.ok(blankLines >= 3, `keepalive lines on the wire: ${blankLines}`);
  },
);
