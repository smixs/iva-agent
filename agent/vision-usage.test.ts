// Зрение тратит токены провайдера мимо шага хода. Описание картинки vision-моделью
// OpenAI-совместимого провайдера обязано оставить строку source=vision с usage из ответа.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.MODEL_PROVIDER = "ollama";
process.env.OLLAMA_API_KEY = "test-key";
process.env.OLLAMA_BASE_URL = "https://vision.invalid/v1";
process.env.OLLAMA_VISION_MODEL = "gemma4:31b";
const { describeImage } = await import("./vision.ts");

function visionDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "iva-vision-usage-"));
  const previousDir = process.env.ASSISTANT_DATA_DIR;
  const previousFetch = globalThis.fetch;
  process.env.ASSISTANT_DATA_DIR = dir;
  t.after(() => {
    globalThis.fetch = previousFetch;
    if (previousDir === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = previousDir;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

await test("описание картинки после 1200 токенов рассуждения пишет расход vision", async (t) => {
  const dir = visionDir(t);
  globalThis.fetch = (_input, init) => {
    const { max_tokens } = JSON.parse(
      typeof init?.body === "string" ? init.body : "",
    ) as { max_tokens: number };
    const enough = max_tokens >= 1260;
    return Promise.resolve(
      Response.json({
        choices: [
          {
            finish_reason: enough ? "stop" : "length",
            message: {
              content: enough ? "красный квадрат" : "",
              reasoning_content: "черновик модели",
            },
          },
        ],
        usage: {
          prompt_tokens: 1450,
          completion_tokens: enough ? 1260 : max_tokens,
          prompt_tokens_details: { cached_tokens: 200 },
        },
      }),
    );
  };

  const text = await describeImage(new ArrayBuffer(8), "image/png");

  assert.equal(text, "красный квадрат");
  const rows = readFileSync(join(dir, "usage.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.equal(row.source, "vision");
  assert.equal(row.provider, "ollama");
  assert.equal(row.model, "gemma4:31b");
  assert.deepEqual(
    [row.in, row.out, row.cacheRead, row.cacheWrite, row.total],
    [1450, 1260, 200, 0, 2710],
  );
});

await test("пустой ответ при length: предупреждение без рассуждения модели", async (t) => {
  const dir = visionDir(t);
  const warn = t.mock.method(console, "warn", () => {});
  globalThis.fetch = () =>
    Promise.resolve(
      Response.json({
        choices: [
          {
            finish_reason: "length",
            message: { content: "  ", reasoning_content: "черновик модели" },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 4096 },
      }),
    );

  assert.equal(await describeImage(new ArrayBuffer(8), "image/png"), "");
  const warnings = JSON.stringify(
    warn.mock.calls.map((call) => call.arguments),
  );
  assert.match(warnings, /описани.*токен/i);
  assert.doesNotMatch(warnings, /черновик/);
  assert.doesNotMatch(
    readFileSync(join(dir, "usage.jsonl"), "utf8"),
    /черновик/,
  );
});

await test("сбой записи учёта не отнимает у пользователя описание картинки", async (t) => {
  const dir = visionDir(t);
  t.mock.method(console, "error", () => {});
  // Каталог на месте файла лога: дозапись упадёт с EISDIR.
  mkdirSync(join(dir, "usage.jsonl"));
  globalThis.fetch = () =>
    Promise.resolve(
      Response.json({
        choices: [{ message: { content: "синий круг" } }],
        usage: { prompt_tokens: 900, completion_tokens: 30 },
      }),
    );

  assert.equal(
    await describeImage(new ArrayBuffer(8), "image/png"),
    "синий круг",
  );
});
