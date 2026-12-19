// TLA+ conformance: specs/BrainBackup.tla (DefaultStillBacksUp, NoRemoteWhenOff), specs/BrainOversize.tla
// Brain настоящим процессом: коммит незакоммиченного, граф ссылок, Alert о длинном CORE
// через шов Notice (без чата — строкой в журнал) и бэкап: remote, приватный remote через
// авторизованный gh, отказ с Alert без gh и при неудачном push.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import fc from "fast-check";
import { isTransientPushError, PUSH_DELAYS_MS } from "./brain.ts";

const ROOT = resolve(import.meta.dirname, "../..");

/**
 * Что Brain отдал агенту (ADR-0040: сбой получает агент, а не владелец): причины строк
 * пробуждения в data/agent-wakes/.
 */
function wakes(data: string): string[] {
  const dir = join(data, "agent-wakes");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json") && name !== ".budget.json")
    .sort()
    .map(
      (name) =>
        (
          JSON.parse(readFileSync(join(dir, name), "utf8")) as {
            reason: string;
          }
        ).reason,
    );
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

void test("Brain коммитит правку владельца, строит граф и говорит о длинном CORE", (t) => {
  const root = mkdtempSync(join(tmpdir(), "iva-brain-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [vault, data] = [join(root, "vault"), join(root, "data")];
  mkdirSync(join(vault, "cards"), { recursive: true });
  mkdirSync(data);
  writeFileSync(join(vault, "cards/a.md"), "# A\n\n[[cards/b]]\n");
  // .gitignore установки из шаблона: граф - производные данные, git его не берёт.
  copyFileSync(
    join(ROOT, "vault-template/.gitignore"),
    join(vault, ".gitignore"),
  );
  git(vault, "init", "-q");
  git(vault, "config", "user.email", "brain@example.invalid");
  git(vault, "config", "user.name", "Brain");
  git(vault, "add", "-A");
  git(vault, "commit", "-qm", "initial");
  const bare = join(root, "backup.git");
  git(root, "init", "-q", "--bare", bare);
  git(vault, "remote", "add", "origin", bare);
  writeFileSync(join(vault, "cards/b.md"), "# B\n");
  writeFileSync(join(vault, "CORE.md"), `# CORE\n\n- ${"x".repeat(5000)}\n`);
  const run = spawnSync(
    process.execPath,
    [
      "--import",
      join(ROOT, "scripts/lib/ts-esm-hooks.ts"),
      join(ROOT, "scripts/memory/brain.ts"),
    ],
    {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        ASSISTANT_VAULT_DIR: vault,
        ASSISTANT_DATA_DIR: data,
        IVA_VAULT_BACKUP: undefined,
        TELEGRAM_BOT_TOKEN: "",
        TELEGRAM_DIGEST_CHAT_ID: "",
        TELEGRAM_ALLOWED_USER_IDS: "",
      },
    },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /brain alert: CORE\.md длиннее/u);
  assert.equal(git(vault, "status", "--porcelain"), "");
  assert.ok(existsSync(join(vault, ".graph/vault-graph.json")));
  assert.equal(git(vault, "ls-files", ".graph"), "");
  assert.match(git(vault, "log", "--format=%s"), /brain: owner changes/u);
  assert.equal(git(bare, "rev-parse", "HEAD"), git(vault, "rev-parse", "HEAD"));
});

/** vault под git, data и каталог bin для двойника gh; Brain — настоящим процессом. */
function brainFixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "iva-brain-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [vault, data, bin] = ["vault", "data", "bin"].map((d) => join(root, d));
  for (const dir of [join(vault, "cards"), data, bin])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(vault, "cards/a.md"), "# A\n");
  git(vault, "init", "-q");
  git(vault, "config", "user.email", "brain@example.invalid");
  git(vault, "config", "user.name", "Brain");
  git(vault, "add", "-A");
  git(vault, "commit", "-qm", "initial");
  const gh = (script: string) => {
    writeFileSync(join(bin, "gh"), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, "gh"), 0o755);
  };
  const brain = (env: Record<string, string> = {}) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        join(ROOT, "scripts/lib/ts-esm-hooks.ts"),
        join(ROOT, "scripts/memory/brain.ts"),
      ],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          ASSISTANT_VAULT_DIR: vault,
          ASSISTANT_DATA_DIR: data,
          IVA_VAULT_BACKUP: undefined,
          TELEGRAM_BOT_TOKEN: "",
          TELEGRAM_DIGEST_CHAT_ID: "",
          TELEGRAM_ALLOWED_USER_IDS: "",
          MEMORY_SEARCH_MODE: "",
          JINA_API_KEY: "",
          DEEPINFRA_API_KEY: "",
          MEMORY_EMBED_PROVIDER: "",
          MEMORY_EMBED_URL: "",
          ...env,
        },
      },
    );
  return { root, vault, gh, brain };
}

for (const origin of [true, false]) {
  void test(`Brain: IVA_VAULT_BACKUP=off, ${origin ? "старый origin" : "без origin"} — только локальный уход (#368)`, (t) => {
    const fx = brainFixture(t);
    if (origin)
      git(fx.vault, "remote", "add", "origin", join(fx.root, "gone.git"));
    writeFileSync(join(fx.vault, "cards/b.md"), "# B\n");
    const log = join(fx.root, "remote.log");
    writeFileSync(log, "");
    fx.gh(`echo "gh $*" >> "${log}"; exit 1`);
    writeFileSync(
      join(fx.root, "bin/git"),
      `#!/bin/sh
case "$1" in
  remote|push) echo "git $*" >> "${log}" ;;
esac
PATH=${JSON.stringify(process.env.PATH ?? "")} exec git "$@"
`,
      { mode: 0o755 },
    );

    const run = fx.brain({ IVA_VAULT_BACKUP: "off" });
    assert.equal(readFileSync(log, "utf8"), "");
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /brain: .*IVA_VAULT_BACKUP=off/u);
    assert.doesNotMatch(run.stderr, /brain alert:/u);
    assert.equal(git(fx.vault, "show", "HEAD:cards/b.md"), "# B");
    assert.ok(existsSync(join(fx.vault, ".graph/vault-graph.json")));
  });
}

void test("Brain без origin и без входа gh: отказ и Alert с действием владельца (#13)", (t) => {
  const fx = brainFixture(t);
  fx.gh("exit 1");
  const run = fx.brain();
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /brain alert: .*gh auth login/u);
});

void test("Brain без origin с авторизованным gh: приватный iva-vault и push (#13)", (t) => {
  const fx = brainFixture(t);
  const bare = join(fx.root, "iva-vault.git");
  const log = join(fx.root, "gh.log");
  fx.gh(
    [
      `echo "$@" >> ${log}`,
      'if [ "$1 $2" = "repo create" ]; then',
      `  git init -q --bare ${bare} && git -C "$6" remote add origin ${bare} && git -C "$6" push -q origin HEAD`,
      "fi",
      "exit 0",
    ].join("\n"),
  );
  const run = fx.brain();
  assert.equal(run.status, 0, run.stderr);
  assert.match(
    readFileSync(log, "utf8"),
    /repo create iva-vault --private --source/u,
  );
  assert.equal(
    git(bare, "rev-parse", "HEAD"),
    git(fx.vault, "rev-parse", "HEAD"),
  );
});

void test("Brain: push не ушёл — код 1 и Alert о бэкапе", (t) => {
  const fx = brainFixture(t);
  git(fx.vault, "remote", "add", "origin", join(fx.root, "нет.git"));
  const run = fx.brain();
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /brain alert: Бэкап vault не ушёл/u);
});

/** gh-двойник: create отказывает (репозиторий есть), view отвечает видимостью. */
function existingRepo(fx: ReturnType<typeof brainFixture>, visibility: string) {
  const log = join(fx.root, "gh.log");
  fx.gh(
    [
      `echo "$@" >> ${log}`,
      'case "$1 $2" in',
      '  "repo create") exit 1 ;;',
      '  "api user") echo tester ;;',
      `  "repo view") echo ${visibility} ;;`,
      "esac",
      "exit 0",
    ].join("\n"),
  );
  // github.com-адрес уходит в локальный bare-репозиторий: сети нет.
  const bare = join(fx.root, "iva-vault.git");
  git(fx.root, "init", "-q", "--bare", bare);
  git(
    fx.vault,
    "config",
    `url.${fx.root}/.insteadOf`,
    "https://github.com/tester/",
  );
  return { bare, log };
}

void test("Brain: уже существующий iva-vault публичный — remote не добавлен, push нет, Alert (r3 #1)", (t) => {
  const fx = brainFixture(t);
  const { bare } = existingRepo(fx, "PUBLIC");
  const run = fx.brain();
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /brain alert: .*tester\/iva-vault.*не приватный/u);
  assert.equal(
    spawnSync("git", ["remote", "get-url", "origin"], { cwd: fx.vault }).status,
    2,
  );
  assert.equal(git(bare, "rev-list", "--all", "--count"), "0");
});

void test("Brain: уже существующий iva-vault приватный — origin привязан и push ушёл (r3 #1)", (t) => {
  const fx = brainFixture(t);
  const { bare, log } = existingRepo(fx, "PRIVATE");
  const run = fx.brain();
  assert.equal(run.status, 0, run.stderr);
  assert.match(
    readFileSync(log, "utf8"),
    /repo view tester\/iva-vault --json visibility/u,
  );
  assert.equal(
    git(bare, "rev-parse", "HEAD"),
    git(fx.vault, "rev-parse", "HEAD"),
  );
});

// Язык владельца, как в v0.4.8 (noticeTranslator): settings.language=en — Alert
// по-английски, каждый из трёх.
void test("Brain говорит с владельцем на его языке: без origin, неудачный push и длинный CORE", (t) => {
  const fx = brainFixture(t);
  fx.gh("exit 1");
  const data = join(fx.root, "data");
  writeFileSync(join(data, "settings.json"), '{"language":"en"}\n');
  writeFileSync(join(fx.vault, "CORE.md"), `# CORE\n\n- ${"x".repeat(5000)}\n`);
  const noRemote = fx.brain();
  assert.match(
    noRemote.stderr,
    /brain alert: Memory is not backed up: the vault has no git remote\./u,
  );
  assert.match(noRemote.stderr, /brain alert: CORE\.md is longer than/u);
  git(fx.vault, "remote", "add", "origin", join(fx.root, "нет.git"));
  const failed = fx.brain();
  assert.match(failed.stderr, /brain alert: The vault backup did not reach/u);
  assert.doesNotMatch(noRemote.stderr + failed.stderr, /[а-яё]{4}/iu);
});

// Ремонт (Sol P3): Alert о бэкапе дросселируется по стабильной сути, как в v0.4.8
// ("missing"), а не по переведённому тексту: смена языка не повторяет его раньше недели.
// Доставка настоящая до fetch: предзагрузка отвечает как Telegram и пишет тело в файл.
void test("Brain: смена языка не повторяет Alert о бэкапе раньше недели", (t) => {
  const fx = brainFixture(t);
  fx.gh("exit 1");
  const data = join(fx.root, "data");
  const sent = join(fx.root, "sent.log");
  const preload = join(fx.root, "telegram-double.mjs");
  writeFileSync(
    preload,
    `import { appendFileSync } from "node:fs";
globalThis.fetch = async (_url, init) => {
  appendFileSync(${JSON.stringify(sent)}, String(init?.body ?? "") + "\\n");
  return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
};
`,
  );
  const brain = () =>
    spawnSync(
      process.execPath,
      [
        "--import",
        join(ROOT, "scripts/lib/ts-esm-hooks.ts"),
        "--import",
        preload,
        join(ROOT, "scripts/memory/brain.ts"),
      ],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${join(fx.root, "bin")}:${process.env.PATH ?? ""}`,
          ASSISTANT_VAULT_DIR: fx.vault,
          ASSISTANT_DATA_DIR: data,
          IVA_VAULT_BACKUP: undefined,
          TELEGRAM_BOT_TOKEN: "123:abc",
          TELEGRAM_DIGEST_CHAT_ID: "42",
          TELEGRAM_ALLOWED_USER_IDS: "",
        },
      },
    );
  const alerts = () =>
    wakes(join(dirname(sent), "data")).filter((row) =>
      /gh auth login/u.test(row),
    );
  writeFileSync(join(data, "settings.json"), '{"language":"ru"}\n');
  brain();
  assert.equal(alerts().length, 1, "первый Alert доставлен");
  writeFileSync(join(data, "settings.json"), '{"language":"en"}\n');
  brain();
  assert.equal(
    alerts().length,
    1,
    "та же проблема на другом языке — без повтора",
  );
});

void test("BrainOversize: a file over 90 MB stays out of the backup and is named once; the rest is pushed", (t) => {
  const fx = brainFixture(t);
  fx.gh("exit 1");
  const bare = join(fx.root, "backup.git");
  git(fx.root, "init", "-q", "--bare", bare);
  git(fx.vault, "remote", "add", "origin", bare);
  writeFileSync(join(fx.vault, "cards/grows.md"), "# Grows\n");
  git(fx.vault, "add", "-A");
  git(fx.vault, "commit", "-qm", "grows");
  const before = git(fx.vault, "rev-parse", "HEAD:cards/grows.md");
  // Разреженные файлы: размер 91 МБ, на диске почти ничего.
  const big = join(fx.vault, "attachments/film.mp4");
  mkdirSync(join(fx.vault, "attachments"));
  execFileSync("truncate", ["-s", "91M", big]);
  execFileSync("truncate", ["-s", "91M", join(fx.vault, "cards/grows.md")]);
  writeFileSync(join(fx.vault, "cards/b.md"), "# B\n");
  const sent = join(fx.root, "sent.log");
  const preload = join(fx.root, "telegram-double.mjs");
  writeFileSync(
    preload,
    `import { appendFileSync } from "node:fs";
globalThis.fetch = async (_url, init) => {
  appendFileSync(${JSON.stringify(sent)}, String(init?.body ?? "") + "\\n");
  return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
};
`,
  );
  const chat = {
    TELEGRAM_BOT_TOKEN: "123:abc",
    TELEGRAM_DIGEST_CHAT_ID: "42",
    NODE_OPTIONS: `--import=${preload}`,
  };
  const alerts = () =>
    wakes(join(dirname(sent), "data")).filter((row) =>
      row.includes("film.mp4"),
    );

  const run = fx.brain(chat);
  assert.equal(run.status, 0, run.stderr);

  // BigNeverCommitted: ни новый файл, ни выросший не попали в коммит.
  assert.equal(git(fx.vault, "ls-files", "attachments"), "");
  // HistoryKept: прежняя версия выросшего файла осталась в бэкапе как была.
  assert.equal(git(fx.vault, "rev-parse", "HEAD:cards/grows.md"), before);
  assert.equal(git(bare, "rev-parse", "HEAD:cards/grows.md"), before);
  // OthersGo: остальное закоммичено и ушло push.
  assert.match(git(fx.vault, "ls-files", "cards"), /cards\/b\.md/u);
  assert.equal(
    git(bare, "rev-parse", "HEAD"),
    git(fx.vault, "rev-parse", "HEAD"),
  );
  // Файлы владельца на месте.
  assert.equal(statSync(big).size, 91 * 1024 * 1024);
  // SkippedIsTold: один Alert называет оба файла.
  assert.equal(alerts().length, 1, run.stderr);
  assert.match(alerts()[0], /cards\/grows\.md/u);

  // OneAlertPerSet: тот же набор следующей ночью не повторяется.
  assert.equal(fx.brain(chat).status, 0);
  assert.equal(alerts().length, 1, "the same set is not told again");
});

/** Brain с origin и двойником эмбеддингов (NODE_OPTIONS доходит до дочернего embed-index):
 * status — HTTP-код ответа провайдера. Сеть не нужна. */
function embedFixture(t: TestContext, status: number) {
  const fx = brainFixture(t);
  // .gitignore установки из шаблона: граф - производные данные, git его не берёт.
  copyFileSync(
    join(ROOT, "vault-template/.gitignore"),
    join(fx.vault, ".gitignore"),
  );
  git(fx.vault, "add", "-A");
  git(fx.vault, "commit", "-qm", "gitignore");
  const bare = join(fx.root, "backup.git");
  git(fx.root, "init", "-q", "--bare", bare);
  git(fx.vault, "remote", "add", "origin", bare);
  const calls = join(fx.root, "embed-calls.log");
  const double = join(fx.root, "embed-double.mjs");
  writeFileSync(
    double,
    `import { appendFileSync } from "node:fs";
globalThis.fetch = async (url, init) => {
  appendFileSync(${JSON.stringify(calls)}, String(url) + "\\n");
  const input = JSON.parse(String(init?.body ?? "{}")).input ?? [];
  return new Response(
    JSON.stringify({ data: input.map(() => ({ embedding: [1, 0] })) }),
    { status: ${status} },
  );
};
`,
  );
  const run = (mode: string) =>
    fx.brain({
      MEMORY_SEARCH_MODE: mode,
      JINA_API_KEY: "jina-test-key",
      NODE_OPTIONS: `--import ${double}`,
    });
  const index = join(fx.vault, ".index/embeddings.json");
  const called = () => existsSync(calls);
  const backedUp = () =>
    git(bare, "rev-parse", "HEAD") === git(fx.vault, "rev-parse", "HEAD") &&
    git(fx.vault, "status", "--porcelain") === "";
  return { run, index, called, backedUp, vault: fx.vault };
}

void test("Brain при hybrid пересобирает индекс эмбеддингов и делает бэкап", (t) => {
  const fx = embedFixture(t, 200);
  const run = fx.run("hybrid");
  assert.equal(run.status, 0, run.stderr);
  assert.ok(fx.called(), "embed-index позвал провайдера эмбеддингов");
  const { vectors } = JSON.parse(readFileSync(fx.index, "utf8")) as {
    vectors: Record<string, number[]>;
  };
  assert.deepEqual(Object.keys(vectors), ["cards/a.md"]);
  assert.ok(fx.backedUp());
  // Производный кэш в бэкап не уходит: ни в индексе, ни в истории vault.
  assert.equal(git(fx.vault, "ls-files", "--", ".index"), "");
  assert.equal(
    git(fx.vault, "ls-tree", "-r", "--name-only", "HEAD", "--", ".index"),
    "",
  );
});

void test("Brain без hybrid индекс эмбеддингов не трогает", (t) => {
  const fx = embedFixture(t, 200);
  const run = fx.run("grep");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fx.called(), false);
  assert.equal(existsSync(fx.index), false);
  assert.ok(fx.backedUp());
});

void test("Brain: провал индекса эмбеддингов — бэкап всё равно, код 1 и Alert", (t) => {
  const fx = embedFixture(t, 500);
  const run = fx.run("hybrid");
  assert.equal(run.status, 1, run.stderr);
  assert.ok(fx.called());
  assert.ok(fx.backedUp(), "провал индекса не отменяет бэкап");
  assert.match(run.stderr, /brain alert: .*эмбеддинг/u);
});

/** Brain с подставным git на пути PATH: push перехватывается сценарием, остальные команды идут в настоящий git. */
function pushFixture(t: TestContext, pushBody: string) {
  const fx = brainFixture(t);
  const bare = join(fx.root, "backup.git");
  git(fx.root, "init", "-q", "--bare", bare);
  git(fx.vault, "remote", "add", "origin", bare);
  const pushCount = join(fx.root, "push-count");
  const pushLog = join(fx.root, "push-calls.log");
  const fakeGit = join(fx.root, "bin/git");
  writeFileSync(
    fakeGit,
    [
      "#!/bin/sh",
      'if [ "$1" = "push" ]; then',
      `  n=$(($(cat "${pushCount}" 2>/dev/null || echo 0) + 1))`,
      `  echo "$n" > "${pushCount}"`,
      `  printf '%s\\n' "$*" >> "${pushLog}"`,
      pushBody,
      "fi",
      `PATH=${JSON.stringify(process.env.PATH ?? "")} exec git "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(fakeGit, 0o755);
  const sent = join(fx.root, "sent.log");
  const preload = join(fx.root, "telegram-double.mjs");
  writeFileSync(
    preload,
    `import { appendFileSync } from "node:fs";
globalThis.fetch = async (_url, init) => {
  appendFileSync(${JSON.stringify(sent)}, String(init?.body ?? "") + "\\n");
  return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
};
`,
  );
  const run = (env: Record<string, string> = {}) =>
    fx.brain({
      TELEGRAM_BOT_TOKEN: "123:abc",
      TELEGRAM_DIGEST_CHAT_ID: "42",
      NODE_OPTIONS: `--import=${preload}`,
      IVA_TEST_PUSH_DELAYS_MS: "0,0",
      ...env,
    });
  const pushCalls = () =>
    existsSync(pushLog)
      ? readFileSync(pushLog, "utf8").trim().split("\n").filter(Boolean)
      : [];
  const alerts = () => wakes(join(dirname(sent), "data"));
  return { bare, vault: fx.vault, run, pushCalls, alerts };
}

void test("Brain push: временная ошибка remote, успех на 2-й попытке — код 0, Alert нет", (t) => {
  const fx = pushFixture(
    t,
    [
      '  if [ "$n" -eq 1 ]; then',
      '    printf "%s\\n" "remote: Internal Server Error" " ! [remote rejected] HEAD -> master (Internal Server Error)" >&2',
      "    exit 1",
      "  fi",
    ].join("\n"),
  );
  const run = fx.run();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fx.pushCalls().length, 2);
  assert.deepEqual(fx.alerts(), []);
  assert.doesNotMatch(run.stderr, /backup push failed/u);
  assert.equal(
    git(fx.bare, "rev-parse", "HEAD"),
    git(fx.vault, "rev-parse", "HEAD"),
  );
});

void test("Brain push: постоянная временная ошибка — ровно 3 попытки и один Alert", (t) => {
  const fx = pushFixture(
    t,
    [
      '  printf "%s\\n" "error: RPC failed; HTTP 503 curl 22 The requested URL returned error: 503" >&2',
      "  exit 1",
    ].join("\n"),
  );
  const run = fx.run();
  assert.equal(run.status, 1, run.stderr);
  assert.equal(fx.pushCalls().length, 3);
  assert.equal(fx.alerts().length, 1);
  assert.match(fx.alerts()[0], /Бэкап vault не ушёл/u);
});

void test("Brain push: невременная ошибка (доступ) — 1 попытка и один Alert", (t) => {
  const fx = pushFixture(
    t,
    [
      '  printf "%s\\n" "git@github.com: Permission denied (publickey)." "fatal: Could not read from remote repository." >&2',
      "  exit 1",
    ].join("\n"),
  );
  const run = fx.run();
  assert.equal(run.status, 1, run.stderr);
  assert.equal(fx.pushCalls().length, 1);
  assert.equal(fx.alerts().length, 1);
  assert.match(fx.alerts()[0], /Бэкап vault не ушёл/u);
});

void test("Brain push: non-fast-forward — 1 попытка и один Alert", (t) => {
  const fx = pushFixture(
    t,
    [
      '  printf "%s\\n" " ! [rejected]        HEAD -> master (non-fast-forward)" "error: failed to push some refs" >&2',
      "  exit 1",
    ].join("\n"),
  );
  const run = fx.run();
  assert.equal(run.status, 1, run.stderr);
  assert.equal(fx.pushCalls().length, 1);
  assert.equal(fx.alerts().length, 1);
  assert.match(fx.alerts()[0], /Бэкап vault не ушёл/u);
});

void test("Brain push: временная ошибка, затем невременная — останавливается на 2-й и один Alert", (t) => {
  const fx = pushFixture(
    t,
    [
      '  if [ "$n" -eq 1 ]; then',
      '    printf "%s\\n" "fatal: the remote end hung up unexpectedly" >&2',
      "    exit 1",
      "  fi",
      '  printf "%s\\n" "remote: Repository not found." >&2',
      "  exit 1",
    ].join("\n"),
  );
  const run = fx.run();
  assert.equal(run.status, 1, run.stderr);
  assert.equal(fx.pushCalls().length, 2);
  assert.equal(fx.alerts().length, 1);
  assert.match(fx.alerts()[0], /Бэкап vault не ушёл/u);
});

void test("Brain push: две временные ошибки, успех на 3-й попытке — код 0, Alert нет", (t) => {
  const fx = pushFixture(
    t,
    [
      '  if [ "$n" -eq 1 ]; then',
      '    printf "%s\\n" "fatal: unable to access: Could not resolve host: github.com" >&2',
      "    exit 1",
      "  fi",
      '  if [ "$n" -eq 2 ]; then',
      '    printf "%s\\n" "fatal: index-pack failed" >&2',
      "    exit 1",
      "  fi",
    ].join("\n"),
  );
  const run = fx.run({ IVA_TEST_PUSH_DELAYS_MS: "5,10" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fx.pushCalls().length, 3);
  assert.deepEqual(fx.alerts(), []);
  assert.match(run.stderr, /waiting 5ms/u);
  assert.match(run.stderr, /waiting 10ms/u);
  assert.doesNotMatch(run.stderr, /backup push failed/u);
  assert.equal(
    git(fx.bare, "rev-parse", "HEAD"),
    git(fx.vault, "rev-parse", "HEAD"),
  );
});

void test("Brain push: невременная ошибка с именем remote 'connection reset.git' (non-fast-forward) — 1 попытка и один Alert", (t) => {
  const fx = brainFixture(t);
  const branch = git(fx.vault, "branch", "--show-current");
  const bare = join(fx.root, "connection reset.git");
  const other = join(fx.root, "other");
  mkdirSync(other, { recursive: true });
  git(fx.root, "init", "-q", "--bare", bare);
  git(fx.vault, "remote", "add", "origin", bare);
  git(other, "init", "-q", "-b", branch);
  git(other, "config", "user.email", "brain@example.invalid");
  git(other, "config", "user.name", "Brain");
  writeFileSync(join(other, "other.md"), "# Other\n");
  git(other, "add", "-A");
  git(other, "commit", "-qm", "other");
  git(other, "remote", "add", "origin", bare);
  git(other, "push", "-q", "origin", "HEAD");
  git(fx.vault, "fetch", "-q", "origin");

  const pushLog = join(fx.root, "push-calls.log");
  const fakeGit = join(fx.root, "bin/git");
  writeFileSync(
    fakeGit,
    [
      "#!/bin/sh",
      'if [ "$1" = "push" ]; then',
      `  printf '%s\\n' "$*" >> ${JSON.stringify(pushLog)}`,
      "fi",
      `PATH=${JSON.stringify(process.env.PATH ?? "")} exec git "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(fakeGit, 0o755);

  const sent = join(fx.root, "sent.log");
  const preload = join(fx.root, "telegram-double.mjs");
  writeFileSync(
    preload,
    `import { appendFileSync } from "node:fs";
globalThis.fetch = async (_url, init) => {
  appendFileSync(${JSON.stringify(sent)}, String(init?.body ?? "") + "\\n");
  return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
};
`,
  );

  const run = fx.brain({
    TELEGRAM_BOT_TOKEN: "123:abc",
    TELEGRAM_DIGEST_CHAT_ID: "42",
    NODE_OPTIONS: `--import=${preload}`,
    IVA_TEST_PUSH_DELAYS_MS: "2,4",
  });
  const pushCalls = readFileSync(pushLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  const alerts = wakes(join(dirname(sent), "data"));

  assert.equal(run.status, 1, run.stderr);
  assert.equal(pushCalls.length, 1, run.stderr);
  assert.equal(alerts.length, 1, run.stderr);
  assert.match(alerts[0], /Бэкап vault не ушёл/u);
  assert.doesNotMatch(run.stderr, /transient error|waiting/u);
});

void test("Brain push: отсутствующий remote 'connection reset.git' — 1 попытка и один Alert", (t) => {
  const fx = brainFixture(t);
  git(
    fx.vault,
    "remote",
    "add",
    "origin",
    join(fx.root, "missing", "connection reset.git"),
  );
  const pushLog = join(fx.root, "push-calls.log");
  const fakeGit = join(fx.root, "bin/git");
  writeFileSync(
    fakeGit,
    [
      "#!/bin/sh",
      'if [ "$1" = "push" ]; then',
      `  printf '%s\\n' "$*" >> ${JSON.stringify(pushLog)}`,
      "fi",
      `PATH=${JSON.stringify(process.env.PATH ?? "")} exec git "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(fakeGit, 0o755);

  const sent = join(fx.root, "sent.log");
  const preload = join(fx.root, "telegram-double.mjs");
  writeFileSync(
    preload,
    `import { appendFileSync } from "node:fs";
globalThis.fetch = async (_url, init) => {
  appendFileSync(${JSON.stringify(sent)}, String(init?.body ?? "") + "\\n");
  return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
};
`,
  );

  const run = fx.brain({
    TELEGRAM_BOT_TOKEN: "123:abc",
    TELEGRAM_DIGEST_CHAT_ID: "42",
    NODE_OPTIONS: `--import=${preload}`,
    IVA_TEST_PUSH_DELAYS_MS: "2,4",
  });
  const pushCalls = readFileSync(pushLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  const alerts = wakes(join(dirname(sent), "data"));

  assert.equal(run.status, 1, run.stderr);
  assert.equal(pushCalls.length, 1, run.stderr);
  assert.equal(alerts.length, 1, run.stderr);
  assert.match(alerts[0], /Бэкап vault не ушёл/u);
  assert.doesNotMatch(run.stderr, /transient error|waiting/u);
});

void test("Brain push: отсутствующий remote с апострофом 'owner's connection reset.git' — 1 попытка и один Alert", (t) => {
  const fx = brainFixture(t);
  git(
    fx.vault,
    "remote",
    "add",
    "origin",
    join(fx.root, "missing", "owner's connection reset.git"),
  );
  const pushLog = join(fx.root, "push-calls.log");
  const fakeGit = join(fx.root, "bin/git");
  writeFileSync(
    fakeGit,
    [
      "#!/bin/sh",
      'if [ "$1" = "push" ]; then',
      `  printf '%s\\n' "$*" >> ${JSON.stringify(pushLog)}`,
      "fi",
      `PATH=${JSON.stringify(process.env.PATH ?? "")} exec git "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(fakeGit, 0o755);

  const sent = join(fx.root, "sent.log");
  const preload = join(fx.root, "telegram-double.mjs");
  writeFileSync(
    preload,
    `import { appendFileSync } from "node:fs";
globalThis.fetch = async (_url, init) => {
  appendFileSync(${JSON.stringify(sent)}, String(init?.body ?? "") + "\\n");
  return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
};
`,
  );

  const run = fx.brain({
    TELEGRAM_BOT_TOKEN: "123:abc",
    TELEGRAM_DIGEST_CHAT_ID: "42",
    NODE_OPTIONS: `--import=${preload}`,
    IVA_TEST_PUSH_DELAYS_MS: "2,4",
  });
  const pushCalls = readFileSync(pushLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  const alerts = wakes(join(dirname(sent), "data"));

  assert.equal(run.status, 1, run.stderr);
  assert.equal(pushCalls.length, 1, run.stderr);
  assert.equal(alerts.length, 1, run.stderr);
  assert.match(alerts[0], /Бэкап vault не ушёл/u);
  assert.doesNotMatch(run.stderr, /transient error|waiting/u);
});

void test("Brain push: Permission denied с адресом remote (учётные данные, апостроф, скобки, кавычки) — 1 попытка и один Alert", (t) => {
  const remoteWithCreds = `https://user:secret@example.invalid/owner's (HTTP 503) "connection reset".git`;
  const remoteNoCreds = `https://example.invalid/owner's (HTTP 503) "connection reset".git`;
  const fx = pushFixture(
    t,
    [
      `  printf "%s\\n" ${JSON.stringify(`${remoteNoCreds}: Permission denied (publickey).`)} ${JSON.stringify(`fatal: unable to access '${remoteNoCreds}/': The requested URL returned error: 403`)} "fatal: Could not read from remote repository." >&2`,
      "  exit 1",
    ].join("\n"),
  );
  git(fx.vault, "remote", "set-url", "origin", remoteWithCreds);
  const run = fx.run({ IVA_TEST_PUSH_DELAYS_MS: "2,4" });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(fx.pushCalls().length, 1, run.stderr);
  assert.equal(fx.alerts().length, 1, run.stderr);
  assert.match(fx.alerts()[0], /Бэкап vault не ушёл/u);
  assert.doesNotMatch(run.stderr, /transient error|waiting/u);
});

void test("Brain push: настоящий bare remote с pre-receive Internal Server Error на 1-й попытке — успех на 2-й, Alert нет", (t) => {
  const fx = brainFixture(t);
  const bare = join(fx.root, "connection reset.git");
  git(fx.root, "init", "-q", "--bare", bare);
  const marker = join(fx.root, "hook-failed-once");
  const hook = join(bare, "hooks/pre-receive");
  writeFileSync(
    hook,
    [
      "#!/bin/sh",
      `if [ ! -f ${JSON.stringify(marker)} ]; then`,
      `  : > ${JSON.stringify(marker)}`,
      '  echo "Internal Server Error" >&2',
      "  exit 1",
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(hook, 0o755);
  git(fx.vault, "remote", "add", "origin", bare);

  const pushLog = join(fx.root, "push-calls.log");
  const fakeGit = join(fx.root, "bin/git");
  writeFileSync(
    fakeGit,
    [
      "#!/bin/sh",
      'if [ "$1" = "push" ]; then',
      `  printf '%s\\n' "$*" >> ${JSON.stringify(pushLog)}`,
      "fi",
      `PATH=${JSON.stringify(process.env.PATH ?? "")} exec git "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(fakeGit, 0o755);

  const sent = join(fx.root, "sent.log");
  const preload = join(fx.root, "telegram-double.mjs");
  writeFileSync(
    preload,
    `import { appendFileSync } from "node:fs";
globalThis.fetch = async (_url, init) => {
  appendFileSync(${JSON.stringify(sent)}, String(init?.body ?? "") + "\\n");
  return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
};
`,
  );

  const run = fx.brain({
    TELEGRAM_BOT_TOKEN: "123:abc",
    TELEGRAM_DIGEST_CHAT_ID: "42",
    NODE_OPTIONS: `--import=${preload}`,
    IVA_TEST_PUSH_DELAYS_MS: "2,4",
  });
  const pushCalls = readFileSync(pushLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  const alerts = wakes(join(dirname(sent), "data"));

  assert.equal(run.status, 0, run.stderr);
  assert.equal(pushCalls.length, 2, run.stderr);
  assert.deepEqual(alerts, []);
  assert.equal(
    git(bare, "rev-parse", "HEAD"),
    git(fx.vault, "rev-parse", "HEAD"),
  );
});

void test("Brain push: классификатор временных ошибок и паузы по умолчанию (property)", () => {
  assert.deepEqual(PUSH_DELAYS_MS, [30_000, 120_000]);
  const seed = Number(process.env.IVA_TEST_SEED ?? 20261125);
  const safeNoise = fc
    .string({ minLength: 0, maxLength: 40 })
    .filter((s) => !/[\r\n'"]/u.test(s) && !isTransientPushError(s));
  const transientToken = fc.oneof(
    fc.integer({ min: 500, max: 599 }).map((code) => `HTTP ${code}`),
    fc.integer({ min: 500, max: 599 }).map((code) => `HTTP/2 ${code}`),
    fc
      .integer({ min: 500, max: 599 })
      .map((code) => `The requested URL returned error: ${code}`),
    fc.constantFrom(
      "remote: Internal Server Error",
      "fatal: index-pack failed",
      "Could not resolve host: github.com",
      "Connection timed out",
      "Recv failure: Connection reset by peer",
      "fatal: early EOF",
      "fatal: the remote end hung up unexpectedly",
      "502 Bad Gateway",
      "503 Service Unavailable",
      "504 Gateway Timeout",
    ),
  );
  const transientPhrase = fc.oneof(
    fc.integer({ min: 500, max: 599 }).map((code) => `HTTP ${code}`),
    fc.constantFrom(
      "Internal Server Error",
      "Bad Gateway",
      "Service Unavailable",
      "Gateway Timeout",
      "index-pack failed",
      "Could not resolve host",
      "Connection timed out",
      "Connection reset",
      "early EOF",
      "The remote end hung up",
    ),
  );
  fc.assert(
    fc.property(
      safeNoise,
      transientToken,
      safeNoise,
      fc.boolean(),
      (pre, token, post, upper) => {
        const msg = `${pre}\n${upper ? token.toUpperCase() : token.toLowerCase()}\n${post}`;
        assert.equal(isTransientPushError(msg), true);
      },
    ),
    { seed, numRuns: 100 },
  );

  // Реальная диагностика в [remote rejected] (...), fatal: unable to access '...': <err> и после \r прогресса
  fc.assert(
    fc.property(transientPhrase, (phrase) => {
      assert.equal(
        isTransientPushError(
          `To /tmp/backup.git\n ! [remote rejected] HEAD -> master (${phrase})\nerror: failed to push some refs to '/tmp/backup.git'`,
        ),
        true,
      );
      assert.equal(
        isTransientPushError(
          `fatal: unable to access 'https://github.com/u/iva-vault.git/': ${phrase}`,
        ),
        true,
      );
      assert.equal(
        isTransientPushError(
          `remote: Counting objects: 100% (3/3), done.\rremote: ${phrase}\n`,
        ),
        true,
      );
    }),
    { seed, numRuns: 100 },
  );

  // Токены временного сбоя в адресе remote (с любыми кавычками, апострофами, скобками,
  // учётными данными и схемами), в ref или hint не считаются временной ошибкой.
  const arbitraryNoise = fc.string({
    unit: fc.constantFrom(
      "a",
      "b",
      " ",
      "'",
      '"',
      "(",
      ")",
      "[",
      "]",
      ":",
      "%",
      "-",
      "_",
    ),
    minLength: 0,
    maxLength: 8,
  });
  const punctuation = fc.oneof(
    fc.constantFrom(
      "owner's ",
      "'single' ",
      '"double" ',
      "(parens) ",
      "[brackets] ",
      "a': ",
      'owner\'s (x) "y" ',
      "",
    ),
    arbitraryNoise,
  );
  const remoteKind = fc.constantFrom(
    "local",
    "file",
    "https",
    "https-creds",
    "ssh-creds",
    "scp",
  );
  fc.assert(
    fc.property(
      transientPhrase,
      punctuation,
      punctuation,
      remoteKind,
      (phrase, prePunct, postPunct, kind) => {
        const segment = `${prePunct}${phrase}${postPunct}`.trim();
        const remote =
          kind === "local"
            ? `/tmp/missing/${segment}.git`
            : kind === "file"
              ? `file:///tmp/missing/${segment}.git`
              : kind === "https"
                ? `https://example.invalid/u/${segment}.git`
                : kind === "https-creds"
                  ? `https://user:sec'ret@example.invalid/u/${segment}.git`
                  : kind === "ssh-creds"
                    ? `ssh://git:tok@example.invalid/u/${segment}.git`
                    : `git@example.invalid:u/${segment}.git`;
        const displayed =
          kind === "file"
            ? `/tmp/missing/${segment}.git`
            : kind === "https-creds"
              ? `https://example.invalid/u/${segment}.git`
              : kind === "ssh-creds"
                ? `ssh://example.invalid/u/${segment}.git`
                : remote;
        const permanentOutputs = [
          [
            `To ${displayed}`,
            " ! [rejected]        HEAD -> master (non-fast-forward)",
            `error: failed to push some refs to '${displayed}'`,
            `hint: Updates were rejected (${phrase})`,
          ].join("\n"),
          `fatal: '${displayed}' does not appear to be a git repository\nfatal: Could not read from remote repository.`,
          `${displayed}: Permission denied (publickey).\nfatal: Could not read from remote repository.`,
          `fatal: could not open '${displayed}/objects': Permission denied`,
          `fatal: unable to access '${displayed}/': The requested URL returned error: 403`,
          `To ${displayed}\n ! [remote rejected] HEAD -> ${phrase.replace(/\s+/gu, "-")} (pre-receive hook declined)\nerror: failed to push some refs to '${displayed}'`,
        ];
        for (const output of permanentOutputs) {
          assert.equal(isTransientPushError(output, [remote]), false, output);
        }
        // Даже без передачи remoteUrls известные постоянные строки с апострофом не дают ложный повтор
        assert.equal(
          isTransientPushError(
            `fatal: '/tmp/missing/owner's ${phrase}.git' does not appear to be a git repository\nfatal: Could not read from remote repository.`,
          ),
          false,
        );
        // Настоящая временная ошибка на том же remote остаётся временной
        assert.equal(
          isTransientPushError(
            `remote: Internal Server Error\nTo ${displayed}\n ! [remote rejected] HEAD -> master (Internal Server Error)\nerror: failed to push some refs to '${displayed}'`,
            [remote],
          ),
          true,
        );
        assert.equal(
          isTransientPushError(
            `fatal: unable to access '${displayed}/': The requested URL returned error: 503`,
            [remote],
          ),
          true,
        );
      },
    ),
    { seed, numRuns: 100 },
  );

  const permanentToken = fc.oneof(
    fc.integer({ min: 400, max: 499 }).map((code) => `HTTP ${code}`),
    fc
      .integer({ min: 400, max: 499 })
      .map((code) => `The requested URL returned error: ${code}`),
    fc.constantFrom(
      "Permission denied (publickey)",
      "Authentication failed",
      "Repository not found",
      "! [rejected] HEAD -> master (non-fast-forward)",
      "! [rejected] HEAD -> master (fetch first)",
      "remote: error: File big.bin is 500.00 MB; exceeds GitHub file size limit",
      "500abcd..599ef01",
      "git push failed",
    ),
  );
  fc.assert(
    fc.property(safeNoise, permanentToken, safeNoise, (pre, token, post) => {
      const msg = `${pre} ${token} ${post}`;
      assert.equal(isTransientPushError(msg), false);
    }),
    { seed, numRuns: 100 },
  );
});
