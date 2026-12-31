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
import fc from "fast-check";
import {
  cs,
  A,
  B,
  DATE,
  NOW,
  TODAY,
  aurora,
  auroraDay,
  card,
  REAL_DAY,
  commit,
  day,
  daySummaries,
  fixture,
  git,
  logRows,
  ls,
  newAurora,
  night,
  periodReply,
  pinned,
  read,
  reportOf,
  reportsOn,
  russianLongDay,
  spawnNight,
  summary,
  wakeTexts,
} from "../fixtures/night-process-harness.ts";

for (const tracked of [false, true]) {
  void test(`ignore daily и summaries не останавливает ночь; raw ${tracked ? "tracked" : "untracked"} (#257)`, async (t) => {
    const fx = await fixture(t);
    const raw = "## 10:00 [text]\nЗапустил проект Аврора\n";
    const file = join(fx.vault, "daily", `${DATE}.md`);
    if (tracked) day(fx, raw);
    writeFileSync(join(fx.vault, ".gitignore"), "daily/\nsummaries/\n");
    commit(fx.vault, "ignore memory");
    if (!tracked) writeFileSync(file, raw);
    fx.model.replies = [A()];
    const first = await night(fx);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(fx.model.prompts.length, 1);
    assert.match(read(file), /processed: memory-night/u);
    assert.match(read(summary(fx)), /Аврора/u);
    assert.match(first.stderr, /вне git-бэкапа по ignore.*summaries\/daily/u);
    assert.equal(git(fx.vault, "ls-files", `summaries/daily/${DATE}.md`), "");
    const cache = JSON.parse(
      read(join(fx.data, "memory/night", `${DATE}.json`)),
    ) as { pass?: unknown; through: number; writtenSummaryHash: string };
    assert.equal(cache.pass, undefined);
    assert.equal(cache.through, 1);
    assert.match(cache.writtenSummaryHash, /^[a-f0-9]{64}$/u);
    if (tracked)
      assert.match(
        git(fx.vault, "show", `HEAD:daily/${DATE}.md`),
        /processed: memory-night/u,
      );
    else {
      assert.equal(git(fx.vault, "ls-files", `daily/${DATE}.md`), "");
      assert.match(
        first.stderr,
        /вне git-бэкапа по ignore.*daily\/2026-09-26/u,
      );
    }
    const head = git(fx.vault, "rev-parse", "HEAD");
    const again = await night(fx, null);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(fx.model.prompts.length, 1);
    assert.equal(git(fx.vault, "rev-parse", "HEAD"), head);
  });
}

void test("B заменяет правду целиком: сменённая средняя строка уходит в History, порядок цел (ДЕФ-1, ДЕФ-18)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nВторую строку меняю\n");
  const file = card(fx, "cards/projects/аврора", aurora);
  fx.model.replies = [
    A({
      facts: [
        {
          card: "cards/projects/аврора",
          text: "Строка меняется",
          src: "e1",
          quote: "Вторую строку меняю",
        },
      ],
    }),
    B({
      card: "cards/projects/аврора",
      truth: "Первая строка правды\nНовая вторая\nТретья строка правды",
    }),
  ];
  assert.equal((await night(fx)).code, 0);
  const text = read(file);
  assert.match(
    text,
    /# Аврора\n\nПервая строка правды\nНовая вторая\nТретья строка правды\n\n## Log/u,
  );
  assert.match(
    text,
    new RegExp(
      `## History\\n\\n- ${DATE}: Вторая строка правды \\(сменено: \\[\\[daily/${DATE}\\]\\]\\)`,
      "u",
    ),
  );
  assert.match(text, new RegExp(`truth_date: "${DATE}"`, "u"));
});

void test("занятое имя новой Card: отдельная Card «Имя (D)» и Alert, исходная байт в байт", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nАврора\n");
  const file = card(fx, "cards/notes/аврора", [
    "---",
    'type: "note"',
    'aliases: ["Аврора"]',
    "---",
    "# Аврора",
    "",
    "## Log",
    "",
  ]);
  const before = read(file);
  fx.model.replies = [
    A({
      new_cards: [newAurora],
      facts: [
        { card: "Аврора", text: "Новый проект", src: "e1", quote: "Аврора" },
      ],
    }),
    B({ card: `cards/projects/аврора-${DATE}` }),
  ];
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(read(file), before);
  assert.match(
    read(join(fx.vault, `cards/projects/аврора-${DATE}.md`)),
    new RegExp(`# Аврора \\(${DATE}\\)`, "u"),
  );
  assert.match(result.stderr, /Похоже на дубль: Аврора/u);
});

void test("CORE над лимитом: повтор с «освободи», отказ — кандидат ждёт следующей ночи, не exit 1 (ДЕФ-7)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nЛюблю чай\n");
  const long = `- ${"x".repeat(4000)}`;
  fx.model.replies = [
    A({ core: [{ text: "Любит чай", src: "e1" }] }),
    { sections: [{ section: "Предпочтения", text: long }] },
    { sections: [{ section: "Предпочтения", text: long }] },
  ];
  const first = await night(fx);
  assert.equal(first.code, 0, first.stderr);
  assert.match(fx.model.prompts[2], /освободи \d+ знаков/u);
  assert.match(first.stderr, /кандидаты ждут/u);
  assert.doesNotMatch(read(join(fx.vault, "CORE.md")), /xxxx/u);
  fx.model.replies = [
    { sections: [{ section: "Предпочтения", text: "- Любит чай" }] },
  ];
  assert.equal((await night(fx, null)).code, 0);
  assert.match(fx.model.prompts[3], /Любит чай/u);
  assert.match(read(join(fx.vault, "CORE.md")), /- Любит чай/u);
});

// The acceptance command supplies the frozen 0.5.6 executable from the evidence
// tree. Ordinary installs and source archives need no git history to run tests.
if (process.env.IVA_NIGHT_ROLLBACK_ENTRY) {
  const oldNight = {
    IVA_TEST_NIGHT_ENTRY: process.env.IVA_NIGHT_ROLLBACK_ENTRY,
  };
  void test("night clean: 0.5.6 reads a completed new cache and preserves its results", async (t) => {
    const fx = await fixture(t);
    const daily = day(fx, "## 10:00 [text]\nЛюблю чай\n");
    fx.model.replies = [
      A({ core: [{ text: "Любит чай", src: "e1" }] }),
      { sections: [{ section: "Предпочтения", text: "- Любит чай" }] },
    ];
    const first = await night(fx);
    assert.equal(first.code, 0, first.stderr);
    const files = [daily, summary(fx), join(fx.vault, "CORE.md")];
    const before = files.map(read);
    const file = join(fx.data, "memory/night", `${DATE}.json`);
    const old = new Date(Date.parse(NOW) - 15 * 86_400_000);
    utimesSync(file, old, old);
    const rolledBack = await night(fx, null, oldNight);
    assert.equal(rolledBack.code, 0, rolledBack.stderr);
    assert.deepEqual(files.map(read), before);
    assert.equal(
      fx.model.prompts.length,
      2,
      "0.5.6 does not repeat completed A or C",
    );
    assert.ok(
      existsSync(file),
      "0.5.6 also ignores mtime for a fresh completion",
    );
    const cache = JSON.parse(read(file)) as Record<string, unknown>;
    cache.completedAt = old.toISOString();
    writeFileSync(file, JSON.stringify(cache));
    const expired = await night(fx, null, oldNight);
    assert.equal(expired.code, 0, expired.stderr);
    assert.equal(
      existsSync(file),
      false,
      "0.5.6 retains its normal cleanup semantics",
    );
    assert.deepEqual(files.map(read), before);
  });

  void test("night clean: 0.5.6 resumes a saved A portion produced by the new night", async (t) => {
    const fx = await fixture(t);
    day(
      fx,
      `## 10:00 [text]\n${"a".repeat(30_000)}\n\n## 11:00 [text]\n${"b".repeat(30_000)}\n`,
    );
    fx.model.replies = [A({ gist: "saved first portion" }), { status: 401 }];
    const stopped = await night(fx);
    assert.equal(stopped.code, 1, stopped.stderr);
    const file = join(fx.data, "memory/night", `${DATE}.json`);
    const cache = JSON.parse(read(file)) as {
      pass: { progress: { answers: unknown[] } };
    };
    assert.equal(cache.pass.progress.answers.length, 1);
    fx.model.replies = [A({ gist: "0.5.6 finished the day" })];
    const rolledBack = await night(fx, DATE, oldNight);
    assert.equal(rolledBack.code, 0, rolledBack.stderr);
    assert.equal(
      fx.model.prompts.length,
      3,
      "the saved first A is not requested again",
    );
    assert.match(fx.model.prompts[2], /saved first portion/u);
    assert.match(read(summary(fx)), /0\.5\.6 finished the day/u);
    assert.equal(
      (JSON.parse(read(file)) as { pass?: unknown }).pass,
      undefined,
    );
  });
}

for (const waiting of ["pass", "pending", "core"] as const)
  void test(`night clean: retention never expires waiting ${waiting}`, async (t) => {
    const fx = await fixture(t);
    day(fx, "## 10:00 [text]\nПросто день\n");
    fx.model.replies = [A()];
    assert.equal((await night(fx)).code, 0);
    const cache = JSON.parse(
      read(join(fx.data, "memory/night", `${DATE}.json`)),
    ) as Record<string, unknown>;
    cache.date = "2026-09-01";
    cache.completedAt = "2026-09-01T12:00:00.000Z";
    if (waiting === "pass")
      cache.pass = { from: 0, upto: 1, created: {}, b: {} };
    if (waiting === "pending") cache.pending = { "cards/missing": ["- факт"] };
    if (waiting === "core") {
      cache.core = [
        { id: "waiting", text: "Любит чай", source: "[[daily/2026-09-01]]" },
      ];
      const overlong = {
        sections: [{ section: "Предпочтения", text: "x".repeat(4000) }],
      };
      fx.model.replies = [overlong, overlong];
    }
    const file = join(fx.data, "memory/night/2026-09-01.json");
    writeFileSync(file, JSON.stringify(cache));
    const old = new Date(Date.parse(NOW) - 15 * 86_400_000);
    utimesSync(file, old, old);
    const again = await night(fx, null);
    assert.equal(again.code, 0, again.stderr);
    assert.deepEqual(JSON.parse(read(file)), cache);
  });

for (const coreDone of [false, true])
  void test(`night clean: reads 0.5.6 candidates with coreDone=${coreDone}`, async (t) => {
    const fx = await fixture(t);
    const daily = day(fx, "## 10:00 [text]\nЛюблю чай\n");
    fx.model.replies = [A()];
    assert.equal((await night(fx)).code, 0);
    const file = join(fx.data, "memory/night", `${DATE}.json`);
    const cache = JSON.parse(read(file)) as Record<string, unknown>;
    cache.core = [
      {
        id: `${DATE}:0:1`,
        text: "Любит чай",
        source: `[[daily/${DATE}]] 10:00`,
      },
    ];
    cache.coreDone = coreDone;
    writeFileSync(file, JSON.stringify(cache));
    fx.model.replies = coreDone ? [] : [{ sections: [] }];
    const again = await night(fx, null);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(fx.model.prompts.length, coreDone ? 1 : 2);
    appendFileSync(daily, "\n## 11:00 [text]\nПоздняя реплика\n");
    fx.model.replies = [A()];
    const late = await night(fx);
    assert.equal(late.code, 0, late.stderr);
    const rewritten = JSON.parse(read(file)) as Record<string, unknown>;
    assert.equal(Object.hasOwn(rewritten, "coreDone"), false);
    assert.deepEqual(rewritten.core, []);
  });

void test("догон: из четырёх дней ночь берёт три старых по порядку", async (t) => {
  const fx = await fixture(t);
  const dates = ["2020-01-01", "2020-01-02", "2020-01-03", "2020-01-04"];
  for (const date of dates) day(fx, `## 10:00 [text]\nФакт ${date}\n`, date);
  fx.model.replies = dates.slice(0, 3).flatMap((date) => [A({ gist: date })]);
  const result = await night(fx, null);
  assert.equal(result.code, 0, result.stderr);
  dates
    .slice(0, 3)
    .forEach((date, index) =>
      assert.match(fx.model.prompts[index], new RegExp(date, "u")),
    );
  assert.equal(existsSync(summary(fx, dates[3])), false);
});

void test("кэш не пишется: вызова нет, код 1 (ДЕФ-16)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nФакт\n");
  mkdirSync(join(fx.data, "memory"), { recursive: true });
  writeFileSync(join(fx.data, "memory/night"), "not a directory");
  const result = await night(fx);
  assert.equal(result.code, 1);
  assert.equal(fx.model.prompts.length, 0);
});

void test("неделя из готовых дней собирается одним вызовом; неготовый день держит период; сбой P — выжимка без модели", async (t) => {
  const fx = await fixture(t);
  const monday = new Date(Date.parse(`${TODAY}T00:00:00Z`));
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7) - 7);
  const days = Array.from({ length: 7 }, (_, index) =>
    new Date(monday.getTime() + index * 86_400_000).toISOString().slice(0, 10),
  );
  mkdirSync(join(fx.vault, "summaries/daily"), { recursive: true });
  for (const date of days.slice(0, 6))
    writeFileSync(
      summary(fx, date),
      `---\ndescription: "день ${date}"\n---\n# ${date}\n`,
    );
  day(fx, "## 10:00 [text]\nПоследний день недели\n", days[6]);
  fx.model.replies = [
    A({ gist: "последний" }),
    { text: "неделя" },
    { text: "неделя" },
  ];
  const result = await night(fx, null);
  assert.equal(result.code, 0, result.stderr);
  assert.match(fx.model.prompts[0], /Последний день недели/u);
  const weekly = execFileSync("ls", [join(fx.vault, "weekly")], {
    encoding: "utf8",
  }).trim();
  assert.match(
    read(join(fx.vault, "weekly", weekly)),
    /mode: "fallback"[\s\S]*\[\[summaries\/daily\//u,
  );
  assert.match(result.stderr, /night-fallback/u);
});

// Ремонт (Sol P1): закрытый день недели, которая целиком старше окна 35 дней, а её месяц
// в окне. Неделю собирает та же ночь, за ней месяц; вечной блокировки нет.
void test("неделя вне окна 35 дней, которой ждёт месяц в окне, собирается, за ней месяц", async (t) => {
  const fx = await fixture(t);
  const week = ["17", "18", "19", "20", "21", "22", "23"].map(
    (d) => `2026-08-${d}`,
  );
  daySummaries(
    fx,
    week.filter((date) => date !== "2026-08-20"),
  );
  day(
    fx,
    "## 10:00 [text]\nзакрыт\n\n<!-- processed: skipped by owner -->\n",
    "2026-08-20",
  );
  fx.model.replies = [periodReply("неделя 34"), periodReply("август")];
  const result = await night(fx, null, pinned("2026-09-28T12:00:00.000Z"));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fx.model.prompts.length, 2, result.stderr);
  assert.ok(existsSync(join(fx.vault, "weekly/2026-W34.md")));
  assert.ok(existsSync(join(fx.vault, "monthly/2026-08.md")));
});

void test(
  "night clean: SIGKILL matrix for week, month and year publication",
  { timeout: 60_000 },
  async (t) => {
    const env = pinned("2027-01-06T12:00:00.000Z");
    const files = [
      "weekly/2026-W51.md",
      "monthly/2026-12.md",
      "yearly/2026.md",
    ];
    const answers = [
      periodReply("неделя"),
      periodReply("декабрь"),
      periodReply("год"),
    ];
    const setup = async (context: TestContext) => {
      const fx = await fixture(context);
      daySummaries(
        fx,
        ["14", "15", "16", "17", "18", "19", "20"].map((d) => `2026-12-${d}`),
        "h1",
      );
      commit(fx.vault, "period inputs");
      fx.model.replies = [...answers];
      return fx;
    };
    const reference = await setup(t);
    const trace = join(reference.data, "period-boundaries.txt");
    const complete = await night(reference, null, {
      ...env,
      IVA_TEST_NIGHT_TRACE: trace,
    });
    assert.equal(complete.code, 0, complete.stderr);
    const points = read(trace).trim().split("\n");
    assert.equal(
      points.length,
      12,
      "rename and commit before/after each of three periods",
    );
    const expected = files.map((file) => read(join(reference.vault, file)));
    const outcomes: string[] = [];
    for (const point of points)
      await t.test(point, { timeout: 10_000 }, async (part) => {
        const fx = await setup(part);
        const run = spawnNight(fx, null, {
          ...env,
          IVA_TEST_NIGHT_CRASH: point,
        });
        part.after(() => run.child.kill("SIGKILL"));
        const stopped = await run.result;
        assert.equal(stopped.signal, "SIGKILL", stopped.stderr);
        assert.ok(stopped.stderr.includes(`NIGHT_CRASH ${point}`));
        fx.model.replies = answers.filter(
          (_answer, index) => !existsSync(join(fx.vault, files[index])),
        );
        const resumed = await night(fx, null, env);
        assert.equal(resumed.code, 0, resumed.stderr);
        assert.deepEqual(
          files.map((file) => read(join(fx.vault, file))),
          expected,
        );
        assert.equal(
          git(fx.vault, "status", "--porcelain", "--", ...files),
          "",
        );
        const count = fx.model.prompts.length;
        const repeated = await night(fx, null, env);
        assert.equal(repeated.code, 0, repeated.stderr);
        assert.equal(fx.model.prompts.length, count);
        outcomes.push(point);
        if (process.env.IVA_NIGHT_MATRIX_EVIDENCE)
          writeFileSync(
            `${process.env.IVA_NIGHT_MATRIX_EVIDENCE}.periods.json`,
            JSON.stringify({ points, outcomes }, null, 2),
          );
      });
  },
);

// Ремонт (Sol r2b P1): неделя старше окна уже собрана без дня на паузе, месяц тоже; день
// получил выжимку позже. Зависимый обход берёт и существующих детей, due() по хешу решает:
// пересобраны неделя и месяц.
void test("существующая неделя вне окна пересобирается после поздней выжимки дня, за ней месяц", async (t) => {
  const fx = await fixture(t);
  const now = pinned("2026-09-28T12:00:00.000Z");
  const week = ["17", "18", "19", "20", "21", "22", "23"].map(
    (d) => `2026-08-${d}`,
  );
  daySummaries(
    fx,
    week.filter((date) => date !== "2026-08-20"),
    "h1",
  );
  day(fx, "## 10:00 [text]\nпоздний\n", "2026-08-20");
  const at = "2026-08-21T00:00:00.000Z";
  writeFileSync(
    join(fx.data, "rollup-attempts.json"),
    JSON.stringify({
      "2026-08-20": Array(3).fill({ at, reason: "no-report" }),
    }),
  );
  fx.model.replies = [periodReply("неделя 34"), periodReply("август")];
  const first = await night(fx, null, now);
  assert.equal(first.code, 0, first.stderr);
  assert.ok(existsSync(join(fx.vault, "weekly/2026-W34.md")));
  assert.ok(existsSync(join(fx.vault, "monthly/2026-08.md")));
  daySummaries(fx, ["2026-08-20"], "late");
  rmSync(join(fx.data, "rollup-attempts.json"));
  commit(fx.vault, "late day");
  fx.model.replies = [periodReply("неделя 34"), periodReply("август")];
  const second = await night(fx, null, now);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(fx.model.prompts.length, 4, second.stderr);
  assert.match(fx.model.prompts[2], /2026-W34/u);
  assert.match(fx.model.prompts[3], /2026-08/u);
});

void test("real2: связь двух новых Card пишется, имя-путь — это Card, цитата с другой пунктуацией принята, выдумка отброшена", async (t) => {
  const fx = await fixture(t);
  day(fx, REAL_DAY);
  const contact = (name: string) => ({ name, type: "contact" });
  fx.model.replies = [
    A({
      new_cards: [
        contact("Анна"),
        { name: "Альфа", type: "project" },
        contact("Сбер"),
        contact("cards/contacts/борис"),
        { name: "Uzum", type: "project" },
        contact("Яндекс"),
      ],
      facts: [
        {
          card: "cards/contacts/анна",
          text: "Анна ведёт проект Альфа",
          src: ["e3"],
          quote: "Запустили проект Альфа вместе с Анной.",
        },
        {
          card: "cards/contacts/анна",
          text: "Живёт в Ташкенте",
          src: ["e1"],
          quote: "живёт в Ташкенте",
        },
        {
          card: "cards/contacts/борис",
          text: "Борис из Uzum",
          src: "e4",
          quote: "Встреча с Борисом из Uzum",
        },
      ],
      links: [
        { a: "Альфа", b: "Сбер", src: ["e3"] },
        { a: "Uzum", b: "Борис", src: ["e4"] },
        { a: "Яндекс", b: "Никто", src: ["e2"] },
      ],
    }),
    B({ card: "cards/contacts/анна" }, { card: "cards/contacts/борис" }),
  ];
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  const path = (card: string) => join(fx.vault, `${card}.md`);
  assert.equal(
    ls(join(fx.vault, "cards/contacts")),
    "анна.md\nборис.md\nсбер.md",
  );
  const anna = read(path("cards/contacts/анна"));
  assert.deepEqual(logRows(anna), [
    `- ${DATE}: Анна ведёт проект Альфа · [[daily/${DATE}]] 11:00`,
  ]);
  assert.match(result.stderr, /отброшено: .*живёт в Ташкенте/u);
  assert.match(
    logRows(read(path("cards/contacts/борис")))[0],
    /Борис из Uzum/u,
  );
  const related = (card: string) => cs.sectionRows(read(path(card)), "Related");
  assert.deepEqual(related("cards/projects/альфа"), [
    "- [[cards/contacts/сбер]]",
  ]);
  assert.deepEqual(related("cards/contacts/сбер"), [
    "- [[cards/projects/альфа]]",
  ]);
  assert.deepEqual(related("cards/projects/uzum"), [
    "- [[cards/contacts/борис]]",
  ]);
  assert.deepEqual(related("cards/contacts/борис"), [
    "- [[cards/projects/uzum]]",
  ]);
  assert.doesNotMatch(ls(join(fx.vault, "cards/contacts")), /яндекс/u);
  assert.equal(git(fx.vault, "status", "--porcelain"), "");
});

void test("truth_pending: B каждой ночью и без нового дня; Alert, когда правда ждёт дольше трёх ночей (#7)", async (t) => {
  const fx = await fixture(t);
  const file = card(fx, "cards/projects/аврора", [
    ...aurora.slice(0, 4),
    'truth_pending: "2020-01-01"',
    ...aurora.slice(4, 12),
    "- 2020-01-01: Курс сменён · [[daily/2020-01-01]] 10:00",
    ...aurora.slice(12),
  ]);
  fx.model.replies = [{ text: "не понял" }, { text: "опять не понял" }];
  const failed = await night(fx, null);
  assert.equal(failed.code, 0, failed.stderr);
  assert.equal(fx.model.prompts.length, 2);
  assert.match(fx.model.prompts[0], /Курс сменён/u);
  assert.match(read(file), /truth_pending: "2020-01-01"/u);
  assert.match(
    failed.stderr,
    /alert night-pending.*аврора.*ждёт с 2020-01-01/u,
  );
  fx.model.replies = [
    B({ card: "cards/projects/аврора", truth: "Курс сменён" }),
  ];
  const fixed = await night(fx, null);
  assert.equal(fixed.code, 0, fixed.stderr);
  assert.match(read(file), /# Аврора\n\nКурс сменён\n\n## Log/u);
  assert.doesNotMatch(read(file), /truth_pending/u);
});

void test("периоды: все пропущенные недели за 35 дней, старшие первыми; fallback пересобирается; правленый не трогается, изменённый вход пересобирает (#10–#12)", async (t) => {
  const fx = await fixture(t);
  const monday = new Date(Date.parse(`${TODAY}T00:00:00Z`));
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7) - 14);
  const days = Array.from({ length: 14 }, (_, index) =>
    new Date(monday.getTime() + index * 86_400_000).toISOString().slice(0, 10),
  );
  mkdirSync(join(fx.vault, "summaries/daily"), { recursive: true });
  for (const date of days)
    writeFileSync(
      summary(fx, date),
      `---\ndescription: "день ${date}"\n---\n# ${date}\n`,
    );
  commit(fx.vault);
  const P = (gist: string) => ({ gist, topics: [], points: [] });
  fx.model.replies = [
    { text: "неделя" },
    { text: "неделя" },
    ...Array.from({ length: 8 }, () => P("модель")),
  ];
  const first = await night(fx, null);
  assert.equal(first.code, 0, first.stderr);
  const weeks = ls(join(fx.vault, "weekly")).split("\n");
  assert.equal(weeks.length, 2, first.stderr);
  const [older, newer] = weeks.map((name) => name.replace(/\.md$/u, ""));
  const at = (id: string) => fx.model.prompts.findIndex((p) => p.includes(id));
  assert.ok(
    at(older) >= 0 && at(older) < at(newer),
    fx.model.prompts.join("\n"),
  );
  const weekly = (id: string) => join(fx.vault, "weekly", `${id}.md`);
  assert.match(read(weekly(older)), /mode: "fallback"/u);
  fx.model.replies = Array.from({ length: 8 }, () => P("пересобрано"));
  const second = await night(fx, null);
  assert.equal(second.code, 0, second.stderr);
  assert.doesNotMatch(read(weekly(older)), /mode: "fallback"/u);
  assert.match(read(weekly(older)), /description: "пересобрано"/u);
  const calls = fx.model.prompts.length;
  const third = await night(fx, null);
  assert.equal(third.code, 0, third.stderr);
  assert.equal(fx.model.prompts.length, calls, "неизменный вход — без вызова");
  writeFileSync(weekly(newer), `${read(weekly(newer))}\nправка владельца\n`);
  writeFileSync(
    summary(fx, days[0]),
    `---\ndescription: "день поздний"\n---\n# ${days[0]}\n`,
  );
  commit(fx.vault);
  const edited = read(weekly(newer));
  fx.model.replies = Array.from({ length: 8 }, () => P("вход изменился"));
  const fourth = await night(fx, null);
  assert.equal(fourth.code, 0, fourth.stderr);
  assert.equal(read(weekly(newer)), edited);
  assert.match(
    fourth.stderr,
    new RegExp(`weekly ${newer}.*изменён вручную`, "u"),
  );
  assert.match(read(weekly(older)), /description: "вход изменился"/u);
});

void test("ответ-пустышка A при репликах владельца — не по форме: повтор с текстом ошибки, потом no-report, выжимки нет (ДЕФ-2)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nЗапустил Аврору\n");
  fx.model.replies = [{ refusal: "не могу" }, {}];
  const result = await night(fx);
  assert.equal(result.code, 1);
  assert.equal(fx.model.prompts.length, 2);
  assert.match(fx.model.prompts[1], /Ошибка прошлого ответа: .*выжимк/u);
  assert.equal(existsSync(summary(fx)), false);
  assert.match(read(join(fx.data, "rollup-attempts.json")), /no-report/u);
});

void test("отказ общего коммита правок владельца перед ночью: Alert с причиной, ничего не пишется (Н-6)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nФакт\n");
  writeFileSync(join(fx.vault, "заметка.md"), "правка владельца\n");
  const hook = join(fx.vault, ".git/hooks/pre-commit");
  writeFileSync(hook, "#!/bin/sh\necho причина-хука >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  const head = git(fx.vault, "rev-parse", "HEAD");
  const result = await night(fx);
  assert.equal(result.code, 1);
  assert.equal(fx.model.prompts.length, 0);
  assert.match(result.stderr, /alert night-sweep: .*не закоммичен/u);
  assert.equal(git(fx.vault, "rev-parse", "HEAD"), head);
  assert.equal(existsSync(summary(fx)), false);
});

void test("Report ночи по-английски при language=en", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nЗапустил проект Аврора\n");
  reportsOn(fx, "en");
  fx.model.replies = auroraDay();
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    reportOf(result.stderr),
    [
      "Last night I went through 1 day of memory.",
      "New Cards: 1, updated: 0.",
      "September 26: Запущен проект Аврора",
    ].join("\n"),
    result.stderr,
  );
});

void test("Report ночи с провалом: провала в Report нет, его получает агент (ADR-0040)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nПервый день\n", "2026-09-25");
  day(fx, "## 10:00 [text]\nЗапустил проект Аврора\n");
  reportsOn(fx, "ru");
  fx.model.replies = [
    { text: "Не понял задачу" },
    { text: "Вот ответ словами" },
    A(),
  ];
  const result = await night(fx, null);
  assert.equal(result.code, 1, result.stderr);
  const report = reportOf(result.stderr) ?? "";
  assert.equal(
    report,
    [
      "Ночью я разобрала 1 день памяти.",
      "Новых фактов для карточек не было.",
      "26 сентября: Запущен проект Аврора",
    ].join("\n"),
    result.stderr,
  );
  assert.doesNotMatch(
    report,
    /ответ A|не по форме|не разобран|\d{4}-\d{2}-\d{2}/u,
  );
  assert.ok(
    wakeTexts(fx.data).some((reason) =>
      /1 day\(s\) were not processed/u.test(reason),
    ),
    "the failed day goes to the agent",
  );
});

void test("отказ связи не оставляет новую Card, заведённую только ради неё (второй конец — битый файл)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nАльфа и Борис\n");
  const broken = card(fx, "cards/contacts/борис", [
    "---",
    'description: "битая кавычка',
    "---",
    "# Борис",
    "",
  ]);
  const before = read(broken);
  fx.model.replies = [
    A({
      new_cards: [
        { name: "Альфа", type: "project" },
        { name: "Борис", type: "contact" },
      ],
      links: [{ a: "Альфа", b: "Борис", src: "e1" }],
    }),
  ];
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(existsSync(join(fx.vault, "cards/projects/альфа.md")), false);
  assert.equal(read(broken), before);
  assert.match(result.stderr, /связь Альфа ↔ Борис не записана/u);
});

// Alert ночи — на языке владельца (settings.language), как у Brain; дроссель Alert судит
// по сути, а не по тексту: смена языка ту же проблему новой не делает.
void test("Alert ночи на языке владельца, смена языка не повторяет его", async (t) => {
  const fx = await fixture(t);
  const sent = join(fx.data, "telegram-sent.log");
  const double = join(fx.data, "telegram-double.mjs");
  writeFileSync(
    double,
    `import { appendFileSync } from "node:fs";
const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (!String(url).includes("api.telegram.org")) return real(url, init);
  appendFileSync(${JSON.stringify(sent)}, String(init?.body ?? "") + "\\n");
  return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
};
`,
  );
  const yesterday = new Date(Date.parse(`${TODAY}T00:00:00Z`) - 86_400_000)
    .toISOString()
    .slice(0, 10);
  writeFileSync(
    join(fx.data, "usage.jsonl"),
    `${JSON.stringify({ ts: `${yesterday}T10:00:00.000Z`, source: "chat" })}\n`,
  );
  const env = {
    TELEGRAM_BOT_TOKEN: "123:abc",
    TELEGRAM_DIGEST_CHAT_ID: "42",
    NODE_OPTIONS: `--import ${double}`,
  };
  const transcriptAlerts = () =>
    wakeTexts(fx.data).filter((row) => /vault\/daily/u.test(row));
  writeFileSync(join(fx.data, "settings.json"), '{"language":"en"}\n');
  const first = await night(fx, null, env);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(transcriptAlerts().length, 1, first.stderr);
  assert.match(transcriptAlerts()[0], /no raw day/u);
  assert.doesNotMatch(transcriptAlerts()[0], /нет сырого дня/u);
  writeFileSync(join(fx.data, "settings.json"), '{"language":"ru"}\n');
  // Тот же день часом позже: каждый процесс стартует с IVA_TEST_NOW, и без сдвига
  // вторая ночь оказалась бы раньше первой отправки.
  const later = new Date(Date.parse(NOW) + 3_600_000).toISOString();
  const second = await night(fx, null, { ...env, IVA_TEST_NOW: later });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(transcriptAlerts().length, 1, "без повтора на другом языке");
});

// Статус от B сверяется со schema.json vault, как статус дня у write_card: статус вне
// допустимых для типа Card ночь не пишет, статус Card остаётся прежним.
void test("B не пишет статус вне schema.json: статус Card прежний, допустимый ставится", async (t) => {
  for (const [answer, expected] of [
    ["paused", "active"],
    ["выдумка", "active"],
    ["Done", "active"],
    ["done", "done"],
  ] as const) {
    const fx = await fixture(t);
    day(fx, "## 10:00 [text]\nАврора на паузе\n");
    const file = card(fx, "cards/projects/аврора", aurora);
    fx.model.replies = [
      A({
        facts: [
          {
            card: "cards/projects/аврора",
            text: "Проект на паузе",
            src: "e1",
            quote: "Аврора на паузе",
          },
        ],
      }),
      B({ card: "cards/projects/аврора", status: answer }),
    ];
    const result = await night(fx);
    assert.equal(result.code, 0, result.stderr);
    assert.match(read(file), new RegExp(`status: "${expected}"`, "u"), answer);
  }
});

void test("owner edit window: links use the last Card publication as their snapshot", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nАврора сменила курс\n");
  const file = card(fx, "cards/projects/аврора", aurora);
  card(
    fx,
    "cards/projects/спутник",
    aurora.map((row) => row.replace("Аврора", "Спутник")),
  );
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
      links: [
        { a: "cards/projects/аврора", b: "cards/projects/спутник", src: "e1" },
      ],
    }),
  ];
  const result = await night(fx, DATE, {
    IVA_TEST_OWNER_FILE: file,
    IVA_TEST_OWNER_TRIGGER: "Day.write",
    IVA_TEST_OWNER_STEP: "card",
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /OWNER_EDIT_WINDOW Day.write/u);
  assert.match(read(file), /Правда владельца/u);
  assert.match(read(file), /OWNER_EDIT/u);
  fx.model.replies = [B()];
  const retry = await night(fx);
  assert.equal(retry.code, 0, retry.stderr);
  assert.match(read(file), /OWNER_EDIT/u);
  assert.match(read(file), /\[\[cards\/projects\/спутник\]\]/u);
});

void test("owner edit window: pending facts keep their cache when the Card changes after read", async (t) => {
  const fx = await fixture(t);
  const file = card(fx, "cards/projects/аврора", aurora);
  const cache = join(fx.data, "memory/night", `${DATE}.json`);
  mkdirSync(join(cache, ".."), { recursive: true });
  writeFileSync(
    cache,
    JSON.stringify({
      v: 1,
      date: DATE,
      through: 0,
      prefixHash: "",
      touched: [],
      core: [],
      pending: { "cards/projects/аврора": [`- ${DATE}: Отложенный факт`] },
    }),
  );
  const result = await night(fx, null, {
    IVA_TEST_OWNER_FILE: file,
    IVA_TEST_OWNER_TRIGGER: "applyCachePending",
    IVA_TEST_OWNER_STEP: "read",
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /OWNER_EDIT_WINDOW applyCachePending/u);
  assert.match(read(file), /Правда владельца/u);
  assert.match(read(file), /OWNER_EDIT/u);
  assert.match(read(cache), /Отложенный факт/u);
  const retry = await night(fx, null);
  assert.equal(retry.code, 0, retry.stderr);
  assert.match(read(file), /OWNER_EDIT/u);
  assert.match(read(file), /Отложенный факт/u);
});

for (const trigger of ["Day.draft", "Day.write", "applyCachePending"] as const)
  void test(`owner edit window: ${trigger} defers its day and finishes the other day, CORE, periods and Report`, async (t) => {
    const fx = await fixture(t);
    const older = "2026-09-25";
    const file = card(fx, "cards/projects/аврора", aurora);
    reportsOn(fx, "ru");
    const first = join(fx.vault, "daily", `${older}.md`);
    const cache = join(fx.data, "memory/night", `${older}.json`);
    writeFileSync(first, "## 10:00 [text]\nАврора сменила курс\n");
    if (trigger === "applyCachePending") {
      mkdirSync(join(cache, ".."), { recursive: true });
      const { prefixHash } = await import("./night-input.ts");
      writeFileSync(
        cache,
        JSON.stringify({
          v: 1,
          date: older,
          through: 0,
          prefixHash: prefixHash([], 0),
          touched: [],
          core: [],
          pending: { "cards/projects/аврора": [`- ${older}: Отложенный факт`] },
        }),
      );
    } else {
      if (trigger === "Day.write")
        card(
          fx,
          "cards/projects/спутник",
          aurora.map((row) => row.replace("Аврора", "Спутник")),
        );
    }
    day(fx, "## 10:00 [text]\nКофе после четырёх не пью\n");
    const periodInput = join(fx.vault, "summaries/daily/2026-08-17.md");
    mkdirSync(join(periodInput, ".."), { recursive: true });
    const { summaryText } = await import("./night-input.ts");
    writeFileSync(
      periodInput,
      summaryText({ description: "День", input_hash: "old" }, "# Day\n"),
    );
    commit(fx.vault);
    fx.model.replies = [
      periodReply("Готовая неделя"),
      periodReply("Готовый месяц"),
      ...(trigger === "applyCachePending"
        ? []
        : [
            A({
              facts: [
                {
                  card: "cards/projects/аврора",
                  text: "Курс сменён",
                  src: "e1",
                  quote: "Аврора сменила курс",
                },
              ],
              links:
                trigger === "Day.write"
                  ? [
                      {
                        a: "cards/projects/аврора",
                        b: "cards/projects/спутник",
                        src: "e1",
                      },
                    ]
                  : [],
            }),
          ]),
      A({ core: [{ text: "Не пьёт кофе после 16:00", src: "e1" }] }),
      {
        sections: [
          { section: "Предпочтения", text: "- Не пьёт кофе после 16:00" },
        ],
      },
    ];
    const result = await night(fx, null, {
      IVA_TEST_OWNER_FILE: file,
      IVA_TEST_OWNER_TRIGGER: trigger,
      IVA_TEST_OWNER_STEP: trigger === "Day.write" ? "card" : "read",
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(read(file), /OWNER_EDIT/u);
    assert.equal(existsSync(summary(fx, older)), false);
    assert.equal(existsSync(summary(fx)), true, result.stderr);
    assert.match(read(join(fx.vault, "CORE.md")), /Не пьёт кофе после 16:00/u);
    assert.match(read(join(fx.vault, "weekly/2026-W34.md")), /Готовая неделя/u);
    assert.match(reportOf(result.stderr) ?? "", /26 сентября:/u);
    assert.equal(existsSync(join(fx.data, "rollup-attempts.json")), false);
    assert.match(
      read(cache),
      trigger === "applyCachePending" ? /Отложенный факт/u : /"pass"/u,
    );
    fx.model.replies = trigger === "applyCachePending" ? [A()] : [B()];
    const retry = await night(fx, null);
    assert.equal(retry.code, 0, retry.stderr);
    assert.match(
      read(file),
      trigger === "applyCachePending" ? /Отложенный факт/u : /Курс сменён/u,
    );
    assert.match(read(file), /OWNER_EDIT/u);
  });

void test("period recovery: weekly and monthly share day backoff and finish green after overload/429/5xx", async (t) => {
  const fx = await fixture(t);
  mkdirSync(join(fx.vault, "summaries/daily"), { recursive: true });
  for (const date of ["2026-10-12", "2026-10-19"])
    writeFileSync(
      summary(fx, date),
      `---\ndescription: "день ${date}"\n---\n# ${date}\n`,
    );
  commit(fx.vault);
  fx.model.replies = [
    { status: 503, message: "The inference service is overloaded" },
    { status: 429 },
    { status: 502 },
    { disconnect: true },
    periodReply("неделя 42"),
    { status: 503 },
    periodReply("неделя 43"),
    { status: 503 },
    periodReply("октябрь"),
  ];
  const pauses = join(fx.data, "pauses.log");
  const result = await night(fx, null, {
    IVA_TEST_NOW: "2026-11-11T12:00:00Z",
    IVA_TEST_PAUSES: pauses,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fx.model.prompts.length, 9);
  assert.deepEqual(
    read(pauses).trim().split("\n").map(Number),
    [5_000, 30_000, 120_000, 120_000, 5_000, 5_000],
  );
  for (const [file, text] of [
    ["weekly/2026-W42.md", "неделя 42"],
    ["weekly/2026-W43.md", "неделя 43"],
    ["monthly/2026-10.md", "октябрь"],
  ])
    assert.ok(read(join(fx.vault, file)).includes(text));
  assert.doesNotMatch(result.stderr, /не собран/u);
  assert.equal(existsSync(join(fx.data, "rollup-attempts.json")), false);
});

void test("period recovery: failed W42/W43 and October are collected the next night after 28h", async (t) => {
  const fx = await fixture(t);
  mkdirSync(join(fx.vault, "summaries/daily"), { recursive: true });
  for (const date of ["2026-10-12", "2026-10-19"])
    writeFileSync(
      summary(fx, date),
      `---\ndescription: "день ${date}"\n---\n# ${date}\n`,
    );
  commit(fx.vault);
  const source = [
    read(summary(fx, "2026-10-12")),
    read(summary(fx, "2026-10-19")),
  ];
  const pauses = join(fx.data, "pauses.log");
  fx.model.replies = [{ status: 503 }];
  const failed = await night(fx, null, {
    IVA_TEST_NOW: "2026-11-11T12:00:00Z",
    IVA_JOB_STOP_AT: String(Date.parse("2026-11-11T12:00:00Z") + 2_500),
  });
  assert.equal(failed.code, 1, failed.stderr);
  assert.equal(fx.model.prompts.length, 1);
  assert.equal(existsSync(join(fx.vault, "weekly/2026-W42.md")), false);
  fx.model.replies = [
    periodReply("неделя 42"),
    periodReply("неделя 43"),
    periodReply("октябрь"),
  ];
  const resumed = await night(fx, null, {
    IVA_TEST_NOW: "2026-11-12T16:00:00Z",
    IVA_TEST_PAUSES: pauses,
  });
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(fx.model.prompts.length, 4);
  for (const file of [
    "weekly/2026-W42.md",
    "weekly/2026-W43.md",
    "monthly/2026-10.md",
  ])
    assert.ok(existsSync(join(fx.vault, file)), file);
  assert.deepEqual(
    [read(summary(fx, "2026-10-12")), read(summary(fx, "2026-10-19"))],
    source,
  );
});

void test("#341: deadline during backoff keeps progress available to the next night", async (t) => {
  const fx = await fixture(t);
  day(
    fx,
    `## 10:00 [text]\n${"а".repeat(30_000)}\n\n## 11:00 [text]\n${"б".repeat(30_000)}\n`,
  );
  fx.model.replies = [A({ gist: "saved before outage" }), { status: 503 }];
  const result = await night(fx, null, {
    IVA_JOB_STOP_AT: String(Date.parse(NOW) + 2_500),
  });
  assert.equal(result.code, 1, result.stderr);
  assert.equal(fx.model.prompts.length, 2);
  assert.equal(existsSync(join(fx.data, "rollup-attempts.json")), false);
  fx.model.replies = [
    A({
      gist: "finished after outage",
      points: [{ text: "second", src: "e2" }],
    }),
  ];
  const resumed = await night(fx);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(fx.model.prompts.length, 3);
  assert.match(fx.model.prompts[2], /saved before outage/u);
  assert.doesNotMatch(fx.model.prompts[2], /аааа/u);
});

void test("#309: saved prefix is reused for every generated interruption point", async (t) => {
  const seed = 20261020;
  t.diagnostic(`fast-check seed=${seed}`);
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 2, max: 5 }),
      fc.nat(),
      async (parts, point) => {
        const fx = await fixture(t);
        const interrupted = 1 + (point % (parts - 1));
        day(
          fx,
          Array.from(
            { length: parts },
            (_, i) => `## 1${i}:00 [text]\n${String(i).repeat(30_000)}\n`,
          ).join("\n"),
        );
        const answers = Array.from({ length: parts }, (_, i) =>
          A({
            gist: `portion ${i}`,
            points: [{ text: `point ${i}`, src: `e${i + 1}` }],
          }),
        );
        fx.model.replies = [...answers.slice(0, interrupted), { status: 401 }];
        assert.equal((await night(fx)).code, 1);
        const cachePath = join(fx.data, "memory/night", `${DATE}.json`);
        const cache = JSON.parse(read(cachePath)) as {
          pass: { progress: { answers: unknown[] } };
        };
        assert.equal(cache.pass.progress.answers.length, interrupted);
        // Saved input identity protects the correspondence between portion and answer.
        const daily = join(fx.vault, "daily", `${DATE}.md`);
        const original = read(daily);
        writeFileSync(daily, original.replace("0000", "edit"));
        const edited = await night(fx);
        assert.equal(edited.code, 0, edited.stderr);
        assert.match(edited.stderr, /изменён во время разбора/u);
        assert.equal(fx.model.prompts.length, interrupted + 1);
        writeFileSync(daily, original);
        fx.model.replies = answers.slice(interrupted);
        const resumed = await night(fx);
        assert.equal(resumed.code, 0, resumed.stderr);
        assert.equal(fx.model.prompts.length, parts + 1);
        assert.match(fx.model.prompts[interrupted + 1], /portion 0/u);
        const reference = await fixture(t);
        day(reference, original.slice(original.indexOf("## ")));
        reference.model.replies = answers;
        assert.equal((await night(reference)).code, 0);
        assert.equal(
          read(summary(fx)),
          read(summary(reference)),
          "same result as an uninterrupted day",
        );
      },
    ),
    { seed, numRuns: 8 },
  );
});

for (const boundary of ["before", "after"] as const)
  for (const legacySnapshot of [false, true])
    void test(`R1: owner text after crash ${boundary} summary rename, legacy=${legacySnapshot}, survives retries`, async (t) => {
      const fx = await fixture(t);
      const daily = day(fx, "## 10:00 [text]\nЗапустили Аврору\n");
      if (legacySnapshot) {
        fx.model.replies = [A()];
        const initial = await night(fx);
        assert.equal(initial.code, 0, initial.stderr);
        appendFileSync(daily, "\n## 11:00 [text]\nПоздняя реплика\n");
      }
      fx.model.replies = [A()];
      const crashed = await night(fx, DATE, {
        IVA_TEST_SUMMARY_CRASH: boundary,
      });
      assert.equal(crashed.code, 86, crashed.stderr);
      if (legacySnapshot) {
        const cacheFile = join(fx.data, "memory/night", `${DATE}.json`);
        const cache = JSON.parse(read(cacheFile)) as {
          pass: { summaryHash?: string | null };
        };
        delete cache.pass.summaryHash;
        writeFileSync(cacheFile, JSON.stringify(cache));
      }
      const { summaryText } = await import("./night-input.ts");
      const owner = summaryText({ description: "Owner" }, "# OWNER_EDIT\n");
      writeFileSync(summary(fx), owner);
      for (let n = 0; n < 3; n++) {
        const repeated = await night(fx);
        assert.equal(repeated.code, 0, repeated.stderr);
        assert.match(repeated.stderr, /день ждёт владельца/u);
        assert.equal(read(summary(fx)), owner);
      }
      assert.equal(fx.model.prompts.length, legacySnapshot ? 2 : 1);
    });

void test("self-heal: 800 KB Russian day finishes in one night and hands the persisted raise to the agent", async (t) => {
  const fx = await fixture(t);
  reportsOn(fx, "ru");
  const { raw, answers } = russianLongDay();
  day(fx, raw);
  fx.model.replies = answers.map((value) => ({ usage: "russian", value }));
  const result = await night(fx, null);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fx.model.prompts.length, answers.length);
  const settings = JSON.parse(read(join(fx.data, "settings.json"))) as {
    language: string;
    memoryReports: { enabled: boolean };
    night: { inputTokens: number };
  };
  assert.equal(settings.night.inputTokens, 600_000);
  assert.equal(settings.language, "ru");
  assert.equal(settings.memoryReports.enabled, true);
  // Поднятый предел — служебная заметка агенту, Report говорит только итог (ADR-0040, W1900).
  assert.doesNotMatch(reportOf(result.stderr) ?? "", /подняла до|предел/u);
  const woken = wakeTexts(fx.data).join("\n");
  assert.match(woken, /raised it to 600000/u);
  assert.match(woken, /1 day\(s\) folded, 0 queued/u);
  for (let i = 0; i < answers.length; i++)
    assert.ok(read(summary(fx)).includes(`итог-${i + 1}`));
});

void test("self-heal: a previous day can exhaust the budget before the first saved A of its neighbour", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nПервый день\n", "2026-09-25");
  day(fx, "## 10:00 [text]\nВторой день\n");
  fx.model.replies = [{ usage: 300_000, value: A() }];
  writeFileSync(
    join(fx.data, "settings.json"),
    JSON.stringify({ night: { raisesPerNight: 0 } }),
  );
  const cut = await night(fx, null);
  assert.equal(cut.code, 1, cut.stderr);
  const file = join(fx.data, "memory/night", `${DATE}.json`);
  const cache = JSON.parse(read(file)) as { pass: { progress?: unknown } };
  assert.ok(cache.pass);
  assert.equal(cache.pass.progress, undefined);
  assert.equal(fx.model.prompts.length, 1);
  writeFileSync(join(fx.data, "settings.json"), "{}");
  fx.model.replies = [A({ gist: "Второй день продолжен" })];
  const resumed = await night(fx, null);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(fx.model.prompts.length, 2);
  assert.match(read(summary(fx)), /Второй день продолжен/u);
});

void test("self-heal: reaching a raised hard ceiling alerts once when the next night starts at that ceiling", async (t) => {
  const fx = await fixture(t);
  const sent = join(fx.data, "raised-ceiling-sent.jsonl");
  const preload = `import { appendFileSync } from "node:fs";
    const real = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (!String(url).includes("api.telegram.org")) return real(url, init);
      appendFileSync(${JSON.stringify(sent)}, String(init?.body ?? "") + "\\n");
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
    };`;
  const env = {
    TELEGRAM_BOT_TOKEN: "123:abc",
    TELEGRAM_DIGEST_CHAT_ID: "42",
    NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(preload)}`,
  };
  const alerts = () =>
    wakeTexts(fx.data)
      .filter((text) => text.includes("iva night set maxInputTokens"))
      .map((text) => ({ text }));
  const { raw, answers } = russianLongDay();
  day(fx, raw);
  const file = join(fx.data, "settings.json");
  writeFileSync(
    file,
    JSON.stringify({
      language: "ru",
      night: {
        maxInputTokens: 600_000,
        raisesPerNight: 1,
      },
    }),
  );
  fx.model.replies = answers.map((value) => ({ usage: 100_000, value }));
  const first = await night(fx, null, env);
  assert.equal(first.code, 1, first.stderr);
  const saved = JSON.parse(read(file)) as {
    language: string;
    night: { inputTokens: number };
  };
  assert.equal(saved.night.inputTokens, 600_000);
  const k = fx.model.prompts.length;
  assert.equal(k, 6);
  assert.equal(alerts().length, 1, wakeTexts(fx.data).join("\n"));
  assert.match(alerts()[0].text, /поднимала пределы 1 раз/u);
  // Сохранённый мягкий предел уже равен потолку: у нового процесса ноль поднятий.
  writeFileSync(file, JSON.stringify({ ...saved, language: "en" }));
  fx.model.replies = answers
    .slice(k)
    .map((value) => ({ usage: 600_000, value }));
  const second = await night(fx, null, {
    ...env,
    IVA_TEST_NOW: new Date(Date.parse(NOW) + 3_600_000).toISOString(),
  });
  assert.equal(second.code, 1, second.stderr);
  assert.equal(fx.model.prompts.length, k + 1);
  assert.doesNotMatch(second.stderr, /raised it to/u);
  assert.equal(alerts().length, 1, wakeTexts(fx.data).join("\n"));
});
