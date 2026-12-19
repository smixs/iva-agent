// Охрана инварианта ADR-0040 (владелец 19.12.2026, W1896/W1897): ни одна ошибка не доходит до
// пользователя — её получает и решает агент. Модель — specs/NoErrorToUser.tla.
//
// Две части. Перечень: каждый файл, где код сам говорит в Telegram (примитивы ниже), назван
// здесь со своим классом; новый такой файл красный, пока его не назовут и не решат, не пишет ли
// он пользователю ошибку. Поведение: каждый переведённый путь ошибки будит агента и ничего не
// шлёт пользователю — регрессия к системному тексту ошибки снова красная.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "iva-no-error-to-user-"));
process.env.ASSISTANT_DATA_DIR = join(root, "data");
mkdirSync(process.env.ASSISTANT_DATA_DIR, { recursive: true });
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

const {
  listAgentWakes,
  wakeAgent,
  drainAgentWakes,
  agentWakePrompt,
  MAX_WAKES_PER_KEY,
} = await import("../agent/lib/agent-wake.ts");
type AgentWakeInput = import("../agent/lib/agent-wake.ts").AgentWakeInput;

/**
 * Классы путей, которыми код сам говорит в Telegram.
 * - transport: сам примитив доставки, текст ему даёт вызывающий;
 * - model: доставляет ответ модели;
 * - notice: Notice без ошибки (Report, предложение обновиться, статус хода, вопрос модели);
 * - wake: ошибка уходит агенту (agent/lib/agent-wake.ts), а не пользователю;
 * - unreachable: агент недоступен, это просьба о действии владельцу (вход в модель, сторож,
 *   мост не доставляет в eve) — решение владельца (ADR-0040, «Чего это не касается»);
 * - screen: ответ экрана на нажатие или команду владельца (меню, мастера, /stop) — решение
 *   владельца (ADR-0040);
 * - dev: смоук и разовая проверка разработчика, не код установки.
 */
type PathClass =
  "transport" | "model" | "notice" | "wake" | "unreachable" | "screen" | "dev";

const SYSTEM_PATHS: Readonly<Record<string, PathClass>> = {
  "agent/channels/telegram.ts": "model",
  "agent/lib/model-auth-alert.ts": "unreachable",
  "agent/lib/outbox.ts": "transport",
  "agent/lib/telegram-question.ts": "model",
  "packages/alert-state/index.ts": "transport",
  "packages/iva-core/src/telegram.ts": "transport",
  "scripts/jobs/watchdog.ts": "unreachable",
  "scripts/lib/deferred-command.ts": "notice",
  "scripts/lib/menu/index.ts": "screen",
  "scripts/lib/notice-policy.ts": "notice",
  "scripts/lib/telegram-send.ts": "transport",
  "scripts/lib/telegram-status.ts": "screen",
  "scripts/lib/tg-flow.ts": "screen",
  "scripts/lib/update-check.ts": "notice",
  "scripts/memory/brain.ts": "wake",
  "scripts/memory/night.ts": "wake",
  "scripts/model-auth-alert.ts": "unreachable",
  "scripts/outbound-plugin-e2e.ts": "dev",
  "scripts/poller/control.ts": "screen",
  "scripts/poller/deliver.ts": "unreachable",
  "scripts/poller/main.ts": "wake",
  "scripts/poller/queue.ts": "notice",
  "scripts/poller/transport.ts": "transport",
  "scripts/poller/wizards.ts": "screen",
  "scripts/proactive/tick.ts": "model",
  "scripts/reminders/command.ts": "wake",
  "scripts/smoke/chat.smoke.ts": "dev",
  "scripts/smoke/reminders.smoke.ts": "dev",
  "scripts/smoke/wire.smoke.ts": "dev",
  "scripts/update-finish.ts": "wake",
};

// Чем код сам говорит в Telegram: метод Bot API строкой, общий отправитель, Outbox, дроссель
// Alert, ответ на команду моста, `iva notify`, доставка Report.
const PRIMITIVE =
  /"sendMessage"|"sendRichMessage"|"editMessageText"|sendTelegramHtml\(|sendThroughOutbox\(|alertOnce\(|replyTo\(|\["notify"|"notify",|deliverMemoryReport\(/u;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "fixtures") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (
      /\.(?:ts|mjs)$/u.test(entry.name) &&
      !/\.test\.ts$|test-fixture/u.test(entry.name)
    )
      out.push(relative(ROOT, join(ROOT, path)).split("\\").join("/"));
  }
  return out;
}

void test("every path where the code talks to Telegram itself is named with its class", () => {
  const found = ["agent", "scripts", "packages"]
    .flatMap(sourceFiles)
    .filter((file) => PRIMITIVE.test(readFileSync(join(ROOT, file), "utf8")))
    .sort();
  assert.deepEqual(
    found.filter((file) => !(file in SYSTEM_PATHS)),
    [],
    "a new path talks to the user: name it in SYSTEM_PATHS; an error goes to the agent (wakeAgent), not to the user",
  );
  assert.deepEqual(
    Object.keys(SYSTEM_PATHS).filter((file) => !found.includes(file)),
    [],
    "a named path no longer talks to Telegram: drop it from SYSTEM_PATHS",
  );
});

// Системные тексты ошибок, которые прежде уходили пользователю. Вернулись в код — красное.
const RETIRED_ERROR_TEXTS = [
  "итог не получен",
  "outcome not received",
  "Обзор не собран",
  "The review was not prepared",
  "Ход остановлен, чтобы не тратить токены",
  "I stopped this turn to save tokens",
  "Выполнение прервал сброс разговора",
  "не выполнилась. Журнал",
  "Приём сообщений остановлен: другой инстанс",
  // Brief, Watch и пробуждение расписания показывали сбой и спрашивали «Починить?» (W1899).
  "Unfixed failures — put them first",
  "Пока ты не нажмёшь «Починить»",
  "Чини только после тапа владельца",
  "Fix it only after the owner taps it",
];

void test("retired system error texts do not come back into the code", () => {
  const hits: string[] = [];
  for (const file of ["agent", "scripts", "packages"].flatMap(sourceFiles)) {
    if (file === "scripts/no-error-to-user.test.ts") continue;
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const retired of RETIRED_ERROR_TEXTS)
      if (text.includes(retired)) hits.push(`${file}: ${retired}`);
  }
  assert.deepEqual(hits, []);
});

// ── Поведение: каждый путь ошибки будит агента и молчит в Telegram ───────────────────────

const { runReminderFire } = await import("./reminders/fire.ts");
const { add, fireDue, list } = await import("#lib/reminder-store.ts");
const { outcomeForDouble } =
  await import("./fixtures/turn-outcome.test-fixture.ts");

const NOW = 1_800_000_000_000;

async function firedReminder(id: string, text: string) {
  process.env.ASSISTANT_DATA_DIR = mkdtempSync(join(root, "case-"));
  await add({
    id,
    text,
    chat: { id: "555", threadId: null },
    schedule: { kind: "at", atMs: NOW },
  });
  await fireDue(NOW, 10);
}

function fireDeps(
  runTurn: (prompt: string) => Promise<unknown>,
  wakes: AgentWakeInput[],
  sent: string[],
) {
  return {
    env: {
      TELEGRAM_BOT_TOKEN: "bot-token",
      TELEGRAM_DIGEST_CHAT_ID: "555",
      ASSISTANT_BEARER: "test-bearer",
    } as NodeJS.ProcessEnv,
    chat: () => "555",
    translator: () =>
      Promise.resolve(
        (english: string, russian: string) => `${english}|${russian}`,
      ),
    log: () => {},
    runTurn: runTurn as never,
    send: ((_bot: string, _chat: string, text: string) => {
      sent.push(text);
      return Promise.resolve({ ok: true, fellBack: false, error: "" });
    }) as never,
    wake: (input: AgentWakeInput) => {
      wakes.push(input);
      return "wake-id";
    },
  };
}

const failingTurns: readonly [
  string,
  (...args: unknown[]) => Promise<unknown>,
][] = [
  [
    "the event stream broke (r-19bedf: terminated)",
    () => Promise.reject(new Error("terminated")),
  ],
  [
    "turn.failed",
    () =>
      Promise.resolve({
        status: "failed",
        outcome: outcomeForDouble("failed", undefined),
        failure: "provider 500",
        draft: "half of the answer",
        feedback: () => Promise.resolve(),
      }),
  ],
  [
    "an empty reply",
    () =>
      Promise.resolve({
        status: "completed",
        outcome: outcomeForDouble("completed", ""),
        feedback: () => Promise.resolve(),
      }),
  ],
  [
    "a conversation reset cancelled the turn",
    // Как настоящий ход: занимает чат строки и отпускает его; /stop владельца не было
    // (wasCancelled не стоит), значит отмена пришла от сброса разговора.
    async (...args: unknown[]) => {
      const watch = (
        args[2] as
          | {
              watch?: {
                claim: (id: string) => Promise<boolean>;
                release: (id: string) => void;
              };
            }
          | undefined
      )?.watch;
      if (watch !== undefined && (await watch.claim("guard-reset")))
        watch.release("guard-reset");
      return {
        status: "waiting",
        cancelled: true,
        outcome: outcomeForDouble("waiting", undefined, undefined, true),
        feedback: () => Promise.resolve(),
      };
    },
  ],
];

for (const [what, runTurn] of failingTurns)
  void test(`a reminder whose turn fails (${what}) wakes the agent and sends the user nothing`, async () => {
    await firedReminder("r-guard", "Афиша Чайханы для Шимы");
    const wakes: AgentWakeInput[] = [];
    const sent: string[] = [];
    assert.equal(
      await runReminderFire("r-guard", fireDeps(runTurn, wakes, sent)),
      0,
    );
    assert.deepEqual(
      sent,
      [],
      "the system must not write the error to the user",
    );
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0].key, "reminder:r-guard");
    assert.equal(wakes[0].source, "reminder");
    assert.match(wakes[0].where, /Афиша Чайханы/u);
    assert.ok(wakes[0].reason.length > 0);
    const [row] = await list();
    assert.equal(row?.delivered, false);
  });

void test("a signal whose turn fails wakes the agent with the plugin data", async () => {
  await firedReminder("signal-guard", "почта: 3 новых письма");
  const wakes: AgentWakeInput[] = [];
  const sent: string[] = [];
  await runReminderFire(
    "signal-guard",
    fireDeps(() => Promise.reject(new Error("socket hang up")), wakes, sent),
  );
  assert.deepEqual(sent, []);
  assert.equal(wakes[0]?.source, "signal");
  assert.match(wakes[0]?.where ?? "", /почта: 3 новых письма/u);
});

const { notifyTelegramFailure } =
  await import("../agent/lib/telegram-failure-notice.ts");
const { noticeSender } = await import("../agent/lib/outbox.ts");

void test("a failed chat turn wakes the agent with the owner's question and sends no error text", async () => {
  const sent: string[] = [];
  const wakes: AgentWakeInput[] = [];
  await notifyTelegramFailure(
    "session-1",
    "turn-1",
    {
      message: "Provider returned error 529 overloaded",
      chatId: 555,
      question: "составь письмо Руслану",
    },
    noticeSender((text: string) => {
      sent.push(text);
      return Promise.resolve(null);
    }),
    {
      wake: (input) => {
        wakes.push(input);
        return "wake-id";
      },
    },
  );
  assert.deepEqual(sent, []);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].key, "turn:555");
  assert.match(wakes[0].reason, /529/u);
  assert.match(wakes[0].step ?? "", /составь письмо Руслану/u);
});

const { reapStaleRuns } = await import("./poller/queue.ts");

void test("a turn interrupted by a restart wakes the agent instead of «Повторить?»", async () => {
  const wakes: AgentWakeInput[] = [];
  const reaped = await reapStaleRuns({
    listStatusesImpl: () => [
      {
        chatKey: "555:",
        status: {
          status: "running",
          generation: 1,
          updatedAt: 1,
          sessionId: "s",
          turnQuestion: "что с афишей?",
        } as never,
      },
    ],
    setStatusIfImpl: () => ({ status: "idle" }) as never,
    resetImpl: () => Promise.resolve(),
    wakeImpl: (input) => {
      wakes.push(input);
    },
    now: () => Date.now() + 10 * 60 * 60 * 1000,
    staleMs: 1,
    inFlight: new Map(),
    logImpl: () => {},
  });
  assert.equal(reaped, 1);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].source, "interrupted");
  assert.match(wakes[0].step ?? "", /что с афишей\?/u);
});

const { repeatGuardMiddleware } = await import("../agent/lib/repeat-guard.ts");

void test("the repeat guard hands the model a hint and never writes its own answer", async () => {
  type Prompt = Parameters<
    typeof import("../agent/lib/repeat-guard.ts").inspectRepeatGuard
  >[0];
  const prompt: Prompt = [
    { role: "user", content: [{ type: "text", text: "сделай" }] },
  ];
  for (let i = 0; i < 3; i++)
    prompt.push(
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: `c${i}`,
            toolName: "bash",
            input: { command: "x" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: `c${i}`,
            toolName: "bash",
            output: { type: "error-text", value: "boom" },
          },
        ],
      },
    );
  assert.equal("wrapGenerate" in repeatGuardMiddleware, false);
  assert.equal("wrapStream" in repeatGuardMiddleware, false);
  const transform = repeatGuardMiddleware.transformParams;
  assert.ok(transform);
  const params = await transform({
    type: "generate",
    params: { prompt },
    model: {} as never,
  });
  const last = params.prompt.at(-1);
  assert.equal(last?.role, "user");
  assert.match(JSON.stringify(last?.content), /bash/u);
  assert.equal(params.prompt.length, prompt.length + 1);
});

// ── Brief, Watch, Insight и расписание: сбой не показывается, «Починить» не спрашивается ──────
// Слова владельца 19.12.2026 (W1899) о брифе с поломками и кнопкой «Починить»: «все сломано».

const { runProactiveTick } = await import("./proactive/tick.ts");
const { PROACTIVE_DEFAULTS } = await import("#lib/proactive-config.ts");
const { initialState } = await import("./proactive/state.ts");
const { unfixedFailures } = await import("./proactive/precheck.ts");
const { jobWakePrompt } = await import("./lib/job-wake.ts");
const { openFailuresMarkdown } = await import("#lib/open-failures.ts");
type TickDeps = import("./proactive/tick.ts").TickDeps;

/** Ход Watch/Brief на шве тика: что увидела модель, что ушло в Telegram, кого разбудили. */
function proactive(
  overrides: Partial<TickDeps>,
  reply = "Доброе утро! Сегодня одно дело.",
) {
  const dir = mkdtempSync(join(root, "tick-"));
  const seen = {
    prompts: [] as string[],
    sent: [] as string[],
    wakes: [] as AgentWakeInput[],
  };
  writeFileSync(
    join(dir, "proactive.json"),
    JSON.stringify(initialState(NOW - 2 * 60 * 60_000)),
  );
  const deps: TickDeps = {
    config: () => ({ ...PROACTIVE_DEFAULTS, briefTimes: [] }),
    timeZone: "UTC",
    statePath: join(dir, "proactive.json"),
    sources: [],
    runTurn: (prompt) => {
      seen.prompts.push(prompt);
      return Promise.resolve({
        status: "completed",
        outcome: outcomeForDouble("completed", reply),
        feedback: () => Promise.resolve(),
      } as never);
    },
    send: (part) => {
      seen.sent.push(part);
      return Promise.resolve({ ok: true, error: "" });
    },
    translate: () =>
      Promise.resolve((_english: string, russian: string) => russian),
    log: () => {},
    wake: (input) => {
      seen.wakes.push(input);
      return "wake-id";
    },
    ...overrides,
  };
  return { deps, seen };
}

const FIX = /Починить|«Fix»|data="Fix:/u;

void test("Watch: a failed unit goes to the agent; no Watch turn, nothing to the user", async () => {
  const { deps, seen } = proactive({
    sources: [
      {
        name: "timers",
        prefix: "failure:",
        always: true,
        check: () =>
          Promise.resolve({
            items: [
              {
                key: "failure:backup-work.service",
                unread: 1,
                from: {},
                note: "a regular job failed: backup-work.service: exit status 1",
                failure: { essence: "1", at: NOW - 60_000 },
              },
            ],
            error: null,
          }),
      },
    ],
  });
  assert.equal(await runProactiveTick(NOW, deps), 0);
  assert.deepEqual(seen.prompts, [], "a failure is not a Watch turn");
  assert.deepEqual(seen.sent, [], "the user gets nothing about a failure");
  assert.equal(seen.wakes.length, 1);
  assert.match(seen.wakes[0]?.reason ?? "", /backup-work\.service/u);
});

void test("Brief: the empty-reply signal of 18.12 («Дизраптим Пуха») is not in the Brief; the agent gets it, the Brief has no failure and no «Починить»", async () => {
  await firedReminder("signal-4cec", "Разбор упоминания в «Дизраптим Пуха»");
  const sentByFire: string[] = [];
  const firedWakes: AgentWakeInput[] = [];
  await runReminderFire(
    "signal-4cec",
    fireDeps(
      () =>
        Promise.resolve({
          status: "completed",
          outcome: outcomeForDouble("completed", ""),
          feedback: () => Promise.resolve(),
        }),
      firedWakes,
      sentByFire,
    ),
  );
  assert.deepEqual(sentByFire, [], "the empty reply is not the user's news");
  assert.equal(firedWakes[0]?.key, "signal:signal-4cec");
  const data = process.env.ASSISTANT_DATA_DIR ?? "";
  const morning = NOW + 60 * 60_000;
  const brief = proactive(
    {
      config: () => {
        const at = new Date(morning);
        const hh = String(at.getUTCHours()).padStart(2, "0");
        const mm = String(at.getUTCMinutes()).padStart(2, "0");
        return { ...PROACTIVE_DEFAULTS, briefTimes: [`${hh}:${mm}`] };
      },
      unfixed: () =>
        unfixedFailures(data, morning, () =>
          Promise.resolve({ code: 0, stdout: "" }),
        ),
    },
    "Доброе утро! Сегодня в 13:00 Dranik Fest.",
  );
  await runProactiveTick(morning, brief.deps);
  const prompt = brief.seen.prompts.find((p) => p.startsWith("Brief:")) ?? "";
  assert.ok(prompt.length > 0, "the Brief turn ran");
  assert.doesNotMatch(prompt, /signal-4cec|empty reply|Unfixed failures/u);
  assert.doesNotMatch(prompt, FIX);
  assert.deepEqual(brief.seen.sent, [
    "Доброе утро! Сегодня в 13:00 Dranik Fest.",
  ]);
  const handed = brief.seen.wakes.find((w) => w.source === "brief");
  assert.ok(handed, "the open failure goes to the agent");
  assert.match(handed.reason, /signal-4cec/u);
  assert.match(handed.done ?? "", /iva:none/u);
});

void test("the skills of Brief, Watch and Insight never ask for a failure line or a «Починить» button", () => {
  const skill = (name: string) =>
    readFileSync(join(ROOT, "agent/skills", name, "SKILL.md"), "utf8");
  for (const name of ["brief", "watch", "insight"])
    assert.doesNotMatch(
      skill(name),
      /data="Починить:|«Починить» button \(see|one button «Починить»|Unfixed failures from the prompt open the overview|end the\s+Brief with one plain line naming the unread sources/u,
      `${name}: a failure for the user`,
    );
  assert.match(skill("brief"), /Failures are not for the owner/u);
  assert.match(skill("watch"), /Failures never come in a Watch turn/u);
  assert.match(skill("insight"), /never names a failure/u);
});

void test("the job wake, the open failures block and the wake prompt tell the agent to fix it and keep the failure from the user", () => {
  const ru = (_english: string, russian: string) => russian;
  const fact: import("#lib/job-facts.ts").JobFact = {
    name: "memory-night",
    startedAt: 1,
    finishedAt: 2,
    ok: false,
    exitCode: 1,
    error: "exited 1",
    tail: "",
    acked: false,
    wake: null,
  };
  const failed = jobWakePrompt(fact, ru);
  assert.match(failed, /почини сама/u);
  assert.match(failed, /iva:none/u);
  assert.doesNotMatch(failed, /tg-button/u);
  const block = openFailuresMarkdown([
    { source: "reminder", name: "reminder-r-1", at: 0, reason: "x" },
  ]);
  assert.match(block, /Владельцу о провалах не пиши/u);
  const insight = readFileSync(join(ROOT, "scripts/proactive/tick.ts"), "utf8");
  assert.match(insight, /never tell the owner about a failure/u);
});

const { createTelegramUpdateReporter } =
  await import("./lib/telegram-status.ts");

void test("a failed /update shows the outcome on the screen and gives the log tail to the agent", async () => {
  const bodies: string[] = [];
  const woken: string[] = [];
  const reporter = createTelegramUpdateReporter({
    token: "bot-token",
    job: { chatId: "555", messageId: 7, locale: "ru" },
    fetchImpl: (_url: string, init?: { body?: string }) => {
      bodies.push(init?.body ?? "");
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, result: {} })),
      );
    },
    sleepImpl: () => Promise.resolve(),
    wake: (_what, detail) => {
      woken.push(detail);
      return Promise.resolve(true);
    },
  });
  assert.ok(reporter);
  await reporter.fail(
    "build",
    "0.5.20",
    "npm ERR! code ELIFECYCLE secret-tail-line",
  );
  assert.deepEqual(woken, ["npm ERR! code ELIFECYCLE secret-tail-line"]);
  assert.ok(bodies.length > 0);
  assert.ok(bodies.every((body) => !body.includes("ELIFECYCLE")));
});

// ── Одна точка: строка пробуждения, Bridge, предел петли ────────────────────────────────────

void test("a wake row reaches the owner chat once with what, where, step, cause and what is done", async () => {
  const dir = mkdtempSync(join(root, "wake-"));
  wakeAgent(
    {
      key: "reminder:r-x",
      source: "reminder",
      where: "Reminder r-x",
      step: "bash: script",
      reason: "terminated",
      done: "draft",
    },
    { dir, now: 1000, env: {} },
  );
  const admitted: string[] = [];
  const result = await drainAgentWakes({
    dir,
    now: () => 2000,
    tr: (english) => english,
    admit: (_row, text) => {
      admitted.push(text);
      return Promise.resolve("owned");
    },
    log: () => {},
  });
  assert.equal(result.admitted, 1);
  assert.equal(listAgentWakes(dir).length, 0);
  assert.match(admitted[0], /not a message from the owner/u);
  assert.match(admitted[0], /Reminder r-x/u);
  assert.match(admitted[0], /bash: script/u);
  assert.match(admitted[0], /terminated/u);
  assert.match(admitted[0], /draft/u);
});

void test("a wake that cannot be admitted waits and retries; a failing wake turn cannot loop", async () => {
  const dir = mkdtempSync(join(root, "loop-"));
  let clock = 0;
  const input = {
    key: "turn:555",
    source: "turn",
    where: "Chat 555",
    reason: "529",
  };
  wakeAgent(input, { dir, now: clock, env: {} });
  const down = await drainAgentWakes({
    dir,
    now: () => clock,
    tr: (english) => english,
    admit: () => Promise.resolve("write-failed"),
    log: () => {},
  });
  assert.equal(down.retried, 1);
  assert.equal(listAgentWakes(dir)[0]?.attempts, 1);
  let admitted = 0;
  // Ход пробуждения падает снова и снова: каждый раз новая строка того же ключа.
  for (let i = 0; i < MAX_WAKES_PER_KEY + 3; i++) {
    clock += 60 * 60_000;
    if (i > 0) wakeAgent(input, { dir, now: clock, env: {} });
    const result = await drainAgentWakes({
      dir,
      now: () => clock,
      tr: (english) => english,
      admit: () => Promise.resolve("owned"),
      log: () => {},
    });
    admitted += result.admitted;
  }
  assert.equal(admitted, MAX_WAKES_PER_KEY);
  assert.equal(listAgentWakes(dir).length, 0);
});

void test("the wake prompt tells the agent to fix it, give only the useful result and say nothing of the failure", () => {
  const text = agentWakePrompt(
    {
      id: "1",
      key: "k",
      source: "schedule",
      where: "w",
      reason: "r",
      step: null,
      done: null,
      at: 0,
      attempts: 0,
      nextAttemptAt: 0,
    },
    (_english, russian) => russian,
  );
  assert.match(text, /Разберись сама/u);
  assert.match(text, /без сырого текста ошибки/u);
  assert.match(text, /ни слова об ошибке, поломке, починке или повторе/u);
  assert.match(text, /без кнопки «Починить»/u);
  assert.match(text, /ответь ровно <!-- iva:none -->/u);
});
