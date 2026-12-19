/* eslint-disable @typescript-eslint/require-await -- Async doubles preserve external I/O boundaries. */
// TLA+ conformance: specs/ReminderSilence.tla (AnswerKept, DeadlineWins, ErrorEndsTurn, LiveWorkProtected, NoRawTextOnAbort, NoSilenceAbort, OwnerCanStop)
// Обратные тесты REMINDER-SILENCE-L5 (T2455, D4849, слова W1078/W1079, случай 09:13 r-e53a1d):
// P1: ход напоминания с ожиданием 240 с (и дольше) без событий в потоке не обрывается и доводит итог.
// P2 (D4849): сторожа тишины нет; сбой или зависание видны по закрытию потока или ошибке agy — ход
//     завершается с причиной (без угадывания по тишине).
// P3: при обрыве или сбое без ответа fire.ts и proactive владельцу ничего не шлют (ADR-0040): агент
//     получает строку пробуждения с причиной словами; сырой текст напоминания владельцу не идёт.
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import {
  chmodSync,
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
import type {
  CreateClient,
  ReminderClientOptions,
  TurnStreamEvent,
} from "./lib/reminder-turn.ts";
import * as reminderTurn from "./lib/reminder-turn.ts";
import {
  resetAcpRuntimeForTests,
  shutdownAllAcpProcesses,
} from "../agent/lib/antigravity-acp.ts";

const root = mkdtempSync(join(tmpdir(), "iva-reminder-silence-l5-"));
process.env.ASSISTANT_DATA_DIR = join(root, "data");
process.env.ASSISTANT_TIMEZONE = "UTC";
mkdirSync(process.env.ASSISTANT_DATA_DIR, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));

const { add, fireDue, list } = await import("#lib/reminder-store.ts");
const { runReminderFire } = await import("./reminders/fire.ts");
const { runProactiveTick } = await import("./proactive/tick.ts");
const { PROACTIVE_DEFAULTS } = await import("#lib/proactive-config.ts");
const { initialState } = await import("./proactive/state.ts");

const OPTIONS: ReminderClientOptions = {
  host: "http://127.0.0.1:8723",
  auth: { bearer: async () => "test-bearer" },
};
const NOW = Date.UTC(2026, 11, 9, 4, 0);
const RU = (_en: string, ru: string) => ru;
const EN = (en: string) => en;

async function flushMicrotasks(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function makeFakeTurnClient(
  produce: () => AsyncGenerator<TurnStreamEvent>,
  calls: string[] = [],
): CreateClient {
  return async () => ({
    sessions: {
      create: async () => ({
        response: Object.assign(produce(), {
          sessionId: "sess-l5",
          cancel: async () => {
            calls.push("response.cancel");
          },
        }),
        session: {
          send: async () => {},
          cancel: async ({ tasks }) => {
            calls.push(`cancel:${String(tasks)}`);
          },
          reset: async () => {
            calls.push("reset");
          },
        },
      }),
    },
  });
}

// ─── P1: Ход с тихим ожиданием 240 с+ не обрывается сторожем тишины ─────────

void test("P1a: ход напоминания с 240 с тишины без подсказок таймера не обрывается и доводит итог", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  const calls: string[] = [];
  let releaseAfterWait = () => {};
  const waited = new Promise<void>((resolve) => {
    releaseAfterWait = resolve;
  });

  const createClient = makeFakeTurnClient(async function* () {
    yield { type: "turn.started", data: { turnId: "t1" } };
    yield {
      type: "message.appended",
      data: { delta: "⏳ Жду завершения проверки вакансий hh.uz." },
    };
    await waited;
    yield {
      type: "message.completed",
      data: {
        message: "Сводка по вакансиям hh.uz готова: 3 целевые компании.",
      },
    };
    yield {
      type: "turn.completed",
      data: {
        outcome: {
          kind: "text",
          text: "Сводка по вакансиям hh.uz готова: 3 целевые компании.",
        },
      },
    };
    yield { type: "session.waiting" };
  }, calls);

  const running = reminderTurn.runReminderTurn("r-e53a1d", OPTIONS, {
    createClient,
    log: () => {},
  });
  await flushMicrotasks();

  // Проходит 240 с полной тишины родительского потока (больше старого порога 180 с).
  t.mock.timers.tick(240_000);
  await flushMicrotasks();
  assert.deepEqual(calls, [], "сторож тишины не должен гасить ход");

  releaseAfterWait();
  const result = await running;
  assert.equal(result.status, "waiting");
  assert.equal(
    result.message,
    "Сводка по вакансиям hh.uz готова: 3 целевые компании.",
  );
  assert.deepEqual(calls, ["reset"]);
});

void test("P1b: сторож тишины и порог в reminder-turn.ts удалены (D4849, W1078)", async (t) => {
  const exportsObj = reminderTurn as Record<string, unknown>;
  assert.equal(
    "REMINDER_TURN_INACTIVITY_MS" in exportsObj,
    false,
    "порог тишины не должен оставаться в reminder-turn.ts",
  );
  assert.equal(
    "REMINDER_TURN_INACTIVITY_ENV" in exportsObj,
    false,
    "настройка порога тишины снята по D4849",
  );
  assert.equal(
    "resolveReminderInactivityMs" in exportsObj,
    false,
    "разбор порога тишины снят по D4849",
  );

  // Ход, ждущий 10 минут без событий, тоже доходит итогом.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: string[] = [];
  const createClient = makeFakeTurnClient(async function* () {
    yield { type: "turn.started", data: { turnId: "t-long" } };
    await gate;
    yield {
      type: "turn.completed",
      data: { outcome: { kind: "text", text: "Готово после 10 минут." } },
    };
    yield { type: "session.waiting" };
  }, calls);

  const running = reminderTurn.runReminderTurn("r-long", OPTIONS, {
    createClient,
    log: () => {},
  });
  await flushMicrotasks();
  t.mock.timers.tick(600_000);
  await flushMicrotasks();
  assert.deepEqual(calls, []);
  release();
  const result = await running;
  assert.equal(result.message, "Готово после 10 минут.");
  assert.deepEqual(calls, ["reset"]);
});

// ─── P2 (D4849): Зависание/сбой — закрытие потока или ошибка agy ────────────

void test("P2a: закрытие потока без границы завершает ход с причиной и освобождает чат", async () => {
  const calls: string[] = [];
  const released: string[] = [];
  const createClient = makeFakeTurnClient(async function* () {
    yield { type: "turn.started", data: { turnId: "t-close" } };
    // Поток закрылся без turn.completed/turn.failed/session.*
  }, calls);

  const result = await reminderTurn.runReminderTurn("r-close", OPTIONS, {
    createClient,
    watch: {
      claim: async () => true,
      pulse: () => {},
      release: (id) => {
        released.push(id);
      },
    },
    log: () => {},
  });

  assert.equal(result.status, "failed");
  assert.equal(result.failure, "stream ended without a session boundary");
  assert.equal(result.message, undefined);
  assert.deepEqual(released, ["sess-l5"]);
  assert.deepEqual(calls, ["reset"]);
});

void test(
  "P2b: ошибка agy через iva-core доходит до runReminderTurn с причиной, без угадывания по тишине",
  { timeout: 15_000 },
  async () => {
    resetAcpRuntimeForTests();
    const dir = mkdtempSync(join(root, "e2e-agy-err-"));
    const fakeAgy = join(dir, "fake-agy-err.mjs");
    writeFileSync(
      fakeAgy,
      `#!${process.execPath}
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-err-1" } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32001, message: "agy upstream crashed" },
    });
  }
});
`,
      "utf8",
    );
    chmodSync(fakeAgy, 0o755);

    const app = join(dir, "app");
    mkdirSync(join(app, "agent", "channels"), { recursive: true });
    symlinkSync(join(process.cwd(), "node_modules"), join(app, "node_modules"));
    const acpModuleUrl = new URL(
      "../agent/lib/antigravity-acp.ts",
      import.meta.url,
    ).href;
    writeFileSync(
      join(app, "agent", "agent.ts"),
      `import { makeAntigravityAcpModel } from ${JSON.stringify(acpModuleUrl)};
export default {
  model: makeAntigravityAcpModel("gemini-4-neon", {
    command: ${JSON.stringify(fakeAgy)},
    dataDir: ${JSON.stringify(dir)},
    cwd: ${JSON.stringify(dir)},
    exitGraceMs: 100,
  }),
};
`,
    );
    writeFileSync(
      join(app, "agent", "channels", "eve.ts"),
      `import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  auth: (req) => req.headers.get("authorization") === "Bearer l5-bearer"
    ? { authenticator: "test", attributes: {} }
    : null,
});
`,
    );

    const prevDataDir = process.env.ASSISTANT_DATA_DIR;
    delete process.env.ASSISTANT_DATA_DIR;
    const srv = await startIvaServer({
      rootDir: app,
      host: "127.0.0.1",
      port: 0,
    });
    try {
      const turn = await reminderTurn.runReminderTurn(
        "проверь сводку",
        {
          host: `http://127.0.0.1:${String(srv.port)}`,
          auth: { bearer: async () => "l5-bearer" },
        },
        { log: () => {} },
      );
      assert.equal(turn.status, "failed");
      assert.match(String(turn.failure), /agy upstream crashed/u);
      assert.equal(turn.message, undefined);
    } finally {
      await srv.close();
      await shutdownAllAcpProcesses();
      process.env.ASSISTANT_DATA_DIR = prevDataDir;
    }
  },
);

// ─── P3: Обрыв виден агенту — причина словами; владельцу система не пишет ──

void test("P3a: fire.ts при обрыве потока или сбое agy будит агента с причиной словами, владельцу ничего", async () => {
  const caseDir = mkdtempSync(join(root, "p3-fire-"));
  process.env.ASSISTANT_DATA_DIR = caseDir;
  const rawPrompt =
    "Собери утреннюю сводку по лидам: загрузи скиллы lead-search и hh-radar, проверь 4 источника и сформируй короткий отчёт по новым вакансиям и тендерам в Ташкенте без воды.";
  await add({
    id: "r-e53a1d",
    text: rawPrompt,
    chat: { id: "555", threadId: null },
    schedule: { kind: "at", atMs: NOW },
  });
  await fireDue(NOW, 10);

  const sentRu: string[] = [];
  const wakesRu: Array<{ where: string; reason: string }> = [];
  const codeRu = await runReminderFire("r-e53a1d", {
    env: {
      TELEGRAM_BOT_TOKEN: "bot-token",
      TELEGRAM_DIGEST_CHAT_ID: "555",
      ASSISTANT_BEARER: "test-bearer",
    },
    chat: () => "555",
    translator: async () => RU,
    log: () => {},
    runTurn: async () => ({
      status: "failed",
      cancelled: false,
      failure: "stream ended without a session boundary",
      outcome: reminderTurn.failedTurnOutcome(
        "stream ended without a session boundary",
      ),
      feedback: async () => {},
    }),
    send: async (_bot, _chat, text) => {
      sentRu.push(String(text));
      return { ok: true, fellBack: false, error: "" };
    },
    wake: (input) => {
      wakesRu.push({ where: input.where, reason: input.reason });
      return "wake-id";
    },
  });
  assert.equal(codeRu, 0);
  assert.deepEqual(
    sentRu,
    [],
    "ни сырого текста задания, ни строки об ошибке владельцу",
  );
  assert.equal(wakesRu.length, 1);
  assert.match(wakesRu[0]?.where ?? "", /r-e53a1d/u);
  assert.match(
    wakesRu[0]?.reason ?? "",
    /поток событий кончился до конца хода/iu,
  );
  const [row] = await list();
  assert.equal(row?.delivered, false);
  assert.match(String(row?.error), /stream ended without a session boundary/u);

  // То же на английском языке владельца при ошибке agy (исключение из runTurn)
  await add({
    id: "r-e53a1d-en",
    text: rawPrompt,
    chat: { id: "555", threadId: null },
    schedule: { kind: "at", atMs: NOW },
  });
  await fireDue(NOW, 10);
  const sentEn: string[] = [];
  const wakesEn: string[] = [];
  const codeEn = await runReminderFire("r-e53a1d-en", {
    env: {
      TELEGRAM_BOT_TOKEN: "bot-token",
      TELEGRAM_DIGEST_CHAT_ID: "555",
      ASSISTANT_BEARER: "test-bearer",
    },
    chat: () => "555",
    translator: async () => EN,
    log: () => {},
    runTurn: async () => {
      throw new Error("Antigravity ACP exited with code 1");
    },
    send: async (_bot, _chat, text) => {
      sentEn.push(String(text));
      return { ok: true, fellBack: false, error: "" };
    },
    wake: (input) => {
      wakesEn.push(input.reason);
      return "wake-id";
    },
  });
  assert.equal(codeEn, 0);
  assert.deepEqual(sentEn, []);
  assert.equal(wakesEn.length, 1);
  assert.match(wakesEn[0] ?? "", /Antigravity ACP exited with code 1/u);
});

void test("P3b: proactive при обрыве потока будит агента с причиной словами, владельцу ничего", async () => {
  const dir = mkdtempSync(join(root, "p3-proactive-"));
  const statePath = join(dir, "proactive.json");
  writeFileSync(statePath, JSON.stringify(initialState(NOW - 3_600_000)));
  const sent: string[] = [];
  const wakes: string[] = [];
  const code = await runProactiveTick(NOW, {
    config: () => ({
      ...PROACTIVE_DEFAULTS,
      briefTimes: ["04:00"],
      insightTimes: [],
    }),
    timeZone: "UTC",
    statePath,
    sources: [],
    runTurn: async () => ({
      status: "failed",
      cancelled: false,
      failure: "stream ended without a session boundary",
      outcome: reminderTurn.failedTurnOutcome(
        "stream ended without a session boundary",
      ),
      feedback: async () => {},
    }),
    send: async (part) => {
      sent.push(part);
      return { ok: true, error: "" };
    },
    translate: async () => RU,
    log: () => {},
    wake: (input) => {
      wakes.push(input.reason);
      return "wake-id";
    },
  });
  assert.equal(code, 1);
  assert.deepEqual(sent, []);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0] ?? "", /поток событий кончился до конца хода/iu);
});
