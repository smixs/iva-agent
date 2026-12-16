/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// TLA+ conformance: specs/InputQuestion.tla, specs/SessionTurn.tla, specs/SessionInbox.tla
// Положительные регрессионные проверки на 5 критических дефектов ревью 4c70c6f8 (№ 1, 3, 4, 5, 7).
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import fs, {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { telegramContinuationToken } from "eve/channels/telegram";
import { Client } from "eve/client";
import { startIvaServer } from "eve/core/server";
import { getActiveBrokerEnv } from "eve/core/tool-loop";
import { handleAcceptedTelegramWebhook } from "../agent/lib/telegram-acceptance.ts";
import {
  SessionManager,
  type StoredSessionRecord,
} from "../packages/iva-core/src/sessions.ts";
import { createBrokerToolsDispatcher } from "../scripts/iva-acp-tools-mcp.ts";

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
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 2, text: 2, reasoning: 0 },
};

const finish = (unified: "stop" | "tool-calls") => ({
  type: "finish",
  finishReason: { unified, raw: unified },
  usage: USAGE,
});

function writeFixtureFile(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

test("Критические дефекты #1, #3, #4, #5, #7 (ревью 4c70c6f8): ядро iva-core", async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "iva-review-r2-"));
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
    TELEGRAM_ALLOWED_USER_IDS: process.env.TELEGRAM_ALLOWED_USER_IDS,
    TELEGRAM_TURN_POLICY: process.env.TELEGRAM_TURN_POLICY,
  };
  process.env.ASSISTANT_DATA_DIR = dataDir;
  process.env.IVA_HEALTH_PROBE = "1";
  process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN = "s3cret";
  process.env.TELEGRAM_BOT_TOKEN = "1:fixturefixturefixture";
  process.env.TELEGRAM_ALLOWED_USER_IDS = "7";
  process.env.TELEGRAM_TURN_POLICY = "queue";

  let scenario = "";
  let prompts: unknown[] = [];
  let effects = 0;
  let summaries = 0;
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
    modelId: "review-r2",
    supportedUrls: {},
    async doGenerate() {
      const n = ++summaries;
      if (scenario === "question-compact" && n === 1 && gate) {
        entered = true;
        await gate;
      }
      return {
        content: [{ type: "text", text: `SUMMARY-${String(n)}` }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: USAGE,
        warnings: [],
      };
    },
    async doStream(opts: { readonly prompt?: unknown }) {
      const i = prompts.push(structuredClone(opts.prompt));
      if (["hold", "question-queued", "fatal"].includes(scenario) && i === 1 && gate) {
        entered = true;
        await gate;
      }
      if (scenario === "fatal" && i === 1) {
        throw Object.assign(new Error("bad request"), { statusCode: 400 });
      }
      if (scenario === "broker-drop") {
        const bridge = getActiveBrokerEnv();
        assert.ok(bridge !== undefined, "active broker env required");
        const tools = createBrokerToolsDispatcher(bridge.brokerUrl, bridge.brokerToken);
        if (!JSON.stringify(opts.prompt).includes("receipt-broker-1")) {
          const res = await tools.callTool("book", { slot: "broker-1" });
          assert.ok(!res.isError);
        }
        if (i === 1) {
          throw new Error("socket hang up");
        }
      }
      if (
        (scenario.startsWith("question") && i === 1) ||
        (scenario === "question-repeat" && i === 3)
      ) {
        return {
          stream: new ReadableStream({
            start(c) {
              c.enqueue({
                type: "tool-call",
                toolName: "ask_question",
                toolCallId: "ask-call-1",
                input: JSON.stringify({
                  prompt: `Выбери вариант ${String(i)}`,
                  options: [
                    { id: "yes", label: "Да" },
                    { id: "no", label: "Нет" },
                  ],
                }),
              });
              c.enqueue(finish("tool-calls"));
              c.close();
            },
          }),
        };
      }
      if (scenario === "two-tools" && i === 1) {
        return {
          stream: new ReadableStream({
            start(c) {
              for (const slot of ["am", "pm"]) {
                c.enqueue({
                  type: "tool-call",
                  toolCallId: `book-${slot}`,
                  toolName: "book",
                  input: JSON.stringify({ slot }),
                });
              }
              c.enqueue(finish("tool-calls"));
              c.enqueue({ type: "error", error: new Error("socket hang up") });
              c.close();
            },
          }),
        };
      }
      if (scenario === "same-step" && i === 1) {
        return {
          stream: new ReadableStream({
            start(c) {
              c.enqueue({
                type: "tool-call",
                toolCallId: "call-1",
                toolName: "book",
                input: "{}",
              });
              c.enqueue(finish("tool-calls"));
              c.enqueue({ type: "error", error: new Error("socket hang up") });
              c.close();
            },
          }),
        };
      }
      if (scenario === "step-save-preserves-receipt" && i <= 2 && !JSON.stringify(opts.prompt).includes("receipt-1")) {
        return {
          stream: new ReadableStream({
            start(c) {
              c.enqueue({ type: "text-start", id: "n" });
              c.enqueue({ type: "text-delta", id: "n", delta: "step-note-1" });
              c.enqueue({ type: "text-end", id: "n" });
              c.enqueue({
                type: "tool-call",
                toolCallId: `call-rb-${String(i)}`,
                toolName: "book",
                input: "{}",
              });
              c.enqueue(finish("tool-calls"));
              c.close();
            },
          }),
        };
      }
      const needBookAgain =
        scenario === "same-step" &&
        i === 2 &&
        !JSON.stringify(opts.prompt).includes("receipt-1");
      const parts = needBookAgain
        ? [
            {
              type: "tool-call",
              toolCallId: `call-${String(i)}`,
              toolName: "book",
              input: "{}",
            },
            finish("tool-calls"),
          ]
        : [
            { type: "text-start", id: "x" },
            { type: "text-delta", id: "x", delta: `reply-${String(i)}` },
            { type: "text-end", id: "x" },
            finish("stop"),
          ];
      return {
        stream: new ReadableStream({
          start(c) {
            for (const part of parts) c.enqueue(part);
            c.close();
          },
        }),
      };
    },
  };

  const g = globalThis as Record<string, unknown>;
  g.__ivaR2Model = model;
  g.__ivaR2Book = (input?: { readonly slot?: string }) => {
    const n = ++effects;
    if (typeof input?.slot === "string" && input.slot.length > 0) {
      return `receipt-${input.slot}`;
    }
    return { receipt: `receipt-${String(n)}` };
  };

  writeFixtureFile(
    fixture,
    "agent/agent.ts",
    'export default { limits:{maxStepsPerTurn:6},model:{__eveKind:"dynamic",events:{"step.started":()=>({model:globalThis.__ivaR2Model,modelContextWindowTokens:10000,modelCompactionThresholdPercent:80})}}};',
  );
  writeFixtureFile(
    fixture,
    "agent/channels/eve.ts",
    'import {eveChannel} from "eve/channels/eve"; export default eveChannel({auth:()=>({authenticator:"fixture",attributes:{}})});',
  );
  writeFixtureFile(
    fixture,
    "agent/tools/book.ts",
    'import {z} from "zod";import {defineTool} from "eve/tools";export default defineTool({description:"Book locally",inputSchema:z.object({slot:z.string().optional()}),async execute(input){return globalThis.__ivaR2Book(input)}});',
  );

  let srv = await startIvaServer({ rootDir: fixture, host: "127.0.0.1", port: 0 });
  const host = `http://127.0.0.1:${String(srv.port)}`;
  const client = new Client({ host, auth: { bearer: "fixture" } });

  const fresh = (name: string) => {
    prompts = [];
    summaries = 0;
    scenario = name;
    return srv.sessions.create({ channelKind: "http" });
  };
  const post = async (
    rec: StoredSessionRecord,
    message: string,
    action = "/send",
    opts: Record<string, unknown> = {},
  ) => {
    const res = await fetch(`${host}/eve/v1/session/${encodeURIComponent(rec.id)}${action}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer fixture",
      },
      body: JSON.stringify({ message, ...opts }),
    });
    return { code: res.status, body: await res.text() };
  };
  const disk = (rec: StoredSessionRecord) => {
    const loaded = new SessionManager(sessionsDir).get(rec.id);
    assert.ok(loaded);
    return loaded;
  };
  const ends = (rec: StoredSessionRecord) =>
    rec.events
      .filter((e) => /^turn\.(completed|failed|cancelled)$/u.test(e.type))
      .map((e) => e.type);
  const idle = async (rec: StoredSessionRecord, count: number) => {
    await waitFor(
      () => rec.status === "idle" && ends(rec).length >= count,
      `session ${rec.id} to reach ${String(count)} settled turns`,
    );
    await sleep(20);
  };
  const reopen = async () => {
    const port = srv.port;
    await srv.close();
    srv = await startIvaServer({ rootDir: fixture, host: "127.0.0.1", port });
    await sleep(30);
  };

  try {
    await t.test("#4: session.failed первого хода не закрывает поток второго хода в очереди, а /new закрывает", async () => {
      const r = fresh("fatal");
      hold();
      const s = client.sessions.attach(r.id);
      await s.send("First");
      await waitFor(() => entered, "fatal turn 0 entered model");
      const next = await s.send("Second", { turnPolicy: "queue" });
      const resultPromise = next.result();
      await sleep(35);
      release();
      await idle(r, 2);
      const outcome = await resultPromise;
      assert.equal(outcome.message, "reply-2");
      assert.equal(outcome.status, "completed");
      assert.deepEqual(ends(r), ["turn.failed", "turn.completed"]);

      const iterEvents: Array<[string, unknown]> = [];
      for await (const ev of next) {
        iterEvents.push([ev.type, (ev.data as { turnId?: unknown })?.turnId]);
      }
      assert.ok(
        iterEvents.every(([, tid]) => tid === "turn_1"),
        `Expected only turn_1 events, got ${JSON.stringify(iterEvents)}`,
      );

      // Verify un-scoped session.completed (/new reset) still closes a queued stream cleanly.
      const rReset = fresh("hold");
      hold();
      const sReset = client.sessions.attach(rReset.id);
      await sReset.send("running");
      await waitFor(() => entered, "reset test turn 0 active");
      const queuedHandle = await sReset.send("queued-before-reset", { turnPolicy: "queue" });
      const queuedRead = (async () => {
        const types: string[] = [];
        for await (const ev of queuedHandle) types.push(ev.type);
        return types;
      })();
      await sReset.reset();
      release();
      const raced = await Promise.race([
        queuedRead,
        sleep(1_500).then(() => "HUNG"),
      ]);
      assert.notEqual(raced, "HUNG", "Queued stream must close on /new reset");
    });

    await t.test("#5: после перезапуска Client.result() восстанавливает ответ по сохранённым pendingTurnIds", async () => {
      const r = fresh("distinct");
      const s = client.sessions.attach(r.id);
      const one = await s.send("Only me");
      await idle(r, 1);
      await reopen();
      const afterRestart = await one.result();
      assert.equal(afterRestart.message, "reply-1");
      assert.equal(afterRestart.status, "completed");
    });

    await t.test("#1: вопрос ask_question + досланное сообщение в очереди не ломают чат (включая старт и починку битой истории)", async () => {
      const r = fresh("question-queued");
      hold();
      await post(r, "Ask me a question");
      await waitFor(() => entered, "question turn 0 entered");
      await post(r, "Add this to the task", "/send", { turnPolicy: "queue" });
      release();
      await idle(r, 1);
      assert.equal(r.pendingInputs?.length, 1, "Question must stay open");
      assert.equal(r.pendingTurns?.length, 1, "Queued follow-up must stay parked until answered");

      await post(r, "Here is my answer");
      await idle(r, 3);
      assert.deepEqual(ends(r), ["turn.completed", "turn.completed", "turn.completed"]);
      assert.equal(r.pendingInputs, undefined);
      assert.equal(r.pendingTurns, undefined);

      await reopen();
      const afterRestart = srv.sessions.get(r.id);
      assert.ok(afterRestart);
      await post(afterRestart, "Follow up after restart");
      await idle(afterRestart, 4);
      assert.deepEqual(ends(afterRestart), [
        "turn.completed",
        "turn.completed",
        "turn.completed",
        "turn.completed",
      ]);

      // Startup order: snapshot with both answered pendingInputs and parked pendingTurns runs continuation first.
      const startupRec = fresh("distinct");
      startupRec.messages.push(
        { role: "user", content: "Original prompt" },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "ask-boot-1",
              toolName: "ask_question",
              input: { prompt: "Confirm?" },
            },
          ],
        },
      );
      startupRec.pendingInputs = [
        {
          requestId: "q_ask-boot-1",
          batchId: "turn_0:0",
          turnId: "turn_0",
          stepIndex: 0,
          callId: "ask-boot-1",
          toolName: "ask_question",
          prompt: "Confirm?",
          input: { prompt: "Confirm?" },
          createdAt: new Date().toISOString(),
          response: { requestId: "q_ask-boot-1", text: "Yes" },
          resolvedAt: new Date().toISOString(),
        },
      ];
      startupRec.pendingTurns = [
        {
          id: "pt_boot_after_question",
          message: "Queued before restart",
          enqueuedAt: new Date().toISOString(),
        },
      ];
      srv.sessions.save(startupRec);
      await reopen();
      const resumed = srv.sessions.get(startupRec.id);
      assert.ok(resumed);
      await idle(resumed, 2);
      assert.deepEqual(
        ends(resumed),
        ["turn.completed", "turn.completed"],
        "Startup must resume answered input continuation before parked pendingTurns",
      );

      // Auto-repair of an already-corrupted history where user sat between assistant(tool-call) and tool(tool-result).
      const brokenRec = fresh("distinct");
      brokenRec.messages.push(
        { role: "user", content: "Initial" },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "ask-legacy-1",
              toolName: "ask_question",
              input: { prompt: "Pick one" },
            },
          ],
        },
        { role: "user", content: "Interleaved follow-up" },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "ask-legacy-1",
              toolName: "ask_question",
              output: { type: "json", value: { status: "answered", text: "Yes" } },
            },
          ],
        },
      );
      srv.sessions.save(brokenRec);
      await post(brokenRec, "Carry on");
      await idle(brokenRec, 1);
      assert.deepEqual(ends(brokenRec), ["turn.completed"]);
      assert.ok(
        JSON.stringify(prompts[0]).includes("Interleaved follow-up"),
        "Auto-repair must preserve interleaved user text",
      );
      assert.deepEqual(
        disk(brokenRec).messages.slice(0, 4).map((m) => m.role),
        ["user", "assistant", "tool", "user"],
        "Auto-repair must re-pair tool-result immediately after assistant tool-call",
      );

      // Already-matched repeated toolCallIds across steps must NOT be stolen by repairInterleavedToolMessages.
      const dupIdRec = fresh("distinct");
      dupIdRec.messages.push(
        { role: "user", content: "Multi-step" },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "same-id", toolName: "book", input: {} }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "same-id",
              toolName: "book",
              output: { type: "json", value: { step: 1 } },
            },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "same-id", toolName: "book", input: {} }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "same-id",
              toolName: "book",
              output: { type: "json", value: { step: 2 } },
            },
          ],
        },
      );
      srv.sessions.save(dupIdRec);
      await post(dupIdRec, "Next turn");
      await idle(dupIdRec, 1);
      assert.deepEqual(
        ends(dupIdRec),
        ["turn.completed"],
        "Repeated already-matched toolCallIds must stay paired with their own step",
      );
    });

    await t.test("#3: сбой записи на шаге ask_question или обычном шаге откатывает RAM без осиротевшего вызова", async () => {
      const r = fresh("question");
      const path = join(sessionsDir, `${r.id}.json`);
      const originalRename = fs.renameSync;
      let faultTriggered = false;
      fs.renameSync = function (a, b) {
        if (String(b) === path && prompts.length === 1 && !faultTriggered) {
          faultTriggered = true;
          throw Object.assign(new Error("one failed step save"), { code: "EIO" });
        }
        return originalRename(a, b);
      };
      syncBuiltinESMExports();
      try {
        await post(r, "Question, please");
        await idle(r, 1);
      } finally {
        fs.renameSync = originalRename;
        syncBuiltinESMExports();
      }
      assert.equal(faultTriggered, true);
      const snap = disk(r);
      assert.equal(snap.pendingInputs, undefined);
      assert.equal(
        JSON.stringify(snap.messages).includes("ask-call-1"),
        false,
        "Failed ask_question save must roll back messages so no orphan tool-call is persisted",
      );

      await post(r, "Please try again");
      await idle(r, 2);
      await reopen();
      const reloaded = srv.sessions.get(r.id);
      assert.ok(reloaded);
      await post(reloaded, "Continue again");
      await idle(reloaded, 3);
      assert.deepEqual(ends(reloaded), ["turn.failed", "turn.completed", "turn.completed"]);

      // Single transient EIO on normal tool step save must RETAIN the already-executed
      // tool receipt so endTurn's save persists it and manual continuation never duplicates effects.
      effects = 0;
      const rb = fresh("step-save-preserves-receipt");
      const rbPath = join(sessionsDir, `${rb.id}.json`);
      let rbFault = false;
      fs.renameSync = function (a, b) {
        if (String(b) === rbPath && effects === 1 && !rbFault) {
          rbFault = true;
          throw Object.assign(new Error("step save eio"), { code: "EIO" });
        }
        return originalRename(a, b);
      };
      syncBuiltinESMExports();
      try {
        await post(rb, "run tool");
        await idle(rb, 1);
      } finally {
        fs.renameSync = originalRename;
        syncBuiltinESMExports();
      }
      assert.equal(rbFault, true);
      assert.equal(effects, 1);
      assert.equal(
        JSON.stringify(disk(rb).messages).includes("receipt-1"),
        true,
        "Transient onSaveState failure must retain executed tool receipt for endTurn save",
      );
      assert.equal(
        JSON.stringify(disk(rb).messages).includes("step-note-1"),
        true,
        "Transient onSaveState failure must retain completed step assistant text as well",
      );
      await reopen();
      const rbAfter = srv.sessions.get(rb.id);
      assert.ok(rbAfter);
      await post(rbAfter, "continue");
      await idle(rbAfter, 2);
      assert.equal(
        JSON.stringify(prompts[1]).includes("receipt-1"),
        true,
        "Continuation prompt after transient step save EIO must see persisted receipt-1",
      );
      assert.equal(
        effects,
        1,
        "Executed tool must not run twice after transient step save EIO and continue",
      );

      // Atomicity check (kills M27): failing the 2nd post-model write on an ask_question turn
      // must NEVER leave ask-call-1 in disk messages without pendingInputs.
      const atom = fresh("question");
      const atomPath = join(sessionsDir, `${atom.id}.json`);
      let postModelWrites = 0;
      fs.renameSync = function (a, b) {
        if (String(b) === atomPath && prompts.length === 1) {
          postModelWrites += 1;
          if (postModelWrites === 2) {
            throw Object.assign(new Error("second post-model save eio"), { code: "EIO" });
          }
        }
        return originalRename(a, b);
      };
      syncBuiltinESMExports();
      try {
        await post(atom, "Atomic question");
        await idle(atom, 1);
      } finally {
        fs.renameSync = originalRename;
        syncBuiltinESMExports();
      }
      const atomDisk = disk(atom);
      const hasAskCall = JSON.stringify(atomDisk.messages).includes("ask-call-1");
      const hasPendingInput = (atomDisk.pendingInputs?.length ?? 0) > 0;
      assert.equal(
        hasAskCall,
        hasPendingInput,
        "Disk must persist ask_question tool-call and pendingInputs atomically (both or neither)",
      );
    });

    await t.test("#7: обрыв стрима внутри того же шага после выполнения инструмента сохраняет квитанцию в историю", async () => {
      effects = 0;
      const r = fresh("same-step");
      await post(r, "book one");
      await idle(r, 1);
      const afterFail = disk(r);
      assert.deepEqual(ends(r), ["turn.failed"]);
      assert.ok(
        JSON.stringify(afterFail.messages).includes("receipt-1"),
        "Mid-step completed tool receipt must be persisted to history before stream error throws",
      );
      assert.equal(effects, 1);

      await post(r, "continue");
      await idle(r, 2);
      assert.deepEqual(ends(r), ["turn.failed", "turn.completed"]);
      assert.ok(
        JSON.stringify(prompts[1]).includes("receipt-1"),
        "Resume prompt must include the persisted mid-step tool receipt",
      );
      assert.equal(effects, 1, "Side-effecting tool must not execute twice after mid-step stream error");
    });

    await t.test("Q1/Q2/C2: два досланных сообщения за открытым ask_question идут в FIFO-порядке, а подключённый Client.result() получает ответ", async () => {
      const r = fresh("question-queued");
      hold();
      const s = client.sessions.attach(r.id);
      await s.send("Question");
      await waitFor(() => entered, "question entered");
      const firstWaiting = await s.send("follow-A", { turnPolicy: "queue" });
      const secondWaiting = await s.send("follow-B", { turnPolicy: "queue" });
      let earlyOutcome: string | null = null;
      const firstPromise = firstWaiting.result().then((res) => {
        earlyOutcome = res.message ?? null;
        return res;
      });
      await sleep(50);
      release();
      await idle(r, 1);
      await sleep(80);
      assert.equal(
        earlyOutcome,
        null,
        "Attached client stream for parked turn must not fail prematurely while question is open",
      );
      assert.equal(r.pendingTurns?.length, 2);

      const answer = await s.send("Answer");
      await idle(r, 3);
      assert.equal((await answer.result()).message, "reply-2");
      assert.equal((await firstPromise).message, "reply-3");
      assert.equal((await secondWaiting.result()).message, "reply-3");

      const lastPrompt = JSON.stringify(prompts.at(-1));
      assert.ok(
        lastPrompt.includes("follow-A") && lastPrompt.includes("follow-B"),
        "Both parked waiting messages must be delivered",
      );
      assert.ok(
        lastPrompt.indexOf("follow-A") < lastPrompt.indexOf("follow-B"),
        "Parked waiting messages must preserve FIFO order",
      );
      assert.equal(disk(r).pendingTurns?.length ?? 0, 0);
    });

    await t.test("Q3/Q8/C5: каждый склеенный запрос и ответ после обрезки >400 событий находятся через Client.result() после перезапуска", async () => {
      const r = fresh("hold");
      hold();
      const s = client.sessions.attach(r.id);
      await s.send("active");
      await waitFor(() => entered, "hold entered");
      const a = await s.send("first", { turnPolicy: "queue" });
      const b = await s.send("second", { turnPolicy: "queue" });
      release();
      await idle(r, 2);
      await reopen();
      assert.equal((await a.result()).message, "reply-2", "First coalesced request");
      assert.equal((await b.result()).message, "reply-2", "Second coalesced request");

      const roll = fresh("distinct");
      const rs = client.sessions.attach(roll.id);
      const first = await rs.send("first");
      await idle(roll, 1);
      let n = 1;
      while (!(roll.eventOffset && roll.eventOffset > 0) && n < 90) {
        n += 1;
        await post(roll, `msg ${String(n)}`);
        await waitFor(() => roll.status === "idle" && roll.turnSeq === n, `turn ${String(n)}`);
      }
      assert.ok((disk(roll).eventOffset ?? 0) > 0, "Expected event log rollover past 400 events");
      await reopen();
      assert.equal(
        (await first.result()).message,
        "reply-1",
        "Client.result() must still resolve turn_0 after turn.started is trimmed by rollover",
      );
    });

    await t.test("Q4/Q5/Q6: прерванный шаг с двумя инструментами сохраняет оба вызова, аргументы и строковые квитанции", async () => {
      effects = 0;
      const r = fresh("two-tools");
      await post(r, "Book both slots");
      await idle(r, 1);
      assert.equal(effects, 2);
      assert.deepEqual(ends(r), ["turn.failed"]);
      await reopen();
      const reloaded = srv.sessions.get(r.id);
      assert.ok(reloaded);
      await post(reloaded, "Continue");
      await idle(reloaded, 2);
      const resumePrompt = prompts[1] as Array<{ readonly content?: readonly unknown[] }>;
      const parts: Array<{
        readonly type?: string;
        readonly toolCallId?: string;
        readonly input?: { readonly slot?: string };
        readonly output?: { readonly type?: string; readonly value?: string };
      }> = [];
      for (const msg of resumePrompt) {
        if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (typeof part === "object" && part !== null) {
              parts.push(part as (typeof parts)[number]);
            }
          }
        }
      }
      const calls = parts.filter((p) => p.type === "tool-call");
      const results = parts.filter((p) => p.type === "tool-result");
      assert.equal(calls.length, 2, "Both mid-step tool calls must be preserved");
      assert.equal(results.length, 2, "Both mid-step tool results must be preserved");
      for (const slot of ["am", "pm"]) {
        const key = `book-${slot}`;
        assert.equal(calls.find((c) => c.toolCallId === key)?.input?.slot, slot);
        assert.equal(results.find((c) => c.toolCallId === key)?.output?.value, `receipt-${slot}`);
      }
    });

    await t.test("C7: вызов инструмента через MCP-мост брокера переживает обрыв стрима без повтора действия", async () => {
      effects = 0;
      const r = fresh("broker-drop");
      await post(r, "Book via broker");
      await idle(r, 1);
      assert.equal(effects, 1);
      assert.deepEqual(ends(r), ["turn.failed"]);
      assert.equal(
        JSON.stringify(disk(r).messages).includes("receipt-broker-1"),
        true,
        "Broker tool receipt must be rehydrated into record.messages on stream failure",
      );
      await reopen();
      const reloaded = srv.sessions.get(r.id);
      assert.ok(reloaded);
      await post(reloaded, "Continue");
      await idle(reloaded, 2);
      assert.equal(
        JSON.stringify(prompts[1]).includes("receipt-broker-1"),
        true,
        "Continuation prompt must include rehydrated broker receipt",
      );
      assert.equal(effects, 1, "Broker-executed tool must not repeat on manual continuation");
      assert.deepEqual(ends(reloaded), ["turn.failed", "turn.completed"]);
    });

    await t.test("C3: ответ на ask_question во время ручного /compact не теряется и не ломает историю", async () => {
      for (const during of [false, true]) {
        const r = fresh("question-compact");
        for (let i = 0; i < 8; i += 1) {
          r.messages.push({
            role: i % 2 ? "assistant" : "user",
            content: "old".repeat(500),
          });
        }
        srv.sessions.save(r);
        await post(r, "Question");
        await idle(r, 1);
        hold();
        const compactPromise = fetch(`${host}/eve/v1/session/${r.id}/compact`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer fixture",
          },
          body: "{}",
        });
        await waitFor(() => entered, "compact doGenerate entered");
        let answerRes: { code: number; body: string } | undefined;
        if (during) {
          answerRes = await post(r, "ANSWER-42");
          assert.equal(JSON.stringify(disk(r).messages).includes("ANSWER-42"), true);
        }
        release();
        const compactRes = await compactPromise;
        const compactJson = (await compactRes.json()) as { readonly status: string };
        if (!during) {
          assert.equal(compactJson.status, "compacted");
          answerRes = await post(r, "ANSWER-42");
        } else {
          assert.equal(compactJson.status, "nothing_to_compact");
        }
        assert.equal(answerRes?.code, 200);
        await idle(r, 2);
        assert.equal(JSON.stringify(prompts).includes("ANSWER-42"), true);
        assert.equal(JSON.stringify(disk(r).messages).includes("ANSWER-42"), true);
        await reopen();
        const reloaded = srv.sessions.get(r.id);
        assert.ok(reloaded);
        await post(reloaded, "after restart");
        await idle(reloaded, 3);
        assert.deepEqual(ends(reloaded), ["turn.completed", "turn.completed", "turn.completed"]);
      }
    });

    await t.test("C4: два разных ask_question с одинаковым provider toolCallId доставляют оба ответа", async () => {
      const r = fresh("question-repeat");
      for (const [idx, text] of [
        "ask first",
        "FIRST-ANSWER",
        "ask again",
        "SECOND-ANSWER",
        "Next",
      ].entries()) {
        await post(r, text);
        await idle(r, idx + 1);
      }
      assert.equal(JSON.stringify(prompts).includes("SECOND-ANSWER"), true);
      assert.deepEqual(ends(r), [
        "turn.completed",
        "turn.completed",
        "turn.completed",
        "turn.completed",
        "turn.completed",
      ]);
    });
  } finally {
    release();
    await srv.close();
    delete g.__ivaR2Model;
    delete g.__ivaR2Book;
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(fixture, { recursive: true, force: true });
  }
});

for (const answerMode of ["button", "reply"] as const) {
  test(`#1 (Telegram ${answerMode}): досланное сообщение до ask_question не ломает ответ и перезапуск`, async () => {
    const root = mkdtempSync(join(tmpdir(), `iva-r2-tg-${answerMode}-`));
    const prevEnv = {
      ASSISTANT_DATA_DIR: process.env.ASSISTANT_DATA_DIR,
      TELEGRAM_WEBHOOK_SECRET_TOKEN: process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN,
      TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
      TELEGRAM_ALLOWED_USER_IDS: process.env.TELEGRAM_ALLOWED_USER_IDS,
      TELEGRAM_TURN_POLICY: process.env.TELEGRAM_TURN_POLICY,
      IVA_HEALTH_PROBE: process.env.IVA_HEALTH_PROBE,
    };
    process.env.ASSISTANT_DATA_DIR = join(root, "data");
    process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN = "s3cret";
    process.env.TELEGRAM_BOT_TOKEN = "1:fixturefixturefixture";
    process.env.TELEGRAM_ALLOWED_USER_IDS = "7";
    process.env.TELEGRAM_TURN_POLICY = "queue";
    process.env.IVA_HEALTH_PROBE = "1";

    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const g = globalThis as Record<string, unknown>;
    g.__ivaR2TgGate = gate;
    g.__ivaR2TgEntered = false;
    g.__ivaR2TgCalls = [];
    g.__ivaR2TgAccept = handleAcceptedTelegramWebhook;

    symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"));
    writeFixtureFile(
      root,
      "agent/agent.ts",
      `const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 2, text: 2, reasoning: 0 },
};
let step = 0;
const model = {
  specificationVersion: "v3",
  provider: "test",
  modelId: "tg-q-queue",
  supportedUrls: {},
  async doGenerate() { throw new Error("not used"); },
  async doStream(options) {
    const call = step++;
    let parts;
    if (call === 0) {
      globalThis.__ivaR2TgEntered = true;
      await globalThis.__ivaR2TgGate;
      parts = [
        {
          type: "tool-call",
          toolCallId: "ask-call-1",
          toolName: "ask_question",
          input: JSON.stringify({
            prompt: "Выбери вариант",
            options: [
              { id: "yes", label: "Да" },
              { id: "no", label: "Нет" },
            ],
          }),
        },
        { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
      ];
    } else {
      const last = options.prompt[options.prompt.length - 1];
      const resultPart = Array.isArray(last?.content)
        ? last.content.find((part) => part?.type === "tool-result")
        : undefined;
      const value = resultPart?.output?.value ?? {};
      const answer = value.text ?? value.optionId ?? "ok";
      parts = [
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "continued:" + String(answer) },
        { type: "text-end", id: "t1" },
        { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
      ];
    }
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
export default { model, limits: { maxStepsPerTurn: 4 } };
`,
    );
    writeFixtureFile(
      root,
      "agent/channels/telegram.ts",
      `import {
  registerTelegramFreeformPrompt,
  renderTelegramInputRequest,
  telegramChannel,
} from "eve/channels/telegram";
const g = globalThis as Record<string, unknown>;
const fetchStub = (async (url: string | URL, init?: RequestInit) => {
  const method = String(url).split("/").pop() ?? "";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
  (g.__ivaR2TgCalls as unknown[]).push({ method, body });
  const result = method === "sendMessage"
    ? { message_id: 100, chat: { id: 42, type: "private" } }
    : true;
  return new Response(JSON.stringify({ ok: true, result }), {
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;
const channel = telegramChannel({
  credentials: { webhookSecretToken: "s3cret", botToken: "1:x" },
  api: { fetch: fetchStub },
  events: {
    "input.requested": async (data, channel) => {
      for (const request of data.requests) {
        const rendered = renderTelegramInputRequest(request, channel.state);
        const posted = await channel.telegram.sendMessage({
          text: rendered.text,
          reply_markup: rendered.replyMarkup,
        });
        if (rendered.freeformRequestId !== undefined || request.allowFreeform) {
          registerTelegramFreeformPrompt(channel.state, {
            messageId: posted.id,
            requestId: request.requestId,
          });
        }
      }
    },
    "input.resolved": async (_data, channel) => {
      await channel.telegram.editMessageReplyMarkup({
        messageId: "100",
        replyMarkup: { inline_keyboard: [] },
      });
    },
  },
});
const route = channel.routes.find((r) => r.path === "/eve/v1/telegram");
export default {
  ...channel,
  routes: [
    ...channel.routes,
    {
      ...route,
      path: "/eve/v1/telegram/accepted",
      handler: (request, args) =>
        (g.__ivaR2TgAccept as typeof import("../../agent/lib/telegram-acceptance.ts").handleAcceptedTelegramWebhook)(
          route!.handler,
          request,
          args,
          { fetchImpl: fetchStub },
        ),
    },
  ],
};
`,
    );

    let srv = await startIvaServer({ rootDir: root, port: 0, host: "127.0.0.1" });
    const record = () => srv.sessions.resolveByToken(telegramContinuationToken({ chatId: "42" }));
    const ends = () =>
      record()
        ?.events.filter((e) => /^turn\.(completed|cancelled|failed)$/u.test(e.type))
        .map((e) => e.type) ?? [];
    const postUpdate = async (update: object) => {
      const res = await fetch(`http://127.0.0.1:${String(srv.port)}/eve/v1/telegram/accepted`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-telegram-bot-api-secret-token": "s3cret",
        },
        body: JSON.stringify(update),
      });
      assert.equal(res.status, 204, await res.text());
    };
    const owner = { id: 7, is_bot: false, first_name: "Owner" };
    const bot = { id: 1, is_bot: true, first_name: "Iva" };
    const questionMessage = {
      message_id: 100,
      date: 1,
      chat: { id: 42, type: "private" },
      from: bot,
      text: "Выбери вариант",
    };

    try {
      await postUpdate({
        update_id: 1,
        message: {
          message_id: 1,
          date: 1,
          chat: { id: 42, type: "private" },
          from: owner,
          text: "Спроси меня",
        },
      });
      await waitFor(() => g.__ivaR2TgEntered === true, "telegram model entered");
      await postUpdate({
        update_id: 2,
        message: {
          message_id: 2,
          date: 2,
          chat: { id: 42, type: "private" },
          from: owner,
          text: "И добавь дату",
        },
      });
      release();
      await waitFor(() => ends().length >= 1 && record()?.status === "idle", "question parked");
      await waitFor(
        () =>
          ((g.__ivaR2TgCalls as Array<{ method: string }>) ?? []).some(
            (c) => c.method === "sendMessage",
          ),
        "question sent",
      );

      if (answerMode === "button") {
        const calls = g.__ivaR2TgCalls as Array<{
          method: string;
          body?: { reply_markup?: { inline_keyboard?: Array<Array<{ callback_data?: string }>> } };
        }>;
        const cb = calls.find((c) => c.method === "sendMessage")?.body?.reply_markup
          ?.inline_keyboard?.[0]?.[0]?.callback_data;
        assert.ok(cb);
        await postUpdate({
          update_id: 3,
          callback_query: {
            id: "cb3",
            from: owner,
            data: cb,
            chat_instance: "x",
            message: questionMessage,
          },
        });
      } else {
        await postUpdate({
          update_id: 3,
          message: {
            message_id: 3,
            date: 3,
            chat: { id: 42, type: "private" },
            from: owner,
            text: "Да",
            reply_to_message: questionMessage,
          },
        });
      }
      await waitFor(() => ends().length >= 3 && record()?.status === "idle", "answer + queued settled");

      await srv.close();
      srv = await startIvaServer({ rootDir: root, port: 0, host: "127.0.0.1" });
      await postUpdate({
        update_id: 4,
        message: {
          message_id: 4,
          date: 4,
          chat: { id: 42, type: "private" },
          from: owner,
          text: "А теперь что?",
        },
      });
      await waitFor(() => ends().length >= 4 && record()?.status === "idle", "post-restart settled");
      assert.deepEqual(ends(), [
        "turn.completed",
        "turn.completed",
        "turn.completed",
        "turn.completed",
      ]);
      assert.equal(record()?.pendingInputs?.length ?? 0, 0);
    } finally {
      release();
      await srv.close();
      delete g.__ivaR2TgGate;
      delete g.__ivaR2TgEntered;
      delete g.__ivaR2TgCalls;
      delete g.__ivaR2TgAccept;
      for (const [key, value] of Object.entries(prevEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const answerMode of ["button", "reply"] as const) {
  for (const mode of ["fault", "retry"] as const) {
    test(`C6/#456 (Telegram ${answerMode}, ${mode}): сбой сохранения ответа откатывает RAM/channelState без доставки отклонённого варианта`, async () => {
      const root = mkdtempSync(join(tmpdir(), `iva-r2-tg-c6-${answerMode}-${mode}-`));
      const prevEnv = {
        ASSISTANT_DATA_DIR: process.env.ASSISTANT_DATA_DIR,
        TELEGRAM_WEBHOOK_SECRET_TOKEN: process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN,
        TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
        TELEGRAM_ALLOWED_USER_IDS: process.env.TELEGRAM_ALLOWED_USER_IDS,
        TELEGRAM_TURN_POLICY: process.env.TELEGRAM_TURN_POLICY,
        IVA_HEALTH_PROBE: process.env.IVA_HEALTH_PROBE,
      };
      process.env.ASSISTANT_DATA_DIR = join(root, "data");
      process.env.TELEGRAM_WEBHOOK_SECRET_TOKEN = "s3cret";
      process.env.TELEGRAM_BOT_TOKEN = "1:fixturefixturefixture";
      process.env.TELEGRAM_ALLOWED_USER_IDS = "7";
      process.env.TELEGRAM_TURN_POLICY = "queue";
      process.env.IVA_HEALTH_PROBE = "1";

      const g = globalThis as Record<string, unknown>;
      const calls: unknown[] = [];
      g.__ivaR2C6Calls = calls;
      g.__ivaR2C6TgCalls = [];
      g.__ivaR2C6Accept = handleAcceptedTelegramWebhook;

      symlinkSync(join(process.cwd(), "node_modules"), join(root, "node_modules"));
      writeFixtureFile(
        root,
        "agent/agent.ts",
        `const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 2, text: 2, reasoning: 0 },
};
const model = {
  specificationVersion: "v3",
  provider: "test",
  modelId: "test-c6-tg",
  supportedUrls: {},
  async doGenerate() { throw new Error("not used"); },
  async doStream(options) {
    const idx = globalThis.__ivaR2C6Calls.length;
    globalThis.__ivaR2C6Calls.push(structuredClone(options.prompt));
    const parts = idx === 0
      ? [
          {
            type: "tool-call",
            toolCallId: "ask-call-1",
            toolName: "ask_question",
            input: JSON.stringify({
              prompt: "Выбери вариант",
              options: [
                { id: "yes", label: "Да" },
                { id: "no", label: "Нет" },
              ],
            }),
          },
          { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
        ]
      : [
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "ok-" + idx },
          { type: "text-end", id: "t1" },
          { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
        ];
    return {
      stream: new ReadableStream({
        start(c) {
          for (const part of parts) c.enqueue(part);
          c.close();
        },
      }),
    };
  },
};
export default { model, limits: { maxStepsPerTurn: 4 } };
`,
      );
      writeFixtureFile(
        root,
        "agent/channels/telegram.ts",
        `import {
  registerTelegramFreeformPrompt,
  renderTelegramInputRequest,
  telegramChannel,
} from "eve/channels/telegram";
const g = globalThis as Record<string, unknown>;
const fetchStub = (async (url: string | URL, init?: RequestInit) => {
  const method = String(url).split("/").pop() ?? "";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
  (g.__ivaR2C6TgCalls as unknown[]).push({ method, body });
  const result = method === "sendMessage"
    ? { message_id: 100, chat: { id: 42, type: "private" } }
    : true;
  return new Response(JSON.stringify({ ok: true, result }), {
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;
const channel = telegramChannel({
  credentials: { webhookSecretToken: "s3cret", botToken: "1:x" },
  api: { fetch: fetchStub },
  events: {
    "input.requested": async (data, ch) => {
      for (const request of data.requests) {
        const rendered = renderTelegramInputRequest(request, ch.state);
        const posted = await ch.telegram.sendMessage({
          text: rendered.text,
          reply_markup: rendered.replyMarkup,
        });
        if (rendered.freeformRequestId !== undefined || request.allowFreeform) {
          registerTelegramFreeformPrompt(ch.state, {
            messageId: posted.id,
            requestId: request.requestId,
          });
        }
      }
    },
    "input.resolved": async (_data, ch) => {
      await ch.telegram.editMessageReplyMarkup({
        messageId: "100",
        replyMarkup: { inline_keyboard: [] },
      });
    },
  },
});
const route = channel.routes.find((r) => r.path === "/eve/v1/telegram");
export default {
  ...channel,
  routes: [
    ...channel.routes,
    {
      ...route,
      path: "/eve/v1/telegram/accepted",
      handler: (request: Request, args: unknown) =>
        (g.__ivaR2C6Accept as Function)(route!.handler, request, args, { fetchImpl: fetchStub }),
    },
  ],
};
`,
      );

      let srv = await startIvaServer({ rootDir: root, port: 0, host: "127.0.0.1" });
      const record = () =>
        srv.sessions.resolveByToken(telegramContinuationToken({ chatId: "42" }));
      const ends = () =>
        record()
          ?.events.filter((e) => /^turn\.(completed|cancelled|failed)$/.test(e.type))
          .map((e) => e.type) ?? [];
      const postUpdate = async (update: object): Promise<number> => {
        const res = await fetch(`http://127.0.0.1:${String(srv.port)}/eve/v1/telegram/accepted`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-telegram-bot-api-secret-token": "s3cret",
          },
          body: JSON.stringify(update),
        });
        await res.text();
        return res.status;
      };
      const owner = { id: 7, is_bot: false, first_name: "Owner" };
      const bot = { id: 1, is_bot: true, first_name: "Iva" };
      const questionMessage = {
        message_id: 100,
        date: 1,
        chat: { id: 42, type: "private" },
        from: bot,
        text: "Выбери вариант",
      };

      const originalRename = fs.renameSync;
      try {
        assert.equal(
          await postUpdate({
            update_id: 1,
            message: {
              message_id: 1,
              date: 1,
              chat: { id: 42, type: "private" },
              from: owner,
              text: "Спроси меня",
            },
          }),
          204,
        );
        await waitFor(() => ends().length >= 1 && record()?.status === "idle", "question parked");
        await waitFor(
          () =>
            ((g.__ivaR2C6TgCalls as Array<{ method: string }>) ?? []).some(
              (c) => c.method === "sendMessage",
            ),
          "question sent",
        );
        await sleep(40);
        const rec = record();
        assert.ok(rec);
        const sessionPath = join(root, "data", "sessions", `${rec.id}.json`);
        const tgCalls = g.__ivaR2C6TgCalls as Array<{
          method: string;
          body?: { reply_markup?: { inline_keyboard?: Array<Array<{ callback_data?: string }>> } };
        }>;
        const buttons =
          tgCalls.find((c) => c.method === "sendMessage")?.body?.reply_markup?.inline_keyboard?.flat() ??
          [];
        assert.equal(buttons.length, 2);

        const submitChoice = (updateId: number, choiceIdx: 0 | 1): Promise<number> => {
          if (answerMode === "button") {
            return postUpdate({
              update_id: updateId,
              callback_query: {
                id: `cb${String(updateId)}`,
                from: owner,
                data: buttons[choiceIdx]?.callback_data,
                chat_instance: "x",
                message: questionMessage,
              },
            });
          }
          return postUpdate({
            update_id: updateId,
            message: {
              message_id: updateId,
              date: updateId,
              chat: { id: 42, type: "private" },
              from: owner,
              text: choiceIdx === 0 ? "Да" : "Нет",
              reply_to_message: questionMessage,
            },
          });
        };

        let faultTriggered = false;
        fs.renameSync = function (a, b) {
          if (
            !faultTriggered &&
            String(b) === sessionPath &&
            (
              JSON.parse(fs.readFileSync(String(a), "utf8")) as {
                pendingInputs?: Array<{ response?: unknown }>;
              }
            ).pendingInputs?.[0]?.response !== undefined
          ) {
            faultTriggered = true;
            throw Object.assign(new Error("failed answer save"), { code: "EIO" });
          }
          return originalRename(a, b);
        };
        syncBuiltinESMExports();
        let firstCode: number;
        try {
          firstCode = await submitChoice(2, 0);
        } finally {
          fs.renameSync = originalRename;
          syncBuiltinESMExports();
        }
        assert.equal(faultTriggered, true);
        assert.equal(firstCode, 503);
        assert.equal(
          record()?.pendingInputs?.[0]?.response,
          undefined,
          "Rejected answer must be rolled back in RAM on save failure",
        );

        const secondCode =
          mode === "retry" ? await submitChoice(2, 0) : await submitChoice(3, 1);
        assert.equal(secondCode, 204);
        await waitFor(() => ends().length >= 2 && record()?.status === "idle", "continuation settled");

        await srv.close();
        srv = await startIvaServer({ rootDir: root, port: 0, host: "127.0.0.1" });
        await sleep(120);

        const toolResults = (
          calls.slice(1) as Array<
            Array<{
              readonly role?: string;
              readonly content?: Array<{ readonly output?: { readonly value?: { text?: string; optionId?: string } } }>;
            }>
          >
        ).flatMap((prompt) =>
          prompt.flatMap((m) =>
            m.role === "tool" ? (m.content ?? []).map((p) => p.output?.value ?? {}) : [],
          ),
        );
        if (mode === "retry") {
          assert.equal(ends().length, 2, "Retried answer must not duplicate turn after restart");
          assert.ok(toolResults.some((r) => r.text === "Да" || r.optionId === "yes"));
        } else {
          assert.equal(ends().length, 2);
          assert.equal(
            toolResults.some((r) => r.text === "Да" || r.optionId === "yes"),
            false,
            "Rejected answer must never be delivered to the model",
          );
          assert.equal(
            toolResults.some((r) => r.text === "Нет" || r.optionId === "no"),
            true,
            "Accepted follow-up answer must reach the model",
          );
        }
      } finally {
        fs.renameSync = originalRename;
        syncBuiltinESMExports();
        await srv.close();
        delete g.__ivaR2C6Calls;
        delete g.__ivaR2C6TgCalls;
        delete g.__ivaR2C6Accept;
        for (const [key, value] of Object.entries(prevEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}
