import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { appendFileSync, existsSync } from "node:fs";
import {
  cp,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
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
import { envFor, killEve, post } from "./fixtures/restart-app.ts";
import type * as RunStatus from "../agent/lib/run-status.ts";

const SUMMARY_PROMPT = "CONTEXT CHECKPOINT COMPACTION";
const SUMMARY_ANSWER = "RESTARTED_SUMMARY";

// Провайдер как в матрице, но без барьеров: отвечает на всё и ведёт журнал запросов,
// чтобы тест видел, пришёл ли запрос пересказа после перезапуска. Ответ хода несёт
// метку последнего сообщения (MSG-<метка>): повтор прерванного хода после
// перезапуска не выдаёт себя за ответ на новое сообщение.
async function startLoggingProvider(holdFile?: string): Promise<{
  baseUrl: string;
  requests: string[];
  close(): Promise<void>;
}> {
  const requests: string[] = [];
  const sockets = new Set<import("node:net").Socket>();
  // После close() барьер больше не держит запрос: иначе цикл ожидания с таймером
  // переживает упавший тест (барьер не снят) и держит node --test живым до внешнего
  // таймаута.
  let closed = false;
  const server: Server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      void (async () => {
        requests.push(body);
        const summary = body.includes(SUMMARY_PROMPT);
        while (
          summary &&
          !closed &&
          holdFile !== undefined &&
          existsSync(holdFile)
        ) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (closed) return;
        const marker = [...body.matchAll(/MSG-(\w+)/g)].at(-1)?.[1] ?? "none";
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
              usage: {
                prompt_tokens: 10,
                completion_tokens: 5,
                total_tokens: 15,
              },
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
            choices: [
              {
                index: 0,
                delta: { content: `RECOVERED ${marker}` },
                finish_reason: null,
              },
            ],
          })}\n\ndata: ${JSON.stringify({
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 5,
              total_tokens: 15,
            },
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
      closed = true;
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// Хвост трассы eve и журналов канала: по нему видно, на каком событии встал ход.
async function failureTrace(data: string): Promise<string> {
  const lines: string[] = [];
  const trace = await readdir(join(data, "trace")).catch(() => []);
  for (const file of trace.sort()) {
    for (const line of (await readFile(join(data, "trace", file), "utf8"))
      .split("\n")
      .filter(Boolean)
      .slice(-30)) {
      const row = JSON.parse(line) as Record<string, unknown>;
      lines.push(
        `trace ${String(row.ts)} ${String(row.turn)} ${String(row.name)}`,
      );
    }
  }
  for (const file of [
    "restart-hang-events.jsonl",
    "restart-hang-compactions.jsonl",
    "restart-hang-replies.jsonl",
  ]) {
    const text = await readFile(join(data, file), "utf8").catch(
      () => "(none)\n",
    );
    lines.push(`${file}: ${text.trim()}`);
  }
  return lines.join("\n");
}

// Куда попадает SIGKILL первого eve. Сценарий после перезапуска один и тот же.
type KillPoint = (input: {
  app: string;
  summaryCount: () => number;
  replied: (marker: string, what: string) => Promise<void>;
}) => Promise<void>;

async function runScenario(
  t: TestContext,
  killPoint: KillPoint,
): Promise<void> {
  const sandbox = await mkdtemp(join(tmpdir(), "iva-restart-mid-compaction-"));
  const provider = await startLoggingProvider(
    join(sandbox, "app/data/restart-hang-barrier"),
  );
  const eveLog = join(sandbox, "eve.log");
  const commandLog = join(sandbox, "commands.log");
  const noteEve = (line: string) =>
    appendFileSync(eveLog, `${new Date().toISOString()} ${line}\n`);
  const noteCommand = (line: string) =>
    appendFileSync(commandLog, `${new Date().toISOString()} ${line}\n`);
  let eve: EveProcess | null = null;
  let completed = false;
  t.after(async () => {
    await stopEve(eve);
    await provider.close();
    if (completed) {
      await rm(sandbox, { recursive: true, force: true });
      return;
    }
    // Причина провала должна быть видна в выводе проверки, а не только в песочнице.
    console.log(`failure sandbox kept at ${sandbox}`);
    console.log(await failureTrace(join(sandbox, "app/data")));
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
  // run-status читает ASSISTANT_DATA_DIR при импорте: свой экземпляр модуля на
  // каждую песочницу, иначе второй сценарий файла смотрит в каталог первого.
  const status = (await import(
    `../agent/lib/run-status.ts?sandbox=${encodeURIComponent(sandbox)}`
  )) as typeof RunStatus;
  await writeFile(join(app, ".env"), `ASSISTANT_BEARER=${bearer}\n`, {
    mode: 0o600,
  });
  await runNode([join(app, "scripts/init-vault.mjs")], app, env, noteCommand);
  await runNode(
    [join(app, "node_modules/eve/bin/eve.js"), "build"],
    app,
    env,
    noteCommand,
  );
  const replyFile = join(app, "data/restart-hang-replies.jsonl");
  const replied = async (marker: string, what: string) => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const lines = (await readFile(replyFile, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean);
      if (lines.some((line) => line.includes(`RECOVERED ${marker}`))) return;
      if (Date.now() >= deadline) assert.fail(what);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  noteEve(`--- first eve start port ${port} ---`);
  eve = startEve(app, env, port, noteEve);
  await waitForHealth(port, eve);
  // Барьер держит только ответ провайдера пересказу. Обработчики событий его
  // игнорируют: под новой схемой сам пересказ — фоновая работа между ходами.
  await writeFile(join(app, "data/restart-hang-barrier"), "hold-provider");
  const started = await post(port, bearer, "/restart-hang/send", {
    address: "1::",
    message: `MSG-first remember the word aubergine ${"detail ".repeat(12_000)}`,
  });
  assert.equal(started.status, 200);
  const summaryCount = () =>
    provider.requests.filter((body) => body.includes(SUMMARY_PROMPT)).length;
  await killPoint({ app, summaryCount, replied });
  await killEve(eve);
  await rm(join(app, "data/restart-hang-barrier"), { force: true });
  await runNode(
    [join(app, "scripts/recover-interrupted-turns.ts")],
    app,
    env,
    noteCommand,
  );
  noteEve(`--- second eve start port ${port} ---`);
  eve = startEve(app, env, port, noteEve);
  await waitForHealth(port, eve);

  const second = await post(port, bearer, "/restart-hang/send", {
    address: "1::",
    message: "MSG-second answer after restart",
  });
  assert.equal(second.status, 200);
  await replied("second", "the post-restart message did not complete");

  // Главный инвариант обрыва: следующий пользовательский ход уже не ждёт
  // погибший фоновый вызов, отвечает и оставляет чат свободным. Применение
  // готового пересказа и повторные проходы покрыты harness-тестами.
  const third = await post(port, bearer, "/restart-hang/send", {
    address: "1::",
    message: "MSG-third confirm the chat stays free",
  });
  assert.equal(third.status, 200);
  await replied("third", "the confirmation message did not complete");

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
  assert.equal(((await reset.json()) as { status?: unknown }).status, "reset");
  completed = true;
}

void test(
  "a compaction pass killed mid-flight frees the chat and the next message is not blocked",
  { timeout: 180_000 },
  (t) =>
    runScenario(t, async ({ summaryCount, replied }) => {
      await replied("first", "the first turn did not complete");
      // Первый ход уже выше порога: eve завершает его и сразу отправляет
      // пересказ в фоновый вызов. Барьер держит только ответ провайдера.
      const deadline = Date.now() + 30_000;
      while (summaryCount() < 1 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // Процесс умирает именно посередине фонового вызова. Активного
      // пользовательского хода при этом нет — новая схема не держит чат ради свёртки.
      assert.equal(
        summaryCount(),
        1,
        "пересказ ушёл в фоновый вызов провайдера",
      );
    }),
);

// T2148: под нагрузкой SIGKILL через ~150 мс после turn.completed попадал между
// замком шага и записью шага в .eve/.workflow-data, и после перезапуска
// turnWorkflow навсегда стоял в running. Здесь убиваем eve сразу после того, как
// ход снял свой cancel-хук, то есть пока turnWorkflow ещё сдаёт итог сессии.
void test(
  "eve killed right after turn.completed answers the next message after restart",
  { timeout: 180_000 },
  (t) =>
    runScenario(t, async ({ app }) => {
      const events = join(app, ".eve/.workflow-data/events");
      const seen = new Set<string>();
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        for (const name of await readdir(events).catch((): string[] => [])) {
          if (seen.has(name)) continue;
          seen.add(name);
          const text = await readFile(join(events, name), "utf8").catch(
            () => "",
          );
          if (
            text.includes('"hook_disposed"') &&
            text.includes(':turn-control:0:cancel"')
          )
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert.fail("the first turn never disposed its cancel hook");
    }),
);
