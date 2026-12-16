/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// TLA+ conformance: specs/SessionTurn.tla, specs/SessionInbox.tla, specs/BrokerGrant.tla,
// specs/BackgroundReply.tla, specs/AcpCompactionRotation.tla
// Положительные регрессионные проверки на все 11 дефектов независимого аудита aae91813.
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "eve/client";
import { estimateTokens } from "eve/core/compaction";
import { startIvaServer } from "eve/core/server";
import {
  SessionManager,
  type StoredSessionRecord,
} from "../packages/iva-core/src/sessions.ts";
import { acquireFileLock, releaseFileLock } from "../agent/lib/fs-atomic.ts";
import { handleAcceptedTelegramWebhook } from "../agent/lib/telegram-acceptance.ts";
import {
  backgroundOrigin,
  rememberBackgroundMessage,
} from "../agent/lib/telegram-background.ts";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(15);
  }
  throw new Error(`timed out waiting for ${label}`);
}

const USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

const finishChunk = (reason: "stop" | "tool-calls") => ({
  type: "finish",
  finishReason: { unified: reason, raw: reason },
  usage: USAGE,
});

interface FixtureHarness {
  readonly fixture: string;
  readonly dataDir: string;
  readonly sessionsDir: string;
  readonly host: string;
  readonly client: Client;
  readonly getServer: () => Awaited<ReturnType<typeof startIvaServer>>;
  readonly restart: () => Promise<void>;
  readonly setScenario: (name: string) => void;
  readonly getPrompts: () => unknown[];
  readonly getSummaryInputs: () => string[];
  readonly getSummaries: () => number;
  readonly getEffects: () => number;
  readonly isEntered: () => boolean;
  readonly hold: () => void;
  readonly release: () => void;
  readonly fresh: (name: string) => StoredSessionRecord;
  readonly post: (
    rec: StoredSessionRecord,
    message: string,
    action?: string,
    opts?: Record<string, unknown>,
  ) => Promise<{ readonly code: number; readonly body: string }>;
  readonly disk: (rec: StoredSessionRecord) => StoredSessionRecord;
  readonly ends: (rec: StoredSessionRecord) => string[];
  readonly idle: (rec: StoredSessionRecord, count: number) => Promise<void>;
  readonly blockSessionsDir: () => void;
  readonly restoreSessionsDir: () => void;
  readonly close: () => Promise<void>;
}

async function createHarness(): Promise<FixtureHarness> {
  const fixture = mkdtempSync(join(tmpdir(), "iva-review-reg-"));
  const dataDir = join(fixture, "data");
  const sessionsDir = join(dataDir, "sessions");
  mkdirSync(join(fixture, "agent", "channels"), { recursive: true });
  mkdirSync(join(fixture, "agent", "tools"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(fixture, "node_modules"));

  const prevEnv = {
    ASSISTANT_DATA_DIR: process.env.ASSISTANT_DATA_DIR,
    IVA_HEALTH_PROBE: process.env.IVA_HEALTH_PROBE,
    TELEGRAM_WEBHOOK_SECRET_TOKEN: process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN,
    TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
    TELEGRAM_TURN_POLICY: process.env.TELEGRAM_TURN_POLICY,
  };
  process.env.ASSISTANT_DATA_DIR = dataDir;
  process.env.IVA_HEALTH_PROBE = "1";
  process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN = "local-fixture";
  process.env.TELEGRAM_BOT_TOKEN = "123456:fixture";
  process.env.TELEGRAM_TURN_POLICY = "queue";

  let scenario = "";
  let summaries = 0;
  let effects = 0;
  let prompts: unknown[] = [];
  let summaryInputs: string[] = [];
  let gate: Promise<void> | null = null;
  let releaseGate: (() => void) | null = null;
  let entered = false;

  const hold = () => {
    entered = false;
    gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
  };
  const release = () => {
    releaseGate?.();
    releaseGate = null;
    gate = null;
  };

  const model = {
    specificationVersion: "v3",
    provider: "fixture",
    modelId: "review-reg",
    supportedUrls: {},
    async doGenerate(opts: { readonly prompt?: unknown }) {
      summaries += 1;
      summaryInputs.push(JSON.stringify(opts.prompt));
      if ((scenario === "race" || scenario === "manual") && gate) {
        entered = true;
        await gate;
      }
      return {
        content: [{ type: "text", text: "SUMMARY-" + String(summaries) }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: USAGE,
        warnings: [],
      };
    },
    async doStream(opts: { readonly prompt?: unknown }) {
      const i = prompts.push(opts.prompt);
      if ((scenario === "hold" || scenario === "batch") && i === 1 && gate) {
        entered = true;
        await gate;
      }
      if (scenario === "effect") {
        if (i === 2) {
          throw new Error("model quota exceeded");
        }
        const alreadyBooked = JSON.stringify(opts.prompt).includes("receipt-1");
        if (i === 1 || !alreadyBooked) {
          return {
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({
                  type: "tool-call",
                  toolCallId: `call-${String(i)}`,
                  toolName: "book",
                  input: "{}",
                });
                controller.enqueue(finishChunk("tool-calls"));
                controller.close();
              },
            }),
          };
        }
      }
      const isTodoToolCall =
        scenario === "todo" && (i === 1 || i === 3);
      const parts = isTodoToolCall
        ? [
            {
              type: "tool-call",
              toolCallId: `call-${String(i)}`,
              toolName: "todo",
              input: JSON.stringify({
                action: "set",
                items: [
                  {
                    id: "1",
                    text: i === 1 ? "BOOK-A" : "BOOK-B",
                    status: "pending",
                  },
                ],
              }),
            },
            finishChunk("tool-calls"),
          ]
        : [
            { type: "text-start", id: "x" },
            { type: "text-delta", id: "x", delta: `reply-${String(i)}` },
            { type: "text-end", id: "x" },
            finishChunk("stop"),
          ];
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      };
    },
  };

  const g = globalThis as Record<string, unknown>;
  g.__ivaReviewRegModel = model;
  g.__ivaReviewRegBook = () => ({ receipt: `receipt-${String(++effects)}` });
  g.__ivaReviewRegAccept = handleAcceptedTelegramWebhook;

  writeFileSync(
    join(fixture, "agent", "agent.ts"),
    'export default { limits:{maxStepsPerTurn:6},model:{__eveKind:"dynamic",events:{"step.started":()=>({model:globalThis.__ivaReviewRegModel,modelContextWindowTokens:10000,modelCompactionThresholdPercent:80})}}};',
  );
  writeFileSync(
    join(fixture, "agent", "channels", "eve.ts"),
    'import {eveChannel} from "eve/channels/eve"; export default eveChannel({auth:()=>({authenticator:"fixture",attributes:{}})});',
  );
  writeFileSync(
    join(fixture, "agent", "tools", "book.ts"),
    'import {z} from "zod";import {defineTool} from "eve/tools";export default defineTool({description:"Count locally",inputSchema:z.object({}),async execute(){return globalThis.__ivaReviewRegBook()}});',
  );
  writeFileSync(
    join(fixture, "agent", "channels", "probe.ts"),
    `import {defineChannel} from "eve/channels";
export default defineChannel({
  adapter:{createAdapterContext:({state,session})=>({state,session})},
  routes:[{method:"POST",path:"/fixture/receive",handler:(req,args)=>globalThis.__ivaReviewRegAccept(async(q,a)=>{
      const body=await q.json();
      a.waitUntil(a.from("probechat").send(body.message.text));
      return new Response("ok");
    },req,args,{fetchImpl:()=>{throw Error("unexpected network")}})}],
  events:{}
});`,
  );

  let srv = await startIvaServer({ rootDir: fixture, host: "127.0.0.1", port: 0 });
  const host = `http://127.0.0.1:${String(srv.port)}`;
  const client = new Client({ host, auth: { bearer: "fixture" } });

  const ends = (rec: StoredSessionRecord): string[] =>
    rec.events
      .filter((e) => /^turn\.(completed|failed|cancelled)$/u.test(e.type))
      .map((e) => e.type);

  return {
    fixture,
    dataDir,
    sessionsDir,
    host,
    client,
    getServer: () => srv,
    restart: async () => {
      const port = srv.port;
      await srv.close();
      prompts = [];
      srv = await startIvaServer({ rootDir: fixture, host: "127.0.0.1", port });
    },
    setScenario: (name: string) => {
      scenario = name;
    },
    getPrompts: () => prompts,
    getSummaryInputs: () => summaryInputs,
    getSummaries: () => summaries,
    getEffects: () => effects,
    isEntered: () => entered,
    hold,
    release,
    fresh: (name: string) => {
      summaryInputs = [];
      prompts = [];
      scenario = name;
      summaries = 0;
      return srv.sessions.create({ channelKind: "http" });
    },
    post: async (rec, message, action = "/send", opts = {}) => {
      const res = await fetch(`${host}/eve/v1/session/${encodeURIComponent(rec.id)}${action}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer fixture",
        },
        body: JSON.stringify({ message, ...opts }),
      });
      return { code: res.status, body: await res.text() };
    },
    disk: (rec) => {
      const loaded = new SessionManager(sessionsDir).get(rec.id);
      assert.ok(loaded, `session ${rec.id} must exist on disk`);
      return loaded;
    },
    ends,
    idle: async (rec, count) => {
      await waitFor(
        () => rec.status === "idle" && ends(rec).length >= count,
        `session ${rec.id} to reach ${String(count)} settled turns`,
      );
      await sleep(20);
    },
    blockSessionsDir: () => renameSync(sessionsDir, `${sessionsDir}-offline`),
    restoreSessionsDir: () => renameSync(`${sessionsDir}-offline`, sessionsDir),
    close: async () => {
      release();
      await srv.close();
      delete g.__ivaReviewRegModel;
      delete g.__ivaReviewRegBook;
      delete g.__ivaReviewRegAccept;
      for (const [key, value] of Object.entries(prevEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(fixture, { recursive: true, force: true });
    },
  };
}

test("Дефекты #1–#11: все исправления подтверждены на реальном ядре и Telegram-квитанциях", async (t) => {
  const fx = await createHarness();
  try {
    await t.test("#2: ошибка записи сессии отклоняет HTTP 500 и Telegram 503, а повтор после восстановления проходит", async () => {
      const httpSession = fx.fresh("lost");
      fx.blockSessionsDir();
      const httpAck = await fx.post(httpSession, "please save");
      fx.restoreSessionsDir();
      await sleep(30);
      assert.equal(httpAck.code, 500, "HTTP /send must fail when session cannot be saved");
      assert.equal(fx.disk(httpSession).messages.length, 0);
      assert.equal(fx.getPrompts().length, 0);

      const tgSession = fx.getServer().sessions.create({
        channelKind: "channel:probe",
        continuationToken: "probechat",
      });
      const sendTelegram = async () => {
        const res = await fetch(`${fx.host}/fixture/receive`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-telegram-bot-api-secret-token": "local-fixture",
          },
          body: JSON.stringify({
            update_id: 117,
            message: {
              message_id: 117,
              date: 1,
              chat: { id: 1, type: "private" },
              from: { id: 42, is_bot: false, first_name: "Owner" },
              text: "save this",
            },
          }),
        });
        await res.text();
        return [res.status, res.headers.get("x-iva-telegram-acceptance")];
      };

      fx.blockSessionsDir();
      const firstAck = await sendTelegram();
      fx.restoreSessionsDir();
      assert.equal(firstAck[0], 503, "Telegram webhook must return 503 when durable write fails");

      const retryAck = await sendTelegram();
      await fx.idle(tgSession, 1);
      assert.deepEqual(retryAck, [204, "turn"], "Retry after recovery must be accepted and executed");
      assert.ok(
        JSON.stringify(fx.disk(tgSession).messages).includes("save this"),
        "Retried Telegram message must be saved in session history",
      );
      assert.equal(fx.getPrompts().length, 1);

      const duplicateAck = await sendTelegram();
      assert.deepEqual(
        duplicateAck,
        [204, "handled"],
        "Subsequent duplicate update_id after durable acceptance must deduplicate",
      );
      assert.equal(fx.getPrompts().length, 1);

      // Failed steer/cancel when disk is offline must NOT cancel the live turn (kills M06).
      const busy = fx.fresh("hold");
      fx.hold();
      await fx.post(busy, "stay alive");
      await waitFor(() => fx.isEntered(), "busy turn entered model before offline steer");
      fx.blockSessionsDir();
      const failedSteer = await fx.post(busy, "interrupt while offline", "/send", {
        turnPolicy: "steer",
      });
      fx.restoreSessionsDir();
      assert.equal(failedSteer.code, 500, "Steer while sessions dir offline must return 500");
      fx.release();
      await fx.idle(busy, 1);
      assert.deepEqual(
        fx.ends(busy),
        ["turn.completed"],
        "Failed steer on disk error must not cancel the active turn",
      );

      // Failed sessions.create must not leak an unpersisted session into SessionManager cache (kills M08).
      const probeManager = new SessionManager(fx.sessionsDir);
      fx.blockSessionsDir();
      let createdLeaked = false;
      try {
        probeManager.create({ channelKind: "http", continuationToken: "tok-offline" });
        createdLeaked = true;
      } catch {
        // expected ENOENT
      } finally {
        fx.restoreSessionsDir();
      }
      assert.equal(createdLeaked, false, "SessionManager.create must throw when disk write fails");
      assert.equal(
        probeManager.resolveByToken("tok-offline"),
        null,
        "Failed create must not leave continuation mapping",
      );
      const cacheMap = (probeManager as unknown as { cache: Map<string, StoredSessionRecord> }).cache;
      assert.equal(cacheMap.size, 0, "Failed create must not leak an unpersisted record into RAM cache");
    });

    await t.test("#3: проваленный enqueuePendingTurn откатывает память и не даёт дубль после перезапуска", async () => {
      const r = fx.fresh("hold");
      fx.hold();
      await fx.post(r, "in progress");
      await waitFor(() => fx.isEntered(), "first turn to enter model");

      fx.blockSessionsDir();
      const rejected = await fx.post(r, "do exactly once", "", { turnPolicy: "queue" });
      fx.restoreSessionsDir();
      assert.equal(rejected.code, 500, "Failed enqueue must return HTTP 500");
      assert.equal(r.pendingTurns, undefined, "Failed enqueue must not retain ghost pendingTurns in RAM");

      fx.release();
      await fx.idle(r, 1);

      const retry = await fx.post(r, "do exactly once", "", { turnPolicy: "queue" });
      assert.equal(retry.code, 202);
      await fx.idle(r, 2);
      assert.equal(fx.disk(r).pendingTurns, undefined, "No ghost pendingTurns may survive on disk");

      fx.setScenario("restart");
      await fx.restart();
      await sleep(50);
      const reloaded = fx.getServer().sessions.get(r.id);
      assert.ok(reloaded);
      const occurrences = fx
        .disk(reloaded)
        .messages.filter((m) => JSON.stringify(m).includes("do exactly once")).length;
      assert.equal(occurrences, 1, "Message must execute exactly once across restart");
      assert.equal(fx.getPrompts().length, 0, "Restart must not replay already-settled message");
    });

    await t.test("a transient beginTurn write failure preserves the accepted turn order", async (t) => {
      const record = fx.fresh("normal");
      let failed = false;
      const realRename = renameSync;
      const filename = join(fx.sessionsDir, `${record.id}.json`);
      const mockRename = t.mock.method(fs, "renameSync", (from: string, to: string) => {
        if (!failed && to === filename) {
          const staged = JSON.parse(readFileSync(from, "utf8")) as StoredSessionRecord;
          if (staged.status === "running") {
            assert.equal(fx.disk(record).pendingTurns?.[0]?.message, "first accepted message");
            failed = true;
            throw Object.assign(new Error("synthetic session write error"), { code: "EIO" });
          }
        }
        realRename(from, to);
      });
      syncBuiltinESMExports();

      try {
        const first = await fx.post(record, "first accepted message", "/send", { turnPolicy: "queue" });
        assert.equal(first.code, 200);
        assert.equal(failed, true, "the first turn start must hit the injected write failure");
        const second = await fx.post(record, "second accepted message", "/send", { turnPolicy: "queue" });
        assert.equal(second.code, 200);
        await fx.idle(record, 1);
        await waitFor(
          () => !record.pendingTurns?.length && record.status === "idle",
          "accepted turns to settle without restarting",
          1_500,
        );

        const disk = fx.disk(record);
        assert.equal(disk.pendingTurns, undefined);
        const users = disk.messages.filter((m) => m.role === "user").map((m) => m.content);
        assert.deepEqual(users, ["first accepted message", "second accepted message"]);
      } finally {
        mockRename.mock.restore();
        syncBuiltinESMExports();
      }
    });

    await t.test("#6: POST /eve/v1/session/:id/send соблюдает turnPolicy: queue", async () => {
      const r = fx.fresh("hold");
      fx.hold();
      await fx.post(r, "first");
      await waitFor(() => fx.isEntered(), "first turn active");
      const ack = await fx.post(r, "later", "/send", { turnPolicy: "queue" });
      assert.equal(ack.code, 200);
      fx.release();
      await fx.idle(r, 2);
      assert.deepEqual(fx.ends(r), ["turn.completed", "turn.completed"]);
    });

    await t.test("#4: Client.sessions.attach().send().result() возвращает ответ именно своего хода", async () => {
      const r = fx.fresh("distinct");
      const attached = fx.client.sessions.attach(r.id);
      const a = await (await attached.send("A")).result();
      await fx.idle(r, 1);
      const b = await (await attached.send("B")).result();
      await fx.idle(r, 2);
      assert.equal(a.message, "reply-1");
      assert.equal(b.message, "reply-2");

      // Also verify queued follow-up sent while an earlier turn is still active:
      // secondHandle must stream ONLY its own turn's events and never leak turn_0 (kills M11).
      const busy = fx.fresh("hold");
      fx.hold();
      const sBusy = fx.client.sessions.attach(busy.id);
      const firstHandle = await sBusy.send("first-busy");
      await waitFor(() => fx.isEntered(), "busy turn active");
      const secondHandle = await sBusy.send("second-queued", { turnPolicy: "queue" });
      fx.release();
      const secondStreamEvents: Array<{ type: string; turnId?: string }> = [];
      const [firstRes] = await Promise.all([
        firstHandle.result(),
        (async () => {
          for await (const ev of secondHandle) {
            const turnId = (ev.data as { turnId?: string } | undefined)?.turnId;
            secondStreamEvents.push({ type: ev.type, turnId });
          }
        })(),
      ]);
      assert.equal(firstRes.message, "reply-1");
      assert.ok(secondStreamEvents.length > 0, "secondHandle must receive events for turn_1");
      assert.ok(
        secondStreamEvents.every((ev) => ev.turnId === undefined || ev.turnId === "turn_1"),
        `secondHandle leaked events from another turn: ${JSON.stringify(secondStreamEvents)}`,
      );
      const secondRes = await (await sBusy.send("third-turn")).result();
      assert.equal(secondRes.message, "reply-3");

      // Sessions with >= 400 stored events trim older events and advance eventOffset (kills M12).
      const longRec = fx.fresh("distinct");
      for (let idx = 0; idx < 400; idx++) {
        longRec.events.push({
          type: "action.partial",
          timestamp: new Date().toISOString(),
          data: { sessionId: longRec.id, turnId: "turn_old", label: `old-${String(idx)}` },
        });
      }
      fx.getServer().sessions.save(longRec);
      const longAttached = fx.client.sessions.attach(longRec.id);
      const after400 = await (await longAttached.send("after-400")).result();
      await fx.idle(longRec, 1);
      assert.equal(after400.message, "reply-1", "Trimming past MAX_STORED_EVENTS must keep fromEventIndex aligned");

      // Legacy server without fromEventIndex/pendingTurnId: Client.result() takes latest terminal outcome (kills M10).
      const legacyClient = new Client({
        host: "http://legacy.local",
        fetch: (input) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (url.endsWith("/send")) {
            return Promise.resolve(
              new Response(JSON.stringify({ sessionId: "legacy-s", status: "accepted" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          const ndjson = [
            JSON.stringify({
              type: "turn.completed",
              timestamp: new Date().toISOString(),
              data: { turnId: "turn_0", outcome: { kind: "text", text: "old-answer" } },
            }),
            JSON.stringify({
              type: "turn.completed",
              timestamp: new Date().toISOString(),
              data: { turnId: "turn_1", outcome: { kind: "text", text: "new-answer" } },
            }),
            JSON.stringify({
              type: "session.waiting",
              timestamp: new Date().toISOString(),
              data: { sessionId: "legacy-s", turnId: "turn_1" },
            }),
          ].join("\n");
          return Promise.resolve(
            new Response(ndjson, {
              status: 200,
              headers: { "content-type": "application/x-ndjson" },
            }),
          );
        },
      });
      const legacyRes = await (await legacyClient.sessions.attach("legacy-s").send("B")).result();
      assert.equal(legacyRes.message, "new-answer", "Client.result() must use the latest terminal outcome");
    });

    await t.test("#5: результат инструмента шага 0 сохраняется до сбоя шага 1, повтор не дублирует действие", async () => {
      const r = fx.fresh("effect");
      await fx.post(r, "book one");
      await fx.idle(r, 1);
      const afterFail = fx.disk(r);
      assert.equal(fx.ends(r)[0], "turn.failed");
      assert.ok(
        JSON.stringify(afterFail.messages).includes("receipt-1"),
        "Step 0 tool receipt must be persisted in history before step 1 throws",
      );

      await fx.post(r, "continue");
      await fx.idle(r, 2);
      assert.equal(fx.ends(r)[1], "turn.completed");
      assert.equal(fx.getEffects(), 1, "Side-effecting tool must not execute a second time");
      assert.ok(
        JSON.stringify(fx.getPrompts()[2]).includes("receipt-1"),
        "Resume prompt must contain the persisted receipt from step 0",
      );
    });

    await t.test("#7: обновление todo на ходе 1 не переписывает журнал событий хода 0", async () => {
      const r = fx.fresh("todo");
      await fx.post(r, "plan A");
      await fx.idle(r, 1);
      const turn0Todo = (d: StoredSessionRecord) =>
        d.events
          .filter(
            (e) =>
              (e.data as { turnId?: string; output?: { items?: unknown } })?.turnId === "turn_0" &&
              Array.isArray((e.data as { output?: { items?: unknown[] } })?.output?.items),
          )
          .map(
            (e) =>
              ((e.data as { output: { items: Array<{ text?: string }> } }).output.items[0]?.text ??
                ""),
          );

      assert.deepEqual(turn0Todo(fx.disk(r)), ["BOOK-A"]);
      await fx.post(r, "plan B");
      await fx.idle(r, 2);
      assert.deepEqual(
        turn0Todo(fx.disk(r)),
        ["BOOK-A"],
        "Turn 0 event log must keep immutable BOOK-A after turn 1 sets BOOK-B",
      );
    });

    await t.test("#1: склейка очереди и свёртка не обрезают и не теряют непрочитанные поручения", async () => {
      // Case A: huge queued message followed by another queued message (batch-cut)
      {
        const r = fx.fresh("batch");
        fx.hold();
        await fx.post(r, "initial");
        await waitFor(() => fx.isEntered(), "batch-cut turn 0 active");
        const key = "CRITICAL-MIDDLE-DO-NOT-SEND";
        const a = await fx.post(r, "p".repeat(12_400) + key + "q".repeat(12_400), "", {
          turnPolicy: "queue",
        });
        const b = await fx.post(r, "s".repeat(7_310), "", { turnPolicy: "queue" });
        assert.equal(a.code, 202);
        assert.equal(b.code, 202);
        fx.release();
        await fx.idle(r, 3);
        assert.ok(
          JSON.stringify(fx.getPrompts()).includes(key),
          "CRITICAL-MIDDLE-DO-NOT-SEND must reach the model verbatim",
        );
        assert.ok(
          !JSON.stringify(fx.getSummaryInputs()).includes(key),
          "Unread user message must never be routed into compaction summary input",
        );
      }

      // Case B: three medium queued messages over prior history (batch-short)
      {
        const r = fx.fresh("batch");
        fx.hold();
        for (let i = 0; i < 6; i++) {
          r.messages.push({
            role: i % 2 ? "assistant" : "user",
            content: "X".repeat(3_710),
          });
        }
        fx.getServer().sessions.save(r);
        await fx.post(r, "initial");
        await waitFor(() => fx.isEntered(), "batch-short turn 0 active");
        const key = "DO-NOT-DISPATCH";
        const requests = [
          "x".repeat(3_300) + key + "x".repeat(770),
          "z".repeat(3_800),
          "y".repeat(3_800),
        ];
        for (const msg of requests) {
          assert.equal((await fx.post(r, msg, "", { turnPolicy: "queue" })).code, 202);
        }
        fx.release();
        await fx.idle(r, 3);
        assert.ok(
          JSON.stringify(fx.getPrompts()).includes(key),
          "DO-NOT-DISPATCH must reach the model verbatim across split batches",
        );
        assert.ok(
          JSON.stringify(fx.getPrompts()).includes("y".repeat(3_800)),
          "Remainder split into the next turn must also reach the model",
        );
      }

      // Case C: single huge unread message over existing history triggers pre-step compaction;
      // protectedTailStartIndex must keep the unread message verbatim (kills M01 & M04).
      {
        const r = fx.fresh("single-big-unread");
        for (let i = 0; i < 6; i++) {
          r.messages.push({
            role: i % 2 ? "assistant" : "user",
            content: "H".repeat(3_700),
          });
        }
        fx.getServer().sessions.save(r);
        const key = "SINGLE-UNREAD-MUST-NOT-CLIP";
        await fx.post(r, "a".repeat(12_000) + key + "b".repeat(12_000));
        await fx.idle(r, 1);
        assert.ok(
          JSON.stringify(fx.getPrompts()[0]).includes(key),
          "Single oversized unread message over prior history must reach the model verbatim",
        );
        assert.ok(
          !JSON.stringify(fx.getSummaryInputs()).includes(key),
          "Unread message must never enter compaction older transcript",
        );
        assert.equal(fx.getSummaries(), 1, "Prior history must still be compacted before step 0");
      }

      // Case D: single unread message > compaction threshold (8,200 tok) over prior history (5,500 tok):
      // compaction must still shrink the older history instead of aborting (kills M02).
      {
        const r = fx.fresh("single-over-threshold");
        for (let i = 0; i < 6; i++) {
          r.messages.push({
            role: i % 2 ? "assistant" : "user",
            content: "P".repeat(3_700),
          });
        }
        fx.getServer().sessions.save(r);
        const key = "OVER-THRESHOLD-UNREAD-VERBATIM";
        await fx.post(r, "m".repeat(16_400) + key + "n".repeat(16_400));
        await fx.idle(r, 1);
        const sent = fx.getPrompts()[0];
        assert.ok(
          JSON.stringify(sent).includes(key),
          "Over-threshold unread message must still reach the model verbatim",
        );
        assert.ok(
          !JSON.stringify(sent).includes("P".repeat(3_700)),
          "Compaction must retain compacted older prefix instead of aborting and overflowing context",
        );
        assert.ok(fx.getSummaries() >= 1);
      }
    });

    await t.test("#10: крупное сообщение во время фоновой свёртки ждёт её и укладывается в окно", async () => {
      const r = fx.fresh("race");
      fx.hold();
      for (let i = 0; i < 8; i++) {
        r.messages.push({
          role: i % 2 ? "assistant" : "user",
          content: "x".repeat(3_300),
        });
      }
      fx.getServer().sessions.save(r);
      await fx.post(r, "U".repeat(800));
      await fx.idle(r, 1);
      await waitFor(() => fx.isEntered(), "background compaction to enter summarizer");

      const sendBig = fx.post(r, "Y".repeat(16_000));
      await sleep(120);
      assert.equal(
        fx.getPrompts().length,
        1,
        "Over-threshold turn must wait for in-flight background compaction instead of overflowing window",
      );
      fx.release();
      await sendBig;
      await fx.idle(r, 2);
      const estimated = estimateTokens(fx.getPrompts()[1] as never);
      assert.ok(
        estimated < 10_000,
        `Prompt sent to model (${String(estimated)} tokens) must stay below 10,000-token window`,
      );
      assert.equal(fx.getSummaries(), 1, "Background checkpoint reused without duplicate summarizer pass");
    });

    await t.test("#11: /compact применяет итог фоновой за 1 проход и отменяется через /cancel", async () => {
      // Path A: normal settlement reuses background summary in 1 pass
      {
        const r = fx.fresh("manual");
        fx.hold();
        for (let i = 0; i < 8; i++) {
          r.messages.push({
            role: i % 2 ? "assistant" : "user",
            content: "x".repeat(3_300),
          });
        }
        fx.getServer().sessions.save(r);
        await fx.post(r, "U".repeat(800));
        await fx.idle(r, 1);
        await waitFor(() => fx.isEntered(), "bg compaction in flight (apply path)");

        const manual = fx.post(r, "", "/compact");
        await sleep(120);
        assert.equal(fx.getSummaries(), 1);
        fx.release();
        const answer = await manual;
        const parsed = JSON.parse(answer.body) as { status?: string };
        assert.equal(parsed.status, "compacted");
        assert.equal(fx.getSummaries(), 1, "Manual /compact must not launch a second paid summarizer call");
      }

      // Path B: /cancel aborts waiting /compact so queued user turn proceeds immediately
      {
        const r = fx.fresh("manual");
        fx.hold();
        for (let i = 0; i < 8; i++) {
          r.messages.push({
            role: i % 2 ? "assistant" : "user",
            content: "x".repeat(3_300),
          });
        }
        fx.getServer().sessions.save(r);
        await fx.post(r, "U".repeat(800));
        await fx.idle(r, 1);
        await waitFor(() => fx.isEntered(), "bg compaction in flight (cancel path)");

        const manual = fx.post(r, "", "/compact");
        await sleep(120);
        const queued = await fx.post(r, "next", "", { turnPolicy: "queue" });
        assert.equal(queued.code, 202);

        const cancelRes = await fx.post(r, "", "/cancel");
        const cancelParsed = JSON.parse(cancelRes.body) as { status?: string };
        assert.equal(cancelParsed.status, "cancelling", "/cancel must abort waiting /compact");

        const manualAnswer = await manual;
        assert.equal((JSON.parse(manualAnswer.body) as { status?: string }).status, "failed");
        await fx.idle(r, 2);
        assert.equal(fx.getPrompts().length, 2, "Queued turn must run promptly once /compact is cancelled");
        fx.release();
        await waitFor(() => !r.compaction.backgroundInFlight, "bg compaction cleanup");
      }
    });

    await t.test("#9: ошибка чтения telegram-background.json не стирает прежние квитанции", async () => {
      const row = {
        botId: "123",
        chatId: "777",
        sessionId: "s",
        origin: "watch" as const,
        turnId: "t",
      };
      const get = (n: number) => backgroundOrigin("123", "777", String(n))?.turnId ?? null;
      await rememberBackgroundMessage({ ...row, messageId: 1 }, "one");
      const bgPath = join(fx.dataDir, "telegram-background.json");
      assert.equal(get(1), "t");

      chmodSync(bgPath, 0o000);
      let denied = false;
      try {
        readFileSync(bgPath);
      } catch {
        denied = true;
      }
      try {
        await rememberBackgroundMessage({ ...row, messageId: 2 }, "two");
      } finally {
        chmodSync(bgPath, 0o600);
      }
      assert.equal(denied, true);
      assert.equal(get(1), "t", "Prior receipt must survive unreadable main index");
      assert.equal(get(2), "t", "New receipt must survive in spool until compacted");
    });

    await t.test("#8: чтение квитанций во время межпроцессной сборки spool -> main не возвращает null", async () => {
      const bgPath = join(fx.dataDir, "telegram-background.json");
      const row = {
        botId: "321",
        chatId: "888",
        sessionId: "reply",
        origin: "watch" as const,
        turnId: "t-good",
      };
      const lock = await acquireFileLock(`${bgPath}.lock`);
      assert.ok(lock);
      try {
        await rememberBackgroundMessage({ ...row, messageId: 30 }, "already delivered");
      } finally {
        releaseFileLock(lock);
      }

      const get = () => backgroundOrigin("321", "888", "30")?.turnId ?? null;
      const before = get();
      const savedReaddir = fs.readdirSync;
      let ran = false;
      fs.readdirSync = function (p: fs.PathLike, ...args: unknown[]) {
        if (!ran && String(p) === `${bgPath}.receipts`) {
          ran = true;
          execFileSync(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `import {rememberBackgroundMessage} from './agent/lib/telegram-background.ts'; await rememberBackgroundMessage(${JSON.stringify({ ...row, messageId: 31 })},'next');`,
            ],
            { cwd: process.cwd(), env: process.env },
          );
        }
        return (savedReaddir as (...a: unknown[]) => unknown)(p, ...args);
      } as typeof fs.readdirSync;
      syncBuiltinESMExports();
      let during: string | null;
      try {
        during = get();
      } finally {
        fs.readdirSync = savedReaddir;
        syncBuiltinESMExports();
      }
      const after = get();
      assert.equal(ran, true);
      assert.deepEqual([before, during, after], ["t-good", "t-good", "t-good"]);
    });
  } finally {
    await fx.close();
  }
});
