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
import { handleAcceptedTelegramWebhook } from "../agent/lib/telegram-acceptance.ts";
import {
  SessionManager,
  type StoredSessionRecord,
} from "../packages/iva-core/src/sessions.ts";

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
    doGenerate() {
      return Promise.resolve({
        content: [{ type: "text", text: "SUMMARY" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: USAGE,
        warnings: [],
      });
    },
    async doStream(opts: { readonly prompt?: unknown }) {
      const i = prompts.push(opts.prompt);
      if (["hold", "question-queued", "fatal"].includes(scenario) && i === 1 && gate) {
        entered = true;
        await gate;
      }
      if (scenario === "fatal" && i === 1) {
        throw Object.assign(new Error("bad request"), { statusCode: 400 });
      }
      if (scenario.startsWith("question") && i === 1) {
        return {
          stream: new ReadableStream({
            start(c) {
              c.enqueue({
                type: "tool-call",
                toolName: "ask_question",
                toolCallId: "ask-call-1",
                input: JSON.stringify({
                  prompt: "Выбери вариант",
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
      if (scenario === "step-save-rollback" && i === 1) {
        return {
          stream: new ReadableStream({
            start(c) {
              c.enqueue({
                type: "tool-call",
                toolCallId: "call-rb-1",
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
  g.__ivaR2Book = () => ({ receipt: `receipt-${String(++effects)}` });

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
    'import {z} from "zod";import {defineTool} from "eve/tools";export default defineTool({description:"Book locally",inputSchema:z.object({}),async execute(){return globalThis.__ivaR2Book()}});',
  );

  let srv = await startIvaServer({ rootDir: fixture, host: "127.0.0.1", port: 0 });
  const host = `http://127.0.0.1:${String(srv.port)}`;
  const client = new Client({ host, auth: { bearer: "fixture" } });

  const fresh = (name: string) => {
    prompts = [];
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

      // Also verify normal step onSaveState rollback on EIO doesn't leak dirty messages into endTurn save.
      const rb = fresh("step-save-rollback");
      const rbPath = join(sessionsDir, `${rb.id}.json`);
      let rbFault = false;
      fs.renameSync = function (a, b) {
        if (String(b) === rbPath && prompts.length === 1 && !rbFault) {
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
      assert.equal(
        JSON.stringify(disk(rb).messages).includes("call-rb-1"),
        false,
        "onSaveState failure must roll back record.messages before endTurn saves",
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
