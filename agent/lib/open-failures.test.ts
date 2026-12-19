/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// «Незакрытые провалы» (T20 п.3, ADR-0020): закрытие успехом и ack, окно суток у напоминаний,
// напоминания рядом с расписаниями, пустой блок.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import test from "node:test";

import {
  OPEN_FAILURES_WINDOW_MS,
  openFailures,
  openFailuresFrom,
  openFailuresMarkdown,
  openJobFailures,
  openReminderFailures,
} from "./open-failures.ts";
import {
  jobFactsFile,
  readFactsSync,
  recordFact,
  type JobFact,
} from "./job-facts.ts";
import {
  REMINDER_ABANDONED,
  add as addReminder,
  closeAbandoned,
  commandFile,
  fireDue,
  recordDelivery,
  type Reminder,
} from "./reminder-store.ts";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";
import { agentWakeUpdateId } from "./agent-wake-store.ts";

/** Ход-пробуждение: сообщение моста в чате владельца с номером из диапазона пробуждений. */
const turnAuth = (authenticator: string, attributes: Record<string, string>) => {
  const principal = { authenticator, principalId: "owner", attributes };
  return { session: { auth: { initiator: principal, current: principal } } };
};
const WAKE_CTX = turnAuth("telegram-webhook", {
  chat_id: "42",
  chat_type: "private",
  message_id: String(agentWakeUpdateId("00000000000001-abcdef12")),
});

const NOW = Date.UTC(2026, 8, 13, 12, 0, 0);
const HOUR = 60 * 60 * 1000;

function fact(overrides: Partial<JobFact> = {}): JobFact {
  return {
    name: "memory-night",
    startedAt: NOW - 1000,
    finishedAt: NOW,
    ok: true,
    error: null,
    exitCode: 0,
    tail: "",
    acked: false,
    wake: null,
    ...overrides,
  };
}

function reminder(overrides: Partial<Reminder> = {}): Reminder {
  return {
    id: "r1",
    text: "позвонить",
    chat: null,
    schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
    nextRunAtMs: NOW,
    createdAt: NOW - 2 * HOUR,
    status: "pending",
    firedAt: NOW - HOUR,
    delivered: false,
    error: "TELEGRAM_BOT_TOKEN is missing",
    ...overrides,
  };
}

test("провал расписания открыт, закрывается успехом и ack", () => {
  const failed = fact({ ok: false, error: "exited 1" });
  assert.deepEqual(
    openJobFailures([failed]).map((entry) => entry.name),
    ["memory-night"],
  );
  assert.equal(
    openJobFailures([failed, fact({ ok: true, finishedAt: NOW + 1 })]).length,
    0,
    "поздний успех закрывает",
  );
  assert.equal(
    openJobFailures([
      fact({
        ok: false,
        error: "exited 1",
        finishedAt: NOW - 2 * HOUR,
        acked: true,
      }),
    ]).length,
    0,
    "ack закрывает",
  );
});

// ADR-0020: непочиненный сбой называется в утреннем Brief каждый день до починки. Провал задания
// открыт, пока он последний факт своего имени, не закрыт ack и строка жива в jobs.json (ротация —
// 7 дней); суточного окна у задания нет. Прежний тест закреплял окно и с ADR расходился.
test("провал старше суток открыт, пока не починен (успех) и не закрыт ack; пустой список — пусто", () => {
  const old = fact({
    ok: false,
    error: "exited 1",
    finishedAt: NOW - 3 * OPEN_FAILURES_WINDOW_MS,
  });
  assert.deepEqual(
    openJobFailures([old]).map((entry) => entry.name),
    ["memory-night"],
  );
  assert.equal(
    openJobFailures([old, fact({ finishedAt: NOW - HOUR })]).length,
    0,
  );
  assert.equal(openJobFailures([{ ...old, acked: true }]).length, 0);
  assert.equal(openJobFailures([]).length, 0);
});

// Путь потребителя (Brief через openFailures, инструкция 40-open-failures): здесь `now` задан,
// и суточное окно, вернись оно в openFailuresFrom, спрятало бы провал. Прежний тест звал
// openJobFailures без `now` и окно не видел.
test("провал задания старше суток без успеха и ack виден потребителю (openFailuresFrom и openFailures)", async () => {
  const old = fact({
    ok: false,
    error: "exited 1",
    startedAt: NOW - 3 * OPEN_FAILURES_WINDOW_MS - 1000,
    finishedAt: NOW - 3 * OPEN_FAILURES_WINDOW_MS,
  });
  assert.deepEqual(
    openFailuresFrom([old], [], NOW).map((entry) => entry.name),
    ["memory-night"],
  );
  const dir = tempDir("iva-open-failures-old-");
  await recordFact(jobFactsFile(dir), old, NOW);
  const fromDisk = await openFailures({
    dir,
    now: NOW,
    readReminders: () => Promise.resolve([]),
  });
  assert.deepEqual(
    fromDisk.map((entry) => entry.name),
    ["memory-night"],
  );
});

test("причина без error не исчезает", () => {
  const [failure] = openJobFailures([fact({ ok: false, error: null })]);
  assert.equal(failure?.reason, "провал без причины");
});

test("провал напоминания виден по error и firedAt", () => {
  const open = openReminderFailures([reminder()], NOW);
  assert.equal(open.length, 1);
  assert.equal(open[0]?.name, "reminder-r1");
  assert.match(open[0]?.reason ?? "", /TELEGRAM_BOT_TOKEN/u);
  // Доехало без причины, ещё ни разу не срабатывала, сработала позавчера — не провал.
  assert.equal(
    openReminderFailures([reminder({ delivered: true, error: null })], NOW)
      .length,
    0,
  );
  assert.equal(
    openReminderFailures([reminder({ firedAt: null })], NOW).length,
    0,
  );
  assert.equal(
    openReminderFailures([reminder({ firedAt: NOW - 2 * day() })], NOW).length,
    0,
  );
});

function day(): number {
  return 24 * HOUR;
}

test("доставленный запасной текст не прячет провал хода от Ивы", () => {
  // Провал хода открыт и при delivered=true: Ива видит его в 40-open-failures следующим ходом.
  assert.equal(
    openReminderFailures(
      [reminder({ delivered: true, error: "agent turn failed: turn stuck" })],
      NOW,
    ).length,
    1,
  );
  // Ошибка без провала хода по-прежнему не открывает строку при доставленном тексте.
  assert.deepEqual(
    openReminderFailures(
      [reminder({ delivered: true, error: "delivery fact not recorded" })],
      NOW,
    ),
    [],
  );
  assert.equal(
    openReminderFailures(
      [reminder({ delivered: false, error: "TELEGRAM_BOT_TOKEN is missing" })],
      NOW,
    ).length,
    1,
  );
});

test("оба источника рядом, старые провалы первыми", () => {
  const failures = openFailuresFrom(
    [fact({ ok: false, error: "exited 3", finishedAt: NOW - 30 * 60 * 1000 })],
    [reminder({ firedAt: NOW - 2 * HOUR })],
    NOW,
  );
  assert.deepEqual(
    failures.map((entry) => entry.source),
    ["reminder", "job"],
  );
});

test("блок для промпта: пусто — пустая строка, иначе имя, время и причина", () => {
  assert.equal(openFailuresMarkdown([]), "");
  const text = openFailuresMarkdown(
    openFailuresFrom(
      [fact({ ok: false, error: "exited 1" })],
      [reminder()],
      NOW,
    ),
  );
  assert.match(text, /^## Незакрытые провалы\n/u);
  // ADR-0040, W1899: провалы — работа агента, владельцу о них не пишут.
  assert.match(text, /Владельцу о провалах не пиши/u);
  assert.match(text, /memory-night/u);
  assert.match(text, /iva jobs ack memory-night/u);
  assert.match(text, /reminder-r1/u);
});

test("openFailures читает факты с диска и напоминания из источника", async () => {
  const dir = tempDir("t20-open-");
  await recordFact(
    jobFactsFile(dir),
    fact({ ok: false, error: "exited 2" }),
    NOW,
  );
  const failures = await openFailures({
    dir,
    now: NOW,
    readReminders: () => Promise.resolve([reminder()]),
  });
  assert.deepEqual(failures.map((entry) => entry.name).sort(), [
    "memory-night",
    "reminder-r1",
  ]);
});

test("битая таблица фактов приходит в ход текстом, а не исключением", async () => {
  const dir = tempDir("t20-broken-");
  writeFileSync(jobFactsFile(dir), "{");
  const previous = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = dir;
  try {
    const instruction = await import("../instructions/40-open-failures.ts");
    const resolve = instruction.default.events["turn.started"];
    assert.ok(resolve, "инструкция слушает turn.started");
    const resolved = await resolve(null, WAKE_CTX as never);
    const markdown = (resolved as { markdown?: string } | null)?.markdown ?? "";
    assert.match(markdown, /Источник провалов не читается/u);
    assert.match(markdown, /jobs\.json/u);
  } finally {
    if (previous === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = previous;
  }
});

test("динамическая инструкция 40-open-failures несёт блок в ход", async () => {
  // Проводка до хода: инструкция читает таблицу из ASSISTANT_DATA_DIR и отдаёт блок
  // сама, без аргументов. Напоминаний в каталоге нет — провал расписания приходит один.
  const dir = tempDir("t20-instruction-");
  const now = Date.now();
  await recordFact(
    jobFactsFile(dir),
    fact({
      ok: false,
      error: "exited 2",
      startedAt: now - 2000,
      finishedAt: now - 1000,
    }),
    now,
  );
  const previous = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = dir;
  try {
    const instruction = await import("../instructions/40-open-failures.ts");
    const resolve = instruction.default.events["turn.started"];
    assert.ok(resolve, "инструкция слушает turn.started");
    const resolved = await resolve(null, WAKE_CTX as never);
    const markdown = (resolved as { markdown?: string } | null)?.markdown ?? "";
    assert.match(markdown, /^## Незакрытые провалы\n/u);
    assert.match(markdown, /memory-night.*exited 2/u);
  } finally {
    if (previous === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = previous;
  }
});

// T30 №7: блок инструкции не растёт без предела — число и длина причин ограничены.
test("T30 №7: блок инструкции ограничен по числу и длине", () => {
  const failures = Array.from({ length: 100 }, (_, index) => ({
    source: "job" as const,
    name: `job-${index}`,
    at: NOW,
    reason: "x".repeat(100_000),
  }));
  const block = openFailuresMarkdown(failures);
  assert.ok(block.length <= 6000, `блок распух: ${block.length} знаков`);
  assert.match(block, /job-0/);
});

// Хвост блока не зовёт `iva doctor`: в ходе его не запустить (сторож), а список провалов
// лежит в data/jobs.json.
test("21 провал: хвост блока называет data/jobs.json, а не iva doctor", () => {
  const failures = Array.from({ length: 21 }, (_, index) => ({
    source: "job" as const,
    name: `job-${index}`,
    at: NOW,
    reason: "exited 1",
  }));
  const tail = openFailuresMarkdown(failures).split("\n").at(-1) ?? "";
  assert.match(tail, /и ещё 1 провалов/u);
  assert.match(tail, /data\/jobs\.json/u);
  assert.doesNotMatch(tail, /iva doctor/u);
});

// Ремонт (Sol P2): снятые расписания (memory-daily, -weekly, -monthly, -yearly) остаются в
// jobs.json, но провалом не считаются нигде: ни в инструкции хода, ни у сторожа, ни в doctor.
test("снятое расписание не попадает в открытые провалы и в инструкцию хода", async () => {
  const dir = tempDir("t20-open-retired-");
  for (const name of [
    "memory-daily",
    "memory-weekly",
    "memory-monthly",
    "memory-yearly",
  ])
    await recordFact(
      jobFactsFile(dir),
      fact({
        name,
        ok: false,
        error: "exited 1",
        exitCode: 1,
        startedAt: NOW - HOUR,
        finishedAt: NOW - HOUR + 1,
      }),
      NOW,
    );
  assert.deepEqual(openJobFailures(readFactsSync(jobFactsFile(dir))), []);
  const failures = await openFailures({
    dir,
    now: NOW,
    readReminders: () => Promise.resolve([]),
  });
  assert.equal(openFailuresMarkdown(failures), "");
});

test("брошенное срабатывание не открывает 40-open-failures до 3 неудач повтора; после 3 неудач появляется 1 строка", () => {
  const abandoned = reminder({ delivered: null, error: REMINDER_ABANDONED });
  // До исчерпания 3 попыток тихого повтора строка в 40-open-failures не попадает.
  assert.deepEqual(openReminderFailures([abandoned], NOW), []);
  // После 3 неудач повтора (delivered=false, error) — одна строка в 40-open-failures.
  const exhausted = reminder({
    delivered: false,
    error: "abandoned: failed after 3 retries (HTTP 503)",
  });
  assert.deepEqual(
    openReminderFailures([exhausted], NOW).map((failure) => failure.reason),
    ["abandoned: failed after 3 retries (HTTP 503)"],
  );
  // Успешный повтор или опоздавший факт доставки снимают провал.
  assert.deepEqual(
    openReminderFailures([{ ...abandoned, delivered: true }], NOW),
    [],
  );
  // «Факт не записан» — текст мог уйти: провалом, как и прежде, не считается.
  assert.deepEqual(
    openReminderFailures(
      [reminder({ delivered: null, error: "delivery fact not recorded" })],
      NOW,
    ),
    [],
  );
});

test("T2307 P1: провал команды в commandFile виден в openFailures и 40-open-failures только после 3 неудач повтора", async () => {
  const dir = tempDir("t2307-command-open-failures-");
  const previous = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = dir;
  try {
    const file = commandFile();
    const start = Date.now() - 10 * 60_000;
    await addReminder(
      {
        id: "c-abandoned",
        text: "exit 7",
        schedule: { kind: "at", atMs: start },
      },
      { file },
    );
    await fireDue(start, 5, file);
    const abandonedAt = start + 5 * 60_000;
    await closeAbandoned(abandonedAt, file);

    // До 3 неудач повтора (delivered=null, error=REMINDER_ABANDONED) -> ноль строк.
    assert.deepEqual(await openFailures({ dir, now: abandonedAt }), []);

    // После 3 неудач повтора command.ts записывает delivered=false и error про 3 повтора.
    await recordDelivery(
      "c-abandoned",
      {
        firedAt: start,
        delivered: false,
        error: "abandoned: failed after 3 retries (exit 7)",
      },
      { file },
    );
    const failures = await openFailures({ dir, now: abandonedAt + 60_000 });
    assert.equal(failures.length, 1);
    assert.equal(failures[0]?.source, "reminder");
    assert.equal(failures[0]?.name, "reminder-c-abandoned");
    assert.equal(
      failures[0]?.reason,
      "abandoned: failed after 3 retries (exit 7)",
    );

    const instruction = await import("../instructions/40-open-failures.ts");
    const resolve = instruction.default.events["turn.started"];
    assert.ok(resolve, "инструкция слушает turn.started");
    const resolved = await resolve(null, WAKE_CTX as never);
    const markdown = (resolved as { markdown?: string } | null)?.markdown ?? "";
    const bullets = markdown
      .split("\n")
      .filter((entry) => entry.startsWith("- "));
    assert.equal(
      bullets.length,
      1,
      `ожидалась 1 строка, получили:\n${markdown}`,
    );
    assert.match(bullets[0] ?? "", /reminder-c-abandoned/u);
    assert.match(bullets[0] ?? "", /abandoned: failed after 3 retries/u);
  } finally {
    if (previous === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = previous;
  }
});

test("W1897: блок «Незакрытые провалы» есть только в ходе-пробуждении; чат, Brief, Watch, Insight, напоминание и помощник его не видят", async () => {
  const dir = tempDir("noerr3-turns-");
  const now = Date.now();
  await recordFact(
    jobFactsFile(dir),
    fact({
      ok: false,
      error: "exited 2",
      startedAt: now - 2000,
      finishedAt: now - 1000,
    }),
    now,
  );
  const previous = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = dir;
  try {
    const instruction = await import("../instructions/40-open-failures.ts");
    const resolve = instruction.default.events["turn.started"];
    assert.ok(resolve, "инструкция слушает turn.started");
    const markdownOf = async (ctx: unknown) =>
      ((await resolve(null, ctx as never)) as { markdown?: string } | null)
        ?.markdown ?? "";
    const wake = await markdownOf(WAKE_CTX);
    assert.match(wake, /^## Незакрытые провалы\n/u);
    assert.match(wake, /memory-night.*exited 2/u);
    const silent: Record<string, unknown> = {
      chat: turnAuth("telegram-webhook", {
        chat_id: "42",
        chat_type: "private",
        message_id: "1771",
      }),
      helper: turnAuth("iva-bearer", { iva_turn: "helper" }),
      empty: {},
    };
    for (const kind of ["brief", "watch", "insight", "reminder", "signal", "alert"])
      silent[kind] = turnAuth("iva-bearer", { iva_turn: kind });
    for (const [kind, ctx] of Object.entries(silent)) {
      const markdown = await markdownOf(ctx);
      assert.equal(markdown, "", `${kind}: блока сбоев нет`);
      assert.doesNotMatch(markdown, /memory-night|exited 2/u, kind);
    }
  } finally {
    if (previous === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = previous;
  }
});
