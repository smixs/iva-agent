import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noticeSender } from "./outbox.ts";
import { wakeAgent, type AgentWakeInput } from "./agent-wake.ts";
import {
  notifyTelegramFailure,
  telegramFailureMessage,
} from "./telegram-failure-notice.ts";

// ADR-0040: упавший ход будит агента, в чат системой ничего не уходит. Коллектор
// ловит и то, что увидел бы Bot API (должно остаться пустым), и строки пробуждения,
// записанные настоящим wakeAgent во временный каталог — с его же вычисткой секретов.
function collector() {
  const sent: string[] = [];
  const wakes: AgentWakeInput[] = [];
  const dir = mkdtempSync(join(tmpdir(), "iva-failure-wake-"));
  return {
    sent,
    wakes,
    send: noticeSender((text: string) => {
      sent.push(text);
      return Promise.resolve(null);
    }),
    wake: (input: AgentWakeInput) => {
      wakes.push(input);
      return wakeAgent(input, { dir, now: 1_000 });
    },
    rows: () => {
      const wakeDir = join(dir, "agent-wakes");
      return readdirSync(wakeDir)
        .filter((name) => name.endsWith(".json"))
        .map((name) => readFileSync(join(wakeDir, name), "utf8"));
    },
  };
}

await test("turn.failed и session.failed об одной сессии объясняют сбой один раз", async () => {
  const { sent, send, wake, wakes } = collector();
  const data = { message: "provider exploded" };

  await notifyTelegramFailure("s-1", "turn_0", data, send, {
    now: 1_000,
    wake,
  });
  await notifyTelegramFailure("s-1", null, data, send, { now: 1_050, wake });

  assert.equal(wakes.length, 1);
  assert.equal(sent.length, 0);
});

await test("два упавших хода одной сессии внутри минуты объясняются оба, один ход - один раз", async () => {
  const { sent, send, wake, wakes } = collector();
  const data = { message: "provider exploded" };

  await notifyTelegramFailure("s-turns", "turn_0", data, send, {
    now: 1_000,
    wake,
  });
  await notifyTelegramFailure("s-turns", "turn_1", data, send, {
    now: 1_050,
    wake,
  });
  assert.equal(wakes.length, 2);
  assert.equal(sent.length, 0);

  await notifyTelegramFailure("s-turns", "turn_1", data, send, {
    now: 1_100,
    wake,
  });
  assert.equal(wakes.length, 2);
  assert.equal(sent.length, 0);

  await notifyTelegramFailure("s-turns", null, data, send, {
    now: 1_150,
    wake,
  });
  assert.equal(wakes.length, 2);
  assert.equal(sent.length, 0);

  // Обратный порядок того же сбоя: заявку первым взял session.failed (null),
  // поэтому названный ход в окне молчит, а не объясняет ту же беду второй раз.
  await notifyTelegramFailure("s-null-first", null, data, send, {
    now: 2_000,
    wake,
  });
  await notifyTelegramFailure("s-null-first", "turn_9", data, send, {
    now: 2_050,
    wake,
  });
  assert.equal(wakes.length, 3);
  assert.equal(sent.length, 0);
});

await test("ход без имени считается по сессии и говорит об этом в журнал", async (t) => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  };
  t.after(() => {
    console.error = original;
  });
  const { sent, send, wake, wakes } = collector();
  const data = { message: "provider exploded" };

  await notifyTelegramFailure("s-noname", "", data, send, { now: 1_000, wake });
  await notifyTelegramFailure("s-noname", "", data, send, { now: 1_050, wake });

  assert.equal(wakes.length, 1);
  assert.equal(sent.length, 0);
  assert.ok(
    logged.some((line) => line.includes("turnId")),
    `ожидалась строка про turnId в журнале, получено: ${JSON.stringify(logged)}`,
  );
});

await test("другая сессия и повтор после TTL получают своё объяснение", async () => {
  const { sent, send, wake, wakes } = collector();
  const data = { message: "provider exploded" };

  await notifyTelegramFailure("s-2", "turn_0", data, send, {
    now: 1_000,
    wake,
  });
  await notifyTelegramFailure("s-3", "turn_0", data, send, {
    now: 1_000,
    wake,
  });
  await notifyTelegramFailure("s-2", "turn_0", data, send, {
    now: 61_001,
    wake,
  });

  assert.equal(wakes.length, 3);
  assert.equal(sent.length, 0);
});

await test("незаписанное пробуждение возвращает заявку следующему событию", async () => {
  const { sent, send, wake, wakes } = collector();
  const data = { message: "provider exploded" };

  await notifyTelegramFailure("s-4", "turn_0", data, send, {
    now: 1_000,
    wake: () => null,
  });
  await notifyTelegramFailure("s-4", "turn_0", data, send, {
    now: 1_100,
    wake,
  });

  assert.equal(wakes.length, 1);
  assert.equal(sent.length, 0);
});

// Error id владельцу ничего не говорит: он остаётся в журнале и Trace, в чат не идёт.
await test("errorId не идёт в чат, мусорные details текст не ломают", () => {
  for (const details of [
    { errorId: "err-77" },
    null,
    "err",
    ["err-77"],
    { errorId: 7 },
    undefined,
  ]) {
    const text = telegramFailureMessage({ message: "boom", details });
    assert.doesNotMatch(text, /Error id|err-77/u);
    assert.ok(text.length > 0);
  }
});

await test("обрыв посреди ответа: в чат идёт вопрос и кнопка «Повторить» на языке владельца", () => {
  const text = telegramFailureMessage(
    {
      message:
        "api.anthropic.com did not finish the response (the stream broke off before message_stop)",
      details: { errorId: "err-78", attempts: 1, answerStarted: true },
    },
    "claude",
  );
  assert.match(text, /Anthropic/u);
  assert.match(
    text,
    /<tg-button type="callback_data" data="(Повторить|Try again)">/u,
  );
  assert.doesNotMatch(text, /err-78|Error id/u);
});

// #284: молчание модели повторяется в длинном разговоре. По ADR-0040 сбой будит агента,
// а подсказка про /new живёт в telegramFailureMessage (путь входа). Ошибка дословно из provider.ts.
await test("молчание модели будит агента, а подсказка про /new остаётся без кнопки", async () => {
  const { sent, send, wake, wakes } = collector();

  await notifyTelegramFailure(
    "s-silent",
    "turn_14",
    {
      message: "Model produced no output for 90s",
      details: { code: "MODEL_FIRST_CHUNK_TIMEOUT", attempts: 3 },
    },
    send,
    { now: 1_000, wake },
  );

  assert.equal(sent.length, 0);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].reason, /no output/u);
  const hint = telegramFailureMessage({
    message: "Model produced no output for 90s",
    details: { code: "MODEL_FIRST_CHUNK_TIMEOUT", attempts: 3 },
  });
  assert.match(
    hint,
    /(Если в этом разговоре так уже было, \/new начнёт заново: длинный разговор мог стать модели не по силам\.|If this already happened in this conversation, \/new starts over: a long conversation may have become too much for the model\.)$/u,
  );
  assert.doesNotMatch(hint, /tg-button/u);
});

// Текст провайдера в строке пробуждения — runtime-контент: wakeAgent вычищает
// секреты до записи на диск, а в чат системой не уходит ничего (ADR-0040).
function muteErrors(t: { after: (fn: () => void) => void }): void {
  const original = console.error;
  console.error = () => {};
  t.after(() => {
    console.error = original;
  });
}

const PLANTED_KEY = `api_key=${"z".repeat(24)}`;
const PLANTED_BOT_TOKEN = `1234567890:${"A".repeat(35)}`;

await test("ключ из ошибки провайдера не доезжает ни до чата, ни до строки пробуждения", async (t) => {
  muteErrors(t);
  const { sent, send, wake, wakes, rows } = collector();

  await notifyTelegramFailure(
    "s-key",
    "turn_0",
    { message: `Incorrect API key provided: ${PLANTED_KEY}` },
    send,
    { now: 1_000, wake },
  );

  assert.equal(sent.length, 0);
  assert.equal(wakes.length, 1);
  const row = rows().join("\n");
  assert.doesNotMatch(row, /zzzz/u);
});

await test("пустая ошибка остаётся объяснимой, а не пустым сообщением", (t) => {
  muteErrors(t);

  assert.match(telegramFailureMessage({ message: "" }, "codex"), /OpenAI/u);
});

// errorId приходит из eve нетронутым и в чат не идёт вовсе.
await test("секрет в errorId не доезжает ни до чата, ни до строки пробуждения", async (t) => {
  muteErrors(t);
  const { sent, send, wake, wakes, rows } = collector();

  await notifyTelegramFailure(
    "s-error-id",
    "turn_0",
    {
      message: "Provider returned a strange response",
      details: { errorId: PLANTED_KEY },
    },
    send,
    { now: 1_000, wake },
  );

  assert.equal(sent.length, 0);
  assert.equal(wakes.length, 1);
  const row = rows().join("\n");
  assert.doesNotMatch(row, /zzzz/u);
});

await test("многострочная ошибка: в чат ничего, в строке пробуждения нет секрета", async (t) => {
  muteErrors(t);
  const { sent, send, wake, wakes, rows } = collector();

  await notifyTelegramFailure(
    "s-multiline",
    "turn_0",
    {
      message: `Provider returned a strange response ${PLANTED_KEY}\nstack line ${PLANTED_KEY}`,
      details: { errorId: "err-9" },
    },
    send,
    { now: 1_000, wake },
  );

  assert.equal(sent.length, 0);
  assert.equal(wakes.length, 1);
  const row = rows().join("\n");
  assert.doesNotMatch(row, /zzzz/u);
  assert.doesNotMatch(row, /err-9/u);
});

await test("телеграм-токен и ключ в одной ошибке редактятся оба", async (t) => {
  muteErrors(t);
  const { sent, send, wake, wakes, rows } = collector();

  await notifyTelegramFailure(
    "s-both",
    "turn_0",
    { message: `bot ${PLANTED_BOT_TOKEN} rejected: ${PLANTED_KEY}` },
    send,
    { now: 1_000, wake },
  );

  assert.equal(sent.length, 0);
  assert.equal(wakes.length, 1);
  const row = rows().join("\n");
  assert.doesNotMatch(row, /zzzz/u);
  assert.doesNotMatch(row, /AAAA/u);
});

// Живой формат ключа, а не удобный планту: ключ OpenRouter из .env этой инсталляции
// в ошибке, которую humanizeProviderError ни к одной категории не относит.
const OPENROUTER_KEY = `sk-or-v1-${"4f9c1e77ab3d5602".repeat(4)}`;

await test("ключ провайдера настоящего формата не переживает уведомление о сбое", async (t) => {
  muteErrors(t);
  const { sent, send, wake, wakes, rows } = collector();

  await notifyTelegramFailure(
    "s-openrouter",
    "turn_0",
    { message: `Provider rejected the request for key ${OPENROUTER_KEY}` },
    send,
    { now: 1_000, wake },
  );

  assert.equal(sent.length, 0);
  assert.equal(wakes.length, 1);
  const row = rows().join("\n");
  assert.doesNotMatch(row, /sk-or-v1|4f9c1e77/u);
});

await test("expired login reply queues its originating-chat transport", async () => {
  const { sent, send } = collector();
  const observations: unknown[] = [];
  let replied: Promise<unknown> | undefined;
  const before = process.env.MODEL_PROVIDER;
  process.env.MODEL_PROVIDER = "claude";
  await notifyTelegramFailure(
    "auth",
    "turn",
    { message: "Failed to authenticate: OAuth session expired" },
    send,
    {
      now: 12345,
      authDispatch: (observation) => {
        const { reply, ...fact } = observation;
        observations.push(fact);
        replied = reply?.();
        return Promise.resolve();
      },
    },
  );
  if (before === undefined) delete process.env.MODEL_PROVIDER;
  else process.env.MODEL_PROVIDER = before;
  assert.ok(replied);
  await replied;
  assert.equal(sent.length, 1);
  assert.deepEqual(observations, [
    {
      provider: "claude",
      at: 12345,
      failed: true,
      answers: true,
      ownerReply: false,
    },
  ]);
  assert.match(
    telegramFailureMessage(
      { message: "Failed to authenticate: OAuth session expired" },
      "claude",
    ),
    /Нужно снова войти в Claude|sign in to Claude again/u,
  );
});

await test("REPAIR1: auth failure replies immediately to its chat and does not await dispatcher", async () => {
  const { sent, send } = collector();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const completed = notifyTelegramFailure(
    "repair-async",
    "turn",
    { message: "OAuth session expired" },
    send,
    { authDispatch: () => pending },
  );
  const result = await Promise.race([
    completed.then(() => "returned"),
    new Promise((resolve) => setTimeout(() => resolve("blocked"), 30)),
  ]);
  release();
  await completed;
  assert.equal(result, "returned");
  // The queue owns sending; ordinary per-turn reply is always provided to it.
  assert.equal(sent.length, 0);
});
