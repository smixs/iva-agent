import "./no-host-anthropic.ts";
// Общая оснастка разделённых процессных проверок ночи: двойник модели, vault и запуск
// scripts/memory/night.ts в отдельном процессе. Случаи лежат в scripts/memory/night-process*.test.ts.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import "../lib/ts-esm-hooks.ts";

const cs = await import("../../agent/lib/card-store.ts");

const { parseFrontmatter } = await import("../../agent/lib/frontmatter.ts");

const ROOT = resolve(import.meta.dirname, "../..");

const NIGHT = join(ROOT, "scripts/memory/night.ts");

const HOOKS = join(ROOT, "scripts/lib/ts-esm-hooks.ts");

const DATE = "2026-09-26";

// Часы ночи закреплены: неделя DATE ещё не закончилась, поэтому ночь не собирает сводку
// недели, и число вызовов модели не зависит от дня запуска тестов.
const NOW = "2026-09-27T12:00:00Z";

const TODAY = NOW.slice(0, 10);

const CLOCK = join(ROOT, "scripts/fixtures/shifted-clock.ts");

class ModelDouble {
  readonly prompts: string[] = [];
  replies: unknown[] = [];
  private readonly held = new Map<
    number,
    { entered: () => void; gate: Promise<void> }
  >();
  readonly server = createServer(
    (request, response) => void this.handle(request, response),
  );

  hold(call: number) {
    let entered!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((accept) => (entered = accept));
    const gate = new Promise<void>((accept) => (release = accept));
    this.held.set(call, { entered, gate });
    return { reached, release };
  }

  async start(t: TestContext): Promise<string> {
    await new Promise<void>((accept) =>
      this.server.listen(0, "127.0.0.1", accept),
    );
    t.after(async () => {
      this.server.closeAllConnections();
      await new Promise((accept) => this.server.close(accept));
    });
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const params = JSON.parse(body) as {
      messages: Array<{ content: unknown }>;
      stream: boolean;
    };
    assert.equal(params.stream, true);
    const messages = params.messages;
    this.prompts.push(JSON.stringify(messages.at(-1)?.content));
    const held = this.held.get(this.prompts.length);
    if (held) {
      held.entered();
      await held.gate;
    }
    // Сценарий ответа: { status } — ошибка HTTP, { text } — текст без JSON,
    // { usage, value } — свой расход (null — без usage), иначе — сам JSON ответа.
    const reply = this.replies.shift() as Record<string, unknown> | undefined;
    const send = (status: number, value: unknown) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(value));
    if (reply === undefined)
      return send(500, { error: { message: "unexpected model call" } });
    if (reply.disconnect === true) return response.destroy();
    if (typeof reply.status === "number")
      return send(reply.status, {
        error: { message: reply.message ?? `double ${reply.status}` },
      });
    const own = "usage" in reply;
    const promptContent = messages.at(-1)?.content;
    const prompt =
      typeof promptContent === "string"
        ? promptContent
        : JSON.stringify(promptContent ?? "");
    const cyrillic = prompt.match(/[\u0400-\u04ff]/gu)?.length ?? 0;
    const usage =
      reply.usage === "russian"
        ? Math.ceil(cyrillic / 2 + (prompt.length - cyrillic) / 4)
        : own
          ? (reply.usage as number | null)
          : 100;
    const value = own ? reply.value : reply;
    const text = typeof reply.text === "string" ? reply.text : null;
    // Модель отвечает текстом: JSON в markdown-ограде, как делают настоящие модели.
    const content =
      text ?? `Ответ:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = (delta: unknown, finish: string | null, usage?: unknown) =>
      response.write(
        `data: ${JSON.stringify({
          id: "x",
          object: "chat.completion.chunk",
          created: 1,
          model: "double",
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(usage ? { usage } : {}),
        })}\n\n`,
      );
    chunk({ role: "assistant", content }, null);
    chunk(
      {},
      "stop",
      usage === null
        ? undefined
        : {
            prompt_tokens: usage,
            completion_tokens: 10,
            total_tokens: usage + 10,
          },
    );
    response.end("data: [DONE]\n\n");
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

interface Fixture {
  readonly vault: string;
  readonly data: string;
  readonly model: ModelDouble;
  baseUrl: string;
}

async function fixture(t: TestContext, core = true): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "iva-night-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const vault = join(root, "vault");
  const data = join(root, "data");
  mkdirSync(join(vault, "daily"), { recursive: true });
  mkdirSync(data);
  writeFileSync(join(data, "settings.json"), "{}\n");
  if (core)
    writeFileSync(
      join(vault, "CORE.md"),
      "# CORE\n\n## Пользователь\n\n## Предпочтения\n\n## Активные цели\n",
    );
  writeFileSync(
    join(vault, "schema.json"),
    JSON.stringify({ node_types: { project: { status: ["active", "done"] } } }),
  );
  git(vault, "init", "-q");
  git(vault, "config", "user.email", "night@example.invalid");
  git(vault, "config", "user.name", "Night");
  commit(vault, "initial");
  const model = new ModelDouble();
  return { vault, data, model, baseUrl: await model.start(t) };
}

function commit(vault: string, message = "fixture"): void {
  git(vault, "add", "-A");
  git(vault, "commit", "-qm", message, "--allow-empty");
}

function spawnNight(
  fx: Fixture,
  date: string | null = DATE,
  env: Record<string, string> = {},
) {
  const args = [
    "--import",
    HOOKS,
    "--import",
    CLOCK,
    ...(env.IVA_TEST_NIGHT_TRACE || env.IVA_TEST_NIGHT_CRASH
      ? [
          "--import",
          `data:text/javascript,${encodeURIComponent(`
      import fs from "node:fs";
      import cp from "node:child_process";
      import { relative } from "node:path";
      import { syncBuiltinESMExports } from "node:module";
      const append = fs.appendFileSync;
      const rename = fs.renameSync;
      const exec = cp.execFile;
      const counts = new Map();
      const dataRoot = fs.realpathSync(process.env.ASSISTANT_DATA_DIR);
      const vaultRoot = fs.realpathSync(process.env.ASSISTANT_VAULT_DIR);
      const count = (key) => {
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        return key + "#" + n;
      };
      const point = (key) => {
        if (process.env.IVA_TEST_NIGHT_TRACE)
          append(process.env.IVA_TEST_NIGHT_TRACE, key + "\\n");
        if (key === process.env.IVA_TEST_NIGHT_CRASH) {
          fs.writeSync(2, "NIGHT_CRASH " + key + "\\n");
          process.kill(process.pid, "SIGKILL");
        }
      };
      const pathKey = (file) => {
        const path = fs.existsSync(file) ? fs.realpathSync(file) : String(file);
        if (path.startsWith(dataRoot + "/memory/night/"))
          return "cache:" + relative(dataRoot, path);
        if (path.startsWith(vaultRoot + "/") && path.endsWith(".md"))
          return "vault:" + relative(vaultRoot, path);
        return null;
      };
      fs.renameSync = (from, to) => {
        const path = pathKey(to);
        const key = path ? count("rename:" + path) : null;
        if (key) point(key + ":before");
        const result = rename(from, to);
        if (key) point(key + ":after");
        return result;
      };
      fs.appendFileSync = (file, ...args) => {
        const path = pathKey(file);
        const key = path ? count("append:" + path) : null;
        if (key) point(key + ":before");
        const result = append(file, ...args);
        if (key) point(key + ":after");
        return result;
      };
      // Коммит vault: до ремонта это был "git commit -m", теперь write-tree -> commit-tree ->
      // update-ref, и HEAD двигает только последний (agent/lib/vault-commit.ts).
      const isCommit = (file, args) =>
        file === "git" &&
        (args.includes("commit") ||
          (args.includes("update-ref") && args.includes("HEAD")));
      cp.execFile = (file, args, options, callback) => {
        if (!isCommit(file, args))
          return exec(file, args, options, callback);
        const key = count("commit:" + args[args.indexOf("-m") + 1]);
        point(key + ":before");
        return exec(file, args, options, (...result) => {
          point(key + ":after");
          callback(...result);
        });
      };
      syncBuiltinESMExports();
    `)}`,
        ]
      : []),
    ...(env.IVA_TEST_SUMMARY_CRASH
      ? [
          "--import",
          `data:text/javascript,${encodeURIComponent(`
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        const summary = String(to).endsWith(${JSON.stringify(`/summaries/daily/${DATE}.md`)});
        const crash = () => { process.stderr.write("SUMMARY_CRASH\\n"); process.exit(86); };
        if (summary && process.env.IVA_TEST_SUMMARY_CRASH === "before") crash();
        const result = rename(from, to);
        if (summary && process.env.IVA_TEST_SUMMARY_CRASH === "after") crash();
        return result;
      };
      syncBuiltinESMExports();
    `)}`,
        ]
      : []),
    ...(env.IVA_TEST_OWNER_TRIGGER
      ? ["--import", join(ROOT, "scripts/fixtures/night-owner-edit.ts")]
      : []),
    ...(env.IVA_TEST_PAUSES
      ? [
          "--import",
          `data:text/javascript,${encodeURIComponent(`
      import timers from "node:timers/promises";
      import { syncBuiltinESMExports } from "node:module";
      import { appendFileSync } from "node:fs";
      const original = timers.setTimeout;
      timers.setTimeout = (ms, ...args) => {
        appendFileSync(process.env.IVA_TEST_PAUSES, String(ms) + "\\n");
        return original(ms / 1000, ...args);
      };
      syncBuiltinESMExports();
    `)}`,
        ]
      : []),
    env.IVA_TEST_NIGHT_ENTRY ?? NIGHT,
    ...(date ? [date] : []),
  ];
  const child: ChildProcess = spawn(process.execPath, args, {
    cwd: ROOT,
    env: {
      ...process.env,
      ASSISTANT_VAULT_DIR: fx.vault,
      ASSISTANT_DATA_DIR: fx.data,
      ASSISTANT_TIMEZONE: "UTC",
      MODEL_PROVIDER: "custom",
      CUSTOM_BASE_URL: fx.baseUrl,
      CUSTOM_API_KEY: "test",
      CUSTOM_MODEL: "double",
      IVA_JOB_STOP_AT: String(Date.parse(env.IVA_TEST_NOW ?? NOW) + 60_000),
      TELEGRAM_BOT_TOKEN: "",
      TELEGRAM_DIGEST_CHAT_ID: "",
      TELEGRAM_ALLOWED_USER_IDS: "",
      IVA_MEMORY_LOCK_HELD: "1",
      IVA_TEST_NOW: NOW,
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child
    .stderr!.setEncoding("utf8")
    .on("data", (chunk: string) => (stderr += chunk));
  const result = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stderr: string;
  }>((accept) =>
    child.once("close", (code, signal) => accept({ code, signal, stderr })),
  );
  return { child, result };
}

const night = (
  fx: Fixture,
  date?: string | null,
  env?: Record<string, string>,
) => spawnNight(fx, date, env).result;

function A(parts: Record<string, unknown> = {}) {
  return {
    gist: "Запущен проект Аврора",
    topics: ["проекты"],
    points: [{ text: "Старт Авроры", src: "e1" }],
    new_cards: [],
    facts: [],
    aliases: [],
    links: [],
    core: [],
    ...parts,
  };
}

const newAurora = {
  name: "Аврора",
  type: "project",
  description: "Новый проект",
};

const B = (...cards: Array<Record<string, unknown>>) => ({
  cards: cards.map((card) => ({
    truth: null,
    description: null,
    status: null,
    ...card,
  })),
});

function day(fx: Fixture, text: string, date = DATE): string {
  const file = join(fx.vault, "daily", `${date}.md`);
  writeFileSync(file, text);
  commit(fx.vault, `day ${date}`);
  return file;
}

function card(fx: Fixture, path: string, lines: string[]): string {
  const file = join(fx.vault, `${path}.md`);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, lines.join("\n"));
  commit(fx.vault, `card ${path}`);
  return file;
}

const read = (file: string) => readFileSync(file, "utf8");

/**
 * Что ночь отдала агенту (ADR-0040: сбой получает агент, а не владелец): причины строк
 * пробуждения в data/agent-wakes/ по порядку появления.
 */
function wakeTexts(data: string): string[] {
  const dir = join(data, "agent-wakes");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json") && name !== ".budget.json")
    .sort()
    .map(
      (name) =>
        (JSON.parse(read(join(dir, name))) as { reason: string }).reason,
    );
}

const summary = (fx: Fixture, date = DATE) =>
  join(fx.vault, "summaries/daily", `${date}.md`);

const logRows = (text: string) =>
  text.split("\n").filter((line) => /^- \d{4}-\d{2}-\d{2}: /u.test(line));

const aurora = [
  "---",
  'type: "project"',
  'description: "Проект"',
  'status: "active"',
  "---",
  "# Аврора",
  "",
  "Первая строка правды",
  "Вторая строка правды",
  "Третья строка правды",
  "",
  "## Log",
  "",
  "## Related",
  "",
  "## History",
  "",
];

/** Выжимки дней с description; день — строка YYYY-MM-DD. */
function daySummaries(fx: Fixture, days: readonly string[], hash = "") {
  mkdirSync(join(fx.vault, "summaries/daily"), { recursive: true });
  for (const date of days)
    writeFileSync(
      summary(fx, date),
      `---\ndescription: "день ${date}"\n${hash ? `input_hash: "${hash}"\n` : ""}---\n# ${date}\n`,
    );
}

const periodReply = (gist: string) => ({ gist, topics: [], points: [] });

const pinned = (now: string) => ({
  IVA_TEST_NOW: now,
  IVA_JOB_STOP_AT: String(Date.parse(now) + 60_000),
});

// ── Круг 2: ответы формы настоящих моделей (real2) и находки ревью ─────────────────
const REAL_DAY = [
  "## 09:10 [text]",
  "Утром созвонился с Анной. Она переехала в Ташкент, теперь живёт там.",
  "",
  "## 09:15 [text]",
  "Анна ушла из Яндекса, теперь работает в Uzum.",
  "",
  "## 11:00 [text]",
  "Запустили проект Альфа вместе с Анной, первый клиент — Сбер.",
  "",
  "## 18:20 [text]",
  "Встреча с Борисом из Uzum по интеграции платежей, он пришлёт договор до пятницы.",
  "",
].join("\n");

const ls = (dir: string) =>
  existsSync(dir) ? readdirSync(dir).sort().join("\n") : "";

/** Report ночи без чата печатается в журнал после строки «Report: no chat configured». */
const reportOf = (stderr: string) =>
  /Report: no chat configured\n([\s\S]*?)(?:\nmemory-night: |$)/u.exec(
    stderr,
  )?.[1] ?? null;

function reportsOn(fx: Fixture, language: string) {
  writeFileSync(
    join(fx.data, "settings.json"),
    JSON.stringify({ language, memoryReports: { enabled: true } }),
  );
}

const auroraDay = () => [
  A({
    new_cards: [newAurora],
    facts: [
      { card: "Аврора", text: "Проект запущен", src: "e1", quote: "Запустил" },
    ],
  }),
  B({ card: "cards/projects/аврора", truth: "Проект запуска" }),
];

// 800 КБ UTF-8: накопительные выжимки также входят в реальный вход следующей части.
function russianLongDay() {
  const raw = Array.from(
    { length: 10 },
    (_, i) =>
      `## ${String(i + 1).padStart(2, "0")}:00 [text]\n${String.fromCharCode(0x430 + i).repeat(40_000)}\n`,
  ).join("\n");
  const answers = Array.from({ length: 10 }, (_, i) =>
    A({
      gist: `часть-${i + 1} ` + "я".repeat(3_000 * (i + 1)),
      points: Array.from({ length: i + 1 }, (_, j) => ({
        text: `итог-${j + 1}`,
        src: [`e${j + 1}`],
      })),
    }),
  );
  return { raw, answers };
}

// Граф проверок фабрики читает только статические импорты. Типовой импорт не
// исполняет ночь, но связывает оснастку с её процессом: правка night.ts выбирает все части.
export type NightProcessEntry = typeof import("../memory/night.ts");

export {
  cs,
  parseFrontmatter,
  A,
  B,
  CLOCK,
  DATE,
  HOOKS,
  ModelDouble,
  NIGHT,
  NOW,
  ROOT,
  TODAY,
  aurora,
  auroraDay,
  card,
  REAL_DAY,
  commit,
  day,
  daySummaries,
  fixture,
  git,
  logRows,
  ls,
  newAurora,
  night,
  periodReply,
  pinned,
  read,
  reportOf,
  reportsOn,
  russianLongDay,
  spawnNight,
  summary,
  wakeTexts,
};
export type { Fixture };
