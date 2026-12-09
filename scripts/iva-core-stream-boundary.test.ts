/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// Договор eve (T2334, cc10e9d8): граница хода — только session.*. Живой стрим настоящего
// сервера iva-core закрывается на session.waiting/failed, а не на turn.*.
import "./lib/ts-esm-hooks.ts";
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
import test from "node:test";
import { Client, type MessageStreamEvent } from "eve/client";
import { startIvaServer } from "eve/core/server";
import { runReminderTurn } from "./lib/reminder-turn.ts";

type Mode = "ok" | "fail" | "transient" | "cancel";
const BEARER = "boundary-test-bearer";
const ANSWER = "Договорённости проверены.";
const REASON = "prompt rejected by provider";
const TRANSIENT = "model quota exceeded";
const LIMIT = { timeout: 10_000 };

// Данные сессий — в папке временного приложения, а не в общей.
delete process.env.ASSISTANT_DATA_DIR;

// Пауза держит ход живым, пока стрим подключается. fail — терминальный отказ провайдера
// (400); transient — временный сбой без повторов, по T2387 он уходит в session.waiting.
// cancel ждёт отмены.
const agentSource = (mode: Mode) => `
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const abort = () => reject(new Error("aborted"));
  if (signal?.aborted) return abort();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); abort(); }, { once: true });
});
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
export default {
  model: {
    specificationVersion: "v3", provider: "test", modelId: "boundary", supportedUrls: {},
    async doStream({ abortSignal }) {
      await sleep(${mode === "cancel" ? 10_000 : 150}, abortSignal);
      if (${JSON.stringify(mode)} === "fail")
        throw Object.assign(new Error(${JSON.stringify(REASON)}), { statusCode: 400 });
      if (${JSON.stringify(mode)} === "transient") throw new Error(${JSON.stringify(TRANSIENT)});
      return { stream: new ReadableStream({ start(c) {
        c.enqueue({ type: "text-start", id: "t" });
        c.enqueue({ type: "text-delta", id: "t", delta: ${JSON.stringify(ANSWER)} });
        c.enqueue({ type: "text-end", id: "t" });
        c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
        c.close();
      } }) };
    },
  },
};
`;

const eveChannelSource = `import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  auth: (req) => req.headers.get("authorization") === "Bearer ${BEARER}"
    ? { authenticator: "test-bearer", attributes: {} }
    : null,
});
`;

async function withServer(
  mode: Mode,
  body: (host: string) => Promise<void>,
): Promise<void> {
  const app = mkdtempSync(join(tmpdir(), "iva-stream-boundary-"));
  mkdirSync(join(app, "agent", "channels"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(app, "node_modules"));
  writeFileSync(join(app, "agent", "agent.ts"), agentSource(mode));
  writeFileSync(join(app, "agent", "channels", "eve.ts"), eveChannelSource);
  const srv = await startIvaServer({
    rootDir: app,
    host: "127.0.0.1",
    port: 0,
  });
  try {
    await body(`http://127.0.0.1:${String(srv.port)}`);
  } finally {
    await srv.close();
    rmSync(app, { recursive: true, force: true });
  }
}

/** События живого стрима хода, пока сервер его не закроет; cancel гасит ход после старта. */
async function liveTurn(
  host: string,
  cancel = false,
): Promise<MessageStreamEvent[]> {
  const client = new Client({ host, auth: { bearer: BEARER } });
  const { response, session } = await client.sessions.create({
    message: "Проверь договорённости",
  });
  const events: MessageStreamEvent[] = [];
  for await (const ev of response) {
    events.push(ev);
    if (cancel && ev.type === "turn.started") void session.cancel();
  }
  return events;
}

/** turn.* стоит перед последним событием стрима, а последнее — граница session.*. */
function assertClosedOn(
  events: readonly MessageStreamEvent[],
  turnEnd: MessageStreamEvent["type"],
  boundary: MessageStreamEvent["type"],
): void {
  const types = events.map((e) => e.type);
  assert.equal(types.at(-1), boundary, JSON.stringify(types));
  const end = types.indexOf(turnEnd);
  assert.ok(end >= 0 && end < types.length - 1, JSON.stringify(types));
}

test(
  "P1: turn.completed → session.waiting, runReminderTurn отдаёт текст",
  LIMIT,
  () =>
    withServer("ok", async (host) => {
      const auth = { bearer: () => Promise.resolve(BEARER) };
      const turn = await runReminderTurn("Проверь договорённости", {
        host,
        auth,
      });
      assert.equal(turn.status, "waiting");
      assert.equal(turn.cancelled, false);
      assert.equal(turn.message, ANSWER);
    }),
);

test("P2: терминальный провал хода → session.failed с причиной", LIMIT, () =>
  withServer("fail", async (host) => {
    const events = await liveTurn(host);
    assertClosedOn(events, "turn.failed", "session.failed");
    assert.match(JSON.stringify(events.at(-1)?.data), new RegExp(REASON, "u"));
  }),
);

test("P3: отмена → turn.cancelled, затем session.waiting", LIMIT, () =>
  withServer("cancel", async (host) => {
    assertClosedOn(
      await liveTurn(host, true),
      "turn.cancelled",
      "session.waiting",
    );
  }),
);

test("P4: стрим закрывается на session.*, а не на turn.completed", LIMIT, () =>
  withServer("ok", async (host) => {
    assertClosedOn(await liveTurn(host), "turn.completed", "session.waiting");
  }),
);

// D7 (T2387): временный сбой модели паркует сессию, как eve (harness/emission.ts:180-198);
// читатель напоминания берёт причину из turn.failed до границы session.waiting.
test(
  "P5: временный сбой модели → turn.failed, затем session.waiting; runReminderTurn отдаёт причину",
  LIMIT,
  () =>
    withServer("transient", async (host) => {
      assertClosedOn(await liveTurn(host), "turn.failed", "session.waiting");
      const auth = { bearer: () => Promise.resolve(BEARER) };
      const turn = await runReminderTurn("Проверь договорённости", {
        host,
        auth,
      });
      assert.equal(turn.status, "failed");
      assert.equal(turn.cancelled, false);
      assert.match(turn.failure ?? "", new RegExp(TRANSIENT, "u"));
      assert.equal(turn.message, undefined);
    }),
);
