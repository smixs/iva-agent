/* eslint-disable @typescript-eslint/require-await -- Async client doubles preserve the external I/O boundary. */
// TLA+ conformance: specs/ReminderStream.tla (DoneHasOutcome, LiveWorkNotCut, TransportBreakKeepsLiveTurn, NoDuplicateTurn, OneNoticePerTick, DeadServerEndsTurn, TurnVisibleOrEnded), specs/BackgroundTurnResult.tla, specs/TurnLifecycle.tla
// Контракт хода напоминания: потолка длительности и сторожа тишины нет (D4849, W1078),
// ход кончается ответом, ошибкой, закрытием потока, сроком (signal) или стопом владельца,
// а пока ход идёт — чат видит его сессию, чтобы ⏹ и /stop гасили её тем же путём, что и
// ход канала. Самой записи в run-status ход не знает: её передаёт хозяин хода
// (scripts/reminders/fire.ts) зависимостью, иначе модуль не загрузился бы без agent/.
import assert from "node:assert/strict";
import test from "node:test";
import type {
  CreateClient,
  ReminderClient,
  ReminderClientOptions,
  TurnStreamEvent,
  TurnWatch,
} from "./reminder-turn.ts";

const {
  failedTurnOutcome,
  outcomeFromFinalText,
  runReminderTurn,
} = await import("./reminder-turn.ts");

const OPTIONS: ReminderClientOptions = {
  host: "http://127.0.0.1:8723",
  auth: { bearer: () => Promise.resolve("bearer") },
};

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

type TurnSpy = {
  readonly createClient: CreateClient;
  readonly prompts: string[];
  readonly sent: string[];
  readonly resets: string[];
  readonly cancelCount: () => number;
  /** Остановки через сессию (session.cancel), в порядке вызова вместе с reset. */
  readonly sessionCalls: string[];
};

type WatchCalls = {
  readonly claimed: string[];
  readonly pulsed: string[];
  readonly released: string[];
};

/** Присмотр чата, каким его видит ход: запись живёт в fire.ts, здесь важен только контракт. */
function watchSpy(claim = true): { watch: TurnWatch; calls: WatchCalls } {
  const calls: WatchCalls = { claimed: [], pulsed: [], released: [] };
  return {
    watch: {
      claim: (sessionId) => {
        calls.claimed.push(sessionId);
        return Promise.resolve(claim);
      },
      pulse: (sessionId) => {
        calls.pulsed.push(sessionId);
      },
      release: (sessionId) => {
        calls.released.push(sessionId);
      },
    },
    calls,
  };
}

// Доводит старые сценарные потоки до контракта нового ядра: перед границей сессии есть
// терминальное событие с тем же итогом, который ядро теперь пишет атомарно.
async function* withCoreOutcomes(
  stream: AsyncGenerator<TurnStreamEvent>,
): AsyncGenerator<TurnStreamEvent> {
  let finalText: string | undefined;
  let terminalSeen = false;
  for await (const event of stream) {
    if (event.type === "message.completed") {
      const text = (event.data as { readonly message?: unknown } | undefined)?.message;
      if (typeof text === "string") finalText = text;
    }
    if (
      event.type === "turn.completed" ||
      event.type === "turn.failed" ||
      event.type === "turn.cancelled"
    ) {
      terminalSeen = true;
      const data =
        typeof event.data === "object" && event.data !== null
          ? { ...(event.data as Record<string, unknown>) }
          : {};
      if (data.outcome === undefined) {
        if (event.type === "turn.completed" && finalText !== undefined)
          data.outcome = outcomeFromFinalText(finalText);
        if (event.type === "turn.failed" && typeof data.message === "string")
          data.outcome = failedTurnOutcome(data.message);
        if (event.type === "turn.cancelled")
          data.outcome = failedTurnOutcome("the owner stopped the turn", {
            cancelled: true,
          });
      }
      yield { ...event, data };
      continue;
    }
    if (
      !terminalSeen &&
      finalText !== undefined &&
      (event.type === "session.waiting" ||
        event.type === "session.completed" ||
        event.type === "session.failed")
    ) {
      terminalSeen = true;
      yield {
        type: "turn.completed",
        data: { outcome: outcomeFromFinalText(finalText) },
      };
    }
    yield event;
  }
}

// A turn reads its response as a stream and cancels it cooperatively, the way eve's
// MessageResponse does; the session records what the turn told it to do.
function spyTurn(
  events: (cancelled: Promise<void>) => AsyncGenerator<TurnStreamEvent>,
  sessionId = "sess-1",
  sessionCancel: () => Promise<unknown> = () =>
    Promise.resolve({ status: "accepted", sessionId }),
): TurnSpy {
  const prompts: string[] = [];
  const sent: string[] = [];
  const resets: string[] = [];
  const sessionCalls: string[] = [];
  let cancels = 0;
  let releaseCancel = (): void => {};
  const cancelled = new Promise<void>((resolve) => {
    releaseCancel = resolve;
  });
  const response = Object.assign(withCoreOutcomes(events(cancelled)), {
    cancel: () => {
      cancels += 1;
      releaseCancel();
      return Promise.resolve();
    },
    sessionId,
  });
  const client: ReminderClient = {
    sessions: {
      create: (input) => {
        prompts.push(input.message);
        return Promise.resolve({
          response,
          session: {
            send: (message) => {
              sent.push(message);
              return Promise.resolve();
            },
            cancel: (options) => {
              sessionCalls.push(`cancel tasks=${String(options.tasks)}`);
              return sessionCancel();
            },
            reset: ({ reason }) => {
              resets.push(reason);
              sessionCalls.push("reset");
              return Promise.resolve();
            },
          },
        });
      },
    },
  };
  return {
    createClient: () => Promise.resolve(client),
    prompts,
    sent,
    resets,
    cancelCount: () => cancels,
    sessionCalls,
  };
}

function failureOf(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => undefined,
    (error: unknown) => error,
  );
}

// Тесты с именем TurnLifecycle держат инварианты specs/TurnLifecycle.tla на настоящем ходе;
// OldTurnStopped — в agent/lib/telegram-stop.test.ts.
for (const data of [undefined, null, { message: 42 }] as const) {
  void test(`TurnLifecycle FailurePreserved: turn.failed without string text is failed with a cause: ${JSON.stringify(data)}`, async () => {
    const spy = spyTurn(async function* () {
      yield { type: "message.completed", data: { message: "intermediate" } };
      yield { type: "turn.failed", data };
      yield { type: "session.waiting" };
    });
    const turn = await runReminderTurn("fixture", OPTIONS, {
      createClient: spy.createClient,
    });
    assert.equal(turn.status, "failed");
    assert.equal(turn.failure, "the turn ended without its core outcome");
    assert.equal(turn.message, undefined);
    assert.equal(turn.cancelled, false);
    assert.deepEqual(spy.resets, ["Reminder finished"]);
  });
}

// D7 (T2387): восстановимый провал кончается session.waiting, а не session.failed; причина
// сбоя — из turn.failed, не промежуточный текст и не «ход не дал ответа».
void test("TurnLifecycle FailurePreserved: recoverable turn.failed then session.waiting is failed with its cause", async () => {
  const spy = spyTurn(async function* () {
    yield { type: "message.completed", data: { message: "intermediate" } };
    yield { type: "turn.failed", data: { message: "provider overloaded" } };
    yield { type: "session.waiting" };
  });
  const turn = await runReminderTurn("fixture", OPTIONS, {
    createClient: spy.createClient,
  });
  assert.equal(turn.status, "failed");
  assert.equal(turn.failure, "provider overloaded");
  assert.equal(turn.message, undefined);
  assert.equal(turn.cancelled, false);
});

for (const mode of [
  "accepted",
  "rejected",
  "hanging",
  "reset-hanging",
] as const) {
  void test(`TurnLifecycle CancelBeforeStart, ResetReached: deadline-before-turn-start cancels the known session: ${mode}`, async (t) => {
    const { MessageResponse } = await import("eve/client");
    let release = () => {};
    let releaseReset = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const resetGate = new Promise<void>((resolve) => {
      releaseReset = resolve;
    });
    const calls: string[] = [];
    const logs: unknown[][] = [];
    let finished = false;
    const controller = new AbortController();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const flush = async () => {
      for (let i = 0; i < 10; i++)
        await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const response = new MessageResponse({
      sessionId: "prestart",
      cancelTurn: async () => {
        calls.push("response.cancel");
        return { status: "accepted", sessionId: "prestart" };
      },
      createStream: async function* () {
        await gate;
        yield {
          type: "turn.started",
          data: { turnId: "late-turn", sequence: 1 },
          meta: { at: "2026-10-14T12:00:00Z", id: "fixture-start" },
        };
        yield {
          type: "session.waiting",
          data: { continuationToken: "prestart", wait: "next-user-message" },
          meta: { at: "2026-10-14T12:00:00Z", id: "fixture-waiting" },
        };
      },
    });
    const work = runReminderTurn("fixture", OPTIONS, {
      signal: controller.signal,
      log: (...parts) => {
        logs.push(parts);
      },
      watch: {
        claim: async () => true,
        pulse: () => {},
        release: () => {
          calls.push("release");
        },
      },
      createClient: async () => ({
        sessions: {
          create: async () => ({
            response,
            session: {
              send: async () => {},
              cancel: async ({ tasks }) => {
                calls.push(`session.cancel tasks=${String(tasks)}`);
                if (mode === "rejected")
                  throw new Error("cancel unavailable");
                if (mode === "hanging") await new Promise(() => {});
              },
              reset: async () => {
                calls.push("reset");
                if (mode === "reset-hanging") await resetGate;
              },
            },
          }),
        },
      }),
    }).then((turn) => {
      finished = true;
      return turn;
    });
    try {
      await flush();
      controller.abort();
      await flush();
      assert.deepEqual(
        calls,
        mode === "hanging"
          ? ["session.cancel tasks=true"]
          : ["session.cancel tasks=true", "reset"],
      );
      if (mode === "hanging" || mode === "reset-hanging") {
        t.mock.timers.tick(30_000);
        await flush();
      }
      assert.equal(
        finished,
        true,
        "the deadline returns before turn.started is released",
      );
      const turn = await work;
      assert.equal(turn.status, "failed");
      assert.equal(turn.failure, "the turn ran past its deadline");
      assert.deepEqual(calls, ["session.cancel tasks=true", "reset"]);
      assert.equal(
        logs.length,
        mode === "rejected" || mode === "hanging" ? 1 : 0,
      );
    } finally {
      release();
      releaseReset();
      await flush();
      t.mock.timers.tick(30_000);
      await work;
    }
  });
}

void test("BackgroundTurnResult OneOutcome: the first terminal outcome is the only one", async () => {
  const spy = spyTurn(async function* () {
    yield { type: "message.completed", data: { message: "intermediate" } };
    yield { type: "turn.failed", data: { message: "provider unavailable" } };
    // Повторное терминальное событие — уже не второй итог: контракт ядра ровно один.
    yield { type: "turn.cancelled" };
    yield { type: "session.waiting" };
  });
  const turn = await runReminderTurn("fixture", OPTIONS, {
    createClient: spy.createClient,
  });
  assert.equal(turn.cancelled, false);
  assert.equal(turn.status, "failed");
  assert.equal(turn.failure, "provider unavailable");
  assert.deepEqual(turn.outcome, {
    kind: "failed",
    reason: "provider unavailable",
  });
  assert.equal(turn.message, undefined, "промежуточный текст не ответ");
});

void test("a failed turn keeps the current step's streamed draft without making it the answer", async () => {
  const spy = spyTurn(async function* () {
    yield { type: "message.appended", data: { delta: "старый шаг" } };
    yield { type: "step.started" };
    yield { type: "message.appended", data: { delta: "черновик " } };
    yield { type: "message.appended", data: { messageDelta: "ответа" } };
    yield { type: "turn.failed", data: { message: "prompt timeout" } };
    yield { type: "session.waiting" };
  });

  const turn = await runReminderTurn("fixture", OPTIONS, {
    createClient: spy.createClient,
  });

  assert.equal(turn.status, "failed");
  assert.equal(turn.message, undefined);
  assert.equal(turn.draft, "черновик ответа");
});

for (const kind of [
  "reminder",
  "signal",
  "watch",
  "brief",
  "insight",
  "alert",
] as const) {
  void test(`${kind} delivers the final ceiling outcome as a successful turn`, async () => {
    const message = "Сработала страховка от зацикливания. Вот что успела: нашла документ.";
    const spy = spyTurn(async function* () {
      yield { type: "message.completed", data: { message } };
      yield { type: "turn.completed", data: { reason: "runaway-protection" } };
      yield { type: "session.waiting" };
    });
    const turn = await runReminderTurn(
      "fixture",
      { ...OPTIONS, headers: { "x-iva-turn": kind } },
      {
        createClient: spy.createClient,
      },
    );
    assert.equal(turn.message, message);
    assert.equal(turn.status, "waiting");
    assert.equal(turn.cancelled, false);
    assert.deepEqual(spy.resets, ["Reminder finished"]);
  });
}

void test("the last message.completed text is returned and the session is reset", async () => {
  const spy = spyTurn(async function* () {
    // Each gap stays under the idle window while the whole turn runs past it: a window that
    // is only armed once, instead of once per event, has to cut this stream off.
    for (const event of [
      { type: "step.started" },
      { type: "message.appended" },
      { type: "message.completed", data: { message: "draft" } },
      { type: "message.completed", data: { message: null } },
      { type: "message.completed", data: { message: "final" } },
      { type: "reasoning.appended" },
      { type: "action.result" },
      { type: "session.waiting" },
    ] as const) {
      await delay(40);
      yield event;
    }
  });

  const turn = await runReminderTurn("сформулируй напоминание", OPTIONS, {
    createClient: spy.createClient,
  });

  assert.deepEqual(spy.prompts, ["сформулируй напоминание"]);
  assert.equal(turn.status, "waiting");
  assert.equal(turn.message, "final");
  assert.equal(turn.cancelled, false);
  await turn.feedback("hint");
  assert.deepEqual(spy.sent, ["hint"]);
  assert.deepEqual(spy.resets, ["Reminder finished"]);
});

void test("a stream ending after turn.completed keeps the core outcome without a second reading", async () => {
  const spy = spyTurn(async function* () {
    yield { type: "message.completed", data: { message: "Договорённости: новых нет" } };
    yield { type: "turn.completed" };
    // session.waiting потеряна: готовый ответ всё равно не выбрасывается.
  });

  const turn = await runReminderTurn("проверь договорённости", OPTIONS, {
    createClient: spy.createClient,
  });

  assert.equal(turn.status, "waiting");
  assert.equal(turn.message, "Договорённости: новых нет");
  assert.equal(turn.failure, undefined);
  assert.deepEqual(turn.outcome, {
    kind: "text",
    text: "Договорённости: новых нет",
  });
});

void test("a stream error after turn.completed keeps the core outcome", async () => {
  const spy = spyTurn(async function* () {
    yield { type: "message.completed", data: { message: "готовый ответ" } };
    yield { type: "turn.completed" };
    throw new Error("stream reset by peer");
  });

  const turn = await runReminderTurn("проверь договорённости", OPTIONS, {
    createClient: spy.createClient,
  });

  assert.equal(turn.status, "waiting");
  assert.equal(turn.message, "готовый ответ");
  assert.equal(turn.failure, undefined);
});

void test("a stream that closes without a session boundary fails with a cause", async () => {
  const { watch, calls } = watchSpy();
  const closed = spyTurn(async function* () {
    yield { type: "step.started" };
  }, "sess-closed");

  const turn = await runReminderTurn("обрыв потока", OPTIONS, {
    createClient: closed.createClient,
    watch,
  });

  assert.equal(turn.status, "failed");
  assert.equal(turn.failure, "stream ended without a session boundary");
  assert.deepEqual(calls.released, ["sess-closed"]);
  assert.deepEqual(closed.sessionCalls, ["reset"]);
  assert.deepEqual(closed.resets, ["Reminder finished"]);
});

void test("a turn that keeps sending events ends on its own boundary without any watchdog cut", async () => {
  const talkative = spyTurn(async function* () {
    for (let count = 0; count < 40; count += 1) {
      await delay(5);
      yield { type: "step.started" };
    }
    yield { type: "message.completed", data: { message: "готово" } };
    yield { type: "session.completed" };
  });

  const long = await runReminderTurn("работай долго", OPTIONS, {
    createClient: talkative.createClient,
  });

  assert.equal(long.status, "completed");
  assert.equal(long.message, "готово");
  assert.equal(long.cancelled, false);
  assert.equal(talkative.cancelCount(), 0, "рабочий ход никто не гасил");
  assert.deepEqual(talkative.resets, ["Reminder finished"]);
});

void test("the turn claims the chat for the whole run and releases it when it ends", async () => {
  const { watch, calls } = watchSpy();
  const seen: string[][] = [];
  const spy = spyTurn(async function* () {
    // ⏹ и /stop ищут сессию хода именно здесь, поэтому запись обязана существовать уже
    // на первом событии, а не появиться к концу хода.
    seen.push([...calls.claimed]);
    await delay(0);
    yield { type: "message.completed", data: { message: "готово" } };
    yield { type: "session.completed" };
  }, "sess-run");

  const turn = await runReminderTurn("напиши статью", OPTIONS, {
    createClient: spy.createClient,
    watch,
  });

  assert.deepEqual(seen, [["sess-run"]], "чат занят на первом же событии хода");
  assert.equal(turn.status, "completed");
  assert.deepEqual(calls.claimed, ["sess-run"]);
  assert.deepEqual(calls.released, ["sess-run"]);
  // Пульс идёт по событиям хода: без него долгий ход выглядит протухшим и стоп слепнет.
  assert.ok(calls.pulsed.includes("sess-run"), calls.pulsed.join(","));
  assert.deepEqual(
    [...new Set(calls.pulsed)],
    ["sess-run"],
    "пульс — только своя сессия",
  );
});

void test("a stream error releases the chat and resets the session", async () => {
  const { watch, calls } = watchSpy();
  const spy = spyTurn(async function* () {
    yield { type: "step.started" };
    throw new Error("agy exited unexpectedly");
  }, "sess-err");

  const failed = await failureOf(
    runReminderTurn("упади", OPTIONS, {
      createClient: spy.createClient,
      watch,
    }),
  );

  assert.ok(failed instanceof Error);
  assert.equal(failed.message, "agy exited unexpectedly");
  assert.deepEqual(calls.released, ["sess-err"], "запись снята и на провале");
  assert.deepEqual(spy.resets, ["Reminder finished"]);
});

void test("a chat taken by another turn is left alone: no record, no release", async () => {
  const { watch, calls } = watchSpy(false);
  const spy = spyTurn(async function* () {
    await delay(0);
    yield { type: "message.completed", data: { message: "готово" } };
    yield { type: "session.completed" };
  }, "sess-busy");

  const turn = await runReminderTurn("напиши статью", OPTIONS, {
    createClient: spy.createClient,
    watch,
  });

  assert.equal(turn.status, "completed", "ход всё равно работает");
  assert.deepEqual(calls.claimed, ["sess-busy"]);
  assert.deepEqual(calls.pulsed, [], "чужую запись пульсом не трогаем");
  assert.deepEqual(calls.released, [], "и не снимаем чужое");
});

void test("a cancelled turn is a cancellation even when the stream has no boundary", async () => {
  const spy = spyTurn(async function* () {
    // Границы сессии нет вовсе: eve штатно шлёт её после отмены, но признак отмены
    // терять нельзя — иначе код отправит владельцу дословный текст напоминания.
    await delay(0);
    yield { type: "turn.cancelled" };
  }, "sess-cut");

  const turn = await runReminderTurn("долгая работа", OPTIONS, {
    createClient: spy.createClient,
  });

  assert.equal(turn.cancelled, true);
  assert.equal(turn.status, "waiting");
  assert.deepEqual(spy.resets, ["Reminder finished"]);
});

void test("a stream that breaks right after the cancellation still comes back cancelled", async () => {
  const spy = spyTurn(async function* () {
    // Боевой /stop: eve успел сказать turn.cancelled, session.* не прислал, и связь
    // оборвалась — обрыв не имеет права отменить отмену.
    await delay(0);
    yield { type: "turn.cancelled" };
    throw new Error("stream reset by peer");
  }, "sess-broken");

  const turn = await runReminderTurn("долгая работа", OPTIONS, {
    createClient: spy.createClient,
  });

  assert.equal(turn.cancelled, true, "отмену видно вызывающему и на обрыве");
  assert.equal(turn.status, "waiting");
  assert.deepEqual(spy.resets, ["Reminder finished"], "сессия погашена");
});

void test("the owner's stop ends the turn as cancelled, not as a failure", async () => {
  const { watch, calls } = watchSpy();
  const spy = spyTurn(async function* () {
    // Ровно это eve шлёт ходу, который погасили снаружи: turn.cancelled → session.waiting.
    await delay(0);
    yield { type: "turn.cancelled" };
    yield { type: "session.waiting" };
  }, "sess-cancel");

  const turn = await runReminderTurn("долгая работа", OPTIONS, {
    createClient: spy.createClient,
    watch,
  });

  assert.equal(turn.status, "waiting");
  assert.equal(turn.cancelled, true, "отмену видно вызывающему");
  assert.equal(spy.cancelCount(), 0, "гасил владелец");
  assert.deepEqual(
    calls.released,
    ["sess-cancel"],
    "запись снята и после отмены",
  );
});

void test("an input request does not end or fail the turn", async () => {
  const spy = spyTurn(async function* () {
    await delay(0);
    yield {
      type: "input.requested",
      data: { requests: [{ kind: "approval", requestId: "r-1" }] },
    };
    yield { type: "message.completed", data: { message: "готово" } };
    yield { type: "session.waiting" };
  }, "sess-ask");

  const turn = await runReminderTurn("долгая работа", OPTIONS, {
    createClient: spy.createClient,
  });

  assert.equal(turn.status, "waiting");
  assert.equal(turn.message, "готово");
  assert.deepEqual(spy.sessionCalls, ["reset"], "чужой вопрос ход не гасит");
});

// ── Вид хода (D1): заголовок x-iva-turn на проводе и одно место списка ─────────────────────

const { REMINDER_TURN_KINDS, reminderClientOptions } =
  await import("./reminder-turn.ts");
const { TURN_KINDS } = await import("#lib/eve-auth.ts");

void test("the turn kinds of the turn and of the bearer auth are one list", () => {
  assert.deepEqual(
    [...TURN_KINDS].sort(),
    [...REMINDER_TURN_KINDS].sort(),
    "agent/lib/eve-auth.ts keeps a copy: agent/ does not import scripts/",
  );
});

/** Заголовки запросов настоящего eve Client: ответ сервера — отказ, ход падает на create. */
async function wireHeaders(
  options: ReminderClientOptions,
  t: import("node:test").TestContext,
): Promise<Headers[]> {
  const seen: Headers[] = [];
  t.mock.method(globalThis, "fetch", (_url: unknown, init?: RequestInit) => {
    seen.push(new Headers(init?.headers));
    return Promise.resolve(new Response("nope", { status: 503 }));
  });
  await failureOf(runReminderTurn("инсайт", options, { log: () => {} }));
  return seen;
}

void test("on the wire: the session create carries x-iva-turn with the kind, and no header without one", async (t) => {
  const env = { ASSISTANT_BEARER: "secret", IVA_PORT: "8723" };
  const named = await wireHeaders(reminderClientOptions(env, "insight"), t);
  assert.ok(named.length > 0, "the client went to the wire");
  for (const headers of named) {
    assert.equal(headers.get("x-iva-turn"), "insight");
    assert.equal(headers.get("authorization"), "Bearer secret");
  }
  t.mock.restoreAll();
  const plain = await wireHeaders(reminderClientOptions(env), t);
  assert.ok(plain.length > 0);
  for (const headers of plain) assert.equal(headers.get("x-iva-turn"), null);
});

// ── Срок хода (D2): сигнал тика гасит ход на сервере с задачами и сбрасывает сессию ────────

const DEADLINE = "the turn ran past its deadline";

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

type DeadlineSpy = {
  readonly createClient: CreateClient;
  readonly calls: string[];
  /** Отпускает висящий create: сессия «возвращается позже». */
  readonly releaseCreate: () => void;
};

/**
 * Клиент с управляемыми частями: create может висеть, стрим молчит до отмены, cancel и reset
 * могут висеть или отказывать. `calls` — всё, что ход попросил у eve, по порядку.
 */
function deadlineClient(
  over: {
    readonly createHangs?: boolean;
    /** Ход кончается сам границей session.waiting, без отмены. */
    readonly ends?: boolean;
    readonly onCreate?: () => void;
    readonly cancel?: () => Promise<unknown>;
    readonly reset?: () => Promise<unknown>;
    readonly events?: readonly TurnStreamEvent[];
  } = {},
): DeadlineSpy {
  const calls: string[] = [];
  let releaseCreate = (): void => {};
  let stop = (): void => {};
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  async function* stream(): AsyncGenerator<TurnStreamEvent> {
    for (const event of over.events ?? []) {
      await flush();
      yield event;
    }
    if (over.ends) {
      yield { type: "session.waiting" };
      return;
    }
    await stopped;
    yield { type: "turn.cancelled" };
    yield { type: "session.waiting" };
  }
  const created = () => ({
    response: Object.assign(withCoreOutcomes(stream()), {
      cancel: () => {
        calls.push("response.cancel");
        return Promise.resolve();
      },
      sessionId: "sess-deadline",
    }),
    session: {
      send: () => Promise.resolve(),
      cancel: (options: { readonly tasks: boolean }) => {
        calls.push(`cancel tasks=${String(options.tasks)}`);
        stop();
        return over.cancel ? over.cancel() : Promise.resolve();
      },
      reset: () => {
        calls.push("reset");
        return over.reset ? over.reset() : Promise.resolve();
      },
    },
  });
  const client: ReminderClient = {
    sessions: {
      create: () => {
        calls.push("create");
        over.onCreate?.();
        if (!over.createHangs) return Promise.resolve(created());
        return new Promise((resolve) => {
          releaseCreate = () => resolve(created());
        });
      },
    },
  };
  return {
    createClient: () => {
      calls.push("client");
      return Promise.resolve(client);
    },
    calls,
    releaseCreate: () => releaseCreate(),
  };
}

void test("a deadline in the middle of a turn: cancel with tasks once, reset once, the turn fails with the reason", async () => {
  const spy = deadlineClient({
    events: [
      { type: "step.started" },
      { type: "message.completed", data: { message: "полдела" } },
    ],
  });
  const controller = new AbortController();
  const running = runReminderTurn("инсайт", OPTIONS, {
    createClient: spy.createClient,
    signal: controller.signal,
    log: () => {},
  });
  await delay(20);
  controller.abort();
  const turn = await running;
  assert.equal(turn.status, "failed");
  assert.equal(turn.cancelled, false);
  assert.equal(turn.failure, DEADLINE);
  assert.deepEqual(
    spy.calls.filter((call) => call !== "client" && call !== "create"),
    ["cancel tasks=true", "reset"],
  );
});

void test("a signal already aborted: no client and no session at all", async () => {
  const spy = deadlineClient();
  const controller = new AbortController();
  controller.abort();
  const turn = await runReminderTurn("инсайт", OPTIONS, {
    createClient: spy.createClient,
    signal: controller.signal,
  });
  assert.equal(turn.status, "failed");
  assert.equal(turn.failure, DEADLINE);
  assert.deepEqual(spy.calls, []);
});

void test(
  "a deadline while create hangs: the turn fails on time; the session that comes back later is cancelled and reset",
  { timeout: 10_000 },
  async () => {
    const spy = deadlineClient({ createHangs: true });
    const controller = new AbortController();
    const running = runReminderTurn("инсайт", OPTIONS, {
      createClient: spy.createClient,
      signal: controller.signal,
      log: () => {},
    });
    await flush();
    controller.abort();
    const turn = await running;
    assert.equal(turn.failure, DEADLINE);
    assert.deepEqual(spy.calls, ["client", "create"]);
    spy.releaseCreate();
    await delay(10);
    assert.deepEqual(spy.calls, [
      "client",
      "create",
      "cancel tasks=true",
      "reset",
    ]);
  },
);

void test("create comes back with the signal already aborted: cancel with tasks, reset, failed", async () => {
  const controller = new AbortController();
  const spy = deadlineClient({ onCreate: () => controller.abort() });
  const turn = await runReminderTurn("инсайт", OPTIONS, {
    createClient: spy.createClient,
    signal: controller.signal,
    log: () => {},
  });
  assert.equal(turn.failure, DEADLINE);
  assert.deepEqual(spy.calls, [
    "client",
    "create",
    "cancel tasks=true",
    "reset",
  ]);
});

void test("a failed stop on the deadline is logged as a deadline cancel, not as the session limit", async () => {
  const logged: string[] = [];
  const controller = new AbortController();
  const spy = deadlineClient({
    cancel: () => Promise.reject(new Error("eve is down")),
  });
  const running = runReminderTurn("инсайт", OPTIONS, {
    createClient: spy.createClient,
    signal: controller.signal,
    log: (...args) => logged.push(String(args[0])),
  });
  await delay(10);
  controller.abort();
  const turn = await running;
  assert.equal(turn.failure, DEADLINE);
  assert.ok(spy.calls.includes("reset"), "the session is reset anyway");
  assert.deepEqual(logged, ["remind: deadline turn cancel failed:"]);
});

void test("after the deadline a hanging cancel and a hanging reset each wait 30 s, no longer (clock pinned)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const logged: string[] = [];
  const hang = () => new Promise<never>(() => {});
  const controller = new AbortController();
  const spy = deadlineClient({ cancel: hang, reset: hang });
  let done = false;
  const running = runReminderTurn("инсайт", OPTIONS, {
    createClient: spy.createClient,
    signal: controller.signal,
    log: (...args) => logged.push(String(args[0])),
  }).finally(() => {
    done = true;
  });
  for (let i = 0; i < 5; i += 1) await flush();
  controller.abort();
  for (let i = 0; i < 5; i += 1) await flush();
  t.mock.timers.tick(29_999);
  await flush();
  assert.equal(done, false, "cancel still has its window");
  t.mock.timers.tick(1);
  for (let i = 0; i < 5; i += 1) await flush();
  assert.deepEqual(logged, ["remind: deadline turn cancel failed:"]);
  assert.equal(done, false, "reset has its own window");
  t.mock.timers.tick(30_000);
  for (let i = 0; i < 5; i += 1) await flush();
  assert.equal(done, true);
  const turn = await running;
  assert.equal(turn.failure, DEADLINE);
  assert.deepEqual(
    spy.calls.filter((call) => call !== "client" && call !== "create"),
    ["cancel tasks=true", "reset"],
  );
});

// Ход кончился до срока, а reset повис: срок, пришедший во время reset, ограничивает и его
// (таймлайн 3.2.2: finally тика снимает замок до SIGTERM).
void test("a reset begun before the deadline waits 30 s after the deadline, no longer (clock pinned)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const spy = deadlineClient({
    ends: true,
    events: [{ type: "message.completed", data: { message: "готово" } }],
    reset: () => new Promise<never>(() => {}),
  });
  let done = false;
  const running = runReminderTurn("инсайт", OPTIONS, {
    createClient: spy.createClient,
    signal: controller.signal,
    log: () => {},
  }).finally(() => {
    done = true;
  });
  for (let i = 0; i < 10; i += 1) await flush();
  assert.ok(spy.calls.includes("reset"), "the turn ended and reset began");
  assert.equal(done, false, "reset hangs");
  controller.abort();
  for (let i = 0; i < 5; i += 1) await flush();
  t.mock.timers.tick(29_999);
  await flush();
  assert.equal(done, false, "reset still has its window");
  t.mock.timers.tick(1);
  for (let i = 0; i < 5; i += 1) await flush();
  assert.equal(done, true);
  const turn = await running;
  assert.equal(turn.message, "готово", "the turn's own text stays");
});

const { settleLateTurns } = await import("./reminder-turn.ts");

void test(
  "before the run exits, a session that came back after the deadline is cancelled and reset",
  { timeout: 10_000 },
  async () => {
    const spy = deadlineClient({ createHangs: true });
    const controller = new AbortController();
    const running = runReminderTurn("инсайт", OPTIONS, {
      createClient: spy.createClient,
      signal: controller.signal,
      log: () => {},
    });
    await flush();
    controller.abort();
    assert.equal((await running).failure, DEADLINE);
    let settled = false;
    const settling = settleLateTurns(60_000).then(() => {
      settled = true;
    });
    await delay(10);
    assert.equal(settled, false, "create has not come back yet");
    spy.releaseCreate();
    await settling;
    assert.deepEqual(spy.calls.slice(2), ["cancel tasks=true", "reset"]);
    await settleLateTurns(60_000);
  },
);

void test("waiting for late sessions ends at its cap even when create never comes back (clock pinned)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const spy = deadlineClient({ createHangs: true });
  const controller = new AbortController();
  const running = runReminderTurn("инсайт", OPTIONS, {
    createClient: spy.createClient,
    signal: controller.signal,
    log: () => {},
  });
  await flush();
  controller.abort();
  await running;
  let settled = false;
  const settling = settleLateTurns(60_000).then(() => {
    settled = true;
  });
  for (let i = 0; i < 5; i += 1) await flush();
  t.mock.timers.tick(59_999);
  await flush();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await settling;
  assert.deepEqual(spy.calls, ["client", "create"]);
});

const requestedTool = (
  callId: string,
  timeoutMs = 240_000,
): TurnStreamEvent => ({
  type: "actions.requested",
  data: {
    actions: [
      { kind: "tool-call", callId, toolName: "bash", input: { timeoutMs } },
    ],
  },
});
const toolResult = (callId: string): TurnStreamEvent => ({
  type: "action.result",
  data: { result: { callId } },
});
const drainEvents = async () => {
  for (let i = 0; i < 12; i += 1) await flush();
};

void test("a long silent wait without events finishes with the reminder result (no silence watchdog)", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let finish = () => {};
  const command = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const spy = spyTurn(async function* () {
    yield requestedTool("long");
    await command;
    yield toolResult("long");
    yield {
      type: "message.completed",
      data: { message: "command result delivered" },
    };
    yield { type: "session.waiting" };
  });
  const running = runReminderTurn("four minutes", OPTIONS, {
    createClient: spy.createClient,
  });
  await drainEvents();
  t.mock.timers.tick(600_000);
  await drainEvents();
  assert.deepEqual(spy.sessionCalls, [], "no silence watchdog cuts the turn");
  finish();
  const turn = await running;
  assert.equal(turn.message, "command result delivered");
  assert.deepEqual(spy.sessionCalls, ["reset"]);
});

void test("the job deadline cancels a turn even while waiting silently", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const controller = new AbortController();
  const spy = spyTurn(async function* (cancelled) {
    yield requestedTool("long");
    await cancelled;
  });
  const running = runReminderTurn("deadline", OPTIONS, {
    createClient: spy.createClient,
    signal: controller.signal,
  });
  await drainEvents();
  controller.abort();
  assert.equal((await running).failure, DEADLINE);
  assert.deepEqual(spy.sessionCalls, ["cancel tasks=true", "reset"]);
});

// ADR-0039 / D5890: автодоставка итога (Outbox) отделена от подтверждённых внешних действий владельца.
// Промпт описывает доставку через Outbox, описывает внешние записи как исполняемые с предупреждением владельца и чтение Telegram.
void test("reminder prompt separates Outbox auto-delivery from Owner action authority and allows Telegram reads", async () => {
  const { reminderPrompt } = await import("./reminder-turn.ts");
  const prompt = reminderPrompt({ text: "начало дня" }, (en) => en);
  assert.match(prompt, /via Outbox/u);
  assert.match(
    prompt,
    /External Telegram write tools \(send, reply, forward, edit, delete, react, mark read, send_file\).*Owner action authority/u,
  );
  assert.match(
    prompt,
    /Reading Telegram with the read-only tools of telegram-userbot/u,
  );
});

// r-19bedf (19.12.2026): скрипт афиши шёл дольше 300 с, поток событий молчал, fetch в Node
// рвал его словом «terminated», и ход напоминания падал, хотя модель ещё работала. Обрыв
// потока при живом ходе — не конец хода: исход берётся у сервера опросом состояния.
type Snapshot = { status: string; events?: TurnStreamEvent[] } | null;
function brokenStreamTurn(
  statuses: Snapshot[],
  fail?: () => Promise<Snapshot>,
) {
  const asked: number[] = [];
  const resets: string[] = [];
  const response = Object.assign(
    (async function* (): AsyncGenerator<TurnStreamEvent> {
      yield { type: "turn.started", data: { turnId: "turn-afisha" } };
      await Promise.resolve();
      throw new TypeError("terminated");
    })(),
    { cancel: () => Promise.resolve(), sessionId: "sess-afisha" },
  );
  const client: ReminderClient = {
    sessions: {
      create: () =>
        Promise.resolve({
          response,
          session: {
            send: () => Promise.resolve(),
            cancel: () => Promise.resolve({ status: "no_active_turn" }),
            reset: ({ reason }) => {
              resets.push(reason);
              return Promise.resolve();
            },
            status: () => {
              asked.push(asked.length);
              if (fail) return fail();
              const next = statuses[Math.min(asked.length - 1, statuses.length - 1)];
              return Promise.resolve(next ?? null);
            },
          },
        }),
    },
  };
  return { createClient: () => Promise.resolve(client), asked, resets };
}

void test("r-19bedf: a broken event stream does not end a live turn; its outcome comes from the server", async () => {
  const answer = "Афиша Чайханы готова: 12 событий на выходные.";
  const spy = brokenStreamTurn([
    { status: "running" },
    { status: "running" },
    {
      status: "idle",
      events: [
        { type: "message.completed", data: { message: answer } },
        {
          type: "turn.completed",
          data: { outcome: outcomeFromFinalText(answer) },
        },
      ],
    },
  ]);
  const { watch, calls } = watchSpy();
  const turn = await runReminderTurn("afisha", OPTIONS, {
    createClient: spy.createClient,
    watch,
    log: () => {},
    lostPollMs: 5,
  });
  assert.notEqual(turn.status, "failed");
  assert.equal(turn.message, answer);
  assert.equal(spy.asked.length, 3, "the runner kept asking while the turn ran");
  assert.ok(calls.pulsed.length >= 2, "the chat kept seeing the live turn");
});

void test("r-19bedf: a broken stream whose server stops answering still ends the turn with the stream error", async () => {
  const spy = brokenStreamTurn([], () => Promise.reject(new Error("ECONNREFUSED")));
  const error = await failureOf(
    runReminderTurn("afisha", OPTIONS, {
      createClient: spy.createClient,
      log: () => {},
      lostPollMs: 1,
    }),
  );
  assert.match(String(error), /terminated/u);
  assert.equal(spy.asked.length, 4, "four failed status checks end the wait");
});
