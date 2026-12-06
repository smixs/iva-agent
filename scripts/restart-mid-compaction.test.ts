import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  freePort,
  prepareApp,
  runNode,
  startEve,
  stopEve,
  waitForHealth,
  type EveProcess,
} from "./lib/eve-app.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
import {
  envFor,
  killEve,
  post,
} from "./fixtures/restart-app.ts";

const SUMMARY_PROMPT = "CONTEXT CHECKPOINT COMPACTION";
const SUMMARY_ANSWER = "RESTARTED_SUMMARY";

// Провайдер как в матрице, но без барьеров: отвечает на всё и ведёт журнал запросов,
// чтобы тест видел, пришёл ли запрос пересказа после перезапуска.
async function startLoggingProvider(holdFile?: string): Promise<{
  baseUrl: string;
  requests: string[];
  close(): Promise<void>;
}> {
  const requests: string[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const server: Server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      void (async () => {
        requests.push(body);
        const summary = body.includes(SUMMARY_PROMPT);
        while (summary && holdFile !== undefined && existsSync(holdFile)) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (summary) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              id: "chatcmpl-restart",
              object: "chat.completion",
              created: 1,
              model: "iva-restart",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: SUMMARY_ANSWER },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
          );
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          `data: ${JSON.stringify({
            id: "chatcmpl-restart",
            object: "chat.completion.chunk",
            created: 1,
            model: "iva-restart",
            choices: [{ index: 0, delta: { content: "RECOVERED" }, finish_reason: null }],
          })}\n\ndata: ${JSON.stringify({
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          })}\n\ndata: [DONE]\n\n`,
        );
      })();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

void test(
  "a compaction pass killed mid-flight frees the chat and the next message is not blocked",
  {
    timeout: 180_000,
  },
  async (t) => {
    const sandbox = await mkdtemp(
      join(tmpdir(), "iva-restart-mid-compaction-"),
    );
    const provider = await startLoggingProvider(join(sandbox, "app/data/restart-hang-barrier"));
    let eve: EveProcess | null = null;
    t.after(async () => {
      await stopEve(eve);
      await provider.close();
      await rm(sandbox, { recursive: true, force: true });
    });

    const app = await prepareApp(sandbox);
    await cp(
      join(ROOT, "scripts/fixtures/restart-hang-channel.ts"),
      join(app, "agent/channels/restart-hang.ts"),
    );
    const port = await freePort();
    const bearer = randomBytes(24).toString("hex");
    const env: NodeJS.ProcessEnv = {
      ...envFor(sandbox, app, port, provider.baseUrl, bearer),
      // Матричные барьеры не выставлены: чекпоинты только пишут журнал, а запись
      // статуса чата в канале включается тем же флагом.
      COMPACT_STEP1_MATRIX: "1",
      OLLAMA_CONTEXT_WINDOW: "10000",
    };
    Object.assign(process.env, {
      ASSISTANT_DATA_DIR: env.ASSISTANT_DATA_DIR,
      ASSISTANT_HOST: `http://127.0.0.1:${port}`,
      TELEGRAM_BOT_TOKEN: "73002:restart-test-token",
      TELEGRAM_WEBHOOK_SECRET_TOKEN: env.TELEGRAM_WEBHOOK_SECRET_TOKEN,
      TELEGRAM_ALLOWED_USER_IDS: "42",
    });
    const status = await import("../agent/lib/run-status.ts");
    await writeFile(join(app, ".env"), `ASSISTANT_BEARER=${bearer}\n`, {
      mode: 0o600,
    });
    await runNode([join(app, "scripts/init-vault.mjs")], app, env, () => {});
    await runNode(
      [join(app, "node_modules/eve/bin/eve.js"), "build"],
      app,
      env,
      () => {},
    );
    const replyFile = join(app, "data/restart-hang-replies.jsonl");
    const replies = async (count: number, what: string) => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const lines = (await readFile(replyFile, "utf8").catch(() => ""))
          .split("\n")
          .filter(Boolean);
        if (lines.length >= count) return;
        if (Date.now() >= deadline) assert.fail(what);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };

    eve = startEve(app, env, port, () => {});
    await waitForHealth(port, eve);
    // Барьер держит только ответ провайдера пересказу. Обработчики событий его
    // игнорируют: под новой схемой сам пересказ — фоновая работа между ходами.
    await writeFile(join(app, "data/restart-hang-barrier"), "hold-provider");
    const started = await post(port, bearer, "/restart-hang/send", {
      address: "1::",
      message: `remember the word aubergine ${"detail ".repeat(12_000)}`,
    });
    assert.equal(started.status, 200);
    await replies(1, "the first turn did not complete");

    // Первый ход уже выше порога: eve завершает его и сразу отправляет
    // пересказ в фоновый вызов. Барьер держит только ответ провайдера.
    const summaryCount = () =>
      provider.requests.filter((body) => body.includes(SUMMARY_PROMPT)).length;
    {
      const deadline = Date.now() + 30_000;
      while (summaryCount() < 1 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    assert.equal(summaryCount(), 1, "пересказ ушёл в фоновый вызов провайдера");

    // Процесс умирает именно посередине фонового вызова. Активного
    // пользовательского хода при этом нет — новая схема не держит чат ради свёртки.
    await killEve(eve);
    await rm(join(app, "data/restart-hang-barrier"), { force: true });
    await runNode(
      [join(app, "scripts/recover-interrupted-turns.ts")],
      app,
      env,
      () => {},
    );
    eve = startEve(app, env, port, () => {});
    await waitForHealth(port, eve);

    assert.equal(status.getChatStatus("1:")?.status, "idle", "фоновая свёртка не оставляет активный пользовательский ход");

    const second = await post(port, bearer, "/restart-hang/send", {
      address: "1::",
      message: "answer after restart",
    });
    assert.equal(second.status, 200);
    await replies(2, "the post-restart message did not complete");

    // Перезапуск потерял in-memory снимок, а порог истории всё ещё превышен:
    // следующий ход повторяет фоновый вызов. Когда он готов, ещё один ход
    // применяет пересказ и пишет compaction.completed.
    {
      const deadline = Date.now() + 30_000;
      while (summaryCount() < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    assert.equal(summaryCount(), 2, "после перезапуска свёртка повторилась");
    const third = await post(port, bearer, "/restart-hang/send", {
      address: "1::",
      message: "apply the finished compaction",
    });
    assert.equal(third.status, 200);
    await replies(3, "the compaction application turn did not complete");
    const compactionLog = join(app, "data/restart-hang-compactions.jsonl");
    {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const points = (await readFile(compactionLog, "utf8").catch(() => ""))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => (JSON.parse(line) as { point: string }).point);
        if (points.includes("completed")) break;
        if (Date.now() >= deadline)
          assert.fail("the retried compaction was not applied");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }

    // Освобождение чата ждём явно: message.completed и turn.completed разнесены
    // финализацией шага на несколько миллисекунд.
    {
      const deadline = Date.now() + 30_000;
      while (
        status.getChatStatus("1:")?.status !== "idle" &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    assert.equal(status.getChatStatus("1:")?.status, "idle");

    const reset = await post(port, bearer, "/eve/v1/telegram/reset", {
      address: { chatId: "1" },
    });
    assert.equal(reset.status, 200);
    assert.equal(
      ((await reset.json()) as { status?: unknown }).status,
      "reset",
    );
  },
);
