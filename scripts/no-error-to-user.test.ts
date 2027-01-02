// Охрана инварианта ADR-0040 (владелец 19.12.2026, W1896/W1897): ни одна ошибка не доходит до
// пользователя — её получает и решает агент. Модель — specs/NoErrorToUser.tla.
//
// Три части. Перечень: каждый файл, где код сам говорит в Telegram (примитивы ниже), назван
// здесь со своим классом; новый такой файл красный, пока его не назовут и не решат, не пишет ли
// он пользователю ошибку. Смысл: каждый текст для пользователя читается целиком, и слово сбоя в
// нём («не удалось», «ошибка», «failed», «Починить», «Повторить»…) красное в любом файле, кроме
// названных ниже файлов, чей текст читает модель или терминал (W1897/W1900). Поведение: каждый
// переведённый путь ошибки будит агента и ничего не шлёт пользователю, а когда Ива сама не может
// работать, пользователь получает только просьбу о действии — регрессия снова красная.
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
import ts from "typescript";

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
 * - unreachable: Ива сама не может работать (вход в модель, лимит, сторож, мост не доставляет
 *   в eve) — владельцу только просьба о действии без текста ошибки, ошибка — агенту (W1900);
 * - screen: ответ экрана на нажатие или команду владельца (меню, мастера, /stop, /update): сбой
 *   экрана — агенту (wakeOnScreenFailure), экран без текста сбоя (W1897);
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
  "scripts/lib/confetti.ts": "screen",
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
  // Экраны, вход в модель, мост и сторож писали пользователю текст сбоя (0.5.22; W1897, W1900).
  "Не удалось получить обновление",
  "Не удалось собрать Iva",
  "Повторить: /update",
  "Мост Iva не может доставить в eve",
  "Сброс диалога всё ещё заблокирован",
  "Не получилось обработать сообщение",
  "Как починить:",
  "Ива не проснулась разобрать провал",
  "Не всё получилось:",
  "Не удалось сохранить .env",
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

// ── По смыслу: текст для пользователя не говорит о сбое (W1897, W1900) ─────────────────────
// Слово сбоя в строке, которую увидит пользователь, — красное, где бы строка ни жила. Текст для
// пользователя — строка на русском или аргумент перевода (tr, T, pick…); журнал, Error и
// throw не в счёт. Ниже — файлы, чей текст читает не пользователь, а модель или терминал.
const FAILURE_WORDS =
  /не удал|не получил|не вышло|не всё получилось|ошибк|сбо[йея]|(?<![а-яё])упал|не смогл|не смог(?![а-яё])|поломк|почин|не могу(?![а-яё])|не может(?![а-яё])|не выполнен|не выполнил|не записал|не разобран|не завершил|завершилась с|заблокирован|истёк|не принимается|не читается|не открывается|повторить|не готов|не стартует|недоступ(?:ен|на|но|ны)(?![а-яё])|нет на диске|не ответил|не найден|не авторизован|\bnot found\b|\bmissing\b|did not answer|didn['’]t answer|\bnot authori[sz]ed\b|\bnot signed in\b|\bnot ready\b|\bunreadable\b|\bfailed\b|\bfailure\b|\berror\b|couldn['’]?t|could not|can['’]t\b|cannot|broke|crash|stack trace/iu;
// Команда терминала, путь или имя переменной окружения в тексте для пользователя: владелец
// получает просьбу словами и путь кнопками (/menu → Модель), а не команду (W1900, решение pi
// 19.12.2026). Команда и причина уходят агенту строкой пробуждения.
const COMMAND_WORDS =
  /claude auth|agy acp|(?<![\w/-])iva [a-z][a-z-]*\b|npm (?:run|install|i)\b|journalctl|systemctl|launchctl|\b(?:git|gh|curl|wget|bash|sudo|tail)\s+-{0,2}[a-z]|\|\s*(?:ba|z)?sh\b|\.env\b|\.iva-dev|PATH:|\b[A-Z][A-Z0-9]*_[A-Z0-9_]{3,}\b/u;
// Путь или имя файла в тексте для пользователя: `data/plugin-data/x`, `vault/core-interview.md`,
// `~/Library/Logs/…`, `config.json`. Владелец не ходит по диску сервера — путь и файл знает
// агент (W1900, ACCEPT-0525). Команда меню `/menu` и ссылка `https://` — не путь.
// Путь — от `~/`, `./`, корня с двумя частями или три части через `/`; одна черта («H1/H2»,
// «вкл/выкл», `${a}/${b}`) — не путь.
const PATH_WORDS =
  /(?:^|[\s(«"'`])(?:~|\.{1,2})\/[\w.<>…-]|(?:^|[\s(«"'`])\/[\w.-]+\/[\w.<>…-]|(?<![\w.:/…-])(?:[\w.<>-]*[A-Za-z][\w.<>-]*\/){2,}|\b[\w-]+\.(?:json|jsonl|md|env|log|ts|mjs|js|ya?ml|sh|txt|sqlite|db|toml|service|plist)\b/u;
// Подстановка причины в текст для пользователя: `${status.hint}`, `${String(error)}`,
// `${failure.reason}` — сырой текст сбоя, которого словарь в шаблоне не видит (ACCEPT-0523).
// Помощник, который сам собирает команду или путь (`logHint` — `journalctl …` или путь журнала,
// `repairInstructions` — команда установщика), тоже подстановка причины (ACCEPT-0525).
const CAUSE_SUBSTITUTION =
  /(?:^|[.(\s?!])(?:hint|reason|error|err|message|stderr|cause|detail)\b|\b(?:logHint|logTail|repairInstructions|REPAIR_COMMAND)\b/u;
const QUIET_CALL =
  /(?:^|\.)(?:log|logImpl|safeLog|warn|debug|error|info|trace)\??$|^console\.|Error$/u;
const TRANSLATE_CALL = /(?:^|\.)(?:tr|T|trImpl|pick|translate)$/u;

/** Чей текст со словами сбоя законен: модель (`agent`) или терминал и браузер (`terminal`). */
const FAILURE_TEXT_READERS: Readonly<Record<string, string>> = {
  "agent/tools/": "agent: a tool result goes back to the model",
  "scripts/cli/": "terminal: iva commands on the server",
  "scripts/setup/": "terminal: the installer",
  "agent/lib/agent-wake-store.ts": "agent: the wake prompt",
  "agent/lib/open-failures.ts":
    "agent: the open failures block of the wake turn",
  "agent/lib/repeat-guard.ts": "agent: the repeat guard hint",
  "agent/lib/telegram-media.ts":
    "agent: a media failure goes into the model context",
  "agent/lib/vault-commit.ts":
    "agent: the commit reason for tools and the night journal",
  "agent/lib/vault-error.ts": "agent: tool results and instructions",
  "agent/lib/memory-night-constants.ts":
    "agent: night limit notes go into the night wake",
  "agent/lib/helper-tool.ts": "agent: a tool result",
  "agent/lib/helper-tick.ts": "agent: the helper outcome the model reads",
  // Сбой хода будит агента (notifyTelegramFailure); пользователю отсюда идёт только правило
  // входа, а его текст — agent/lib/model-auth.ts. RETRY_LABEL узнаёт тапы старых сообщений.
  "agent/lib/error-humanizer.ts":
    "unsent: only the login rule reaches the user, its text is model-auth.ts",
  "scripts/lib/job-wake.ts": "agent: the job wake prompt",
  "scripts/lib/reminder-turn.ts": "agent: the wake reason of a reminder turn",
  "scripts/lib/deferred-command.ts":
    "agent: the deferred command outcome prompt",
  "scripts/lib/rollup-attempts.ts":
    "agent: the night Alert goes to the wake (night.ts notify)",
  "scripts/memory/brain.ts": "agent: Brain Alerts wake the agent",
  "scripts/memory/night-call.ts": "agent: the retry prompt of the night model",
  "scripts/memory/night.ts":
    "agent: night Alerts wake the agent (notify); the Report text is notice-policy.ts",
  "scripts/lib/codex-oauth.ts":
    "terminal: the browser page of the sign-in callback",
  "scripts/memory/night-periods.ts":
    "agent: period problems go into the night wake (night:report-problems)",
  "scripts/lib/ports.ts":
    "terminal: the port holder in the doctor and update output",
  "scripts/lib/marketplace.ts":
    "terminal: `iva plugin` refusals; a menu run hands its output to the agent (menu/plugins.ts wakeOnScreenFailure)",
};
// Строки в файлах для пользователя, которым слово сбоя, команда или подстановка законны:
// файл, часть строки (или текст подстановки) и кто её читает.
const NAMED_TEXTS: readonly (readonly [string, string, string])[] = [
  [
    "scripts/lib/notice-policy.ts",
    "Iva switched the userbot off",
    "agent: update-finish.ts alertOwnerOnce wakes the agent",
  ],
  [
    "scripts/lib/notice-policy.ts",
    "data/custom",
    "agent: the stock build Alert, update-finish.ts alertOwnerOnce wakes the agent",
  ],
  [
    "scripts/lib/update-check.ts",
    "REPAIR_COMMAND",
    "owner: the one exception of ADR-0040 — an updater too old to update itself; Iva cannot do it, the installer command goes char for char, with no file name and no failure text",
  ],
  [
    "scripts/lib/notice-policy.ts",
    "iva plugin update",
    "agent: the plugins-off Alert, update-finish.ts alertOwnerOnce wakes the agent; the terminal reads it in the update output",
  ],
  [
    "agent/connections/telegram-userbot.ts",
    "iva userbot setup",
    "agent: the reason the model reads when the userbot connection is not set up",
  ],
  [
    "scripts/lib/core-interview.ts",
    "vault/CORE.md",
    "agent: the distill message the model reads and acts on with its tools",
  ],
  [
    "scripts/lib/menu/plugins.ts",
    "hint",
    "owner: the example value from the plugin field placeholder",
  ],
  [
    "agent/lib/colleague-tool.ts",
    "MODEL_PROVIDER_NAMES",
    "agent: the tool schema the model reads",
  ],
  [
    "agent/lib/colleague-tool.ts",
    "t.me/newbot",
    "agent: the tool description the model reads",
  ],
  [
    "scripts/lib/live-codex-auth.ts",
    "iva login",
    "terminal: the developer live turn",
  ],
];

function readerOf(file: string): string | undefined {
  return Object.entries(FAILURE_TEXT_READERS).find(([path]) =>
    path.endsWith("/") ? file.startsWith(path) : file === path,
  )?.[1];
}

function userTextsWithFailureWords(file: string): string[] {
  const source = readFileSync(join(ROOT, file), "utf8");
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    let text: string | null = null;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      text = node.text;
    else if (ts.isTemplateExpression(node))
      text = [
        node.head.text,
        ...node.templateSpans.map((span) => span.literal.text),
      ].join("…");
    if (text !== null) {
      let quiet = false;
      let translated = false;
      for (
        let up: ts.Node | undefined = node.parent, depth = 0;
        up && depth < 6;
        up = up.parent, depth++
      ) {
        if (
          ts.isImportDeclaration(up) ||
          ts.isExportDeclaration(up) ||
          ts.isThrowStatement(up)
        ) {
          quiet = true;
          break;
        }
        if (ts.isCallExpression(up) || ts.isNewExpression(up)) {
          const callee = up.expression.getText(tree);
          if (QUIET_CALL.test(callee)) {
            quiet = true;
            break;
          }
          if (TRANSLATE_CALL.test(callee)) translated = true;
        }
      }
      const forUser = !quiet && (translated || /[А-Яа-яЁё]/u.test(text));
      const source = node.getText(tree);
      const named = (part: string) =>
        NAMED_TEXTS.some(
          ([path, allowed]) => path === file && part.includes(allowed),
        );
      const substitutions = ts.isTemplateExpression(node)
        ? node.templateSpans
            .map((span) => span.expression.getText(tree))
            .filter((expr) => CAUSE_SUBSTITUTION.test(expr) && !named(expr))
        : [];
      const kinds = forUser
        ? [
            FAILURE_WORDS.test(text) && !named(source) ? "failure word" : "",
            COMMAND_WORDS.test(text) && !named(source) ? "command" : "",
            PATH_WORDS.test(text) && !named(source) ? "path" : "",
            ...substitutions.map((expr) => `cause \${${expr}}`),
          ].filter(Boolean)
        : [];
      if (kinds.length > 0)
        hits.push(
          `${file}:${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1}: [${kinds.join(", ")}] ${text.replace(/\s+/gu, " ").slice(0, 160)}`,
        );
      if (ts.isTemplateExpression(node)) {
        for (const span of node.templateSpans) visit(span.expression);
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return hits;
}

void test("no text for the user speaks of a failure: an error goes to the agent, the user gets the outcome or a request for action", () => {
  const files = ["agent", "scripts", "packages"].flatMap(sourceFiles);
  const hits = files
    .filter((file) => readerOf(file) === undefined)
    .flatMap(userTextsWithFailureWords);
  assert.deepEqual(
    hits,
    [],
    "a text for the user names a failure, a terminal command or a raw cause: give the error to the agent (wakeAgent / wakeOnScreenFailure) and show the outcome, or ask for exactly the owner's step in words and menu buttons (W1900)",
  );
  // Названный файл без слов сбоя — запись устарела: её надо убрать, чтобы перечень не прятал ничего лишнего.
  const stale = Object.keys(FAILURE_TEXT_READERS).filter(
    (path) =>
      !files.some(
        (file) =>
          (path.endsWith("/") ? file.startsWith(path) : file === path) &&
          userTextsWithFailureWords(file).length > 0,
      ),
  );
  assert.deepEqual(
    stale,
    [],
    "a named reader file has no failure words any more: drop it",
  );
  const unused = NAMED_TEXTS.filter(
    ([path, part]) => !readFileSync(join(ROOT, path), "utf8").includes(part),
  );
  assert.deepEqual(unused, [], "a named text is gone from its file: drop it");
});

void test("the meaning guard catches a failure word in a text for the user", () => {
  for (const line of [
    "Не удалось сохранить .env: EACCES",
    "⚠️ Мост Iva не может доставить в eve: HTTP 401",
    "Couldn't restart (systemctl).",
    "Ключ провайдера не принимается",
    "Вход Ивы в Claude истёк",
    "Ход упал: terminated",
    "Повторить",
    "Не смог удалить сообщение",
    "Ива зовёт CLI claude на этом же сервере, а он ещё не готов",
    "с таким значением Ива не стартует",
    "Список недоступен",
    "Claude Code CLI not found (PATH: /usr/bin)",
    "Claude Code CLI is not signed in",
    "the CLI is not ready",
  ])
    assert.match(line, FAILURE_WORDS, line);
  for (const line of [
    "Нужно снова войти в Claude: выполните `claude auth login`.",
    "выполни на сервере iva doctor",
    "Сначала выполни iva config",
    "поправь ASSISTANT_VAULT_DIR в настройках",
    "⚠️ В .env стоит TELEGRAM_RICH_REPLIES=maybe",
    "обновляйся через git, собирай `npm run build`",
    "Запускаю вход в Google через agy acp --login…",
  ])
    assert.match(line, COMMAND_WORDS, line);
  for (const line of [
    "Нужно снова войти в Claude на машине, где стоит Ива, затем напишите мне любое сообщение.",
    "Нужен один шаг: открой /menu → Система → Обслуживание → Доктор.",
    "Нужен новый ключ API: замените его в /menu → Модель.",
  ])
    assert.doesNotMatch(line, COMMAND_WORDS, line);
  for (const expr of [
    "escapeRichText(status.hint)",
    "String(error)",
    "failure.reason",
    "e.message",
  ])
    assert.match(expr, CAUSE_SUBSTITUTION, expr);
  for (const expr of ["cliName", "escapeRichText(label)", "version", "count"])
    assert.doesNotMatch(expr, CAUSE_SUBSTITUTION, expr);
  for (const line of [
    "Нужно снова войти в Claude: выполните `claude auth login`.",
    "Вернусь, когда восстановится лимит модели.",
    "Занялась этим — отвечу в чате.",
    "Сейчас ничего не выполняется.",
  ])
    assert.doesNotMatch(line, FAILURE_WORDS, line);
});

void test("the guard catches the commands, paths, failure words and helpers left on the menu screens in 0.5.25 (ACCEPT-0525)", () => {
  for (const line of [
    "Папки плагина нет на диске. Запусти `iva plugin sync`.",
    "Запусти `iva userbot diagnose --json` для точной диагностики.",
    "⏳ Всё ещё идёт — смотри: journalctl --user -u iva-brain.service -n 50",
    "Откройте терминал на сервере и выполните: curl -fsSL https://example.org/repair.sh | bash",
    "коммит незакоммиченного → граф ссылок → git push",
  ])
    assert.match(line, COMMAND_WORDS, line);
  for (const line of [
    "Ответы сохранены в vault/core-interview.md.",
    "Его данные в data/plugin-data/demo сохранятся.",
    "смотри: ~/Library/Logs/Iva/iva-brain.out.log",
    "Сохранено в config.json.",
    "Пришли client_secret.json текстом.",
  ])
    assert.match(line, PATH_WORDS, line);
  for (const line of [
    "/menu → Модель → Войти",
    "Compiled Truth не принимает H1/H2",
    "переключатель вкл/выкл",
    "🎭 Характер · …/…",
    "Создай приложение на https://my.telegram.org/apps",
    "нужен раздел installed/web",
    "Файл клиента Google на месте.",
  ])
    assert.doesNotMatch(line, PATH_WORDS, line);
  for (const line of [
    "Папки плагина нет на диске.",
    "Сервис активен, но health endpoint не ответил.",
    "CLI `gws` не найден на сервере.",
    "gws ещё не авторизован.",
    "Plugin folder is missing on disk.",
    "its health endpoint did not answer",
  ])
    assert.match(line, FAILURE_WORDS, line);
  for (const expr of ["logHint(MEM_UNIT)", "repairInstructions(locale)"])
    assert.match(expr, CAUSE_SUBSTITUTION, expr);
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
  const tick = readFileSync(join(ROOT, "scripts/proactive/tick.ts"), "utf8");
  assert.doesNotMatch(
    tick,
    /Failures of the last 24 hours|turnFailures/u,
    "the Insight prompt carries no failures: its answer goes to the owner (W1897)",
  );
  const blockTurn = readFileSync(
    join(ROOT, "agent/instructions/40-open-failures.ts"),
    "utf8",
  );
  assert.match(
    blockTurn,
    /if \(!isAgentWakeTurn\(ctx\)\) return null;/u,
    "the open failures block comes only in a wake turn (W1897)",
  );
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
  // W1900: экран — исход и обещание, без «Не удалось собрать Iva» и «Повторить».
  for (const body of bodies) assert.doesNotMatch(body, FAILURE_WORDS);
  assert.match(bodies.at(-1) ?? "", /0\.5\.20/u);
});

// ── Ива сама не может работать: только просьба о действии (W1900) ──────────────────────────
// Слова владельца 19.12.2026 (W1900, ответ на «Решения владельцу» 0.5.21): «Тебе только просьба о
// действии» — например, «нужно снова войти в Claude» или «вернусь, когда восстановится лимит».

const { modelAuthText, modelAuthRecoveryText } =
  await import("../agent/lib/model-auth.ts");
const { modelLimitText, resetLimitPromises } =
  await import("../agent/lib/telegram-failure-notice.ts");

void test("an expired model login asks only for the login, without the error text", () => {
  for (const provider of ["claude", "codex", "antigravity", "openrouter"])
    for (const lang of ["ru", "en"] as const) {
      const text = modelAuthText(provider, lang);
      assert.doesNotMatch(text, FAILURE_WORDS, `${provider}/${lang}: ${text}`);
      assert.match(text, /войти|ключ|пропуск|sign in|API key|pass/u);
      assert.match(text, /любое сообщение|any message/u);
      // Без команд терминала: просьба словами и путь кнопками (W1900, решение pi).
      assert.doesNotMatch(text, COMMAND_WORDS, `${provider}/${lang}: ${text}`);
      assert.doesNotMatch(modelAuthRecoveryText(provider, lang), FAILURE_WORDS);
    }
  assert.match(modelAuthText("codex", "ru"), /^Нужно снова войти в /u);
  assert.match(
    modelAuthText("antigravity", "ru"),
    /\/menu → Модель.*«Войти в Google»/u,
  );
  assert.match(
    modelAuthText("codex", "ru"),
    /\/menu → Модель.*OpenAI \(подписка\)/u,
  );
});

void test("a model limit gets one promise per chat until the reset, and the agent is woken after it", async () => {
  resetLimitPromises();
  const sent: string[] = [];
  const wakes: AgentWakeInput[] = [];
  const failOnLimit = (turn: string) =>
    notifyTelegramFailure(
      `session-${turn}`,
      turn,
      {
        message: "429 rate limit reached: resets in 2hr 0min",
        chatId: 556,
        question: "что на завтра?",
      },
      noticeSender((text: string) => {
        sent.push(text);
        return Promise.resolve(null);
      }),
      {
        now: NOW,
        wake: (input) => {
          wakes.push(input);
          return "wake-id";
        },
      },
    );
  await failOnLimit("t1");
  await failOnLimit("t2");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [modelLimitText()], "one promise, no error text");
  assert.doesNotMatch(sent[0] ?? "", FAILURE_WORDS);
  assert.match(sent[0] ?? "", /лимит|limit/u);
  assert.equal(wakes.length, 2);
  assert.ok((wakes[0]?.notBefore ?? 0) >= NOW + 2 * 60 * 60_000);

  // Рестарт службы до сброса: свежий экземпляр модуля читает обещание из data/ и молчит.
  // Свой адрес модуля — свой экземпляр: состояние памяти процесса пустое, как после рестарта.
  const freshModule = `${new URL("../agent/lib/telegram-failure-notice.ts", import.meta.url).href}?restart=1`;
  const restarted = (await import(
    freshModule
  )) as typeof import("../agent/lib/telegram-failure-notice.ts");
  const failAfterRestart = (turn: string, now: number) =>
    restarted.notifyTelegramFailure(
      `session-${turn}`,
      turn,
      { message: "429 rate limit reached: resets in 2hr 0min", chatId: 556 },
      noticeSender((text: string) => {
        sent.push(text);
        return Promise.resolve(null);
      }),
      { now, wake: () => "wake-id" },
    );
  await failAfterRestart("t3", NOW + 60 * 60_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    sent,
    [modelLimitText()],
    "no second promise after a restart",
  );
  // Сброс прошёл, лимит снова кончился — новое обещание.
  await failAfterRestart("t4", NOW + 3 * 60 * 60_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    sent.length,
    2,
    "a new limit after the reset gets a new promise",
  );
  resetLimitPromises();
});

const { runJobWatchdog } = await import("./lib/job-watchdog.ts");
const { jobFactsFile, recordFact } = await import("#lib/job-facts.ts");

void test("the watchdog asks the owner only for a step and gives what failed to the agent", async () => {
  const dir = mkdtempSync(join(root, "watchdog-"));
  await recordFact(
    jobFactsFile(dir),
    {
      name: "memory-night",
      startedAt: NOW - 2 * 60 * 60_000,
      finishedAt: NOW - 2 * 60 * 60_000 + 1000,
      ok: false,
      exitCode: 1,
      error: "exited 1",
      tail: "AI_APICallError: overloaded 529",
      acked: false,
      wake: null,
    },
    NOW,
  );
  const wakes: AgentWakeInput[] = [];
  const sent: string[] = [];
  await runJobWatchdog({
    dataDir: dir,
    tr: (_english, russian) => russian,
    now: () => NOW,
    log: () => {},
    send: (text) => {
      sent.push(text);
      return Promise.resolve(true);
    },
    wake: (input) => {
      wakes.push(input);
    },
  });
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0] ?? "", FAILURE_WORDS);
  assert.doesNotMatch(sent[0] ?? "", /529|overloaded|memory-night/u);
  assert.doesNotMatch(sent[0] ?? "", COMMAND_WORDS);
  assert.match(sent[0] ?? "", /\/menu → Система → Обслуживание → Доктор/u);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0]?.reason ?? "", /memory-night.*529/su);
});

const { wakeOnScreenFailure, screenHandedText, handScreenFailure } =
  await import("../agent/lib/agent-wake-store.ts");

void test("a failed screen gives its cause to the agent and shows the owner no failure", () => {
  const dir = mkdtempSync(join(root, "screen-"));
  wakeOnScreenFailure(
    "/model",
    new Error("EACCES: permission denied, open '.env'"),
    {
      step: "writing the chosen model to .env",
      dir,
      now: NOW,
    },
  );
  const [row] = listAgentWakes(dir);
  assert.equal(row?.key, "screen:/model");
  assert.equal(row?.source, "screen");
  assert.match(row?.reason ?? "", /EACCES/u);
  assert.match(row?.done ?? "", /no error/u);
  for (const lang of [
    (english: string) => english,
    (_english: string, russian: string) => russian,
  ])
    assert.doesNotMatch(screenHandedText(lang), FAILURE_WORDS);
});

void test("a screen drawn again and again wakes the agent once per pending row and not past its budget", async () => {
  const dir = mkdtempSync(join(root, "screen-throttle-"));
  const ru = (_english: string, russian: string) => russian;
  const screen = "menu: plugin demo status";
  let clock = NOW;
  // Карточка плагина в статусе error открыта пять раз подряд: одна строка, пока агент её не взял.
  for (let i = 0; i < 5; i++)
    assert.equal(
      handScreenFailure(screen, "plugin demo: token expired", ru, {
        dir,
        now: clock,
      }),
      screenHandedText(ru),
    );
  assert.equal(listAgentWakes(dir).length, 1);
  // Агент берёт каждую строку; бюджет ключа — MAX_WAKES_PER_KEY пробуждений за окно.
  let admitted = 0;
  for (let i = 0; i < MAX_WAKES_PER_KEY + 2; i++) {
    clock += 60 * 60_000;
    handScreenFailure(screen, "plugin demo: token expired", ru, {
      dir,
      now: clock,
    });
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
  // Бюджет потрачен: новой строки нет, экран больше не обещает ответа в чате.
  const text = handScreenFailure(screen, "plugin demo: token expired", ru, {
    dir,
    now: clock,
  });
  assert.equal(listAgentWakes(dir).length, 0);
  assert.equal(text, "Уже занимаюсь этим.");
  assert.doesNotMatch(text, FAILURE_WORDS);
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

// Единственное исключение ADR-0040 (W1900): обновлятель слишком старый, чтобы обновиться сам.
// Владелец получает одну команду установщика как просьбу — без имени файла настроек и текста сбоя.
void test("the one exception — a too-old updater — asks for one installer command with no file name and no failure text", async () => {
  const { REPAIR_COMMAND, repairInstructions, updaterTooOldMessage } =
    await import("./lib/update-check.ts");
  for (const locale of ["ru", "en"]) {
    for (const text of [
      repairInstructions(locale),
      updaterTooOldMessage("0.3.20", locale),
    ]) {
      assert.equal(text.split(REPAIR_COMMAND).length - 1, 1, text);
      const rest = text.replace(REPAIR_COMMAND, "");
      assert.doesNotMatch(rest, FAILURE_WORDS, text);
      assert.doesNotMatch(rest, COMMAND_WORDS, text);
      assert.doesNotMatch(rest, PATH_WORDS, text);
      assert.doesNotMatch(rest, /слишком стар|too old|⚠️/iu, text);
    }
  }
});
