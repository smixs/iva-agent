// Соответствие кода модели specs/ReminderLifecycle.tla: каждый тест называет инвариант модели и
// проигрывает на настоящих сторе, тике и ребёнке порядок шагов, которым его ломает мутант
// модели. «Жизнь агента» — своя память тика (TickMemory): в ней тик держит идущих детей.
// «Падение агента» — тик с dispatchOnly и ребёнком, который не возвращается, после чего его
// память выбрасывается вместе с продолжением; «перезапуск» — следующий тик со свежей памятью.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import { tempDir } from "../fixtures/temp-dir.ts";
import type {
  RunScheduledJobOptions,
  RunScheduledJobResult,
} from "#lib/schedule-runner.ts";
import type { Reminder } from "#lib/reminder-store.ts";
import { outcomeForDouble } from "../fixtures/turn-outcome.test-fixture.ts";

const root = tempDir("iva-reminder-lifecycle-");
process.env.ASSISTANT_DATA_DIR = root;

const {
  REMINDER_ABANDONED,
  REMINDER_FIRED_KEEP_MS,
  add,
  closeAbandoned,
  commandFile,
  fireDue,
  list,
  recordDelivery,
  reminderPhase,
  sweepFired,
} = await import("#lib/reminder-store.ts");
const { runReminderTick } = await import("#lib/reminder-tick.ts");
const { describeReminder } = await import("#lib/reminder-tool.ts");
const { RUN_STALE_MS, setChatStatus } = await import("#lib/run-status.ts");
const { sendTelegramHtml } = await import("../lib/telegram-send.ts");
const { runReminderFire } = await import("./fire.ts");
const { runCommandFire } = await import("./command.ts");

beforeEach(() => {
  process.env.ASSISTANT_DATA_DIR = mkdtempSync(join(root, "case-"));
});

const MINUTE = 60_000;
const TEXT = "позвонить маме";

const done: RunScheduledJobResult = {
  skipped: false,
  ok: true,
  code: 0,
  signal: null,
};
/** Ребёнок, который не возвращается: агент упал, и исход за него дописать некому. */
const never = (): Promise<RunScheduledJobResult> => new Promise(() => {});

function jobs(
  run: (argv: string[]) => Promise<RunScheduledJobResult> = () =>
    Promise.resolve(done),
) {
  const calls: string[][] = [];
  const runJob = (options: RunScheduledJobOptions) => {
    calls.push([...options.argv]);
    return run([...options.argv]);
  };
  return { calls, runJob };
}

const quiet = () => {};

/** Память тика одного процесса агента: новая — перезапуск. */
const life = () => ({ firing: new Set<string>() });

/** Ребёнок, которого тик запускает по-настоящему: и срабатывание, и повтор брошенной строки. */
const realChild =
  (deps: ReturnType<typeof fireDeps> & { readonly now?: () => number }) =>
  async ([, id, mode]: string[]): Promise<RunScheduledJobResult> => {
    const code = await runReminderFire(id, deps, mode);
    return { ...done, ok: code === 0, code };
  };

/** Двойник отправки: всё, что ушло в чат. */
function chat() {
  const texts: string[] = [];
  const send = (_bot: string, _chat: string, text: unknown) => {
    texts.push(String(text));
    return Promise.resolve({ ok: true, fellBack: false, error: "" });
  };
  return { texts, send };
}

const fireDeps = (send: ReturnType<typeof chat>["send"]) => ({
  env: {
    TELEGRAM_BOT_TOKEN: "bot-token",
    ASSISTANT_BEARER: "test-bearer",
  } as NodeJS.ProcessEnv,
  chat: () => "555",
  translator: () => Promise.resolve((_en: string, ru: string) => ru),
  runTurn: () =>
    Promise.resolve({
      outcome: outcomeForDouble("completed" as const, TEXT, undefined, undefined),
      status: "completed" as const,
      message: TEXT,
      feedback: () => Promise.resolve(undefined),
    }),
  log: quiet,
  send,
});

const once = (now: number, id = "lost") =>
  add({ id, text: TEXT, schedule: { kind: "at", atMs: now - MINUTE } });

/** Тик взял строку, и агент упал до записи исхода: его память пропала вместе с ним. */
async function takenThenCrash(now: number): Promise<void> {
  const first = await runReminderTick({
    nowMs: now,
    dispatchOnly: true,
    runJob: jobs(never).runJob,
    log: quiet,
    memory: life(),
  });
  assert.equal(first.claimed, 1);
}

void test("ReminderLifecycle BoundedOutcome: строка, взятая перед падением агента, после перезапуска получает исход и уходит на тихий повтор", async () => {
  const now = Date.now();
  await once(now);
  await takenThenCrash(now);
  const [taken] = await list();
  assert.deepEqual(
    [taken?.status, taken?.delivered, taken?.error],
    ["fired", null, null],
  );

  // Перезапуск: до срока жизни срабатывания строка ещё «идёт», после — закрыта.
  const early = jobs();
  await runReminderTick({
    nowMs: now + RUN_STALE_MS - MINUTE,
    runJob: early.runJob,
    log: quiet,
  });
  assert.deepEqual(early.calls, []);
  assert.equal((await list())[0]?.error, null);

  const restarted = jobs();
  await runReminderTick({
    nowMs: now + RUN_STALE_MS + MINUTE,
    runJob: restarted.runJob,
    log: quiet,
  });
  const [closed] = await list();
  assert.ok(closed, "строка убрана без исхода");
  assert.equal(closed.delivered, null, "факта доставки нет: текст мог уйти");
  assert.equal(closed.error, REMINDER_ABANDONED);
  assert.deepEqual(restarted.calls, [
    ["scripts/reminders/fire.ts", "lost", "abandoned"],
  ]);
});

void test("ReminderLifecycle OneAttemptPerCapture (T2304): ребёнок умер до записи факта — после перезапуска повтор идёт молча без системного «могло не дойти»", async () => {
  const now = Date.now();
  await once(now);
  const { texts, send } = chat();

  // Ребёнок отправил текст и умер до записи факта; агент упал вместе с ним.
  await runReminderTick({
    nowMs: now,
    dispatchOnly: true,
    runJob: jobs(async ([, id]) => {
      await runReminderFire(id, {
        ...fireDeps(send),
        recordDelivery: () => new Promise(() => {}),
      });
      return done;
    }).runJob,
    log: quiet,
    memory: life(),
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(texts, [TEXT]);
  assert.equal((await list())[0]?.delivered, null);

  // Перезапуск после срока жизни: тик закрывает строку, ребёнок повторяет ход без системного Alert.
  await runReminderTick({
    nowMs: now + RUN_STALE_MS + MINUTE,
    runJob: jobs(async ([, id, mode]) => ({
      ...done,
      code: await runReminderFire(id, fireDeps(send), mode),
    })).runJob,
    log: quiet,
  });
  assert.equal(texts.length, 2);
  assert.deepEqual(texts, [TEXT, TEXT]);
  assert.ok(
    texts.every((text) => !/могло не дойти/u.test(text)),
    "системный текст владельцу не уходит",
  );
  // Повтор записал успешный факт и снял REMINDER_ABANDONED.
  assert.deepEqual(
    [(await list())[0]?.delivered, (await list())[0]?.error],
    [true, null],
  );
});

void test("ReminderLifecycle RetryOnce + NoSystemAlert: закрытую строку следующий тик не закрывает, а после исхода повтора повтор не запускается", async () => {
  const now = Date.now();
  await once(now);
  await takenThenCrash(now);
  const later = now + RUN_STALE_MS + MINUTE;
  assert.equal((await closeAbandoned(later)).length, 1);
  assert.deepEqual(await closeAbandoned(later + MINUTE), []);
  const { texts, send } = chat();
  const first = jobs(realChild(fireDeps(send)));
  await runReminderTick({
    nowMs: later + MINUTE,
    runJob: first.runJob,
    log: quiet,
  });
  assert.deepEqual(first.calls, [
    ["scripts/reminders/fire.ts", "lost", "abandoned"],
  ]);
  assert.deepEqual(texts, [TEXT]);
  assert.doesNotMatch(texts[0], /могло не дойти|may not have reached/iu);
  // Факт доставки записан в строку: ни тик, ни перезапуск больше не зовут повтор.
  for (const memory of [undefined, life()]) {
    const next = jobs();
    await runReminderTick({
      nowMs: later + 2 * MINUTE,
      runJob: next.runJob,
      log: quiet,
      memory,
    });
    assert.deepEqual(next.calls, []);
  }
  // Ребёнок, позванный повторно, тоже молчит: исход уже есть.
  assert.equal(await runReminderFire("lost", fireDeps(send), "abandoned"), 0);
  assert.equal(texts.length, 1);
});

void test("ReminderLifecycle AbandonedRetried: агент упал между записью причины и повтором — после перезапуска повтор проходит один раз без Alert", async () => {
  const now = Date.now();
  await once(now);
  await takenThenCrash(now);
  // Причина записана, ребёнок с Alert не запущен: агент упал сразу после closeAbandoned.
  assert.equal((await closeAbandoned(now + RUN_STALE_MS + MINUTE)).length, 1);

  const { texts, send } = chat();
  const refused = jobs(
    realChild({
      ...fireDeps(send),
      send: () =>
        Promise.resolve({
          ok: false,
          fellBack: false,
          error: "502: Bad Gateway",
        }),
    }),
  );
  const at = now + RUN_STALE_MS + 2 * MINUTE;
  await runReminderTick({
    nowMs: at,
    runJob: refused.runJob,
    log: quiet,
    memory: life(),
  });
  assert.deepEqual(refused.calls, [
    ["scripts/reminders/fire.ts", "lost", "abandoned"],
  ]);

  // Telegram отказал: факта нет, следующий проход зовёт ребёнка снова.
  const retried = jobs(realChild(fireDeps(send)));
  await runReminderTick({
    nowMs: at + MINUTE,
    runJob: retried.runJob,
    log: quiet,
  });
  assert.deepEqual(retried.calls, [
    ["scripts/reminders/fire.ts", "lost", "abandoned"],
  ]);
  assert.equal(texts.length, 1);
  assert.equal(texts[0], TEXT);
  assert.doesNotMatch(texts[0], /могло не дойти/u);

  const after = jobs();
  await runReminderTick({
    nowMs: at + 2 * MINUTE,
    runJob: after.runJob,
    log: quiet,
  });
  assert.deepEqual(after.calls, []);
});

void test("ReminderLifecycle NoFalseRetry: чат занят ходом владельца, ребёнок напоминания жив без пульса — срок жизни его не закрывает, повтор не запускается", async () => {
  const now = Date.now();
  await once(now);
  setChatStatus("555:", { status: "running", sessionId: "owner-turn" });
  const finished = {
    outcome: outcomeForDouble("completed", TEXT, undefined, undefined),
    status: "completed" as const,
    message: TEXT,
    feedback: () => Promise.resolve(undefined),
  };
  let release: (turn: typeof finished) => void = () => {};
  const held = new Promise<typeof finished>((resolve) => (release = resolve));
  let claimed: boolean | undefined;
  let turns = 0;
  const { texts, send } = chat();
  const deps = {
    ...fireDeps(send),
    runTurn: async (
      _prompt: string,
      _client: unknown,
      { watch }: { watch: { claim: (id: string) => Promise<boolean> } },
    ) => {
      turns += 1;
      claimed = await watch.claim("reminder-turn");
      return held;
    },
  } as unknown as ReturnType<typeof fireDeps>;
  const memory = life();
  const first = await runReminderTick({
    nowMs: now,
    dispatchOnly: true,
    runJob: jobs(realChild(deps)).runJob,
    log: quiet,
    memory,
  });
  assert.equal(first.claimed, 1);
  while (claimed === undefined)
    await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(claimed, false, "чат занят: пульса у хода нет");

  const late = jobs();
  await runReminderTick({
    nowMs: now + RUN_STALE_MS + MINUTE,
    runJob: late.runJob,
    log: quiet,
    memory,
  });
  assert.deepEqual(late.calls, [], "живое срабатывание закрыто сроком");
  assert.equal((await list())[0]?.error, null);

  release(finished);
  while ((await list())[0]?.delivered === null)
    await new Promise((resolve) => setTimeout(resolve, 2));
  assert.deepEqual(texts, [TEXT]);
  assert.equal(turns, 1);
  const [row] = await list();
  assert.deepEqual([row?.delivered, row?.error], [true, null]);
  const after = jobs();
  await runReminderTick({
    nowMs: now + RUN_STALE_MS + 2 * MINUTE,
    runJob: after.runJob,
    log: quiet,
    memory,
  });
  assert.deepEqual(after.calls, []);
});

void test("ReminderLifecycle NoFalseRetry: опоздавший факт доставки, записанный до повтора, снимает повтор", async () => {
  const now = Date.now();
  await once(now);
  await takenThenCrash(now);
  const [taken] = await list();
  assert.equal((await closeAbandoned(now + RUN_STALE_MS + MINUTE)).length, 1);
  // Ребёнок, переживший агента, успел записать факт.
  await recordDelivery("lost", {
    firedAt: taken?.firedAt ?? null,
    delivered: true,
    error: null,
  });
  const { texts, send } = chat();
  assert.equal(await runReminderFire("lost", fireDeps(send), "abandoned"), 0);
  assert.deepEqual(texts, []);
  const next = jobs();
  await runReminderTick({
    nowMs: now + RUN_STALE_MS + 2 * MINUTE,
    runJob: next.runJob,
    log: quiet,
  });
  assert.deepEqual(next.calls, []);
});

void test("ReminderLifecycle NoFalseRetry: факт доставки лёг, пока транспорт ждал повтора — повтор не уходит", async () => {
  const now = Date.now();
  await once(now);
  await takenThenCrash(now);
  const [taken] = await list();
  assert.equal((await closeAbandoned(now + RUN_STALE_MS + MINUTE)).length, 1);
  let requests = 0;
  const send: typeof sendTelegramHtml = (bot, target, text, options) =>
    sendTelegramHtml(bot, target, text, {
      ...options,
      // Ребёнок, переживший агента, пишет факт, пока транспорт ждёт после 503.
      sleep: () =>
        recordDelivery("lost", {
          firedAt: taken?.firedAt ?? null,
          delivered: true,
          error: null,
        }).then(() => undefined),
      fetchImpl: () => {
        requests += 1;
        return Promise.resolve(
          requests === 1
            ? new Response("temporary", { status: 503 })
            : new Response("{}", { status: 200 }),
        );
      },
    });
  assert.equal(
    await runReminderFire(
      "lost",
      { ...fireDeps(chat().send), send },
      "abandoned",
    ),
    0,
  );
  assert.equal(
    requests,
    1,
    "повтор транспорта отправил дубль после опоздавшего факта",
  );
  const next = jobs();
  await runReminderTick({
    nowMs: now + RUN_STALE_MS + 2 * MINUTE,
    runJob: next.runJob,
    log: quiet,
  });
  assert.deepEqual(next.calls, []);
});

void test("ReminderLifecycle RetryBeforeDrop: агент упал после причины, сутки простоя — уборка не убирает строку, пока повтор не завершился", async () => {
  const now = Date.now();
  await once(now);
  await takenThenCrash(now);
  assert.equal((await closeAbandoned(now + RUN_STALE_MS + MINUTE)).length, 1);
  // Агент упал до повтора и поднялся через сутки.
  const dayLater = now + REMINDER_FIRED_KEEP_MS + MINUTE;
  const { texts, send } = chat();
  const refused = jobs(
    realChild({
      ...fireDeps(send),
      send: () =>
        Promise.resolve({ ok: false, fellBack: false, error: "502: Bad" }),
    }),
  );
  const first = await runReminderTick({
    nowMs: dayLater,
    runJob: refused.runJob,
    log: quiet,
    memory: life(),
  });
  assert.equal(first.swept, 0, "уборка унесла строку до повтора");
  assert.deepEqual(refused.calls, [
    ["scripts/reminders/fire.ts", "lost", "abandoned"],
  ]);
  // Telegram отказал: исход ещё не записан, строка цела, следующий тик повторяет снова.
  const retried = jobs(realChild(fireDeps(send)));
  const second = await runReminderTick({
    nowMs: dayLater + MINUTE,
    runJob: retried.runJob,
    log: quiet,
  });
  assert.equal(second.swept, 0);
  assert.equal(texts.length, 1);
  // Факт доставки записан: строку уже можно убрать.
  const third = await runReminderTick({
    nowMs: dayLater + 2 * MINUTE,
    runJob: jobs().runJob,
    log: quiet,
  });
  assert.equal(third.swept, 1);
});

void test("ReminderLifecycle RetryBeforeDrop (T2304): Routine с близким следующим запуском пропускает повтор и отдаёт ход следующему сроку", async () => {
  // Ежечасная строка, когда следующий срок уже подошёл (0 < 30 мин): повтор пропускается,
  // следующий тик берёт новый плановый запуск.
  const now = Date.UTC(2026, 9, 19, 3);
  await add({
    id: "hourly",
    text: TEXT,
    schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC" },
    nextRunAtMs: now,
  });
  await takenThenCrash(now);
  assert.equal((await closeAbandoned(now + RUN_STALE_MS + MINUTE)).length, 1);
  const hour = now + 60 * MINUTE;
  const { texts: hourlyTexts, send: hourlySend } = chat();
  const skipTick = jobs(
    realChild({ ...fireDeps(hourlySend), now: () => hour }),
  );
  const held = await runReminderTick({
    nowMs: hour,
    runJob: skipTick.runJob,
    log: quiet,
    memory: life(),
  });
  assert.equal(held.claimed, 0);
  assert.deepEqual(skipTick.calls, [
    ["scripts/reminders/fire.ts", "hourly", "abandoned"],
  ]);
  assert.deepEqual(hourlyTexts, [], "близкий запуск не шлёт ничего");
  const taken = await runReminderTick({
    nowMs: hour + MINUTE,
    runJob: jobs().runJob,
    log: quiet,
  });
  assert.equal(taken.claimed, 1, "следующий плановый запуск забрал строку");
});

void test("ReminderLifecycle RetryBeforeDrop (T2304): Routine с далёким следующим запуском повторяется один раз после перезапуска", async () => {
  // Ежедневная строка (до следующего срока 23.5ч >= 12ч): повторяется после перезапуска.
  const dailyNow = Date.UTC(2026, 9, 19, 9);
  await add({
    id: "daily",
    text: TEXT,
    schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
    nextRunAtMs: dailyNow,
  });
  await takenThenCrash(dailyNow);
  const afterRestart = dailyNow + RUN_STALE_MS + MINUTE;
  assert.equal((await closeAbandoned(afterRestart)).length, 1);
  const { texts: dailyTexts, send: dailySend } = chat();
  const retried = jobs(
    realChild({ ...fireDeps(dailySend), now: () => afterRestart }),
  );
  await runReminderTick({
    nowMs: afterRestart,
    runJob: retried.runJob,
    log: quiet,
    memory: life(),
  });
  assert.deepEqual(dailyTexts, [TEXT]);
  const dailyRow = (await list()).find((row) => row.id === "daily");
  assert.deepEqual([dailyRow?.delivered, dailyRow?.error], [true, null]);
});

/** Telegram принимает каждое сообщение, а ответ на первое теряется. */
function lostFirstAnswer() {
  let accepted = 0;
  const send: typeof sendTelegramHtml = (bot, target, text, options) =>
    sendTelegramHtml(bot, target, text, {
      ...options,
      sleep: () => Promise.resolve(),
      fetchImpl: () => {
        accepted += 1;
        if (accepted === 1)
          return Promise.reject(
            new TypeError("response lost after acceptance"),
          );
        return Promise.resolve(new Response("{}", { status: 200 }));
      },
    });
  return { send, accepted: () => accepted };
}

void test("ReminderLifecycle OneAttemptPerCapture: ответ Telegram потерян после принятия — транспорт шлёт тот же текст ещё раз, второго хода нет", async () => {
  const now = Date.now();
  await once(now);
  await fireDue(now, 5);
  const wire = lostFirstAnswer();
  let turns = 0;
  const deps = {
    ...fireDeps(chat().send),
    send: wire.send,
    runTurn: () => {
      turns += 1;
      return Promise.resolve({
      outcome: outcomeForDouble("completed" as const, TEXT, undefined, undefined),
        status: "completed" as const,
        message: TEXT,
        feedback: () => Promise.resolve(undefined),
      });
    },
  };
  assert.equal(await runReminderFire("lost", deps), 0);
  assert.equal(turns, 1, "повтор транспорта запустил второй ход");
  assert.equal(
    wire.accepted(),
    2,
    "не меньше одного раза: повтор после потерянного ответа",
  );
  assert.equal((await list())[0]?.delivered, true);

  // Повтор идёт тем же путём; факт записан один раз, тик его больше не зовёт.
  await once(now, "retry-wire");
  await takenThenCrash(now);
  await closeAbandoned(now + RUN_STALE_MS + MINUTE);
  const retryWire = lostFirstAnswer();
  assert.equal(
    await runReminderFire(
      "retry-wire",
      { ...fireDeps(chat().send), send: retryWire.send },
      "abandoned",
    ),
    0,
  );
  assert.equal(retryWire.accepted(), 2);
  const next = jobs();
  await runReminderTick({
    nowMs: now + RUN_STALE_MS + 2 * MINUTE,
    runJob: next.runJob,
    log: quiet,
  });
  assert.deepEqual(next.calls, []);
});

void test("ReminderLifecycle DeliveredOrReason: строку без исхода уборка не трогает — после суток простоя она сначала получает причину и повтор", async () => {
  const now = Date.now();
  await once(now);
  await takenThenCrash(now);
  const dayLater = now + REMINDER_FIRED_KEEP_MS + MINUTE;
  assert.equal(await sweepFired(dayLater), 0);

  const restarted = jobs(async ([, id, mode]) => {
    // Ребёнок с Alert читает строку: тик, закрывший её, её же не убрал.
    assert.equal((await list()).length, 1);
    return {
      ...done,
      code: await runReminderFire(id, fireDeps(chat().send), mode),
    };
  });
  const tick = await runReminderTick({
    nowMs: dayLater,
    runJob: restarted.runJob,
    log: quiet,
  });
  assert.equal(tick.swept, 0);
  assert.deepEqual(restarted.calls, [
    ["scripts/reminders/fire.ts", "lost", "abandoned"],
  ]);
  // Следующий тик убирает строку уже с исходом.
  const after = await runReminderTick({
    nowMs: dayLater + MINUTE,
    runJob: jobs().runJob,
    log: quiet,
  });
  assert.equal(after.swept, 1);
});

void test("ReminderLifecycle FactOfThisFiring: исход брошенного срабатывания Routine не ложится на следующее", async () => {
  const now = Date.UTC(2026, 9, 19, 3);
  await add({
    id: "daily",
    text: TEXT,
    schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC" },
    nextRunAtMs: now,
  });
  await takenThenCrash(now);
  const hour = now + 60 * MINUTE;

  // Срок следующего срабатывания пришёл, прошлое без исхода: строку не берут, а закрывают, и
  // повтор о нём проходит до нового срока (RetryBeforeDrop).
  const closing = jobs(realChild(fireDeps(chat().send)));
  const closingTick = await runReminderTick({
    nowMs: hour,
    runJob: closing.runJob,
    log: quiet,
  });
  assert.equal(closingTick.claimed, 0);
  assert.deepEqual(closing.calls, [
    ["scripts/reminders/fire.ts", "daily", "abandoned"],
  ]);

  // Следующий тик берёт её на новый срок, и агент снова падает.
  await takenThenCrash(hour + MINUTE);
  const lines: string[] = [];
  await recordDelivery(
    "daily",
    { firedAt: now, delivered: true, error: null },
    { log: (...args) => lines.push(args.join(" ")) },
  );
  const [row] = await list();
  assert.equal(row?.firedAt, hour + MINUTE);
  assert.equal(row?.delivered, null, "факт старого срабатывания лёг на новое");
  assert.match(lines[0] ?? "", /ignored/u);
});

void test("ReminderLifecycle OncePerDue: один срок берут один раз — ни два тика разом, ни тик после исхода", async () => {
  const now = Date.UTC(2026, 9, 19, 3);
  await add({
    id: "daily",
    text: TEXT,
    schedule: { kind: "cron", expr: "0 * * * *", tz: "UTC" },
    nextRunAtMs: now,
  });
  const [a, b] = await Promise.all([fireDue(now, 5), fireDue(now, 5)]);
  assert.equal(a.length + b.length, 1);
  await recordDelivery("daily", { firedAt: now, delivered: true, error: null });
  assert.deepEqual(await fireDue(now + MINUTE, 5), []);
  assert.equal((await fireDue(now + 60 * MINUTE, 5)).length, 1);
});

void test("ReminderLifecycle NoSystemAlert (D4491): расписание-команда без исхода молча повторяется без системного Alert и текста команды владельцу", async () => {
  const now = Date.now();
  const file = commandFile();
  await add(
    {
      id: "c-lost",
      text: "printf retried-quietly",
      schedule: { kind: "at", atMs: now - MINUTE },
    },
    { file },
  );
  await runReminderTick({
    command: true,
    nowMs: now,
    dispatchOnly: true,
    runJob: jobs(never).runJob,
    log: quiet,
    memory: life(),
  });
  const past = now + 2 * MINUTE + 10_000;
  const restarted = jobs();
  await runReminderTick({
    command: true,
    nowMs: past,
    runJob: restarted.runJob,
    log: quiet,
  });
  assert.deepEqual(restarted.calls, [
    ["scripts/reminders/command.ts", "c-lost", String(now), "abandoned"],
  ]);
  const [row] = await list(file);
  assert.deepEqual([row?.delivered, row?.error], [null, REMINDER_ABANDONED]);

  const { texts } = chat();
  process.env.TELEGRAM_BOT_TOKEN = "bot-token";
  process.env.TELEGRAM_ALLOWED_USER_IDS = "555";
  try {
    assert.equal(
      await runCommandFire("c-lost", {
        firedAt: now,
        abandoned: true,
        wake: (input) => {
          texts.push(input.reason);
          return "wake-id";
        },
        log: quiet,
      }),
      0,
    );
  } finally {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_ALLOWED_USER_IDS;
  }
  assert.deepEqual(
    texts,
    [],
    "системный Alert «Задача … осталась без исхода» владельцу не уходит",
  );
  const [after] = await list(file);
  assert.deepEqual([after?.delivered, after?.error], [true, null]);
  // После успешного повтора следующий проход и перезапуск повтор не запускают.
  const next = jobs();
  await runReminderTick({
    command: true,
    nowMs: past + MINUTE,
    runJob: next.runJob,
    log: quiet,
    memory: life(),
  });
  assert.deepEqual(next.calls, []);
});

void test("ReminderLifecycle NoSystemAlert (D4491): брошенная команда-крон с близким запуском пропускается, а 3 падения повтора не шлют Alert", async () => {
  const start = Date.UTC(2026, 11, 8, 8, 20);
  const file = commandFile();
  // 1) Ежечасная команда, до следующего срока 20 мин < 30 мин -> пропускается молча.
  await add(
    {
      id: "c-hourly",
      text: "exit 9",
      schedule: { kind: "cron", expr: "20 * * * *", tz: "UTC" },
      nextRunAtMs: start,
    },
    { file },
  );
  await fireDue(start, 5, file);
  await closeAbandoned(start + 40 * MINUTE, file);
  const { texts } = chat();
  process.env.TELEGRAM_BOT_TOKEN = "bot-token";
  process.env.TELEGRAM_ALLOWED_USER_IDS = "555";
  try {
    assert.equal(
      await runCommandFire("c-hourly", {
        firedAt: start,
        abandoned: true,
        wake: (input) => {
          texts.push(input.reason);
          return "wake-id";
        },
        now: () => start + 40 * MINUTE,
        log: quiet,
      }),
      0,
    );
    const [hourly] = await list(file);
    assert.deepEqual([hourly?.delivered, hourly?.error], [false, null]);
    assert.ok(hourly?.quietNote);

    // 2) Разовая падающая команда: 3 попытки повтора логируются, в чат ничего, затем закрывается с error.
    await add(
      {
        id: "c-fail",
        text: "echo secret_cmd_text; exit 7",
        schedule: { kind: "at", atMs: start },
      },
      { file },
    );
    await fireDue(start, 5, file);
    await closeAbandoned(start + 5 * MINUTE, file);
    for (let attempt = 1; attempt <= 3; attempt++) {
      assert.equal(
        await runCommandFire("c-fail", {
          firedAt: start,
          abandoned: true,
          wake: (input) => {
            texts.push(input.reason);
            return "wake-id";
          },
          now: () => start + (5 + attempt) * MINUTE,
          log: quiet,
        }),
        1,
      );
    }
    assert.deepEqual(texts, [], "ни один провал повтора команды не шлёт Alert");
    const failed = (await list(file)).find((r) => r.id === "c-fail");
    assert.equal(failed?.delivered, false);
    assert.match(String(failed?.error), /failed after 3 retries/u);
  } finally {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_ALLOWED_USER_IDS;
  }
});

void test("reminderPhase: одна фаза последнего срабатывания для тика, доктора и инструментов", () => {
  const now = 10_000_000_000;
  const row = (over: Partial<Reminder>): Reminder => ({
    id: "r",
    text: TEXT,
    chat: null,
    schedule: { kind: "at", atMs: now },
    nextRunAtMs: now,
    createdAt: now,
    status: "fired",
    firedAt: now,
    delivered: null,
    error: null,
    sessionId: null,
    ...over,
  });
  const cases: [Partial<Reminder>, number, string][] = [
    [{ status: "pending", firedAt: null }, now, "waiting"],
    [{}, now + RUN_STALE_MS - 1, "running"],
    [{}, now + RUN_STALE_MS, "abandoned"],
    [{ error: REMINDER_ABANDONED }, now, "abandoned"],
    [{ error: "delivery fact not recorded" }, now, "abandoned"],
    [{ delivered: true }, now + RUN_STALE_MS, "delivered"],
    [{ delivered: true, error: "agent turn failed: x" }, now, "delivered"],
    [{ delivered: false, error: "sendMessage 400" }, now, "failed"],
  ];
  for (const [over, at, phase] of cases)
    assert.equal(reminderPhase(row(over), at), phase, JSON.stringify(over));
  // Команда живёт свой срок, а не срок хода.
  assert.equal(
    reminderPhase(row({}), now + 2 * MINUTE + 9_999, true),
    "running",
  );
  assert.equal(
    reminderPhase(row({}), now + 2 * MINUTE + 10_000, true),
    "abandoned",
  );
  // remind list показывает ту же фазу словом.
  assert.equal(
    describeReminder(row({ delivered: false, error: "x" }), "UTC").phase,
    "failed",
  );
});
