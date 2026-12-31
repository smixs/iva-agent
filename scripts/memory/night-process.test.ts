// TLA+ conformance: specs/NightProgress.tla (AttemptsBounded, CoreConsumedAfterCommit, PortionsAppliedOnce, PublishedProgressConsumed, SameResult, SavedNeverAsked, TransientPreservesAttempts, EventuallySettled), specs/NightWriter.tla (FileNeverPartial, ReadyOnlyAfterCommit, HumanEditWins, NoSecondCall, QueueDrains)
// Настоящий процесс ночи (scripts/memory/night.ts) против двойника модели: локальный
// OpenAI-совместимый сервер отвечает потоком текста и считает запросы. Vault
// под git во временной папке. Утверждаются файлы vault, история git, stderr и код выхода.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import {
  cs,
  parseFrontmatter,
  A,
  B,
  DATE,
  NOW,
  aurora,
  card,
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

export type NightProcessEntry = typeof import("../memory/night.ts");

void test("обычный день: A и B, Card, выжимка, отметка, коммиты; повтор ночи ничего не зовёт и не меняет", async (t) => {
  const fx = await fixture(t);
  const raw =
    "## 10:00 [text]\nЗапустил проект Аврора\n\n## 10:05 [iva]\nОтличный старт\n";
  const file = day(fx, raw);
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
    B({ card: "cards/projects/аврора", truth: "Проект запуска" }),
  ];
  const first = await night(fx);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stderr, /^iva-model-auth-success custom \d+$/mu);
  assert.equal(fx.model.prompts.length, 2);
  assert.equal(
    read(file),
    `${raw}\n<!-- processed: memory-night ${DATE} -->\n`,
  );
  const text = read(join(fx.vault, "cards/projects/аврора.md"));
  assert.deepEqual(logRows(text), [
    `- ${DATE}: Проект запущен · [[daily/${DATE}]] 10:00`,
  ]);
  assert.match(text, /# Аврора\n\nПроект запуска\n\n## Log/u);
  assert.match(read(summary(fx)), /body_hash: "[0-9a-f]{64}"/u);
  const fields = parseFrontmatter(read(summary(fx))).fields!;
  assert.equal(Object.hasOwn(fields, "source"), false);
  assert.equal(Object.hasOwn(fields, "through"), false);
  assert.match(read(summary(fx)), /- \[\[cards\/projects\/аврора\]\]/u);
  assert.equal(git(fx.vault, "status", "--porcelain"), "");
  const head = git(fx.vault, "rev-parse", "HEAD");
  const again = await night(fx, null);
  assert.equal(again.code, 0, again.stderr);
  assert.doesNotMatch(again.stderr, /iva-model-auth-success/u);
  assert.equal(fx.model.prompts.length, 2);
  assert.equal(git(fx.vault, "rev-parse", "HEAD"), head);
});

void test("поздний хвост: A только по новым репликам, Log без повторов, дубля Card нет (M2, ДЕФ-2)", async (t) => {
  const fx = await fixture(t);
  const file = day(fx, "## 10:00 [text]\nЗапустил проект Аврора\n");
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
    B({ card: "cards/projects/аврора" }),
  ];
  assert.equal((await night(fx)).code, 0);
  appendFileSync(file, "\n## 11:00 [text]\nСрок Авроры пятница\n");
  commit(fx.vault);
  fx.model.replies = [
    A({
      gist: "Аврора и срок",
      facts: [
        {
          card: "cards/projects/аврора",
          text: "Срок пятница",
          src: ["e2"],
          quote: "Срок Авроры пятница",
        },
        {
          card: "cards/projects/аврора",
          text: "Проект запущен",
          src: "e2",
          quote: "Срок Авроры",
        },
      ],
    }),
    B({ card: "cards/projects/аврора" }),
  ];
  const tail = await night(fx);
  assert.equal(tail.code, 0, tail.stderr);
  assert.equal(fx.model.prompts.length, 4);
  assert.doesNotMatch(fx.model.prompts[2], /Запустил проект/u);
  assert.match(fx.model.prompts[2], /Запущен проект Аврора/u);
  assert.match(fx.model.prompts[2], /cards\/projects\/аврора/u);
  const text = read(join(fx.vault, "cards/projects/аврора.md"));
  assert.equal(logRows(text).length, 2);
  assert.deepEqual(
    execFileSync("ls", [join(fx.vault, "cards/projects")], {
      encoding: "utf8",
    }).trim(),
    "аврора.md",
  );
  assert.match(read(summary(fx)), /description: "Аврора и срок"/u);
  assert.equal(read(file).match(/processed: memory-night/gu)?.length, 2);
  const unchanged = git(fx.vault, "rev-parse", "HEAD");
  writeFileSync(file, read(file).replace("Запустил", "Начал"));
  commit(fx.vault);
  const edited = await night(fx, null);
  assert.equal(fx.model.prompts.length, 4);
  assert.match(edited.stderr, /изменён после разбора/u);
  assert.notEqual(unchanged, "");
});

void test("ответ не по форме: один повтор с текстом ошибки, потом no-report; ответ без submit тоже повторяется", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nФакт\n");
  fx.model.replies = [
    { text: "Не понял задачу" },
    { text: "Вот ответ словами" },
  ];
  const result = await night(fx);
  assert.equal(result.code, 1);
  assert.equal(fx.model.prompts.length, 2);
  assert.match(fx.model.prompts[1], /Ошибка прошлого ответа/u);
  assert.equal(existsSync(summary(fx)), false);
  assert.match(read(join(fx.data, "rollup-attempts.json")), /no-report/u);
  fx.model.replies = [{ text: "без инструмента" }, A(), B()];
  const retried = await night(fx);
  assert.equal(retried.code, 0, retried.stderr);
  assert.equal(existsSync(summary(fx)), true);
});

void test("негодный факт отбрасывается со строкой в Job, остальной ответ применяется", async (t) => {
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
        {
          card: "Несуществующая",
          text: "Лишнее",
          src: "e1",
          quote: "Запустил",
        },
        { card: "Аврора", text: "Из воздуха", src: "e9", quote: "Запустил" },
        { card: "Аврора", text: "Выдумка", src: "e1", quote: "этого не было" },
      ],
    }),
    B({ card: "cards/projects/аврора" }),
  ];
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /отброшено.*Несуществующая/u);
  assert.match(result.stderr, /отброшено.*e9/u);
  assert.match(result.stderr, /отброшено.*этого не было/u);
  assert.deepEqual(
    logRows(read(join(fx.vault, "cards/projects/аврора.md"))).length,
    1,
  );
});

void test(
  "#256: два обрыва до заголовков B сохраняют два факта и кэш; следующая ночь продолжает без второго A",
  { timeout: 35_000 },
  async (t) => {
    const fx = await fixture(t);
    const raw = day(fx, "## 10:00 [text]\nАврора и Борис начали работу\n");
    const rawBefore = read(raw);
    const paths = ["cards/projects/аврора", "cards/projects/борис"];
    const files = paths.map((path, i) =>
      card(
        fx,
        path,
        aurora.map((line) => (i ? line.replaceAll("Аврора", "Борис") : line)),
      ),
    );
    const truths = files.map((file) =>
      cs.truthOf(parseFrontmatter(read(file)).body),
    );
    fx.model.replies = [
      A({
        facts: paths.map((path, i) => ({
          card: path,
          text: `${i ? "Борис" : "Аврора"} начал работу`,
          src: "e1",
          quote: i ? "Борис" : "Аврора",
        })),
      }),
    ];
    const cacheFile = join(fx.data, "memory/night", `${DATE}.json`);
    let firstCache: unknown;
    for (const call of [2, 3]) {
      const held = fx.model.hold(call);
      const run = spawnNight(fx, null, {
        IVA_JOB_STOP_AT: String(Date.parse(NOW) + 6_000),
      });
      t.after(() => run.child.kill("SIGKILL"));
      await Promise.race([
        held.reached,
        run.result.then((result) => {
          throw new Error(`night exited before B: ${result.stderr}`);
        }),
      ]);
      // The real HTTP server has received B, but sent no response headers. The
      // actual process deadline interrupts the SDK request, not a mocked throw.
      const failed = await run.result;
      held.release();
      assert.equal(failed.code, 1, failed.stderr);
      assert.match(failed.stderr, /memory-night deadline/u);
      assert.equal(fx.model.prompts.length, call, "no transport retries");
      assert.equal(
        read(raw),
        rawBefore,
        "unfinished raw day is not marked ready",
      );
      assert.equal(existsSync(summary(fx)), false);
      assert.equal(existsSync(join(fx.data, "rollup-attempts.json")), false);
      const cache = JSON.parse(read(cacheFile)) as {
        pass: { truth: string[] };
      };
      assert.deepEqual(cache.pass.truth, paths);
      if (call === 2) firstCache = cache;
      else
        assert.deepEqual(
          cache,
          firstCache,
          "the pending step survives the second failure",
        );
      for (const [i, file] of files.entries()) {
        assert.equal(
          logRows(read(file)).length,
          1,
          "accepted fact remains, once",
        );
        assert.equal(cs.truthOf(parseFrontmatter(read(file)).body), truths[i]);
      }
      // Let the disconnected server handler finish before assigning the next reply.
      await new Promise((accept) => setImmediate(accept));
    }
    fx.model.replies = [B(...paths.map((path) => ({ card: path })))];
    const resumed = await night(fx, null);
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.equal(
      fx.model.prompts.length,
      4,
      "one A, two interrupted B, one resumed B",
    );
    assert.equal(existsSync(summary(fx)), true);
    for (const file of files) assert.equal(logRows(read(file)).length, 1);
    assert.equal(git(fx.vault, "status", "--porcelain"), "");
  },
);

void test("предел ночи: большой расход на A — B не начат, попытки сохранены, код 1; без usage следующий вызов закрыт", async (t) => {
  const fx = await fixture(t);
  writeFileSync(
    join(fx.data, "settings.json"),
    JSON.stringify({ night: { raisesPerNight: 0 } }),
  );
  day(fx, "## 10:00 [text]\nАврора\n");
  card(fx, "cards/projects/аврора", aurora);
  fx.model.replies = [
    {
      usage: 299_990,
      value: A({
        facts: [
          {
            card: "cards/projects/аврора",
            text: "Факт",
            src: "e1",
            quote: "Аврора",
          },
        ],
      }),
    },
  ];
  const cut = await night(fx);
  assert.equal(cut.code, 1);
  assert.equal(fx.model.prompts.length, 1);
  assert.match(cut.stderr, /обрез пределом ночи/u);
  assert.equal(existsSync(join(fx.data, "rollup-attempts.json")), false);
  assert.equal(existsSync(summary(fx)), false);
  fx.model.replies = [
    { usage: null, value: B({ card: "cards/projects/аврора" }) },
  ];
  const unknown = await night(fx);
  assert.equal(unknown.code, 0, unknown.stderr);
  assert.match(unknown.stderr, /usage unknown/u);
});

void test("summary commit failure: the next night finishes its published summary without another model call", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nПросто день\n");
  fx.model.replies = [A()];
  const held = fx.model.hold(1);
  const run = spawnNight(fx);
  await held.reached;
  const hook = join(fx.vault, ".git/hooks/pre-commit");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
  held.release();
  const failed = await run.result;
  assert.equal(failed.code, 1, failed.stderr);
  const published = read(summary(fx));
  rmSync(hook);
  const resumed = await night(fx, null);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(read(summary(fx)), published);
  assert.doesNotMatch(resumed.stderr, /день ждёт владельца/u);
  const cache = JSON.parse(
    read(join(fx.data, "memory/night", `${DATE}.json`)),
  ) as { pass?: unknown };
  assert.equal(cache.pass, undefined);
  assert.equal(fx.model.prompts.length, 1);
  assert.equal(git(fx.vault, "status", "--porcelain"), "");
});

for (const change of ["image", "model"] as const)
  void test(`summary recovery: ${change} changes after publication before commit`, async (t) => {
    const fx = await fixture(t);
    const raw = day(fx, "## 10:00 [text]\nПросто день\n");
    fx.model.replies = [A()];
    const held = fx.model.hold(1);
    const run = spawnNight(fx);
    await held.reached;
    const hook = join(fx.vault, ".git/hooks/pre-commit");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    held.release();
    assert.equal((await run.result).code, 1);
    const published = read(summary(fx));
    rmSync(hook);
    if (change === "image")
      appendFileSync(raw, "\n![[attachments/2026-09-26/late.jpg]]\n");
    const env: Record<string, string> =
      change === "model" ? { CUSTOM_MODEL: "changed-model" } : {};
    for (let next = 0; next < 2; next++) {
      const result = await night(fx, null, env);
      assert.equal(result.code, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /день ждёт владельца/u);
    }
    const cache = JSON.parse(
      read(join(fx.data, "memory/night", `${DATE}.json`)),
    ) as { pass?: unknown; through: number };
    assert.equal(cache.pass, undefined);
    assert.equal(cache.through, 1);
    assert.notEqual(read(summary(fx)), published);
    if (change === "image")
      assert.match(read(summary(fx)), /attachments\/2026-09-26\/late\.jpg/u);
    else
      assert.equal(
        parseFrontmatter(read(summary(fx))).body,
        parseFrontmatter(published).body,
      );
    assert.equal(fx.model.prompts.length, 1);
  });

for (const cacheFormat of ["current", "0.5.5", "0.5.5-empty"] as const)
  for (const edit of ["absent", "description"] as const)
    void test(`closed summary: ${cacheFormat} ${edit} owner edit survives a late entry and three nights`, async (t) => {
      const fx = await fixture(t);
      const raw = day(
        fx,
        cacheFormat === "0.5.5-empty" ? "" : "## 10:00 [text]\nПросто день\n",
      );
      fx.model.replies = [A()];
      const first = await night(fx);
      assert.equal(first.code, 0, first.stderr);
      if (cacheFormat !== "current") {
        const file = join(fx.data, "memory/night", `${DATE}.json`);
        const cache = JSON.parse(read(file)) as Record<string, unknown>;
        assert.equal(cache.v, 1);
        assert.equal(cache.through, cacheFormat === "0.5.5-empty" ? 0 : 1);
        assert.equal(cache.pass, undefined);
        delete cache.writtenSummaryHash;
        writeFileSync(file, JSON.stringify(cache));
      }
      const published = read(summary(fx));
      const owner =
        edit === "absent"
          ? published.replace(/^body_hash:.*\n/mu, "") + "\nПравка владельца\n"
          : published.replace(
              /^description:.*$/mu,
              'description: "Правка владельца"',
            );
      assert.notEqual(owner, published);
      writeFileSync(summary(fx), owner);
      appendFileSync(raw, "\n## 11:00 [text]\nПоздняя реплика\n");
      fx.model.replies = [A()];
      for (let next = 0; next < 3; next++) {
        const result = await night(fx, null);
        assert.equal(result.code, 0, result.stderr);
        assert.equal(read(summary(fx)), owner);
        assert.match(result.stderr, /день ждёт владельца/u);
        assert.match(
          result.stderr,
          new RegExp(`iva jobs skip memory-night ${DATE}`, "u"),
        );
      }
    });

for (const origin of ["iva", "forwarded"] as const)
  void test(`CORE owner-only: ${origin} candidate is discarded`, async (t) => {
    const fx = await fixture(t);
    day(
      fx,
      `## 10:00 [text]\nМои слова\n\n## 10:01 [${origin === "iva" ? "iva" : "text"}]\n${origin === "forwarded" ? "[forwarded from @ann]\n" : ""}Люблю чай\n`,
    );
    const candidate = { text: "Любит чай", src: ["e2"] };
    fx.model.replies = [
      A({ core: [candidate] }),
      { sections: [{ section: "Предпочтения", text: "- Любит чай" }] },
    ];
    const result = await night(fx);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(read(join(fx.vault, "CORE.md")), /Любит чай/u);
    assert.ok(
      result.stderr.includes(`отброшено: ${JSON.stringify(candidate)}`),
    );
    assert.equal(fx.model.prompts.length, 1);
  });

void test("CORE owner-only preserves every owner-backed candidate (seed 20261018)", async (t) => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.constantFrom("owner", "iva", "forwarded"), {
        minLength: 1,
        maxLength: 10,
      }),
      fc.array(fc.array(fc.nat({ max: 12 }), { maxLength: 8 }), {
        maxLength: 12,
      }),
      async (generatedOrigins, refs) => {
        const origins = [...generatedOrigins, "owner"];
        const fx = await fixture(t);
        day(
          fx,
          origins
            .map(
              (origin) =>
                `## 10:00 [${origin === "iva" ? "iva" : "text"}]\n${origin === "forwarded" ? "[forwarded]\n" : ""}Слова\n`,
            )
            .join("\n"),
        );
        // Keep the accepted A answer in the real cache for source inspection.
        const hook = join(fx.vault, ".git/hooks/pre-commit");
        writeFileSync(hook, "#!/bin/sh\nexit 1\n");
        chmodSync(hook, 0o755);
        const core = [
          ...refs,
          [origins.length - 1],
          [0, origins.length - 1, 12],
        ].map((ids, index) => ({
          text: `candidate ${index}`,
          src: ids.map((id) => `e${id + 1}`),
        }));
        fx.model.replies = [A({ core })];
        const result = await night(fx);
        assert.equal(result.code, 1, result.stderr);
        const cache = JSON.parse(
          read(join(fx.data, "memory/night", `${DATE}.json`)),
        ) as {
          pass: { a: Array<{ core: typeof core }> };
        };
        const kept = cache.pass.a[0].core;
        for (const candidate of core) {
          const accepted = kept.find((item) => item.text === candidate.text);
          const ownerRefs = candidate.src.filter(
            (id) => origins[Number(id.slice(1)) - 1] === "owner",
          );
          assert.equal(Boolean(accepted), ownerRefs.length > 0);
          if (accepted) assert.deepEqual(accepted.src, ownerRefs);
        }
      },
    ),
    { seed: 20261018, numRuns: 30 },
  );
});

void test("день по частям: A на каждую часть, вторая видит выжимку первой, одна выжимка дня", async (t) => {
  const fx = await fixture(t);
  day(
    fx,
    `## 10:00 [text]\n${"а".repeat(30_000)}\n\n## 11:00 [text]\n${"б".repeat(30_000)}\n`,
  );
  fx.model.replies = [
    A({ gist: "первая часть" }),
    A({ gist: "весь день", points: [{ text: "вторая", src: "e2" }] }),
  ];
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fx.model.prompts.length, 2);
  assert.match(fx.model.prompts[1], /первая часть/u);
  assert.match(
    read(summary(fx)),
    /description: "весь день"[\s\S]*- вторая · \[\[daily\/2026-09-26\]\] 11:00/u,
  );
});

void test("iva jobs skip закрывает день отметкой в сыром дне", async (t) => {
  const fx = await fixture(t);
  day(
    fx,
    "## 10:00 [text]\nФакт\n\n<!-- processed: skipped by owner 2026-09-27T00:00:00Z -->\n",
  );
  const result = await night(fx, null);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fx.model.prompts.length, 0);
});

// Ремонт (Sol P1): поздняя выжимка дня пересобирает неделю, а за ней месяц и год, даже
// когда модель вернула неделе прежний gist: в хеш родителя входит вход ребёнка.
void test("поздняя выжимка дня пересобирает неделю, месяц и год при прежнем description недели", async (t) => {
  const fx = await fixture(t);
  const now = pinned("2027-01-06T12:00:00.000Z");
  const week = ["14", "15", "16", "17", "18", "19", "20"].map(
    (d) => `2026-12-${d}`,
  );
  daySummaries(fx, week.slice(0, 6), "h1");
  day(fx, "## 10:00 [text]\nпоздний\n", week[6]);
  const at = "2026-12-21T00:00:00.000Z";
  writeFileSync(
    join(fx.data, "rollup-attempts.json"),
    JSON.stringify({ [week[6]]: Array(3).fill({ at, reason: "no-report" }) }),
  );
  fx.model.replies = [
    periodReply("неделя"),
    periodReply("декабрь"),
    periodReply("год"),
  ];
  const first = await night(fx, null, now);
  assert.equal(first.code, 0, first.stderr);
  assert.equal(fx.model.prompts.length, 3, first.stderr);
  for (const file of [
    "weekly/2026-W51.md",
    "monthly/2026-12.md",
    "yearly/2026.md",
  ]) {
    const fields = parseFrontmatter(read(join(fx.vault, file))).fields!;
    assert.equal(Object.hasOwn(fields, "source"), false);
    assert.match(String(fields.input_hash), /^[a-f0-9]{64}$/u);
    assert.match(String(fields.body_hash), /^[a-f0-9]{64}$/u);
  }
  daySummaries(fx, [week[6]], "late");
  rmSync(join(fx.data, "rollup-attempts.json"));
  commit(fx.vault, "late day");
  fx.model.replies = [
    periodReply("неделя"),
    periodReply("декабрь"),
    periodReply("год"),
  ];
  const second = await night(fx, null, now);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(fx.model.prompts.length, 6, second.stderr);
});

void test("связь пишется в Related обеих Card; связь с неизвестной Card отброшена", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nАнна и Борис взяли Аврору\n");
  const contact = (name: string) => [
    "---",
    'type: "contact"',
    "---",
    `# ${name}`,
    "",
    "## Log",
    "",
    "## Related",
    "",
  ];
  const anna = card(fx, "cards/contacts/анна", contact("Анна"));
  const boris = card(fx, "cards/contacts/борис", contact("Борис"));
  const quote = "Анна и Борис взяли Аврору";
  fx.model.replies = [
    A({
      facts: [
        {
          card: "cards/contacts/анна",
          text: "Анна в Авроре",
          src: "e1",
          quote,
        },
        {
          card: "cards/contacts/борис",
          text: "Борис в Авроре",
          src: "e1",
          quote,
        },
      ],
      links: [
        { a: "cards/contacts/анна", b: "cards/contacts/борис", src: "e1" },
        { a: "cards/contacts/анна", b: "Никто", src: "e1" },
      ],
    }),
    B({ card: "cards/contacts/анна" }, { card: "cards/contacts/борис" }),
  ];
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.match(read(anna), /## Related\n\n- \[\[cards\/contacts\/борис\]\]/u);
  assert.match(read(boris), /## Related\n\n- \[\[cards\/contacts\/анна\]\]/u);
  assert.match(result.stderr, /отброшено: .*Никто/u);
  assert.equal(git(fx.vault, "status", "--porcelain"), "");
});

void test("время строки Log — от той реплики из src, где стоит цитата (#3)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 09:00 [text]\nУтро\n\n## 15:30 [text]\nАврора сменила курс\n");
  const file = card(fx, "cards/projects/аврора", aurora);
  fx.model.replies = [
    A({
      facts: [
        {
          card: "cards/projects/аврора",
          text: "Курс сменён",
          src: ["e1", "e2"],
          quote: "Аврора сменила курс",
        },
      ],
    }),
    B({ card: "cards/projects/аврора" }),
  ];
  assert.equal((await night(fx)).code, 0);
  assert.deepEqual(logRows(read(file)), [
    `- ${DATE}: Курс сменён · [[daily/${DATE}]] 15:30`,
  ]);
});

void test("битый кэш дня с отложенными фактами не считается отсутствующим: код 1, строка Job, кэш цел (#4)", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nФакт\n");
  mkdirSync(join(fx.data, "memory/night"), { recursive: true });
  const cache = join(fx.data, "memory/night", `${DATE}.json`);
  const broken =
    '{"v":1,"date":"2026-09-26","pending":{"cards/projects/аврора":["- факт';
  writeFileSync(cache, broken);
  const result = await night(fx, null);
  assert.equal(result.code, 1);
  assert.equal(fx.model.prompts.length, 0);
  assert.match(result.stderr, new RegExp(`кэш ${DATE}.*не читается`, "u"));
  assert.equal(read(cache), broken);
});

// ── Круг 3 ───────────────────────────────────────────────────────────────────────────
void test("пустышка A после отбрасывания: единственный пункт на неизвестную реплику — не выжимка, повтор и no-report", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nЗапустил Аврору\n");
  const empty = A({ gist: "", points: [{ text: "Выдумка", src: "e999" }] });
  fx.model.replies = [empty, empty];
  const result = await night(fx);
  assert.equal(result.code, 1);
  assert.equal(fx.model.prompts.length, 2);
  assert.match(fx.model.prompts[1], /Ошибка прошлого ответа: .*выжимк/u);
  assert.equal(existsSync(summary(fx)), false);
});

// «Новых карточек» в Report — все Card, созданные за ночь, а не только те, куда лёг факт:
// Card ради связи тоже новая. Card, которая не записалась (связь отвергнута), не считается.
void test("Report ночи считает все созданные за ночь Card, включая Card ради связи", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nАльфа работает со Сбером\n");
  reportsOn(fx, "ru");
  fx.model.replies = [
    A({
      gist: "",
      new_cards: [
        { name: "Альфа", type: "project" },
        { name: "Сбер", type: "contact" },
        { name: "Яндекс", type: "contact" },
      ],
      links: [
        { a: "Альфа", b: "Сбер", src: "e1" },
        { a: "Яндекс", b: "Никто", src: "e1" },
      ],
    }),
  ];
  const result = await night(fx);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(
    ls(join(fx.vault, "cards/contacts")),
    "сбер.md",
    "Card ради отвергнутой связи не пишется",
  );
  assert.match(
    reportOf(result.stderr) ?? "",
    /^Новых карточек: 2, дополнено: 0\.$/mu,
    result.stderr,
  );
});

// Со схемой сверяется точный ответ B, как у write_card днём: " done " в схеме нет и не пишется,
// допустимый статус длиннее 40 символов пишется точно, без обрезки.
void test("B: статус сверяется со схемой точной строкой, длинный допустимый пишется целиком", async (t) => {
  const long = "waiting-for-external-approval-and-vendor-confirmation";
  for (const [answer, expected] of [
    [" done ", "active"],
    [long, long],
  ] as const) {
    const fx = await fixture(t);
    writeFileSync(
      join(fx.vault, "schema.json"),
      JSON.stringify({
        node_types: { project: { status: ["active", "done", long] } },
      }),
    );
    commit(fx.vault, "schema");
    day(fx, "## 10:00 [text]\nАврора ждёт подтверждения\n");
    const file = card(fx, "cards/projects/аврора", aurora);
    fx.model.replies = [
      A({
        facts: [
          {
            card: "cards/projects/аврора",
            text: "Проект ждёт подтверждения",
            src: "e1",
            quote: "Аврора ждёт подтверждения",
          },
        ],
      }),
      B({ card: "cards/projects/аврора", status: answer }),
    ];
    const result = await night(fx);
    assert.equal(result.code, 0, result.stderr);
    assert.match(
      read(file),
      new RegExp(`^status: "${expected}"$`, "mu"),
      JSON.stringify(answer),
    );
  }
});

void test("owner edit window: Card save after B cache publication wins", async (t) => {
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
  const result = await night(fx, DATE, {
    IVA_TEST_OWNER_FILE: file,
    IVA_TEST_OWNER_TRIGGER: "applyTruthCard",
    IVA_TEST_OWNER_STEP: "cache",
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /OWNER_EDIT_WINDOW applyTruthCard/u);
  assert.match(read(file), /Правда владельца/u);
  assert.match(read(file), /OWNER_EDIT/u);
  assert.doesNotMatch(read(file), /Ночная правда/u);
  assert.match(read(file), /truth_pending/u);
});

void test("owner edit window: facts built from a Card draft preserve the owner's latest save", async (t) => {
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
    IVA_TEST_OWNER_TRIGGER: "Day.draft",
    IVA_TEST_OWNER_STEP: "read",
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /OWNER_EDIT_WINDOW Day.draft/u);
  assert.match(read(file), /Правда владельца/u);
  assert.match(read(file), /OWNER_EDIT/u);
  assert.match(result.stderr, /Card changed after read/u);
  const calls = fx.model.prompts.length;
  fx.model.replies = [B()];
  const retry = await night(fx);
  assert.equal(retry.code, 0, retry.stderr);
  assert.equal(
    fx.model.prompts.length,
    calls + 1,
    "A is reused from the saved cache",
  );
  assert.match(read(file), /OWNER_EDIT/u);
  assert.match(read(file), /Курс сменён/u);
});

void test("#309: kill during a later portion resumes from the saved answer", async (t) => {
  const fx = await fixture(t);
  day(
    fx,
    `## 10:00 [text]\n${"а".repeat(30_000)}\n\n## 11:00 [text]\n${"б".repeat(30_000)}\n`,
  );
  fx.model.replies = [A({ gist: "saved first portion" })];
  const held = fx.model.hold(2);
  const run = spawnNight(fx);
  t.after(() => run.child.kill("SIGKILL"));
  await Promise.race([
    held.reached,
    run.result.then((result) => {
      throw new Error(result.stderr);
    }),
  ]);
  run.child.kill("SIGKILL");
  await run.result;
  const cache = JSON.parse(
    read(join(fx.data, "memory/night", `${DATE}.json`)),
  ) as {
    pass: {
      a?: unknown;
      summaryHash: string | null;
      progress: { answers: Array<{ gist: string }> };
    };
  };
  assert.equal(cache.pass.a, undefined, "0.5.5 must see an unfinished A");
  assert.equal(cache.pass.progress.answers.length, 1);
  assert.equal(cache.pass.progress.answers[0].gist, "saved first portion");
  assert.equal(
    cache.pass.summaryHash,
    null,
    "#337 snapshot survives checkpoints",
  );
  // Release the dead request before giving the next process its response.
  held.release();
  await new Promise<void>((accept) => setImmediate(accept));
  fx.model.replies = [
    A({ gist: "finished", points: [{ text: "second", src: "e2" }] }),
  ];
  const resumed = await night(fx);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(fx.model.prompts.length, 3);
  assert.match(fx.model.prompts[2], /saved first portion/u);
  assert.doesNotMatch(fx.model.prompts[2], /аааа/u);
  const finished = JSON.parse(
    read(join(fx.data, "memory/night", `${DATE}.json`)),
  ) as { pass?: unknown; writtenSummaryHash?: string };
  assert.equal(finished.pass, undefined);
  assert.equal(typeof finished.writtenSummaryHash, "string");
  assert.match(read(summary(fx)), /description: "finished"/u);
});

void test("#309: a 503 resumes the same night without repeating earlier portions or facts", async (t) => {
  const fx = await fixture(t);
  day(
    fx,
    `## 10:00 [text]\nАврора ${"а".repeat(30_000)}\n\n## 11:00 [text]\n${"б".repeat(30_000)}\n`,
  );
  fx.model.replies = [
    A({
      gist: "first saved",
      new_cards: [newAurora],
      facts: [{ card: "Аврора", text: "Аврора", quote: "Аврора", src: "e1" }],
    }),
    { status: 503 },
    A({ gist: "all done", points: [{ text: "second", src: "e2" }] }),
    B({ card: "cards/projects/аврора" }),
  ];
  const result = await night(fx, null);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fx.model.prompts.length, 4);
  assert.match(fx.model.prompts[2], /first saved/u);
  assert.doesNotMatch(fx.model.prompts[2], /аааа/u);
  assert.equal(
    logRows(read(join(fx.vault, "cards/projects/аврора.md"))).length,
    1,
  );
  assert.equal(existsSync(join(fx.data, "rollup-attempts.json")), false);
});

void test("#341: transient failures use growing pauses and preserve day attempts", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nФакт\n");
  const attemptFile = join(fx.data, "rollup-attempts.json");
  const before = JSON.stringify({ [DATE]: [{ at: NOW, reason: "no-report" }] });
  writeFileSync(attemptFile, before);
  fx.model.replies = [
    ...Array.from({ length: 3 }, () => ({ status: 503 })),
    A(),
  ];
  const held = fx.model.hold(4);
  const pauses = join(fx.data, "pauses.log");
  const run = spawnNight(fx, null, { IVA_TEST_PAUSES: pauses });
  t.after(() => run.child.kill("SIGKILL"));
  await Promise.race([
    held.reached,
    run.result.then((result) => {
      throw new Error(result.stderr);
    }),
  ]);
  assert.equal(
    read(attemptFile),
    before,
    "transient failures spend no day attempts",
  );
  held.release();
  const result = await run.result;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fx.model.prompts.length, 4);
  assert.deepEqual(
    read(pauses).trim().split("\n").map(Number),
    [5_000, 30_000, 120_000],
  );
  assert.deepEqual(JSON.parse(read(attemptFile)), {});
  assert.ok(existsSync(summary(fx)));
});

void test("#309: night ceiling preserves a completed portion for the next night", async (t) => {
  const fx = await fixture(t);
  writeFileSync(
    join(fx.data, "settings.json"),
    JSON.stringify({ night: { raisesPerNight: 0 } }),
  );
  day(
    fx,
    `## 10:00 [text]\n${"а".repeat(30_000)}\n\n## 11:00 [text]\n${"б".repeat(30_000)}\n`,
  );
  fx.model.replies = [
    { usage: 300_000, value: A({ gist: "saved at ceiling" }) },
  ];
  const cut = await night(fx);
  assert.equal(cut.code, 1, cut.stderr);
  assert.equal(existsSync(join(fx.data, "rollup-attempts.json")), false);
  assert.equal(fx.model.prompts.length, 1);
  fx.model.replies = [
    A({
      gist: "finished after ceiling",
      points: [{ text: "second", src: "e2" }],
    }),
  ];
  const resumed = await night(fx);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(fx.model.prompts.length, 2);
  assert.match(fx.model.prompts[1], /saved at ceiling/u);
  assert.doesNotMatch(fx.model.prompts[1], /аааа/u);
});

void test("#341: an edited partial day waits while its neighbour completes", async (t) => {
  const fx = await fixture(t);
  const first = "2026-09-25";
  day(
    fx,
    `## 10:00 [text]\n${"а".repeat(30_000)}\n\n## 11:00 [text]\n${"б".repeat(30_000)}\n`,
    first,
  );
  day(fx, "## 10:00 [text]\nСоседний день\n");
  fx.model.replies = [
    A({ gist: "saved original" }),
    { status: 503 },
    A({ gist: "neighbour finished" }),
  ];
  const held = fx.model.hold(2);
  const pauses = join(fx.data, "pauses.log");
  const run = spawnNight(fx, null, { IVA_TEST_PAUSES: pauses });
  t.after(() => run.child.kill("SIGKILL"));
  await Promise.race([
    held.reached,
    run.result.then((result) => {
      throw new Error(result.stderr);
    }),
  ]);
  const daily = join(fx.vault, "daily", `${first}.md`);
  const edited = read(daily).replace("аааа", "правка");
  writeFileSync(daily, edited);
  held.release();
  const result = await run.result;
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /изменён во время разбора/u);
  assert.ok(existsSync(summary(fx)));
  assert.equal(existsSync(summary(fx, first)), false);
  assert.equal(read(daily), edited);
  assert.equal(existsSync(join(fx.data, "rollup-attempts.json")), false);
  const cacheFile = join(fx.data, "memory/night", `${first}.json`);
  const cache = read(cacheFile);
  const next = await night(fx, null);
  assert.equal(next.code, 0, next.stderr);
  assert.match(next.stderr, /изменён во время разбора/u);
  assert.equal(read(cacheFile), cache, "waiting preserves saved portions");
  assert.equal(fx.model.prompts.length, 3);
});

void test("#341: genuine day failures still exhaust the three day attempts", async (t) => {
  const fx = await fixture(t);
  day(fx, "## 10:00 [text]\nФакт\n");
  for (let i = 0; i < 3; i++) {
    fx.model.replies = [{ text: "invalid JSON" }, { text: "invalid JSON" }];
    const result = await night(fx, null);
    assert.equal(result.code, 1, result.stderr);
  }
  const attempts = JSON.parse(
    read(join(fx.data, "rollup-attempts.json")),
  ) as Record<string, unknown[]>;
  assert.equal(attempts[DATE].length, 3);
  await night(fx, null);
  await night(fx);
  assert.equal(
    fx.model.prompts.length,
    6,
    "exhausted day waits across automatic and manual nights",
  );
  assert.equal(existsSync(summary(fx)), false);
});

// Стас, 23.10: настоящий процесс с обычным пределом 40 вызовов / 300k.
// 52k повторяет расход из отчёта; 150k даёт больше трёх обрезов за день.
for (const [scenario, usage, legacy] of [
  ["a: 11 частей за несколько ночей", 52_000, false],
  ["b: сохранённый прогресс переживает больше трёх обрезов", 150_000, false],
  ["c: три старых cut возвращают день в очередь", 52_000, true],
] as const)
  void test(`Стас: ${scenario}`, async (t) => {
    const fx = await fixture(t);
    writeFileSync(
      join(fx.data, "settings.json"),
      JSON.stringify({ night: { raisesPerNight: 0 } }),
    );
    const raw = Array.from(
      { length: 11 },
      (_, i) =>
        `## ${String(i + 1).padStart(2, "0")}:00 [text]\n${String.fromCharCode(97 + i).repeat(30_000)}\n`,
    ).join("\n");
    const daily = day(fx, raw);
    const answers = Array.from({ length: 11 }, (_, i) =>
      A({
        gist: `saved-part-${i + 1}`,
        points: Array.from({ length: i + 1 }, (_, j) => ({
          text: `point-${j + 1}`,
          src: [`e${j + 1}`],
        })),
      }),
    );
    const attemptFile = join(fx.data, "rollup-attempts.json");
    const before = JSON.stringify({
      [DATE]: Array.from({ length: 3 }, () => ({ at: NOW, reason: "cut" })),
    });
    if (legacy) writeFileSync(attemptFile, before);
    fx.model.replies = answers.map((value) => ({ usage, value }));
    const cacheFile = join(fx.data, "memory/night", `${DATE}.json`);
    let saved = 0;
    let cuts = 0;
    for (let n = 0; n < 12; n++) {
      const called = fx.model.prompts.length;
      // Каждый запуск заново выбирает очередь, как следующая ночь по расписанию.
      const result = await night(fx, null);
      assert.ok(fx.model.prompts.length > called, result.stderr);
      assert.doesNotMatch(result.stderr, /rollup-day-paused/u);
      if (existsSync(summary(fx))) {
        assert.equal(result.code, 0, result.stderr);
        break;
      }
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stderr, /обрез пределом ночи/u);
      cuts++;
      const cache = JSON.parse(read(cacheFile)) as {
        pass: { progress: { answers: unknown[] } };
      };
      const progress = cache.pass.progress.answers;
      assert.ok(progress.length > saved);
      assert.deepEqual(progress, answers.slice(0, progress.length));
      saved = progress.length;
      // Обрез сохраняет прежний файл, включая читаемые при откате cut.
      assert.equal(existsSync(attemptFile), legacy);
      if (legacy) assert.equal(read(attemptFile), before);
      assert.equal(read(daily), raw);
    }
    assert.ok(cuts >= (usage === 150_000 ? 4 : 1));
    assert.equal(
      fx.model.prompts.length,
      11,
      "каждая часть A вызвана один раз",
    );
    assert.equal(fx.model.replies.length, 0);
    for (let i = 0; i < 11; i++) {
      for (let j = 0; j < i; j++)
        assert.ok(fx.model.prompts[i].includes(`saved-part-${j + 1}`));
      for (let j = 0; j < 11; j++)
        assert.equal(
          fx.model.prompts[i].includes(String.fromCharCode(97 + j).repeat(100)),
          i === j,
          `вызов ${i + 1} читает только свою часть ${j + 1}`,
        );
    }
    const text = read(summary(fx));
    for (let i = 0; i < 11; i++)
      assert.ok(text.includes(`- point-${i + 1} · [[daily/${DATE}]]`));
    assert.equal(readdirSync(join(fx.vault, "summaries/daily")).length, 1);
    assert.equal((read(daily).match(/<!-- processed:/gu) ?? []).length, 1);
    const reference = await fixture(t);
    day(reference, raw);
    reference.model.replies = answers;
    const uninterrupted = await night(reference, null);
    assert.equal(uninterrupted.code, 0, uninterrupted.stderr);
    assert.equal(
      text,
      read(summary(reference)),
      "полная выжимка совпадает с цельным разбором",
    );
    if (existsSync(attemptFile))
      assert.deepEqual(JSON.parse(read(attemptFile)), {});
    const head = git(fx.vault, "rev-parse", "HEAD");
    const repeated = await night(fx, null);
    assert.equal(repeated.code, 0, repeated.stderr);
    assert.equal(fx.model.prompts.length, 11);
    assert.equal(git(fx.vault, "rev-parse", "HEAD"), head);
    t.diagnostic(`11 частей, ${cuts + 1} ночей, ${cuts} обрезов, 11 вызовов A`);
  });

for (const boundary of ["before", "after"] as const)
  for (const previous of [false, true])
    void test(`R1: crash ${boundary} summary rename, previous=${previous}, resumes cached A`, async (t) => {
      const fx = await fixture(t);
      const daily = day(fx, "## 10:00 [text]\nЗапустили Аврору\n");
      let old: string | null = null;
      if (previous) {
        fx.model.replies = [A()];
        const initial = await night(fx);
        assert.equal(initial.code, 0, initial.stderr);
        old = read(summary(fx));
        appendFileSync(daily, "\n## 11:00 [text]\nПоздняя реплика\n");
      }
      const cacheFile = join(fx.data, "memory/night", `${DATE}.json`);
      const oldHash = existsSync(cacheFile)
        ? (JSON.parse(read(cacheFile)) as { writtenSummaryHash?: string })
            .writtenSummaryHash
        : undefined;
      fx.model.replies = [A({ gist: "Recovered summary" })];
      const crashed = await night(fx, DATE, {
        IVA_TEST_SUMMARY_CRASH: boundary,
      });
      assert.equal(crashed.code, 86, crashed.stderr);
      assert.match(crashed.stderr, /SUMMARY_CRASH/u);
      if (boundary === "before")
        assert.equal(existsSync(summary(fx)) ? read(summary(fx)) : null, old);
      else assert.match(read(summary(fx)), /Recovered summary/u);
      const pending = JSON.parse(read(cacheFile)) as {
        writtenSummaryHash?: string;
        pass?: unknown;
      };
      assert.equal(
        pending.writtenSummaryHash,
        oldHash,
        "file is published before its hash is cached",
      );
      assert.ok(pending.pass);
      const recovered = await night(fx);
      assert.equal(recovered.code, 0, recovered.stderr);
      assert.match(read(summary(fx)), /Recovered summary/u);
      assert.doesNotMatch(recovered.stderr, /день ждёт владельца/u);
      assert.equal(fx.model.prompts.length, previous ? 2 : 1);
      const finished = JSON.parse(read(cacheFile)) as { pass?: unknown };
      assert.equal(finished.pass, undefined);
      const repeated = await night(fx);
      assert.equal(repeated.code, 0, repeated.stderr);
      assert.equal(fx.model.prompts.length, previous ? 2 : 1);
    });

void test("self-heal: 800 KB Russian day resumes after ceiling with raises disabled", async (t) => {
  const fx = await fixture(t);
  writeFileSync(
    join(fx.data, "settings.json"),
    JSON.stringify({ night: { raisesPerNight: 0 } }),
  );
  const { raw, answers } = russianLongDay();
  assert.ok(
    Buffer.byteLength(raw) >= 800_000 && Buffer.byteLength(raw) < 810_000,
  );
  day(fx, raw);
  fx.model.replies = answers.map((value) => ({ usage: "russian", value }));
  const first = await night(fx, null);
  assert.equal(first.code, 1, first.stderr);
  const cache = JSON.parse(
    read(join(fx.data, "memory/night", `${DATE}.json`)),
  ) as {
    pass: { progress: { answers: unknown[] } };
  };
  const k = cache.pass.progress.answers.length;
  assert.ok(k > 0 && k < answers.length);
  assert.deepEqual(cache.pass.progress.answers, answers.slice(0, k));
  const second = await night(fx, null);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(fx.model.prompts.length, answers.length);
  for (let i = 0; i < answers.length; i++) {
    assert.ok(
      fx.model.prompts[i].includes(String.fromCharCode(0x430 + i).repeat(100)),
    );
    for (let j = 0; j < i; j++)
      assert.ok(
        !fx.model.prompts[i].includes(
          String.fromCharCode(0x430 + j).repeat(100),
        ),
      );
    assert.ok(read(summary(fx)).includes(`итог-${i + 1}`));
  }
  assert.equal(readdirSync(join(fx.vault, "summaries/daily")).length, 1);
  t.diagnostic(
    `800 KB: night 1 saved ${k}, night 2 starts at ${k + 1}; ${answers.length} total calls`,
  );
});

void test("self-heal: hard ceiling sends one alert across repeated nights and a language change", async (t) => {
  const fx = await fixture(t);
  const sent = join(fx.data, "sent.jsonl");
  const preload = `const real = fetch; globalThis.fetch = async (url, init) => {
    if (!String(url).includes("api.telegram.org")) return real(url, init);
    const { appendFileSync } = await import("node:fs");
    appendFileSync(${JSON.stringify(sent)}, String(init?.body ?? "") + "\\n");
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  };`;
  const env = {
    TELEGRAM_BOT_TOKEN: "123:abc",
    TELEGRAM_DIGEST_CHAT_ID: "42",
    NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(preload)}`,
  };
  const { raw, answers } = russianLongDay();
  day(fx, raw);
  const putSettings = (language: string) =>
    writeFileSync(
      join(fx.data, "settings.json"),
      JSON.stringify({
        language,
        night: { inputTokens: 300_000, maxInputTokens: 300_000 },
      }),
    );
  putSettings("ru");
  fx.model.replies = answers.map((value) => ({ usage: "russian", value }));
  const first = await night(fx, null, env);
  assert.equal(first.code, 1, first.stderr);
  const k = fx.model.prompts.length;
  const cacheFile = join(fx.data, "memory/night", `${DATE}.json`);
  // Тот же исчерпанный вход во второй процесс: alertOnce помнит доставку, а не процесс.
  const cache = read(cacheFile);
  const preloadUsage = `import fs from "node:fs"; const real = fetch;
    globalThis.fetch = async (url, init) => {
      if (!String(url).includes("api.telegram.org")) return real(url, init);
      fs.appendFileSync(${JSON.stringify(sent)}, String(init?.body ?? "") + "\\n");
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
    };`;
  // Сохранённые ответы остаются; потолок первого запроса второй ночи достигается
  // расходом модели на первой продолженной части.
  putSettings("en");
  fx.model.replies = answers
    .slice(k)
    .map((value) => ({ usage: 300_000, value }));
  const second = await night(fx, null, {
    ...env,
    NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(preloadUsage)}`,
    IVA_TEST_NOW: new Date(Date.parse(NOW) + 3_600_000).toISOString(),
  });
  assert.equal(second.code, 1, second.stderr);
  assert.notEqual(read(cacheFile), cache);
  const messages = wakeTexts(fx.data).filter((row) =>
    row.includes("maxInputTokens"),
  );
  assert.equal(messages.length, 1, wakeTexts(fx.data).join("\n"));
  assert.match(messages[0], /300000/u);
});

void test("repair sweep: git timeout at a raised ceiling sends one alert across processes and languages", async (t) => {
  const fx = await fixture(t);
  const sent = join(fx.data, "sweep-sent.jsonl");
  const trace = join(fx.data, "status-timeouts.jsonl");
  const bin = join(fx.data, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!${process.execPath}
import cp from "node:child_process";
const args = process.argv.slice(2);
if (args[0] === "status") setInterval(() => {}, 1000);
else process.exit(cp.spawnSync("/usr/bin/git", args, { stdio: "inherit" }).status ?? 1);
`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const preload = `import cp from "node:child_process"; import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const original = cp.execFile;
cp.execFile = (file, args, options, callback) => {
  if (file !== "git" || args[0] !== "status") return original(file, args, options, callback);
  fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ args, timeout: options.timeout }) + "\\n");
  return original(file, args, { ...options, timeout: options.timeout / 60 }, callback);
};
syncBuiltinESMExports();
const real = fetch;
globalThis.fetch = async (url, init) => {
  if (!String(url).includes("api.telegram.org")) return real(url, init);
  fs.appendFileSync(${JSON.stringify(sent)}, String(init?.body ?? "") + "\\n");
  return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
};`;
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    TELEGRAM_BOT_TOKEN: "123:abc",
    TELEGRAM_DIGEST_CHAT_ID: "42",
    NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(preload)}`,
  };
  const file = join(fx.data, "settings.json");
  writeFileSync(
    file,
    JSON.stringify({
      language: "ru",
      night: { gitTimeoutMs: 12_000, maxGitTimeoutMs: 24_000 },
    }),
  );
  const first = await night(fx, null, env);
  assert.equal(first.code, 1, first.stderr);
  const saved = JSON.parse(read(file)) as {
    night: { gitTimeoutMs: number };
    language: string;
  };
  assert.equal(saved.night.gitTimeoutMs, 24_000, first.stderr);
  const messages = () => wakeTexts(fx.data).map((text) => ({ text }));
  const firstMessages = messages();
  writeFileSync(file, JSON.stringify({ ...saved, language: "en" }));
  const second = await night(fx, null, {
    ...env,
    IVA_TEST_NOW: new Date(Date.parse(NOW) + 3_600_000).toISOString(),
  });
  assert.equal(second.code, 1, second.stderr);
  const all = messages();
  const calls = read(trace)
    .trim()
    .split("\n")
    .map((row) => JSON.parse(row) as { args: string[]; timeout: number });
  t.diagnostic(
    JSON.stringify({
      firstMessages,
      totalMessages: all.length,
      timeouts: calls.map((row) => row.timeout),
    }),
  );
  assert.equal(firstMessages.length, 1, JSON.stringify(firstMessages));
  assert.equal(all.length, 1, JSON.stringify(all));
  assert.match(all[0].text, /предел ожидания git = 24000/u);
  assert.match(all[0].text, /iva night set maxGitTimeoutMs/u);
  assert.deepEqual(
    calls.map((row) => row.timeout),
    [12_000, 24_000, 24_000],
  );
  assert.deepEqual(calls[0].args, calls[1].args);
  assert.equal(fx.model.prompts.length, 0);
});
