/* eslint-disable @typescript-eslint/require-await -- Async doubles preserve external I/O boundaries. */
// Обратные тесты REMINDER-SILENCE-L5 (T2455, просьба R292, случай 09:13 r-e53a1d):
// P1: живая работа (таймер агента 240 с > порог 180 с или прогресс субагента) держит ход.
// P2: настоящее зависание без живой работы обрывается на пороге тишины.
// P3: обрыв виден прямо («итог не получен» с причиной словами, без сырого текста напоминания).
// P4: порог тишины задаётся переменной IVA_REMINDER_TURN_INACTIVITY_MS (по умолчанию 180 с).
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
  makeAntigravityAcpModel,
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

// ─── P1: Живая работа держит ход (таймер 240 с > порог 180 с и субагент) ───

void test("P1a: ход с таймером агента 240 с не обрывается при пороге тишины 180 с и доводит итог", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  const calls: string[] = [];
  let releaseAfterTimer = () => {};
  const waited = new Promise<void>((resolve) => {
    releaseAfterTimer = resolve;
  });

  const createClient = makeFakeTurnClient(async function* () {
    yield { type: "turn.started", data: { turnId: "t1" } };
    // Случай 09:13: агент ставит таймер 4m (240 с), шлёт короткий статус и молчит 240 с.
    yield {
      type: "action.partial",
      data: {
        turnId: "t1",
        callId: "tc-124",
        label: "настраиваю напоминание",
        phase: "started",
        waitMs: 240_000,
      },
    };
    yield {
      type: "action.partial",
      data: {
        turnId: "t1",
        callId: "tc-124",
        label: "настраиваю напоминание",
        phase: "completed",
        waitMs: 240_000,
      },
    };
    yield {
      type: "message.appended",
      data: { delta: "⏳ Жду завершения проверки вакансий hh.uz." },
    };
    await waited;
    yield {
      type: "message.completed",
      data: { message: "Сводка по вакансиям hh.uz готова: 3 целевые компании." },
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
    inactivityMs: 180_000,
    log: () => {},
  });
  await flushMicrotasks();

  // Проходит 240 с полной тишины родительского потока (> 180 с порога).
  t.mock.timers.tick(240_000);
  await flushMicrotasks();

  releaseAfterTimer();
  const result = await running;
  assert.equal(result.status, "waiting");
  assert.equal(
    result.message,
    "Сводка по вакансиям hh.uz готова: 3 целевые компании.",
  );
  assert.deepEqual(calls, ["reset"]);
});

void test("P1b: сквозной проход agy ACP (Timer: 4m / DurationSeconds) → iva-core → runReminderTurn не обрывает ход", { timeout: 15_000 }, async () => {
  resetAcpRuntimeForTests();
  const dir = mkdtempSync(join(root, "e2e-timer-"));
  const fakeAgy = join(dir, "fake-agy-timer.mjs");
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
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-timer-1" } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-schedule",
          title: "schedule",
          status: "in_progress",
          rawInput: { DurationSeconds: "2", Prompt: "Check subagent" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-schedule",
          title: "Timer: 2s",
          status: "completed",
        },
      },
    });
    // Тишина 750мс при пороге тишины 350мс, укладывается в объявленный таймер 2s (2000мс)
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Итог после таймера агента." },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } },
      });
    }, 750);
  }
});
`,
    "utf8",
  );
  chmodSync(fakeAgy, 0o755);

  const app = join(dir, "app");
  mkdirSync(join(app, "agent", "channels"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(app, "node_modules"));
  const acpModuleUrl = new URL("../agent/lib/antigravity-acp.ts", import.meta.url).href;
  writeFileSync(
    join(app, "agent", "agent.ts"),
    `import { makeAntigravityAcpModel } from ${JSON.stringify(acpModuleUrl)};
import { getActiveBrokerEnv } from "eve/core/tool-loop";
export default {
  model: makeAntigravityAcpModel("gemini-4-neon", {
    command: ${JSON.stringify(fakeAgy)},
    dataDir: ${JSON.stringify(dir)},
    cwd: ${JSON.stringify(dir)},
    promptTimeoutMs: 400,
    exitGraceMs: 100,
    onProgress: (label, phase, meta) => {
      getActiveBrokerEnv()?.onProgress?.(label, phase, meta);
    },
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
  const srv = await startIvaServer({ rootDir: app, host: "127.0.0.1", port: 0 });
  try {
    const turn = await reminderTurn.runReminderTurn(
      "проверь сводку",
      {
        host: `http://127.0.0.1:${String(srv.port)}`,
        auth: { bearer: async () => "l5-bearer" },
      },
      { inactivityMs: 350, log: () => {} },
    );
    assert.equal(turn.status, "waiting");
    assert.equal(turn.message, "Итог после таймера агента.");
  } finally {
    await srv.close();
    await shutdownAllAcpProcesses();
    process.env.ASSISTANT_DATA_DIR = prevDataDir;
  }
});

void test("P1c: живой субагент agy (рост transcript.jsonl без таймера) шлёт пульс и держит ход дольше promptTimeoutMs", { timeout: 15_000 }, async () => {
  resetAcpRuntimeForTests();
  const dir = mkdtempSync(join(root, "acp-subagent-"));
  const brainDir = join(dir, "brain");
  const subId = "3789483d-3a58-4bcd-a1bc-a8e9473684a1";
  const subLogsDir = join(brainDir, subId, ".system_generated", "logs");
  mkdirSync(subLogsDir, { recursive: true });
  const subTranscript = join(subLogsDir, "transcript.jsonl");
  writeFileSync(subTranscript, '{"step_index":0}\n', "utf8");

  const fakeAgy = join(dir, "fake-agy-sub.mjs");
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
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sub-1" } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-sub",
          title: "invoke_subagent",
          status: "completed",
          rawOutput: JSON.stringify({ conversationId: ${JSON.stringify(subId)} }),
        },
      },
    });
    // Родитель молчит 550мс (> promptTimeoutMs=220мс), пока субагент пишет шаги в transcript.jsonl
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Итог от субагента." },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } },
      });
    }, 550);
  }
});
`,
    "utf8",
  );
  chmodSync(fakeAgy, 0o755);

  const progressEvents: Array<{ label: string; phase: string }> = [];
  let step = 1;
  const writer = setInterval(() => {
    writeFileSync(subTranscript, `{"step_index":${String(step++)}}\n`, "utf8");
  }, 90);
  try {
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      command: fakeAgy,
      dataDir: dir,
      cwd: dir,
      promptTimeoutMs: 220,
      exitGraceMs: 100,
      onProgress: (label, phase) => {
        progressEvents.push({ label, phase });
      },
      ...({ brainDir, subagentPollMs: 70 } as Record<string, unknown>),
    });
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Жди помощника" }] }],
    });
    const reader = stream.getReader();
    let text = "";
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (next.value.type === "text-delta") text += next.value.delta;
    }
    assert.equal(text, "Итог от субагента.");
    assert.ok(
      progressEvents.length >= 2,
      `ожидались пульсы прогресса субагента, получили: ${JSON.stringify(progressEvents)}`,
    );
  } finally {
    clearInterval(writer);
    await shutdownAllAcpProcesses();
  }
});

// ─── P2: Настоящее зависание без живой работы обрывается на пороге ─────────

void test("P2a: настоящее зависание без живой работы обрывается на пороге 180 с", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  const calls: string[] = [];
  const createClient = makeFakeTurnClient(async function* () {
    yield { type: "turn.started", data: { turnId: "t-hang" } };
    await new Promise(() => {});
  }, calls);

  const running = reminderTurn
    .runReminderTurn("r-hang", OPTIONS, {
      createClient,
      inactivityMs: 180_000,
      log: () => {},
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  await flushMicrotasks();

  t.mock.timers.tick(180_000);
  await flushMicrotasks();

  const err = await running;
  assert.ok(err instanceof reminderTurn.ReminderTurnError);
  assert.equal(err.message, "no activity for 180000ms");
  assert.deepEqual(calls, ["cancel:true", "reset"]);
});

void test("P2b: зависание после истечения 240 с таймера всё равно обрывается", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  const calls: string[] = [];
  const createClient = makeFakeTurnClient(async function* () {
    yield {
      type: "action.partial",
      data: { callId: "tc-124", phase: "started", waitMs: 240_000 },
    };
    await new Promise(() => {});
  }, calls);

  const running = reminderTurn
    .runReminderTurn("r-hang-after-timer", OPTIONS, {
      createClient,
      inactivityMs: 180_000,
      log: () => {},
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  await flushMicrotasks();

  t.mock.timers.tick(240_000 + 180_000);
  await flushMicrotasks();

  const err = await running;
  assert.ok(err instanceof reminderTurn.ReminderTurnError);
  assert.deepEqual(calls, ["cancel:true", "reset"]);
});

void test("P2c: зависший субагент (transcript.jsonl не растёт) не шлёт ложных пульсов и обрывается", { timeout: 10_000 }, async () => {
  resetAcpRuntimeForTests();
  const dir = mkdtempSync(join(root, "acp-subagent-hang-"));
  const brainDir = join(dir, "brain");
  const subId = "4789483d-3a58-4bcd-a1bc-a8e9473684a2";
  const subLogsDir = join(brainDir, subId, ".system_generated", "logs");
  mkdirSync(subLogsDir, { recursive: true });
  writeFileSync(join(subLogsDir, "transcript.jsonl"), '{"step_index":0}\n', "utf8");

  const fakeAgy = join(dir, "fake-agy-sub-hang.mjs");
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
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-sub-hang-1" } });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-sub",
          title: "invoke_subagent",
          status: "completed",
          rawOutput: JSON.stringify({ conversationId: ${JSON.stringify(subId)} }),
        },
      },
    });
    // Субагент завис (файл не меняется), родитель молчит вечно
  }
});
`,
    "utf8",
  );
  chmodSync(fakeAgy, 0o755);

  const progressCalls: string[] = [];
  try {
    const model = makeAntigravityAcpModel("gemini-4-neon", {
      command: fakeAgy,
      dataDir: dir,
      cwd: dir,
      promptTimeoutMs: 250,
      exitGraceMs: 100,
      onProgress: (label, _phase, meta) => {
        progressCalls.push(`${label}:${meta?.callId ?? ""}`);
      },
      brainDir,
      subagentPollMs: 60,
    });
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "Жди зависшего" }] }],
    });
    await assert.rejects(async () => {
      const reader = stream.getReader();
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
      }
    }, /timed out/u);
    assert.deepEqual(
      progressCalls.filter((c) => c.includes(`subagent:${subId}`)),
      [],
      "зависший субагент не должен слать ложные пульсы",
    );
  } finally {
    await shutdownAllAcpProcesses();
  }
});

// ─── P3: Обрыв виден прямо — «итог не получен», не сырой текст напоминания ──

void test("P3a: fire.ts при обрыве по тишине шлёт владельцу прямую строку «итог не получен» с причиной словами, а не сырой текст напоминания", async () => {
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
  const codeRu = await runReminderFire("r-e53a1d", {
    env: {
      TELEGRAM_BOT_TOKEN: "bot-token",
      TELEGRAM_DIGEST_CHAT_ID: "555",
      ASSISTANT_BEARER: "test-bearer",
    },
    chat: () => "555",
    translator: async () => RU,
    log: () => {},
    runTurn: async () => {
      throw new reminderTurn.ReminderTurnError("no activity for 180000ms");
    },
    send: async (_bot, _chat, text) => {
      sentRu.push(String(text));
      return { ok: true, fellBack: false, error: "" };
    },
  });
  assert.equal(codeRu, 0);
  assert.equal(sentRu.length, 1);
  assert.match(sentRu[0] ?? "", /итог не получен/iu);
  assert.match(sentRu[0] ?? "", /r-e53a1d/u);
  assert.match(sentRu[0] ?? "", /ход молчал слишком долго/iu);
  assert.doesNotMatch(
    sentRu[0] ?? "",
    /Собери утреннюю сводку по лидам/u,
    "сырой текст задания напоминания не должен уходить владельцу под видом отчёта",
  );
  assert.doesNotMatch(
    sentRu[0] ?? "",
    /no activity for 180000ms/u,
    "причина должна быть словами на языке владельца",
  );
  const [row] = await list();
  assert.equal(row?.delivered, true);
  assert.match(String(row?.error), /no activity for 180000ms/u);

  // То же на английском языке владельца
  await add({
    id: "r-e53a1d-en",
    text: rawPrompt,
    chat: { id: "555", threadId: null },
    schedule: { kind: "at", atMs: NOW },
  });
  await fireDue(NOW, 10);
  const sentEn: string[] = [];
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
      throw new reminderTurn.ReminderTurnError("no activity for 180000ms");
    },
    send: async (_bot, _chat, text) => {
      sentEn.push(String(text));
      return { ok: true, fellBack: false, error: "" };
    },
  });
  assert.equal(codeEn, 0);
  assert.equal(sentEn.length, 1);
  assert.match(sentEn[0] ?? "", /outcome not received/iu);
  assert.match(sentEn[0] ?? "", /the turn was silent for too long/iu);
  assert.doesNotMatch(sentEn[0] ?? "", /Собери утреннюю сводку по лидам/u);
});

void test("P3b: proactive при обрыве по тишине шлёт владельцу прямую строку «итог не получен» с причиной словами", async () => {
  const dir = mkdtempSync(join(root, "p3-proactive-"));
  const statePath = join(dir, "proactive.json");
  writeFileSync(statePath, JSON.stringify(initialState(NOW - 3_600_000)));
  const sent: string[] = [];
  const code = await runProactiveTick(NOW, {
    config: () => ({
      ...PROACTIVE_DEFAULTS,
      briefTimes: ["04:00"],
      insightTimes: [],
    }),
    timeZone: "UTC",
    statePath,
    sources: [],
    runTurn: async () => {
      throw new reminderTurn.ReminderTurnError("no activity for 180000ms");
    },
    send: async (part) => {
      sent.push(part);
      return { ok: true, error: "" };
    },
    translate: async () => RU,
    log: () => {},
  });
  assert.equal(code, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0] ?? "", /итог не получен/iu);
  assert.match(sent[0] ?? "", /ход молчал слишком долго/iu);
  assert.doesNotMatch(sent[0] ?? "", /no activity for 180000ms/u);
});

// ─── P4: Порог тишины — настройка через окружение (по умолчанию 180 с) ─────

void test("P4: порог тишины читается из IVA_REMINDER_TURN_INACTIVITY_MS со значением по умолчанию 180 с", async (t) => {
  const resolveFn = (
    reminderTurn as Record<string, unknown>
  ).resolveReminderInactivityMs as
    | ((env?: NodeJS.ProcessEnv) => number)
    | undefined;
  assert.ok(
    typeof resolveFn === "function",
    "resolveReminderInactivityMs должна быть экспортирована из reminder-turn.ts",
  );
  assert.equal(resolveFn({}), 180_000);
  assert.equal(resolveFn({ IVA_REMINDER_TURN_INACTIVITY_MS: "" }), 180_000);
  assert.equal(resolveFn({ IVA_REMINDER_TURN_INACTIVITY_MS: "0" }), 180_000);
  assert.equal(resolveFn({ IVA_REMINDER_TURN_INACTIVITY_MS: "-5" }), 180_000);
  assert.equal(resolveFn({ IVA_REMINDER_TURN_INACTIVITY_MS: "abc" }), 180_000);
  assert.equal(
    resolveFn({ IVA_REMINDER_TURN_INACTIVITY_MS: "250000" }),
    250_000,
  );

  // Проверяем, что runReminderTurn реально берёт порог из env (250 с > 180 с).
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const createClient = makeFakeTurnClient(async function* () {
    yield { type: "turn.started", data: { turnId: "t-env" } };
    await gate;
    yield {
      type: "turn.completed",
      data: { outcome: { kind: "text", text: "ок при пороге 250с" } },
    };
    yield { type: "session.waiting" };
  });

  const prevEnv = process.env.IVA_REMINDER_TURN_INACTIVITY_MS;
  process.env.IVA_REMINDER_TURN_INACTIVITY_MS = "250000";
  try {
    const running = reminderTurn.runReminderTurn("r-env", OPTIONS, {
      createClient,
      log: () => {},
    });
    await flushMicrotasks();
    // Через 200 с (> 180 с, но < 250 с) ход ещё жив.
    t.mock.timers.tick(200_000);
    await flushMicrotasks();
    release();
    const res = await running;
    assert.equal(res.message, "ок при пороге 250с");
  } finally {
    if (prevEnv === undefined) delete process.env.IVA_REMINDER_TURN_INACTIVITY_MS;
    else process.env.IVA_REMINDER_TURN_INACTIVITY_MS = prevEnv;
  }
});
