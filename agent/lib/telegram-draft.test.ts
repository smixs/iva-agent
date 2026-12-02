import test from "node:test";
import assert from "node:assert/strict";
import { rmSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Статус живёт в run-status, а язык — в settings: оба читают ASSISTANT_DATA_DIR
// на загрузке модуля, поэтому окружение выставляем до импорта.
const dataDir = mkdtempSync(join(tmpdir(), "iva-telegram-status-"));
process.env.ASSISTANT_DATA_DIR = dataDir;
writeFileSync(
  join(dataDir, "settings.json"),
  JSON.stringify({ menuStyle: "rich" }),
);
process.env.AGENT_LANGUAGE = "en";
const load = <T>(name: string): Promise<T> =>
  import(
    pathToFileURL(fileURLToPath(new URL(name, import.meta.url))).href
  ) as Promise<T>;
const status = await load<typeof import("./telegram-draft.ts")>(
  "./telegram-draft.ts",
);
const runStatus =
  await load<typeof import("./run-status.ts")>("./run-status.ts");

type Call = { method: string; body: Record<string, unknown> };

const widgetHtml =
  "<style>.card { color: red; }</style><div>Данные</div>" +
  "<script>document.body.textContent = 'widget';</script>";
const widgetBlock = (caption = "", html = widgetHtml) =>
  [`\`\`\`tg-widget${caption ? ` ${caption}` : ""}`, html, "```"].join("\n");

await test("TelegramProgress Once/Quiet: claims survive stream recovery (seed 111101)", async () => {
  const fc = await import("fast-check");
  await fc.assert(
    fc.asyncProperty(
      fc.boolean(),
      fc.array(
        fc.record({
          kind: fc.constantFrom("complete", "close", "lose", "restore", "age"),
          step: fc.integer({ min: 0, max: 2 }),
          text: fc.boolean(),
          elapsed: fc.constantFrom(
            0,
            1,
            status.PROGRESS_MIN_TURN_MS,
            status.PROGRESS_MIN_TURN_MS + 1,
          ),
        }),
        { maxLength: 30 },
      ),
      async (enabled, events) => {
        let owner = true;
        let closed = false;
        let claimed = false;
        let step = 0;
        let now = 100_000;
        let draftId = 41;
        const { tg } = handle();
        runStatus.setChatStatus("77:", {
          status: "running",
          sessionId: "s",
          turnId: "t",
          draftId,
          turnAt: now,
          progressClaimed: null,
        });
        const create = () =>
          new status.TelegramDraftStream(tg, {
            identity: { sessionId: "s", turnId: "t", draftId },
            enabled,
            matches: () => owner,
            now: () => now,
          });
        let stream = create();
        try {
          for (const event of events) {
            if (event.kind === "close") {
              closed = true;
              await stream.close();
            } else if (event.kind === "lose") owner = false;
            else if (event.kind === "age") now += event.elapsed;
            else if (event.kind === "restore") {
              await stream.close();
              draftId++;
              runStatus.setChatStatus("77:", { draftId });
              stream = create();
              closed = !owner;
              step = 0;
            } else {
              const expected: boolean =
                !closed &&
                owner &&
                event.step >= step &&
                event.text &&
                !claimed &&
                now - 100_000 > status.PROGRESS_MIN_TURN_MS;
              if (!closed && event.step >= step) step = event.step;
              stream.completeStep(event.step, event.text ? "Checking." : "");
              assert.equal(
                stream.claimProgress(event.step, event.text ? "Checking." : ""),
                expected,
              );
              claimed ||= expected;
              assert.equal(
                runStatus.getChatStatus("77:")?.progressClaimed === true,
                claimed,
              );
            }
          }
        } finally {
          await stream.close();
        }
      },
    ),
    { seed: 111101, numRuns: 120 },
  );
});

await test("draft widget: closed blocks show their delivery caption or a short placeholder", () => {
  for (const complete of [false, true]) {
    assert.equal(
      status.draftText(
        `До.\n${widgetBlock("День: 4 встречи")}\nПосле. `,
        complete,
      ),
      "До.\n\nДень: 4 встречи\n\nПосле.",
    );
    assert.equal(status.draftText(`${widgetBlock()}\n`, complete), "Widget…");
    assert.equal(
      status.draftText(`${widgetBlock("я".repeat(2000))}\n`, complete),
      `${"я".repeat(1023)}…`,
    );
  }
});

await test("draft widget: unclosed blocks keep the caption and hide unfinished HTML", () => {
  for (const complete of [false, true]) {
    assert.equal(
      status.draftText(
        `До.\n\`\`\`tg-widget Сон 7 ч\n${widgetHtml} `,
        complete,
      ),
      "До.\n\nСон 7 ч",
    );
    assert.equal(
      status.draftText(`\`\`\`tg-widget\n${widgetHtml} `, complete),
      "Widget…",
    );
  }
});

await test("draft widget: partial opening fences stay hidden", () => {
  const opener = "```tg-widget";
  for (let length = 1; length < opener.length; length++) {
    const prefix = `До.\n${opener.slice(0, length)}`;
    assert.equal(status.draftText(prefix, false), "До.", `prefix ${length}`);
    if (length > 3)
      assert.equal(status.draftText(prefix, true), "До.", `complete ${length}`);
  }
});

await test("draft widget: strip long code before the 3500-character tail cut", () => {
  const block = widgetBlock("Сводка", widgetHtml.repeat(100));
  for (const complete of [false, true]) {
    assert.equal(
      status.draftText(`До.\n${block}\nПосле. `, complete),
      "До.\n\nСводка\n\nПосле.",
    );
    const before = "начало ".repeat(600);
    const after = "конец ".repeat(20);
    const visible = `${before.trim()}\n\nСводка\n\n${after.trim()}`;
    assert.equal(
      status.draftText(`${before}\n${block}\n${after}`, complete),
      `…${visible.slice(-3500)}`,
    );
  }
});

await test("draft widget: every stream prefix hides HTML, JS and CSS in every widget", () => {
  for (const caption of ["", "День: 4 встречи"]) {
    const reply = `До.\n${widgetBlock(caption)}\nМежду.\n${widgetBlock("Второй")}\nПосле. `;
    for (let length = 0; length <= reply.length; length++) {
      for (const complete of [false, true]) {
        const draft = status.draftText(reply.slice(0, length), complete);
        assert.doesNotMatch(
          draft,
          /<style|<script|<div|color: red|document\.body|tg-widget/iu,
          `prefix ${length}, complete ${complete}: ${draft}`,
        );
      }
    }
  }
});

await test("draft widget: buttons keep their labels and ordinary code fences survive", () => {
  const reply = `До.\n${widgetBlock("Сводка")}\n<tg-button-row><tg-button data="yes">Да</tg-button></tg-button-row> `;
  for (const complete of [false, true])
    assert.equal(status.draftText(reply, complete), "До.\n\nСводка\n\n[Да]");
  assert.equal(
    status.draftText("```ts\nconst x = 1;\n```", true),
    "```ts\nconst x = 1;\n```",
  );
});

function handle(
  reply: (
    call: Call,
    index: number,
  ) => { ok: boolean; body: unknown } = () => ({
    ok: true,
    body: { result: { message_id: 500 } },
  }),
) {
  const calls: Call[] = [];
  return {
    calls,
    tg: {
      chatId: "77",
      request: (method: string, body?: Record<string, unknown>) => {
        const call = { method, body: body ?? {} };
        calls.push(call);
        return Promise.resolve(reply(call, calls.length - 1));
      },
    },
  };
}

await test("обычный финал освобождает запись хода без сообщений, повтор — no-op", async () => {
  const key = runStatus.chatKeyOf("77", undefined);
  runStatus.setChatStatus(key, {
    status: "running",
    sessionId: "s-1",
    draftId: 500,
  });
  const { calls, tg } = handle();
  const channel = { telegram: tg };

  assert.equal(
    await status.finishTelegramStatus(channel, "s-1", "completed"),
    true,
  );
  assert.deepEqual(
    calls.map((call) => call.method),
    [],
  );
  assert.equal(runStatus.getChatStatus(key)?.status, "idle");

  // Позднее терминальное событие того же хода не должно трогать чужой статус.
  assert.equal(
    await status.finishTelegramStatus(channel, "s-1", "completed"),
    false,
  );
  assert.equal(calls.length, 0);
});

await test("отмена освобождает статус без пометки кнопки Стоп", async () => {
  const key = runStatus.chatKeyOf("77", undefined);
  runStatus.setChatStatus(key, {
    status: "running",
    sessionId: "s-2",
    draftId: 501,
  });
  const { tg } = handle();

  assert.equal(
    await status.finishTelegramStatus({ telegram: tg }, "s-2", "cancelled"),
    true,
  );
  assert.equal(runStatus.getChatStatus(key)?.wasCancelled, undefined);
  assert.equal(
    (runStatus.getChatStatus(key) as Record<string, unknown>).stopPressed,
    undefined,
  );
});

await test("освобождение записи после сбоя хода обходится без Bot API", async () => {
  const key = runStatus.chatKeyOf("77", undefined);
  runStatus.setChatStatus(key, {
    status: "running",
    sessionId: "s-3",
    draftId: 502,
  });
  const failing = {
    chatId: "77",
    request: () => Promise.reject(new Error("Telegram 502")),
  };

  assert.equal(
    await status.finishTelegramStatus({ telegram: failing }, "s-3", "failed"),
    true,
  );
  assert.equal(runStatus.getChatStatus(key)?.status, "idle");
});

await test("чужая живая сессия не трогается поздним финишем", async () => {
  // Поздний terminal освобождает только запись своей сессии.
  const key = runStatus.chatKeyOf("77", undefined);
  // Живая чужая сессия — поздний terminal от старой сессии должен быть no-op.
  runStatus.setChatStatus(key, {
    status: "running",
    sessionId: "s-live",
    draftId: 777,
  });
  const { calls, tg } = handle();

  assert.equal(
    await status.finishTelegramStatus(
      { telegram: tg },
      "s-old-finished",
      "completed",
    ),
    false,
  );
  assert.equal(calls.length, 0);
  const live = runStatus.getChatStatus(key);
  assert.equal(live?.status, "running");
  assert.equal(live?.sessionId, "s-live");
  assert.equal(live?.draftId, 777);
});

await test("своя сессия освобождает запись хода без Bot API", async () => {
  // Поздний terminal освобождает только запись своей сессии.
  const key = runStatus.chatKeyOf("77", undefined);
  runStatus.setChatStatus(key, {
    status: "running",
    sessionId: "s-own",
    draftId: 801,
  });
  const { calls, tg } = handle();

  assert.equal(
    await status.finishTelegramStatus({ telegram: tg }, "s-own", "completed"),
    true,
  );
  assert.deepEqual(
    calls.map((call) => call.method),
    [],
  );
  assert.equal(runStatus.getChatStatus(key)?.status, "idle");
});

await test("вход очереди переживает любой финал хода: его заберёт следующий ход", async () => {
  // eve хранит буфер входа и после отмены (steer отменяет ход ради нового сообщения), и
  // после сбоя хода: сохранённый вход начнёт следующий ход.
  const key = runStatus.chatKeyOf("77", undefined);
  const queued = {
    queuedIngressId: "ingress-Q",
    queuedIngressAt: 1_000,

    queuedSessionId: "s-q",
  };
  for (const mode of ["completed", "cancelled", "failed"] as const) {
    runStatus.setChatStatus(key, {
      status: "running",
      sessionId: "s-q",
      draftId: 900,
      ...queued,
    });
    const { calls, tg } = handle();
    assert.equal(
      await status.finishTelegramStatus({ telegram: tg }, "s-q", mode),
      true,
    );
    assert.deepEqual(
      calls.map((call) => call.body.message_id),
      [],
      mode,
    );
    const after = runStatus.getChatStatus(key) as Record<string, unknown>;
    for (const [field, value] of Object.entries(queued))
      assert.equal(after?.[field], value, `${mode}: ${field}`);
  }
  runStatus.setChatStatus(key, {
    queuedIngressId: null,
    queuedIngressAt: null,
    queuedSessionId: null,
  });
});

process.on("exit", () => rmSync(dataDir, { recursive: true, force: true }));

await test("принятое сообщение видит typing в течение 20 секунд до turn.started; CAS передаёт поток ходу", async (t) => {
  t.mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: 100_000,
  });
  t.after(() => t.mock.timers.reset());
  const { publishTelegramEarlyStatus, publishTelegramTurnStarted } =
    await import("./telegram-turn-start.ts");
  const { startTelegramAcceptedTyping, telegramDraftTurn } = status;
  const { calls, tg } = handle();
  const key = runStatus.chatKeyOf(tg.chatId);
  runStatus.setChatStatus(key, {
    status: "idle",
    sessionId: null,
    turnId: null,
    resetAt: null,
  });
  const ingressId = await publishTelegramEarlyStatus({
    chatKey: key,
    ingressId: "accepted-20s",
    getStatusImpl: runStatus.getChatStatus,
    setStatusIfImpl: runStatus.setChatStatusIf,
  });
  assert.equal(ingressId, "accepted-20s");
  startTelegramAcceptedTyping(tg, ingressId);
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  await flush();
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(4500);
    await flush();
  }
  t.mock.timers.tick(2000);
  await flush();
  assert.equal(calls.length, 5);
  assert.ok(calls.every((c) => c.method === "sendChatAction"));
  assert.equal(
    await publishTelegramTurnStarted({
      chatKey: key,
      sessionId: "accepted-session",
      turnId: "accepted-turn",
      draftId: 21,
      getStatusImpl: runStatus.getChatStatus,
      setStatusIfImpl: runStatus.setChatStatusIf,
    }),
    true,
  );
  telegramDraftTurn(tg, "accepted-session", "accepted-turn", true, {
    sessionId: "accepted-session",
    turnId: "accepted-turn",
    draftId: 21,
  });
  t.mock.timers.tick(0);
  await flush();
  assert.equal(
    calls.filter((c) => c.method === "sendRichMessageDraft").length,
    1,
  );
  await status.finishTelegramStatus(
    { telegram: tg },
    "accepted-session",
    "completed",
    "accepted-turn",
  );
  const count = calls.length;
  t.mock.timers.tick(40_000);
  await flush();
  assert.equal(calls.length, count);
});

await test("PBT смешивает ходы, шаги, инструменты, итог, старый стоп, свёртку и reset (seed 101416)", async (t) => {
  t.mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: 100_000,
  });
  t.after(() => t.mock.timers.reset());
  const fc = await import("fast-check");
  const {
    publishTelegramEarlyStatus,
    publishTelegramTurnStarted,
    chatTakeOverPatch,
  } = await import("./telegram-turn-start.ts");
  const { handleTelegramDraftStop } = await import("./telegram-stop.ts");
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  let round = 0;
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.constantFrom(
          "start",
          "delta",
          "step",
          "call",
          "result",
          "final",
          "own-stop",
          "old-stop",
          "compact",
          "end",
          "reset",
        ),
        { maxLength: 40 },
      ),
      async (ops) => {
        const { calls, tg } = handle();
        const handle777 = { ...tg, chatId: "777" };
        const key = "777:";
        const sessionId = `pbt-${++round}`;
        let turn = 0;
        let draftId = 0;
        let step = 0;
        let words: string[] = [];
        let tool = false;
        let phase: "idle" | "running" | "final" | "held" = "idle";
        let flow: InstanceType<typeof status.TelegramDraftStream> | undefined;
        const frames = () =>
          calls.filter((c) => c.method === "sendRichMessageDraft");
        const advance = async (ms: number) => {
          t.mock.timers.tick(ms);
          await flush();
        };
        runStatus.setChatStatus(key, {
          status: "idle",
          sessionId: null,
          turnId: null,
          draftId: null,
          resetAt: null,
        });
        try {
          for (const op of ops) {
            let count = frames().length;
            if (op === "start") {
              await status.finishTelegramStatus(
                { telegram: handle777 },
                sessionId,
                "completed",
              );
              const ingress = await publishTelegramEarlyStatus({
                chatKey: key,
                ingressId: `${sessionId}-${turn}`,
                getStatusImpl: runStatus.getChatStatus,
                setStatusIfImpl: runStatus.setChatStatusIf,
              });
              assert.ok(ingress);
              turn++;
              draftId = 100 + turn;
              step = 0;
              words = [];
              tool = false;
              assert.equal(
                await publishTelegramTurnStarted({
                  chatKey: key,
                  sessionId,
                  turnId: `turn-${turn}`,
                  draftId,
                  getStatusImpl: runStatus.getChatStatus,
                  setStatusIfImpl: runStatus.setChatStatusIf,
                }),
                true,
              );
              flow = status.telegramDraftTurn(
                handle777,
                sessionId,
                `turn-${turn}`,
                true,
                { sessionId, turnId: `turn-${turn}`, draftId },
              );
              phase = "running";
            }
            if (op === "delta" && phase === "running") {
              flow?.append(step, "word ");
              words.push("word");
            }
            if (op === "step" && phase === "running") {
              step++;
              flow?.append(step, "next ");
              words = ["next"];
            }
            if (op === "call" && phase === "running") {
              flow?.requested(step, [
                { callId: "call", toolName: "bash", input: { command: "go" } },
              ]);
              tool = true;
            }
            if (op === "result" && phase === "running") {
              flow?.result("call");
              tool = false;
            }
            if (op === "final" && phase === "running") {
              await status.closeTelegramDraftTurn(sessionId, `turn-${turn}`);
              phase = "final";
            }
            if (op === "own-stop" || op === "old-stop") {
              const cancelled: Array<{ sessionId: string; turnId?: string }> =
                [];
              const own: boolean =
                op === "own-stop" && (phase === "running" || phase === "final");
              await handleTelegramDraftStop(
                {
                  chat: { id: 777, type: "private" },
                  draft_id: op === "own-stop" ? draftId : draftId - 1,
                },
                {
                  allowedImpl: () => new Set(["777"]),
                  getStatusImpl: runStatus.getChatStatus,
                  secret: "test-secret",
                  urlImpl: () => "http://localhost/cancel",
                  logImpl: () => {},
                  cancelImpl: (req) => {
                    cancelled.push(req);
                    return Promise.resolve({ status: "accepted" });
                  },
                },
              );
              assert.equal(cancelled.length, own ? 1 : 0);
              if (own) {
                assert.deepEqual(
                  cancelled.map((c) => [c.sessionId, c.turnId]),
                  [[sessionId, `turn-${turn}`]],
                );
                await status.finishTelegramStatus(
                  { telegram: handle777 },
                  sessionId,
                  "cancelled",
                  `turn-${turn}`,
                );
                phase = "idle";
              }
            }
            if (op === "compact") {
              await status.finishTelegramStatus(
                { telegram: handle777 },
                sessionId,
                "completed",
              );
              runStatus.setChatStatus(key, chatTakeOverPatch({ sessionId }));
              phase = "held";
            }
            if (op === "end") {
              await status.finishTelegramStatus(
                { telegram: handle777 },
                sessionId,
                "completed",
              );
              phase = "idle";
            }
            if (op === "reset") {
              runStatus.setChatStatus(key, {
                status: "idle",
                sessionId: null,
                turnId: null,
                draftId: null,
                ingressId: null,
                ingressAt: null,
                turnAt: null,
                firstOutputAt: null,
                latencyLogged: null,
                resetAt: Date.now(),
              });
              await advance(4500);
              phase = "idle";
              count = frames().length;
              const afterReset = status.telegramDraftTurn(
                handle777,
                sessionId,
                `turn-${turn}`,
                true,
              );
              assert.ok(afterReset === undefined || afterReset.closed);
            }
            await advance(1000);
            if (phase !== "running") {
              assert.equal(frames().length, count, `frame after ${op}`);
              continue;
            }
            const markdown = (
              frames().at(-1)?.body.rich_message as { markdown: string }
            ).markdown;
            const expected: string =
              [words.join(" "), tool ? "⚙ <code>bash: go</code>" : ""]
                .filter(Boolean)
                .join("\n\n") || "<tg-thinking>Thinking…</tg-thinking>";
            assert.equal(markdown, expected);
            assert.equal(frames().at(-1)?.body.draft_id, draftId);
          }
        } finally {
          await status.finishTelegramStatus(
            { telegram: handle777 },
            sessionId,
            "completed",
          );
        }
      },
    ),
    { seed: 101416, numRuns: 60 },
  );
});

await test("closeTelegramDraftTurn never schedules a negative setTimeout when Date.now advances across pauseUntil", async (t) => {
  const warnings: string[] = [];
  const onWarning = (w: Error) => warnings.push(`${w.name}: ${w.message}`);
  process.on("warning", onWarning);
  const originalNow = Date.now;
  let tick = 1_700_000_000_000;
  Date.now = () => {
    tick += 5;
    return tick;
  };
  t.after(() => {
    Date.now = originalNow;
    process.off("warning", onWarning);
  });

  const handle = {
    chatId: "909",
    request: () =>
      Promise.resolve({ ok: true, body: { ok: true, result: true } }),
  };
  const turn = status.telegramDraftTurn(
    handle,
    "neg-timer-session",
    "turn-1",
    true,
  );
  turn?.append(0, "hello");
  await status.closeTelegramDraftTurn(
    "neg-timer-session",
    "turn-1",
    10_000,
    true,
  );
  await new Promise((r) => setTimeout(r, 15));

  assert.deepEqual(
    warnings.filter((w) => w.includes("TimeoutNegativeWarning")),
    [],
  );
});
