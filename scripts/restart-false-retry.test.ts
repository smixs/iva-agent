// TLA+ conformance: specs/RestartRecovery.tla (OneNoticePerTurn, OnlyOwnerTap, OneNewTurn, NoticeEventually), specs/ChatRecord.tla
// R284: после перезапуска Ива не предлагает «Повторить» ход, на который уже ответила.
// Путь с c1 09.12.2026 (specs/ChatRecord.tla, NoRetryOfClosedTurn): ход владельца по
// нажатию кнопки ответил и закрыл запись чата; через час ход напоминания (настоящий
// scripts/reminders/fire.ts в своём процессе) занял чат; `iva update` остановил сервис —
// systemd шлёт SIGTERM всей группе; восстановление перед стартом пометило запись, и жнец
// Bridge закрыл её с «Повторить» на вопрос прошлого, уже отвеченного хода. Вторая половина
// свойства (RetryAfterRestart): обрыв посреди хода владельца по-прежнему предлагает повтор.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "iva-restart-false-retry-"));
const dataDir = join(root, "data");
mkdirSync(dataDir, { recursive: true });
process.env.ASSISTANT_DATA_DIR = dataDir;
process.env.AGENT_LANGUAGE = "ru";
after(() => rmSync(root, { recursive: true, force: true }));

const status = await import("../agent/lib/run-status.ts");
const turnStart = await import("../agent/lib/telegram-turn-start.ts");
const { rememberTurnQuestion } = await import("../agent/lib/turn-question.ts");
const { finishTelegramStatus } = await import("../agent/lib/telegram-draft.ts");
const { add, fireDue } = await import("../agent/lib/reminder-store.ts");
const { rewriteRunStatusesForUpdate } = await import("./lib/wf-store.ts");
const { reapStaleRuns } = await import("./poller/queue.ts");

const records = {
  getStatusImpl: status.getChatStatus,
  setStatusIfImpl: status.setChatStatusIf,
};

/** Ход владельца в личном чате: вход принят, вопрос запомнен, ход начался. */
async function ownerTurn(
  chat: number,
  question: string,
  sessionId: string,
  turnId: string,
): Promise<string> {
  const chatKey = status.chatKeyOf(chat);
  const ingress = await turnStart.publishTelegramEarlyStatus({
    chatKey,
    ...records,
  });
  assert.ok(ingress, "чат свободен: вход владельца берёт запись");
  rememberTurnQuestion(chatKey, { text: question, media: false });
  assert.ok(
    await turnStart.publishTelegramTurnStarted({
      chatKey,
      sessionId,
      turnId,
      draftId: 1,
      ...records,
    }),
  );
  return chatKey;
}

/** Перезапуск, как `iva update`: восстановление до старта, потом жнец Bridge при старте. */
async function restart(): Promise<string[]> {
  rewriteRunStatusesForUpdate(dataDir);
  // Оборванный ход будит агента (ADR-0040): «отправлено» — строки пробуждения, не чат.
  const sent: string[] = [];
  await reapStaleRuns({
    resetImpl: async () => {},
    wakeImpl: (input) => {
      sent.push(`${input.key}\n${input.step ?? ""}`);
    },
    logImpl: () => {},
  });
  return sent;
}

const CHILD = `
  import { writeFileSync } from "node:fs";
  const { runReminderFire } = await import(${JSON.stringify(
    new URL("./reminders/fire.ts", import.meta.url).href,
  )});
  const { runReminderTurn } = await import(${JSON.stringify(
    new URL("./lib/reminder-turn.ts", import.meta.url).href,
  )});
  // Двойник eve: ход идёт и молчит, пока сервис не остановят.
  const response = Object.assign(
    (async function* () {
      // Настоящий ход держит процесс открытым соединением с eve. Пустой промис держит
      // только await, не цикл событий: без живой ручки Node выйдет с кодом 13 (unsettled
      // top-level await) до SIGTERM. Раньше процесс держал таймер сторожа тишины
      // reminder-turn.ts, его убрал 9f7bb90f (T2455); таймер здесь — ручка соединения.
      setInterval(() => {}, 60_000);
      writeFileSync(process.env.R284_CLAIMED, "claimed");
      await new Promise(() => {});
    })(),
    { cancel: () => Promise.resolve(), sessionId: "reminder-session" },
  );
  const createClient = () =>
    Promise.resolve({
      sessions: {
        create: () =>
          Promise.resolve({
            response,
            session: {
              send: () => Promise.resolve(),
              cancel: () => Promise.resolve({ status: "no_active_turn" }),
              reset: () => Promise.resolve(),
            },
          }),
      },
    });
  await runReminderFire(process.env.R284_ROW, {
    env: { TELEGRAM_BOT_TOKEN: "bot-token", ASSISTANT_BEARER: "test-bearer" },
    chat: () => null,
    translator: () => Promise.resolve((english) => english),
    send: () => Promise.resolve({ ok: true, fellBack: false, error: "" }),
    runTurn: (prompt, options, deps) =>
      runReminderTurn(prompt, options, { ...deps, createClient }),
    log: () => {},
  });
`;

/** Настоящий ребёнок напоминания занял чат; сервис останавливают сигналом systemd. */
async function reminderStoppedBySignal(row: string, chatKey: string) {
  const claimed = join(root, `${row}.claimed`);
  const child = spawn(
    process.execPath,
    ["--input-type=module", "--eval", CHILD],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        ASSISTANT_DATA_DIR: dataDir,
        R284_ROW: row,
        R284_CLAIMED: claimed,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<NodeJS.Signals | number | null>((resolve) =>
    child.on("exit", (code, signal) => resolve(signal ?? code)),
  );
  try {
    for (let attempt = 0; !existsSync(claimed); attempt++) {
      assert.ok(attempt < 600, `ребёнок не взял чат: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const during = status.getChatStatus(chatKey);
    assert.equal(during?.status, "running");
    assert.equal(during?.sessionId, "reminder-session");
    child.kill("SIGTERM");
    assert.equal(await exited, "SIGTERM", stderr);
  } finally {
    // Упавшая проверка до SIGTERM оставила бы ребёнка с бессрочным таймером двойника
    // eve: прогон висел бы вместо красного итога. Останавливаем и ждём выход, исходная
    // ошибка уходит дальше без подмены.
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  }
}

void test("NoRetryOfClosedTurn: restart mid reminder turn after an answered owner turn offers no retry (R284)", async () => {
  const chatKey = await ownerTurn(
    7001,
    "Отвечу скептику сам в BB",
    "owner-session",
    "turn_5",
  );
  // Ответ ушёл, ход закрыт: запись свободна, вопрос остался отметкой.
  assert.equal(
    await finishTelegramStatus(
      {
        telegram: {
          chatId: "7001",
          botId: null,
          request: () => Promise.resolve({ ok: true, body: null }),
        },
      },
      "owner-session",
      "completed",
      "turn_5",
    ),
    true,
  );
  assert.equal(status.getChatStatus(chatKey)?.status, "idle");

  const now = Date.now();
  await add({
    id: "r-brief",
    text: "Утренняя сводка личного Telegram",
    chat: { id: "7001", threadId: null },
    schedule: { kind: "at", atMs: now },
  });
  await fireDue(now, 10);
  await reminderStoppedBySignal("r-brief", chatKey);

  const sent = await restart();
  assert.deepEqual(
    sent,
    [],
    "перезапуск после отвеченного хода не будит агента повтором",
  );
  assert.equal(status.getChatStatus(chatKey)?.status, "idle");
});

void test("RetryAfterRestart: restart in the middle of an owner turn wakes the agent with its question", async () => {
  const chatKey = await ownerTurn(
    7002,
    "Составь письмо Руслану",
    "owner-session-2",
    "turn_1",
  );
  const sent = await restart();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^interrupted:7002:\n.*«Составь письмо Руслану»/u);
  assert.equal(status.getChatStatus(chatKey)?.status, "idle");
});
