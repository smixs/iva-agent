// TLA+ conformance: specs/NightProgress.tla (AttemptsBounded, CoreConsumedAfterCommit, PortionsAppliedOnce, PublishedProgressConsumed, SameResult, SavedNeverAsked, TransientPreservesAttempts, EventuallySettled), specs/NightWriter.tla (FileNeverPartial, ReadyOnlyAfterCommit, HumanEditWins, NoSecondCall, QueueDrains)
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  cs,
  A,
  B,
  DATE,
  NOW,
  ROOT,
  TODAY,
  aurora,
  auroraDay,
  card,
  commit,
  day,
  fixture,
  git,
  logRows,
  ls,
  newAurora,
  night,
  periodReply,
  read,
  reportOf,
  reportsOn,
  spawnNight,
  summary,
} from "../fixtures/night-process-harness.ts";

void test("B повторяет ответ с H1/H2 или незакрытым fence и не ломает Card", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nАврора сменила курс\n");
  const file = card(fx, "cards/projects/аврора", aurora);
  fx.model.replies = [
    A({
      facts: [
        {
          card: "cards/projects/аврора",
          text: "Курс сменён",
          src: "e1",
          quote: "сменила курс",
        },
      ],
    }),
    B({ card: "cards/projects/аврора", truth: "# Подмена\n\n## Log\n\n```" }),
    B({ card: "cards/projects/аврора", truth: "Безопасная правда" }),
  ];
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fx.model.prompts.length, 3);
  const text = read(file);
  assert.match(text, /# Аврора\n\nБезопасная правда\n\n## Log/u);
  assert.equal((text.match(/^## Log$/gmu) ?? []).length, 1);
  assert.doesNotMatch(text, /Подмена/u);
});

void test("выключатель: ничего не читается и не зовётся", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nФакт\n");
  writeFileSync(
    join(fx.data, "settings.json"),
    JSON.stringify({ memory: { night: "off" } }),
  );
  chmodSync(fx.vault, 0o000);
  const result = await night(fx);
  chmodSync(fx.vault, 0o755);
  assert.equal(result.code, 0);
  assert.match(result.stderr, /выключено/u);
  assert.equal(fx.model.prompts.length, 0);
});

void test("сеть 429: повтор в ту же ночь, без попытки дня", async (t) => {
  const fx = await fixture(t);
  reportsOn(fx, "ru");
  day(fx, "## 10:00 [text]\nФакт\n");
  fx.model.replies = [{ status: 429 }, A()];
  const result = await night(fx, DATE, {
    IVA_TEST_PAUSES: join(fx.data, "pauses.log"),
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fx.model.prompts.length, 2);
  assert.equal(existsSync(join(fx.data, "rollup-attempts.json")), false);
  assert.ok(existsSync(summary(fx)));
  assert.ok(reportOf(result.stderr));
  assert.doesNotMatch(
    reportOf(result.stderr)!,
    /мелких правок|Не всё получилось/u,
  );
});

void test("kill -9 на B: повтор без второго A и без дубля Card, даже если отметка применения не успела", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nЗапустил Аврору\n");
  fx.model.replies = [
    A({
      new_cards: [newAurora],
      facts: [
        {
          card: "Аврора",
          text: "Проект запущен",
          src: "e1",
          quote: "Запустил",
        },
      ],
    }),
  ];
  const held = fx.model.hold(2);
  const run = spawnNight(fx);
  await held.reached;
  run.child.kill("SIGKILL");
  await run.result;
  held.release();
  await new Promise((accept) => setTimeout(accept, 100));
  const cache = join(fx.data, "memory/night", `${DATE}.json`);
  const state = JSON.parse(read(cache)) as { pass: Record<string, unknown> };
  delete state.pass.applied;
  delete state.pass.truth;
  delete state.pass.summaryHash; // Кэш старой ночи продолжает открытый проход.
  writeFileSync(cache, JSON.stringify(state));
  fx.model.replies = [B({ card: "cards/projects/аврора" })];
  const again = await night(fx);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(fx.model.prompts.length, 3);
  assert.equal(
    execFileSync("ls", [join(fx.vault, "cards/projects")], {
      encoding: "utf8",
    }).trim(),
    "аврора.md",
  );
  assert.equal(
    logRows(read(join(fx.vault, "cards/projects/аврора.md"))).length,
    1,
  );
});

void test("правка человека во время B побеждает, день закрыт, B по Card следующей ночью (ДЕФ-3)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nАврора сменила курс\n");
  const file = card(fx, "cards/projects/аврора", aurora);
  fx.model.replies = [
    A({
      facts: [
        {
          card: "cards/projects/аврора",
          text: "Курс сменён",
          src: "e1",
          quote: "Аврора сменила курс",
        },
      ],
    }),
    B({ card: "cards/projects/аврора", truth: "Ночная правда" }),
  ];
  const held = fx.model.hold(2);
  const run = spawnNight(fx);
  await held.reached;
  writeFileSync(
    file,
    read(file).replace("Первая строка правды", "Правда владельца"),
  );
  held.release();
  const first = await run.result;
  assert.equal(first.code, 0, first.stderr);
  assert.match(read(file), /Правда владельца/u);
  assert.doesNotMatch(read(file), /Ночная правда/u);
  assert.match(read(file), new RegExp(`truth_pending: "${DATE}"`, "u"));
  assert.match(first.stderr, /изменён человеком/u);
  assert.equal(existsSync(summary(fx)), true);
  day(fx, "## 09:00 [text]\nПросто день\n", "2026-09-27");
  fx.model.replies = [
    A({ facts: [] }),
    B({
      card: "cards/projects/аврора",
      truth: "Правда владельца\nКурс сменён",
    }),
  ];
  const second = await night(fx, "2026-09-27");
  assert.equal(second.code, 0, second.stderr);
  assert.match(fx.model.prompts[3], /Курс сменён/u);
  assert.doesNotMatch(read(file), /truth_pending/u);
});

void test("открытый фенс и чужой файл на месте новой Card: факты в pending, файлы целы; починка дописывает без модели (ДЕФ-4)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nАврора и Борис\n");
  const fenced = card(fx, "cards/projects/аврора", [
    "---",
    'type: "project"',
    "---",
    "# Аврора",
    "",
    "## Log",
    "",
    "```",
    "открыто",
    "",
  ]);
  const foreign = card(fx, "cards/contacts/борис", [
    "---",
    'description: "битая кавычка',
    "---",
    "# Борис",
    "",
    "Текст владельца",
    "",
  ]);
  const [fencedBefore, foreignBefore] = [read(fenced), read(foreign)];
  fx.model.replies = [
    A({
      new_cards: [{ name: "Борис", type: "contact", description: "Коллега" }],
      facts: [
        {
          card: "cards/projects/аврора",
          text: "Аврора идёт",
          src: "e1",
          quote: "Аврора",
        },
        { card: "Борис", text: "Борис в команде", src: "e1", quote: "Борис" },
      ],
    }),
  ];
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(read(fenced), fencedBefore);
  assert.equal(read(foreign), foreignBefore);
  assert.match(result.stderr, /Поправь Card cards\/projects\/аврора/u);
  assert.match(result.stderr, /Поправь Card cards\/contacts\/борис/u);
  writeFileSync(fenced, fencedBefore.replace("открыто\n", "открыто\n```\n"));
  writeFileSync(
    foreign,
    foreignBefore
      .replace('"битая кавычка', '"починено"')
      .replace("Текст владельца\n", "Текст владельца\n\n## Log\n"),
  );
  commit(fx.vault);
  const fixed = await night(fx, null);
  assert.equal(fixed.code, 0, fixed.stderr);
  assert.equal(fx.model.prompts.length, 1);
  assert.equal(logRows(read(fenced)).length, 1);
  assert.deepEqual(logRows(read(foreign)), [
    `- ${DATE}: Борис в команде · [[daily/${DATE}]] 10:00`,
  ]);
});

void test("отказ коммита: день не готов; следующая ночь коммитит без вызова модели", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nФакт\n");
  const hook = join(fx.vault, ".git/hooks/pre-commit");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
  fx.model.replies = [A(), B()];
  const failed = await night(fx);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /не закоммичен/u);
  rmSync(hook);
  const resumed = await night(fx, null);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(fx.model.prompts.length, 1);
  assert.equal(git(fx.vault, "status", "--porcelain"), "");
  assert.equal(existsSync(summary(fx)), true);
});

void test("summary conflict: iva jobs skip releases an open pass", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nПросто день\n");
  fx.model.replies = [A()];
  const held = fx.model.hold(1);
  const run = spawnNight(fx);
  await held.reached;
  mkdirSync(join(summary(fx), ".."), { recursive: true });
  const owner = "---\ntype: daily-summary\n---\n# Правка владельца\n";
  writeFileSync(summary(fx), owner);
  held.release();
  assert.match((await run.result).stderr, /день ждёт владельца/u);
  const { createJobsCommand } = await import("../cli/jobs.ts");
  const skip = createJobsCommand(
    {
      ROOT: ROOT,
      ENV_PATH: "unused",
      dataDirAbs: () => fx.data,
      ok: () => {},
      bad: (message: string) => assert.fail(message),
    } as never,
    {
      lock: () => null,
      readEnv: () =>
        Promise.resolve({
          ASSISTANT_VAULT_DIR: fx.vault,
          ASSISTANT_TIMEZONE: "UTC",
        }),
      now: () => new Date(NOW),
    },
  );
  await skip(["skip", "memory-night", DATE]);
  for (let next = 0; next < 2; next++) {
    const result = await night(fx, null);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /день ждёт владельца/u);
    assert.equal(read(summary(fx)), owner);
  }
  assert.equal(fx.model.prompts.length, 1);
});

void test("первая ночь без CORE: C зовётся, CORE создан, строка сразу под заголовком раздела (ДЕФ-6, ДЕФ-8)", async (t) => {
  const fx = await fixture(t, false);
  day(fx, "## 10:00 [text]\nКофе после четырёх не пью\n");
  fx.model.replies = [
    A({ core: [{ text: "Не пьёт кофе после 16:00", src: "e1" }] }),
    {
      sections: [
        { section: "Предпочтения", text: "- Не пьёт кофе после 16:00" },
      ],
    },
  ];
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    read(join(fx.vault, "CORE.md")),
    /## Предпочтения\n\n- Не пьёт кофе после 16:00\n\n## Активные цели/u,
  );
  assert.match(
    read(join(fx.vault, "CORE.md")),
    new RegExp(`Последний день: summaries/daily/${DATE}`, "u"),
  );
});

for (const accepted of [false, true])
  void test(`night clean: C consumes candidates, accepted=${accepted}`, async (t) => {
    const fx = await fixture(t);
    day(fx, "## 10:00 [text]\nЛюблю чай\n");
    fx.model.replies = [
      A({ core: [{ text: "Любит чай", src: "e1" }] }),
      {
        sections: accepted
          ? [{ section: "Предпочтения", text: "- Любит чай" }]
          : [],
      },
    ];
    const first = await night(fx);
    assert.equal(first.code, 0, first.stderr);
    const cache = JSON.parse(
      read(join(fx.data, "memory/night", `${DATE}.json`)),
    ) as { core: unknown[]; coreDone?: boolean };
    assert.deepEqual(
      cache.core,
      [],
      "C consumes accepted and declined candidates",
    );
    assert.equal(Object.hasOwn(cache, "coreDone"), false);
    const again = await night(fx, null);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(
      fx.model.prompts.length,
      2,
      "consumed C is never requested again",
    );
  });

void test("night clean: retention uses completedAt after mtime changes", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nПросто день\n");
  fx.model.replies = [A()];
  const first = await night(fx);
  assert.equal(first.code, 0, first.stderr);
  const file = join(fx.data, "memory/night", `${DATE}.json`);
  const cache = JSON.parse(read(file)) as Record<string, unknown>;
  assert.equal(
    new Date(String(cache.completedAt)).toISOString().slice(0, 10),
    TODAY,
  );
  const old = new Date(Date.parse(NOW) - 15 * 86_400_000);
  utimesSync(file, old, old);
  const again = await night(fx, null);
  assert.equal(again.code, 0, again.stderr);
  assert.ok(existsSync(file), "copied mtime cannot expire a fresh completion");
  cache.completedAt = old.toISOString();
  writeFileSync(file, JSON.stringify(cache));
  const expired = await night(fx, null);
  assert.equal(expired.code, 0, expired.stderr);
  assert.equal(existsSync(file), false);
  assert.equal(fx.model.prompts.length, 1);
  assert.ok(existsSync(summary(fx)), "expiry preserves the published result");
});

void test("граница перехода и ручная правка: старая выжимка без body_hash и правленая выжимка не трогаются (ДЕФ-5, ДЕФ-12)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nСтарый день\n", "2020-02-10");
  day(
    fx,
    "## 10:00 [text]\nЕщё день\n\n## 11:00 [text]\nХвост после правки\n",
    "2020-02-11",
  );
  mkdirSync(join(fx.vault, "summaries/daily"), { recursive: true });
  const legacy =
    '---\ntype: "daily-summary"\ndescription: "старая ночь"\n---\n# 2020-02-10\n';
  writeFileSync(summary(fx, "2020-02-10"), legacy);
  writeFileSync(
    summary(fx, "2020-02-11"),
    `---\nbody_hash: "${"0".repeat(64)}"\n---\n# Правка владельца\n`,
  );
  commit(fx.vault);
  const result = await night(fx, null);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fx.model.prompts.length, 0);
  assert.equal(read(summary(fx, "2020-02-10")), legacy);
  assert.match(read(summary(fx, "2020-02-11")), /Правка владельца/u);
  assert.match(result.stderr, /выжимка 2020-02-11 изменена вручную/u);
});

void test("реплика, пришедшая во время ручной ночи, разбирается следующей ночью (ДЕФ-13)", async (t) => {
  const fx = await fixture(t);
  const file = day(fx, "## 10:00 [text]\nПервая\n");
  fx.model.replies = [A()];
  const held = fx.model.hold(1);
  const run = spawnNight(fx);
  await held.reached;
  appendFileSync(file, "\n## 10:30 [text]\nПришла во время ночи\n");
  held.release();
  assert.equal((await run.result).code, 0);
  fx.model.replies = [A({ points: [{ text: "поздняя", src: "e2" }] })];
  const next = await night(fx, null);
  assert.equal(next.code, 0, next.stderr);
  assert.match(fx.model.prompts[1], /Пришла во время ночи/u);
});

void test("CLI отвергает несуществующую дату (ДЕФ-19)", async (t) => {
  const fx = await fixture(t);
  const result = await night(fx, "2026-02-30");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Usage/u);
});

void test("нет сырого дня за вчера при ходах в usage.jsonl — Alert о сбое транскрипта (ДЕФ-17)", async (t) => {
  const fx = await fixture(t);
  const yesterday = new Date(Date.parse(`${TODAY}T00:00:00Z`) - 86_400_000)
    .toISOString()
    .slice(0, 10);
  writeFileSync(
    join(fx.data, "usage.jsonl"),
    `${JSON.stringify({ ts: `${yesterday}T10:00:00.000Z`, source: "chat" })}\n`,
  );
  const result = await night(fx, null);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /memory-night alert night-transcript/u);
});

// День, закрытый iva jobs skip или вставший на паузу после трёх попыток, выжимки не
// получит никогда: неделя собирается без него («нет данных»), а не ждёт вечно.
for (const closed of ["skip", "pause"] as const)
  void test(`неделя с днём без выжимки (${closed}) собирается, день — «нет данных»`, async (t) => {
    const fx = await fixture(t);
    const monday = new Date(Date.parse(`${TODAY}T00:00:00Z`));
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7) - 7);
    const days = Array.from({ length: 7 }, (_, index) =>
      new Date(monday.getTime() + index * 86_400_000)
        .toISOString()
        .slice(0, 10),
    );
    mkdirSync(join(fx.vault, "summaries/daily"), { recursive: true });
    for (const date of days.slice(0, 6))
      writeFileSync(
        summary(fx, date),
        `---\ndescription: "день ${date}"\n---\n# ${date}\n`,
      );
    const marker =
      "\n<!-- processed: skipped by owner 2026-09-20T00:00:00.000Z -->\n";
    day(
      fx,
      `## 10:00 [text]\nтяжёлый день\n${closed === "skip" ? marker : ""}`,
      days[6],
    );
    if (closed === "pause") {
      const at = "2026-09-20T00:00:00.000Z";
      const tries = Array.from({ length: 3 }, () => ({
        at,
        reason: "no-report",
      }));
      writeFileSync(
        join(fx.data, "rollup-attempts.json"),
        JSON.stringify({ [days[6]]: tries }),
      );
    }
    fx.model.replies = [{ text: JSON.stringify({ gist: "неделя" }) }];
    const result = await night(fx, null);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(fx.model.prompts.length, 1, result.stderr);
    assert.doesNotMatch(fx.model.prompts[0], /тяжёлый день/u);
    const weekly = execFileSync("ls", [join(fx.vault, "weekly")], {
      encoding: "utf8",
    }).trim();
    assert.match(weekly, /^\d{4}-W\d{2}\.md$/u);
    const alerts = result.stderr.match(
      /memory-night alert rollup-day-paused/gu,
    );
    assert.equal(
      alerts?.length ?? 0,
      closed === "pause" ? 1 : 0,
      result.stderr,
    );
  });

void test("Card с truth_date позже разбираемого дня: факт только в Log, B не зовётся, truth_pending нет (#2)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nАврора сменила курс\n");
  const file = card(fx, "cards/projects/аврора", [
    ...aurora.slice(0, 4),
    'truth_date: "2026-09-27"',
    ...aurora.slice(4),
  ]);
  fx.model.replies = [
    A({
      facts: [
        {
          card: "cards/projects/аврора",
          text: "Курс сменён",
          src: "e1",
          quote: "Аврора сменила курс",
        },
      ],
    }),
  ];
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fx.model.prompts.length, 1);
  assert.equal(logRows(read(file)).length, 1);
  assert.match(read(file), /truth_date: "2026-09-27"/u);
  assert.doesNotMatch(read(file), /truth_pending/u);
});

void test("одна нечитаемая Card не останавливает скан: строка Job, остальные идут (#5)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nАврора сменила курс\n");
  const file = card(fx, "cards/projects/аврора", aurora);
  // Файл вне git (ignored): sweep его не читает, читает только скан Card.
  writeFileSync(join(fx.vault, ".gitignore"), "cards/notes/закрытая.md\n");
  commit(fx.vault);
  const locked = card(fx, "cards/notes/закрытая", ["# Закрытая", ""]);
  chmodSync(locked, 0o000);
  fx.model.replies = [
    A({
      facts: [
        {
          card: "cards/projects/аврора",
          text: "Курс сменён",
          src: "e1",
          quote: "Аврора сменила курс",
        },
      ],
    }),
    B({ card: "cards/projects/аврора" }),
  ];
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(logRows(read(file)).length, 1);
  assert.match(result.stderr, /cards\/notes\/закрытая.*не читается/u);
});

void test("Report ночи: дни с выжимкой уходят швом Notice; без чата текст отчёта — в журнал", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nЗапустил проект Аврора\n");
  writeFileSync(
    join(fx.data, "settings.json"),
    JSON.stringify({ memoryReports: { enabled: true } }),
  );
  fx.model.replies = [A()];
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.match(
    result.stderr,
    /Report: no chat configured\n[\s\S]*Запущен проект Аврора/u,
  );
});

void test("Report ночи по-русски: 3 строки человеческими словами, без служебных строк и дат ISO", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nЗапустил проект Аврора\n");
  reportsOn(fx, "ru");
  fx.model.replies = auroraDay();
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    reportOf(result.stderr),
    [
      "Ночью я разобрала 1 день памяти.",
      "Новых карточек: 1, дополнено: 0.",
      "26 сентября: Запущен проект Аврора",
    ].join("\n"),
    result.stderr,
  );
});

void test("пустая ночь Report не шлёт", async (t) => {
  const fx = await fixture(t);
  reportsOn(fx, "ru");
  const result = await night(fx, null);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(reportOf(result.stderr), null, result.stderr);
  assert.equal(fx.model.prompts.length, 0);
});

void test("занятый дневной замок Card: ночь не пишет Card и ждёт; после освобождения доделывает без второго A (#1)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nАврора сменила курс\n");
  const file = card(fx, "cards/projects/аврора", aurora);
  const before = read(file);
  fx.model.replies = [
    A({
      facts: [
        {
          card: "cards/projects/аврора",
          text: "Курс сменён",
          src: "e1",
          quote: "Аврора сменила курс",
        },
      ],
    }),
  ];
  // Замок берёт дневной write_card, пока ночь ждёт ответ A.
  const held = fx.model.hold(1);
  const run = spawnNight(fx);
  await held.reached;
  const release = await cs.acquireLock(join(fx.vault, "cards", ".write_card"));
  held.release();
  const busy = await run.result;
  release();
  assert.equal(busy.code, 1);
  assert.match(busy.stderr, /занята/u);
  assert.equal(read(file), before);
  fx.model.replies = [B({ card: "cards/projects/аврора" })];
  const resumed = await night(fx, null);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(fx.model.prompts.length, 2);
  assert.equal(logRows(read(file)).length, 1);
});

void test("коллизия слага с исправной чужой Card: занятое имя — `Имя (D)` и Alert, чужая Card байт в байт", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nВстреча с !!!\n");
  const foreign = card(fx, "cards/contacts/card", [
    "---",
    'type: "contact"',
    "---",
    "# Служебная",
    "",
    "## Log",
    "",
    "## Related",
    "",
  ]);
  const before = read(foreign);
  fx.model.replies = [
    A({
      new_cards: [{ name: "!!!", type: "contact" }],
      facts: [{ card: "!!!", text: "Встреча", src: "e1", quote: "Встреча" }],
    }),
    B(),
  ];
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(read(foreign), before);
  assert.match(result.stderr, /Похоже на дубль: !!!/u);
  const made = ls(join(fx.vault, "cards/contacts")).split("\n");
  assert.equal(made.length, 2, made.join(", "));
  const fresh = made.find((name) => name !== "card.md")!;
  assert.match(read(join(fx.vault, "cards/contacts", fresh)), /Встреча/u);
});

void test("truth_pending: B этой ночью и при остатке дневной очереди (#r3-4)", async (t) => {
  const fx = await fixture(t);
  const dates = ["2020-01-01", "2020-01-02", "2020-01-03", "2020-01-04"];
  for (const date of dates) day(fx, `## 10:00 [text]\nДень ${date}\n`, date);
  const file = card(fx, "cards/projects/аврора", [
    ...aurora.slice(0, 4),
    'truth_pending: "2020-01-10"',
    ...aurora.slice(4, 12),
    "- 2020-01-10: Курс сменён · [[daily/2020-01-10]] 10:00",
    ...aurora.slice(12),
  ]);
  fx.model.replies = [
    ...dates.slice(0, 3).map((date) => A({ gist: date })),
    B({ card: "cards/projects/аврора", truth: "Курс сменён" }),
  ];
  const result = await night(fx, null);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fx.model.prompts.length, 4);
  assert.match(fx.model.prompts[3], /Курс сменён/u);
  assert.match(read(file), /# Аврора\n\nКурс сменён\n\n## Log/u);
  assert.doesNotMatch(read(file), /truth_pending/u);
  assert.equal(existsSync(summary(fx, dates[3])), false);
});

// Статус, который днём поставил владелец (status_date), ночь этого дня не меняет; статус
// более раннего дня B менять вправе.
void test("B не затирает status, поставленный днём владельцем; ранний статус меняет", async (t) => {
  for (const [statusDate, expected] of [
    [DATE, "done"],
    ["2026-09-20", "active"],
  ] as const) {
    const fx = await fixture(t);
    day(fx, "## 10:00 [text]\nАврора снова в работе?\n");
    const file = card(fx, "cards/projects/аврора", [
      ...aurora.slice(0, 3),
      'status: "done"',
      `status_date: "${statusDate}"`,
      ...aurora.slice(4),
    ]);
    fx.model.replies = [
      A({
        facts: [
          {
            card: "cards/projects/аврора",
            text: "Вопрос о работе",
            src: "e1",
            quote: "Аврора снова в работе",
          },
        ],
      }),
      B({ card: "cards/projects/аврора", status: "active" }),
    ];
    const result = await night(fx);
    assert.equal(result.code, 0, result.stderr);
    assert.match(read(file), new RegExp(`status: "${expected}"`, "u"));
    assert.match(read(file), new RegExp(`status_date: "${statusDate}"`, "u"));
  }
});

void test("owner edit window: giveUp keeps a save made during its cache publication", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nАврора сменила курс\n");
  const file = card(fx, "cards/projects/аврора", aurora);
  fx.model.replies = [
    A({
      facts: [
        {
          card: "cards/projects/аврора",
          text: "Курс сменён",
          src: "e1",
          quote: "Аврора сменила курс",
        },
      ],
    }),
    B(),
  ];
  const result = await night(fx, DATE, {
    IVA_TEST_OWNER_FILE: file,
    IVA_TEST_OWNER_TRIGGER: "giveUp",
    IVA_TEST_OWNER_STEP: "cache",
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /OWNER_EDIT_WINDOW giveUp/u);
  assert.match(read(file), /Правда владельца/u);
  assert.match(read(file), /OWNER_EDIT/u);
  assert.match(read(file), /truth_pending/u);
});

void test("owner edit window: daily summary saved while A runs stays on disk", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nПросто день\n");
  fx.model.replies = [A()];
  const held = fx.model.hold(1);
  const run = spawnNight(fx);
  await held.reached;
  const { summaryText } = await import("./night-input.ts");
  mkdirSync(join(summary(fx), ".."), { recursive: true });
  writeFileSync(
    summary(fx),
    summaryText({ type: "daily-summary" }, "# Owner\n") + "\nOWNER_EDIT\n",
  );
  held.release();
  const result = await run.result;
  assert.equal(result.code, 0, result.stderr);
  assert.match(read(summary(fx)), /OWNER_EDIT/u);
});

for (const hash of ["absent", "valid"] as const)
  void test(`owner edit window: a summary with ${hash} body_hash survives three nights`, async (t) => {
    const fx = await fixture(t);
    day(fx, "## 10:00 [text]\nПросто день\n");
    fx.model.replies = [A()];
    const held = fx.model.hold(1);
    const run = spawnNight(fx);
    await held.reached;
    const { summaryText } = await import("./night-input.ts");
    const owner =
      hash === "valid"
        ? summaryText({ type: "daily-summary" }, "# Owner\n")
        : "---\ntype: daily-summary\n---\n# Owner\n";
    mkdirSync(join(summary(fx), ".."), { recursive: true });
    writeFileSync(summary(fx), owner);
    held.release();
    const result = await run.result;
    assert.equal(result.code, 0, result.stderr);
    assert.equal(read(summary(fx)), owner);
    assert.match(result.stderr, /день ждёт владельца/u);
    for (let next = 0; next < 2; next++) {
      const repeated = await night(fx, null);
      assert.equal(repeated.code, 0, repeated.stderr);
      assert.equal(read(summary(fx)), owner);
      assert.match(repeated.stderr, /день ждёт владельца/u);
    }
    assert.equal(fx.model.prompts.length, 1);
    assert.equal(existsSync(join(fx.data, "rollup-attempts.json")), false);
  });

void test("owner edit window: mismatch summary survives three nights while other days, CORE, periods and Report finish", async (t) => {
  const fx = await fixture(t);
  const older = "2026-09-23";
  day(fx, "## 10:00 [text]\nПросто день\n", older);
  reportsOn(fx, "ru");
  const { summaryText } = await import("./night-input.ts");
  const owner =
    summaryText({ type: "daily-summary" }, "# Owner\n") + "\nOWNER_EDIT\n";
  const periodInput = summary(fx, "2026-08-17");
  mkdirSync(join(periodInput, ".."), { recursive: true });
  writeFileSync(
    periodInput,
    summaryText({ description: "День", input_hash: "old" }, "# Day\n"),
  );
  commit(fx.vault);
  const outcomes: Array<{ code: number | null; kept: boolean }> = [];
  for (const [index, date] of [
    "2026-09-24",
    "2026-09-25",
    "2026-09-26",
  ].entries()) {
    day(fx, "## 10:00 [text]\nКофе после четырёх не пью\n", date);
    fx.model.replies = [
      ...(index === 0
        ? [periodReply("Готовая неделя"), periodReply("Готовый месяц"), A()]
        : []),
      A({ core: [{ text: "Не пьёт кофе после 16:00", src: "e1" }] }),
      {
        sections: [
          { section: "Предпочтения", text: "- Не пьёт кофе после 16:00" },
        ],
      },
    ];
    const held = index === 0 ? fx.model.hold(3) : null;
    const run = spawnNight(fx, null);
    if (held) {
      await held.reached;
      writeFileSync(summary(fx, older), owner);
      held.release();
    }
    const result = await run.result;
    outcomes.push({
      code: result.code,
      kept: read(summary(fx, older)) === owner,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /день ждёт владельца/u);
    assert.equal(existsSync(summary(fx, date)), true, result.stderr);
    assert.match(read(join(fx.vault, "CORE.md")), /Не пьёт кофе после 16:00/u);
    assert.match(
      reportOf(result.stderr) ?? "",
      new RegExp(`${24 + index} сентября:`, "u"),
    );
    assert.equal(existsSync(join(fx.data, "rollup-attempts.json")), false);
  }
  assert.match(read(join(fx.vault, "weekly/2026-W34.md")), /Готовая неделя/u);
  assert.match(read(join(fx.vault, "monthly/2026-08.md")), /Готовый месяц/u);
  assert.deepEqual(
    outcomes,
    Array.from({ length: 3 }, () => ({ code: 0, kept: true })),
  );
  fx.model.replies = [];
  const calls = fx.model.prompts.length;
  const manual = await night(fx, older);
  assert.equal(manual.code, 0, manual.stderr);
  assert.equal(read(summary(fx, older)), owner);
  assert.equal(fx.model.prompts.length, calls);
  assert.equal(existsSync(join(fx.data, "rollup-attempts.json")), false);
});

void test("owner edit window: period summary saved while the model runs wins", async (t) => {
  const fx = await fixture(t);
  const { summaryText } = await import("./night-input.ts");
  const daily = join(fx.vault, "summaries/daily/2026-08-17.md");
  mkdirSync(join(daily, ".."), { recursive: true });
  writeFileSync(
    daily,
    summaryText({ description: "День", input_hash: "old" }, "# Day\n"),
  );
  commit(fx.vault);
  fx.model.replies = [
    periodReply("Ночная неделя"),
    periodReply("Готовый месяц"),
  ];
  const held = fx.model.hold(1);
  const run = spawnNight(fx, null);
  await held.reached;
  const weekly = join(fx.vault, "weekly/2026-W34.md");
  mkdirSync(join(weekly, ".."), { recursive: true });
  writeFileSync(
    weekly,
    summaryText({ description: "Владелец" }, "# Owner\n") + "\nOWNER_EDIT\n",
  );
  held.release();
  const result = await run.result;
  assert.equal(result.code, 0, result.stderr);
  assert.match(read(weekly), /OWNER_EDIT/u);
  assert.doesNotMatch(read(weekly), /Ночная неделя/u);
  assert.match(read(join(fx.vault, "monthly/2026-08.md")), /Готовый месяц/u);
});

void test(
  "night clean: SIGKILL matrix at every durable day and CORE boundary",
  { timeout: 20 * 60_000 },
  async (t) => {
    const answerA = A({
      new_cards: [newAurora],
      facts: [
        {
          card: "Аврора",
          text: "Проект запущен",
          src: "e1",
          quote: "Запустил проект Аврора",
        },
        {
          card: "cards/projects/вега",
          text: "Вега запущена",
          src: "e1",
          quote: "Вега",
        },
      ],
      aliases: [{ card: "Аврора", alias: "Аврора", src: "e1" }],
      links: [{ a: "Аврора", b: "cards/projects/вега", src: "e1" }],
      core: [{ text: "Любит чай", src: "e1" }],
    });
    const answerB = B(
      { card: "cards/projects/аврора", truth: "Проект запущен" },
      { card: "cards/projects/вега", truth: "Вега связана с Авророй" },
    );
    const answerC = {
      sections: [{ section: "Предпочтения", text: "- Любит чай" }],
    };
    const setup = async (context: TestContext) => {
      const fx = await fixture(context);
      day(fx, "## 10:00 [text]\nЗапустил проект Аврора и Вега. Люблю чай\n");
      card(
        fx,
        "cards/projects/вега",
        aurora.map((line) => line.replace("Аврора", "Вега")),
      );
      fx.model.replies = [answerA, answerB, answerC];
      return fx;
    };
    const reference = await setup(t);
    const trace = join(reference.data, "boundaries.txt");
    const complete = await night(reference, DATE, {
      IVA_TEST_NIGHT_TRACE: trace,
    });
    assert.equal(complete.code, 0, complete.stderr);
    const points = read(trace).trim().split("\n");
    assert.equal(new Set(points).size, points.length);
    for (const family of [
      "rename:cache:",
      "rename:vault:cards/",
      "rename:vault:summaries/",
      "append:vault:daily/",
      "rename:vault:CORE.md",
      "commit:",
    ])
      assert.ok(
        points.some((point) => point.startsWith(family)),
        family,
      );
    const files = [
      `daily/${DATE}.md`,
      `summaries/daily/${DATE}.md`,
      "cards/projects/аврора.md",
      "cards/projects/вега.md",
      "CORE.md",
    ];
    const expected = files.map((file) => read(join(reference.vault, file)));
    const outcomes: Array<{ point: string; calls: number }> = [];
    for (const point of points)
      await t.test(point, { timeout: 15_000 }, async (part) => {
        const fx = await setup(part);
        const run = spawnNight(fx, DATE, { IVA_TEST_NIGHT_CRASH: point });
        part.after(() => run.child.kill("SIGKILL"));
        const stopped = await run.result;
        assert.equal(stopped.signal, "SIGKILL", stopped.stderr);
        assert.ok(
          stopped.stderr.includes(`NIGHT_CRASH ${point}`),
          stopped.stderr,
        );
        const file = join(fx.data, "memory/night", `${DATE}.json`);
        const cache = existsSync(file)
          ? (JSON.parse(read(file)) as {
              core: unknown[];
              pass?: {
                a?: unknown[];
                progress?: { answers: unknown[] };
                b: Record<string, unknown>;
              };
            })
          : null;
        const replies: unknown[] = [];
        if (!cache || cache.pass) {
          if (!cache?.pass?.a && !cache?.pass?.progress?.answers.length)
            replies.push(answerA);
          if (!cache?.pass?.b["cards/projects/аврора"]) replies.push(answerB);
        }
        if (!cache || cache.pass || cache.core.length) replies.push(answerC);
        fx.model.replies = replies;
        // The killed holder is gone. Age its real lock directory past the normal
        // 15-second grace without sleeping or changing the lock implementation.
        const lock = join(fx.vault, "cards/.write_card.lock");
        if (existsSync(lock)) {
          const stale = new Date(Date.parse(NOW) - 30_000);
          utimesSync(lock, stale, stale);
        }
        const resumed = await night(fx);
        assert.equal(resumed.code, 0, resumed.stderr);
        assert.deepEqual(
          files.map((file) => read(join(fx.vault, file))),
          expected,
        );
        assert.equal(
          git(fx.vault, "status", "--porcelain", "--", ...files),
          "",
        );
        const final = JSON.parse(read(file)) as Record<string, unknown>;
        assert.equal(final.pass, undefined);
        assert.equal(Object.hasOwn(final, "coreDone"), false);
        assert.equal(
          new Date(String(final.completedAt)).toISOString().slice(0, 10),
          TODAY,
        );
        assert.deepEqual(final.core, []);
        const count = fx.model.prompts.length;
        const repeated = await night(fx, null);
        assert.equal(repeated.code, 0, repeated.stderr);
        assert.equal(
          fx.model.prompts.length,
          count,
          "settled results never call the model again",
        );
        outcomes.push({ point, calls: count });
        if (process.env.IVA_NIGHT_MATRIX_EVIDENCE)
          writeFileSync(
            process.env.IVA_NIGHT_MATRIX_EVIDENCE,
            JSON.stringify({ points, outcomes }, null, 2),
          );
      });
    t.diagnostic(
      `${outcomes.length} durable boundaries: SIGKILL, resume, identical results, no repeat after completion`,
    );
  },
);
