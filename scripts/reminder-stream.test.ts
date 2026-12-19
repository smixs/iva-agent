/* eslint-disable @typescript-eslint/require-await -- Async HTTP and transport doubles preserve external I/O boundaries. */
// Обратные тесты REMINDER-STREAM (T2489, R292, D4849, W1078):
// P1: ход напоминания с открытым потоком /eve/v1/session/:id/stream без событий turn.*/session.*:
//     когда сервер по запросу состояния говорит, что ход не идёт или сессии нет, бегун закрывает
//     поток и ход кончается отказом с причиной словами; её получает агент (ADR-0040), не владелец.
// P2: прежний ход того же напоминания ещё жив (сервер говорит running): на следующем тике этого
//     напоминания владелец получает ровно одну строку «прошлый ход идёт N минут, /stop снимет»,
//     ход не обрывается и не дублируется.
// P3: законный долгий ход с живой работой не обрывается ничем из P1/P2 (нет конца по тишине/часам).
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { startIvaServer } from "eve/core/server";
import type {
  RunScheduledJobOptions,
  RunScheduledJobResult,
} from "#lib/schedule-runner.ts";

const root = mkdtempSync(join(tmpdir(), "iva-reminder-stream-"));
process.env.ASSISTANT_DATA_DIR = join(root, "data");
process.env.ASSISTANT_TIMEZONE = "UTC";
mkdirSync(process.env.ASSISTANT_DATA_DIR, { recursive: true });
after(() => rmSync(root, { recursive: true, force: true }));

const { add, fireDue, list, recordDelivery, recordTurnSession } =
  await import("#lib/reminder-store.ts");
const { runReminderTick } = await import("#lib/reminder-tick.ts");
const { runReminderFire } = await import("./reminders/fire.ts");
const { runReminderTurn } = await import("./lib/reminder-turn.ts");

let caseDir = "";
beforeEach(() => {
  caseDir = mkdtempSync(join(root, "case-"));
  process.env.ASSISTANT_DATA_DIR = caseDir;
});

const NOW = Date.UTC(2026, 11, 9, 19, 0, 0);
const RU = (_en: string, ru: string) => ru;
const EN = (en: string) => en;

function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timed out after ${ms}ms waiting for ${label}`));
    }, ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

type MockEveOptions = {
  readonly sessionId: string;
  snapshotStatus: () => { readonly http: number; readonly body: unknown };
};

async function startMockEveServer(opts: MockEveOptions) {
  let streamRes: ServerResponse | null = null;
  let streamOpenedResolve = () => {};
  const streamOpened = new Promise<void>((resolve) => {
    streamOpenedResolve = resolve;
  });
  let streamClosedResolve = () => {};
  const streamClosed = new Promise<void>((resolve) => {
    streamClosedResolve = resolve;
  });
  let isStreamClosed = false;
  let snapshotHits = 0;
  let cancelHits = 0;
  let resetHits = 0;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/eve/v1/session") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sessionId: opts.sessionId }));
      return;
    }
    if (
      req.method === "GET" &&
      url.pathname === `/eve/v1/session/${opts.sessionId}/stream`
    ) {
      res.writeHead(200, {
        "content-type": "application/x-ndjson; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.flushHeaders();
      streamRes = res;
      streamOpenedResolve();
      req.on("close", () => {
        isStreamClosed = true;
        streamClosedResolve();
      });
      return;
    }
    if (
      req.method === "GET" &&
      url.pathname === `/eve/v1/session/${opts.sessionId}/snapshot`
    ) {
      snapshotHits += 1;
      const reply = opts.snapshotStatus();
      res.writeHead(reply.http, { "content-type": "application/json" });
      res.end(
        typeof reply.body === "string"
          ? reply.body
          : JSON.stringify(reply.body),
      );
      return;
    }
    if (
      req.method === "POST" &&
      url.pathname === `/eve/v1/session/${opts.sessionId}/cancel`
    ) {
      cancelHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "cancelling" }));
      return;
    }
    if (
      req.method === "POST" &&
      url.pathname === `/eve/v1/session/${opts.sessionId}/reset`
    ) {
      resetHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "reset" }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    host: `http://127.0.0.1:${port}`,
    streamOpened,
    streamClosed,
    isStreamClosed: () => isStreamClosed,
    snapshotHits: () => snapshotHits,
    cancelHits: () => cancelHits,
    resetHits: () => resetHits,
    pushEvent: (ev: Record<string, unknown>) => {
      streamRes?.write(`${JSON.stringify(ev)}\n`);
    },
    endStream: () => {
      streamRes?.end();
    },
    close: async () => {
      streamRes?.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

// ─── P1a: iva-core сам закрывает /stream для неидущей/сброшенной сессии ───────

void test("P1a: iva-core закрывает /stream, если сессия idle без session.* или сброшена", async () => {
  const dir = mkdtempSync(join(root, "iva-core-p1a-"));
  const app = join(dir, "app");
  mkdirSync(join(app, "agent", "channels"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(app, "node_modules"));
  writeFileSync(
    join(app, "agent", "agent.ts"),
    `export default { model: { specificationVersion: "v2", provider: "mock", modelId: "mock", supportedUrls: {}, doGenerate: async () => { throw new Error("unused"); }, doStream: async () => { throw new Error("unused"); } } };\n`,
  );
  writeFileSync(
    join(app, "agent", "channels", "eve.ts"),
    `import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  auth: (req) => req.headers.get("authorization") === "Bearer p1a-token"
    ? { authenticator: "test", attributes: {} }
    : null,
});\n`,
  );

  const prevDataDir = process.env.ASSISTANT_DATA_DIR;
  delete process.env.ASSISTANT_DATA_DIR;
  const srv = await startIvaServer({ rootDir: app, host: "127.0.0.1", port: 0 });
  try {
    const base = `http://127.0.0.1:${String(srv.port)}`;
    const auth = { authorization: "Bearer p1a-token" };
    // Сессия существует, но ход не идёт (idle) и событий session.* нет.
    const idleSession = srv.sessions.create({ channelKind: "http" });
    const streamRes = await fetch(
      `${base}/eve/v1/session/${encodeURIComponent(idleSession.id)}/stream`,
      { headers: auth, signal: AbortSignal.timeout(2_000) },
    );
    assert.equal(streamRes.status, 200);
    const body = await withTimeout(
      streamRes.text(),
      1_500,
      "idle /stream to close without session boundary",
    );
    assert.equal(body, "");

    // Сброс сессии закрывает уже открытый поток.
    const runningSession = srv.sessions.create({ channelKind: "http" });
    runningSession.status = "running";
    const openStream = await fetch(
      `${base}/eve/v1/session/${encodeURIComponent(runningSession.id)}/stream`,
      { headers: auth, signal: AbortSignal.timeout(2_000) },
    );
    assert.equal(openStream.status, 200);
    const resetRes = await fetch(
      `${base}/eve/v1/session/${encodeURIComponent(runningSession.id)}/reset`,
      { method: "POST", headers: auth },
    );
    assert.equal(resetRes.status, 200);
    await withTimeout(
      openStream.text(),
      1_500,
      "open /stream to close on session reset",
    );
  } finally {
    await srv.close();
    process.env.ASSISTANT_DATA_DIR = prevDataDir;
  }
});

// ─── P1b: залипший открытый поток + сервер говорит idle -> бегун закрывает поток ─

void test("P1b: открытый поток без событий + сервер говорит idle -> поток закрыт, причина у агента", async () => {
  const mock = await startMockEveServer({
    sessionId: "sess-p1-idle",
    snapshotStatus: () => ({
      http: 200,
      body: { id: "sess-p1-idle", status: "idle", events: [] },
    }),
  });
  try {
    await add({
      id: "r-p1-idle",
      text: "Проверь ловушку договорённостей",
      chat: { id: "555", threadId: null },
      schedule: { kind: "at", atMs: NOW },
    });
    await fireDue(NOW, 10);

    const sent: string[] = [];
    const wakes: string[] = [];
    const firePromise = runReminderFire("r-p1-idle", {
      env: {
        TELEGRAM_BOT_TOKEN: "bot-token",
        TELEGRAM_DIGEST_CHAT_ID: "555",
        ASSISTANT_BEARER: "test-bearer",
        ASSISTANT_HOST: mock.host,
      },
      chat: () => "555",
      translator: async () => RU,
      log: () => {},
      send: async (_bot, _chat, text) => {
        sent.push(String(text));
        return { ok: true, fellBack: false, error: "" };
      },
      wake: (input) => {
        wakes.push(input.reason);
        return "wake-id";
      },
    });

    await withTimeout(mock.streamOpened, 2_000, "stream to open");
    // Реальный SIGHUP от тика напоминания будит сверку внутри fire.ts / reminder-turn.ts.
    process.kill(process.pid, "SIGHUP");

    const code = await withTimeout(
      firePromise,
      1_500,
      "fire.ts to end turn after server says idle",
    );
    assert.equal(code, 0);
    await withTimeout(mock.streamClosed, 1_000, "HTTP stream to be closed");
    assert.equal(mock.isStreamClosed(), true, "бегун обязан закрыть поток");
    assert.ok(mock.snapshotHits() >= 1, "должен спросить состояние у сервера");
    assert.deepEqual(sent, []);
    assert.equal(wakes.length, 1);
    assert.match(wakes[0] ?? "", /ход на сервере уже не идёт/iu);
    const [row] = await list();
    assert.equal(row?.delivered, false);
    assert.match(String(row?.error), /turn is not running on the server/u);
  } finally {
    await mock.close();
  }
});

// ─── P1c: залипший открытый поток + сервер говорит 404 (сессии нет) ──────────

void test("P1c: открытый поток без событий + сервер говорит 404 -> поток закрыт, причина у агента", async () => {
  const mock = await startMockEveServer({
    sessionId: "sess-p1-404",
    snapshotStatus: () => ({ http: 404, body: "not found" }),
  });
  try {
    await add({
      id: "r-p1-404",
      text: "Проверь ловушку договорённостей",
      chat: { id: "555", threadId: null },
      schedule: { kind: "at", atMs: NOW },
    });
    await fireDue(NOW, 10);

    const sent: string[] = [];
    const wakes: string[] = [];
    const listeners = new Set<() => void>();
    const firePromise = runReminderFire("r-p1-404", {
      env: {
        TELEGRAM_BOT_TOKEN: "bot-token",
        TELEGRAM_DIGEST_CHAT_ID: "555",
        ASSISTANT_BEARER: "test-bearer",
        ASSISTANT_HOST: mock.host,
      },
      chat: () => "555",
      translator: async () => RU,
      log: () => {},
      runTurn: (prompt, options, deps) =>
        runReminderTurn(prompt, options, {
          ...deps,
          reconcile: (check: () => void) => {
            listeners.add(check);
            return () => listeners.delete(check);
          },
        }),
      send: async (_bot, _chat, text) => {
        sent.push(String(text));
        return { ok: true, fellBack: false, error: "" };
      },
      wake: (input) => {
        wakes.push(input.reason);
        return "wake-id";
      },
    });

    await withTimeout(mock.streamOpened, 2_000, "stream to open");
    for (const trigger of listeners) trigger();

    const code = await withTimeout(
      firePromise,
      1_500,
      "fire.ts to end turn after server returns 404",
    );
    assert.equal(code, 0);
    await withTimeout(mock.streamClosed, 1_000, "HTTP stream to be closed");
    assert.equal(mock.isStreamClosed(), true);
    assert.deepEqual(sent, []);
    assert.equal(wakes.length, 1);
    assert.match(wakes[0] ?? "", /сессии больше нет на сервере/iu);
    const [row] = await list();
    assert.equal(row?.delivered, false);
    assert.match(String(row?.error), /session not found on the server/u);
  } finally {
    await mock.close();
  }
});

// ─── P1d: тик напоминания шлёт SIGHUP живому ребёнку, когда сервер говорит idle/404 ─

void test("P1d: тик напоминания будит живого ребёнка сигналом SIGHUP, если сервер говорит idle/missing", async () => {
  await add({
    id: "r-p1-tick",
    text: "Почасовая проверка",
    schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC" },
    nextRunAtMs: NOW,
  });

  const signals: NodeJS.Signals[] = [];
  let finishChild = () => {};
  const childDone = new Promise<RunScheduledJobResult>((resolve) => {
    finishChild = () =>
      resolve({ skipped: false, ok: true, code: 0, signal: null });
  });
  const spawnedArgvs: (readonly string[])[] = [];
  const memory = { firing: new Set<string>() };

  const runJob = (
    options: RunScheduledJobOptions,
  ): Promise<RunScheduledJobResult> => {
    spawnedArgvs.push(options.argv);
    options.onSpawn?.({
      kill: (sig: NodeJS.Signals) => {
        signals.push(sig);
        return true;
      },
    });
    return childDone;
  };

  // Тик 1: забирает строку и держит ребёнка живым.
  const tick1 = await runReminderTick({
    nowMs: NOW,
    dispatchOnly: true,
    runJob,
    memory,
    log: () => {},
  });
  assert.equal(tick1.claimed, 1);

  const [rowAfterFire] = await list();
  await recordTurnSession("r-p1-tick", {
    firedAt: rowAfterFire?.firedAt ?? null,
    sessionId: "sess-dead",
  });

  // Тик 2 через минуту: сервер говорит, что сессия пропала (missing).
  const tick2 = await runReminderTick({
    nowMs: NOW + 60_000,
    dispatchOnly: true,
    runJob,
    memory,
    log: () => {},
    checkSession: async () => ({ kind: "missing" as const }),
  });

  assert.equal(tick2.claimed, 0, "дублировать идущую строку нельзя");
  assert.deepEqual(
    signals,
    ["SIGHUP"],
    "тик обязан разбудить ребёнка сигналом сверки, чтобы тот закрыл поток",
  );
  assert.equal(
    spawnedArgvs.length,
    1,
    "повторный запуск fire.ts не должен происходить",
  );
  finishChild();
});

// ─── P2: прошлый ход жив -> одна строка за тик «прошлый ход идёт N минут, /stop снимет» ─

void test("P2: прежний ход жив на сервере -> одна строка владельцу за тик, ход не тронут и не дублируется", async () => {
  await add({
    id: "r-p2",
    text: "Ловушка договорённостей",
    chat: { id: "555", threadId: null },
    schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC" },
    nextRunAtMs: NOW,
  });

  const signals: NodeJS.Signals[] = [];
  const spawnedArgvs: (readonly string[])[] = [];
  let finishOriginal = () => {};
  const originalDone = new Promise<RunScheduledJobResult>((resolve) => {
    finishOriginal = () =>
      resolve({ skipped: false, ok: true, code: 0, signal: null });
  });
  const memory = { firing: new Set<string>() };

  const runJob = (
    options: RunScheduledJobOptions,
  ): Promise<RunScheduledJobResult> => {
    spawnedArgvs.push(options.argv);
    if (options.argv[2] === "running") {
      return Promise.resolve({ skipped: false, ok: true, code: 0, signal: null });
    }
    options.onSpawn?.({
      kill: (sig: NodeJS.Signals) => {
        signals.push(sig);
        return true;
      },
    });
    return originalDone;
  };

  // 19:00 — первый тик запускает ход.
  const first = await runReminderTick({
    nowMs: NOW,
    dispatchOnly: true,
    runJob,
    memory,
    log: () => {},
  });
  assert.equal(first.claimed, 1);

  const [afterFirst] = await list();
  assert.ok(afterFirst);
  const nextSlot = afterFirst.nextRunAtMs; // 20:00
  await recordTurnSession("r-p2", {
    firedAt: afterFirst.firedAt,
    sessionId: "sess-live",
  });

  const checkLive = async () => ({ kind: "running" as const });

  // 19:30 — раньше следующего тика напоминания: ничего не шлём и ход не трогаем.
  await runReminderTick({
    nowMs: NOW + 30 * 60_000,
    dispatchOnly: true,
    runJob,
    memory,
    log: () => {},
    checkSession: checkLive,
  });
  assert.equal(spawnedArgvs.length, 1);

  // 20:00 — наступил следующий тик этого напоминания: ровно одно уведомление «60 минут».
  const atNext = await runReminderTick({
    nowMs: nextSlot,
    dispatchOnly: true,
    runJob,
    memory,
    log: () => {},
    checkSession: checkLive,
  });
  assert.equal(atNext.claimed, 0, "второй ход не запускается");
  assert.deepEqual(signals, [], "живой ход не обрывается");
  assert.deepEqual(spawnedArgvs.slice(1), [
    ["scripts/reminders/fire.ts", "r-p2", "running", "60"],
  ]);

  // 20:00:01 и 20:01:00 — тот же тик: повторной строки нет.
  for (const offset of [1_000, 60_000]) {
    await runReminderTick({
      nowMs: nextSlot + offset,
      dispatchOnly: true,
      runJob,
      memory,
      log: () => {},
      checkSession: checkLive,
    });
  }
  assert.equal(
    spawnedArgvs.length,
    2,
    "владелец должен получить строку ровно один раз за тик",
  );

  // 21:00 — следующий слот расписания: одна строка «120 минут».
  await runReminderTick({
    nowMs: nextSlot + 60 * 60_000,
    dispatchOnly: true,
    runJob,
    memory,
    log: () => {},
    checkSession: checkLive,
  });
  assert.deepEqual(spawnedArgvs.slice(1), [
    ["scripts/reminders/fire.ts", "r-p2", "running", "60"],
    ["scripts/reminders/fire.ts", "r-p2", "running", "120"],
  ]);
  assert.deepEqual(signals, [], "живой ход всё ещё не тронут");

  // Проверяем саму отправку режима running в fire.ts (RU и EN) — строку в таблице не закрывает.
  const sentRu: string[] = [];
  const codeRu = await runReminderFire(
    "r-p2",
    {
      env: {
        TELEGRAM_BOT_TOKEN: "bot-token",
        TELEGRAM_DIGEST_CHAT_ID: "555",
      },
      chat: () => "555",
      translator: async () => RU,
      log: () => {},
      send: async (_bot, _chat, text) => {
        sentRu.push(String(text));
        return { ok: true, fellBack: false, error: "" };
      },
    },
    "running",
    "60",
  );
  assert.equal(codeRu, 0);
  assert.deepEqual(sentRu, [
    "Напоминание r-p2: прошлый ход идёт 60 минут, /stop снимет.",
  ]);

  const sentEn: string[] = [];
  const codeEn = await runReminderFire(
    "r-p2",
    {
      env: {
        TELEGRAM_BOT_TOKEN: "bot-token",
        TELEGRAM_DIGEST_CHAT_ID: "555",
      },
      chat: () => "555",
      translator: async () => EN,
      log: () => {},
      send: async (_bot, _chat, text) => {
        sentEn.push(String(text));
        return { ok: true, fellBack: false, error: "" };
      },
    },
    "running",
    "60",
  );
  assert.equal(codeEn, 0);
  assert.deepEqual(sentEn, [
    "Reminder r-p2: previous turn has been running for 60 minutes, /stop will cancel it.",
  ]);

  // Строка в таблице остаётся открытой для настоящего исхода первого хода.
  const [stillOpen] = await list();
  assert.equal(stillOpen?.delivered, null);
  assert.equal(stillOpen?.error, null);

  await recordDelivery("r-p2", {
    firedAt: afterFirst.firedAt,
    delivered: true,
    error: null,
  });
  finishOriginal();
});

// ─── P3: законный долгий живой ход не обрывается ни P1, ни P2, ни сбоем сверки ─

void test("P3: законный долгий ход с живой работой переживает тики, сверки и 503 без обрыва", async (t) => {
  let probeCount = 0;
  let waitNextProbe = () => {};
  const nextProbe = () =>
    new Promise<void>((resolve) => {
      waitNextProbe = resolve;
    });
  const mock = await startMockEveServer({
    sessionId: "sess-p3-long",
    snapshotStatus: () => {
      probeCount += 1;
      waitNextProbe();
      if (probeCount === 2) {
        return { http: 503, body: "temporary unavailable" };
      }
      return {
        http: 200,
        body: { id: "sess-p3-long", status: "running", events: [] },
      };
    },
  });
  let turnPromise: Promise<Awaited<ReturnType<typeof runReminderTurn>>> | undefined;
  try {
    const listeners = new Set<() => void>();
    turnPromise = runReminderTurn(
      "долгая работа",
      {
        host: mock.host,
        auth: { bearer: async () => "test-bearer" },
      },
      {
        log: () => {},
        reconcile: (check: () => void) => {
          listeners.add(check);
          return () => listeners.delete(check);
        },
      },
    );

    await withTimeout(mock.streamOpened, 2_000, "P3 stream to open");
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: NOW });

    // 2 часа работы без событий + 3 события сверки (running, временный 503, running): ход жив!
    for (let i = 0; i < 3; i += 1) {
      t.mock.timers.tick(40 * 60_000);
      const probed = nextProbe();
      for (const trigger of listeners) trigger();
      await withTimeout(probed, 2_000, `P3 snapshot probe #${i + 1}`);
      // Даём ответу сверки обработаться и снять флаг checking.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    t.mock.timers.reset();
    await new Promise<void>((resolve) => setTimeout(resolve, 30));

    assert.equal(
      mock.isStreamClosed(),
      false,
      "живой поток не должен закрываться при status=running или 503",
    );
    assert.equal(mock.cancelHits(), 0, "живой ход нельзя отменять");
    assert.equal(
      mock.snapshotHits(),
      3,
      `ожидались 3 сверки состояния, получили ${mock.snapshotHits()}`,
    );

    // Ход завершается сам через 2 часа и отдаёт настоящий итог.
    mock.pushEvent({
      type: "turn.completed",
      data: {
        outcome: { kind: "text", text: "Долгий отчёт собран полностью." },
      },
    });
    mock.pushEvent({ type: "session.waiting" });
    mock.endStream();

    const turn = await withTimeout(turnPromise, 2_000, "P3 turn to complete");
    assert.equal(turn.status, "waiting");
    assert.equal(turn.message, "Долгий отчёт собран полностью.");
    assert.equal(turn.failure, undefined);
    assert.equal(mock.cancelHits(), 0);
    assert.equal(mock.resetHits(), 1);
  } finally {
    turnPromise?.catch(() => {});
    await mock.close();
  }
});
