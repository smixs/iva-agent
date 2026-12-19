import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { resolveDataDir } from "../../packages/data-dir/index.ts";
import {
  alertOnce,
  alertResolved,
  noticeTranslator,
} from "../lib/notice-policy.ts";
import { vaultDirOrExit } from "../lib/vault-boundary.ts";

let vault = "";
let dataDir = "";

/** Паузы перед 2-й и 3-й попытками git push (всего 3 попытки: сразу, +30 с, +120 с). */
export const PUSH_DELAYS_MS = [30_000, 120_000] as const;

const TRANSIENT_PUSH_ERROR =
  /\bHTTP(?:\/[\d.]+)?\s+5\d\d\b|returned error:\s*5\d\d\b|internal server error|bad gateway|service unavailable|gateway time-?out|index-pack failed|could not resolve host|connection timed out|connection reset|early eof|the remote end hung up/iu;

const isWordChar = (ch: string | undefined): boolean =>
  ch !== undefined && /[A-Za-z0-9]/u.test(ch);

function stripLiteral(text: string, token: string): string {
  if (!token) return text;
  let out = "";
  let from = 0;
  while (from < text.length) {
    const idx = text.indexOf(token, from);
    if (idx === -1) return out + text.slice(from);
    if (!isWordChar(text[idx - 1]) && !isWordChar(text[idx + token.length])) {
      out += `${text.slice(from, idx)}\uFFFD`;
      from = idx + token.length;
    } else {
      out += text.slice(from, idx + 1);
      from = idx + 1;
    }
  }
  return out;
}

/** Собирает варианты записи известного адреса remote (исходный, без учётных данных,
 * без file://, без хвостового слэша и в нормализованном/декодированном виде URL). */
function remoteUrlVariants(urls: readonly string[]): string[] {
  const seen = new Set<string>();
  const add = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    seen.add(trimmed);
    const noSlash = trimmed.replace(/\/+$/u, "");
    if (noSlash) seen.add(noSlash);
    if (trimmed.includes("%")) {
      try {
        const decoded = decodeURIComponent(trimmed);
        if (decoded && decoded !== trimmed) {
          seen.add(decoded);
          const decodedNoSlash = decoded.replace(/\/+$/u, "");
          if (decodedNoSlash) seen.add(decodedNoSlash);
        }
      } catch {
        // Невалидная %-последовательность в локальном пути — оставляем как есть.
      }
    }
  };
  for (const raw of urls) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    add(trimmed);
    const schemeCredsGreedy = trimmed.match(
      /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]+)@(.*)$/iu,
    );
    if (schemeCredsGreedy) {
      add(`${schemeCredsGreedy[1]}${schemeCredsGreedy[3]}`);
      const colon = schemeCredsGreedy[2].indexOf(":");
      if (colon > 0) {
        add(
          `${schemeCredsGreedy[1]}${schemeCredsGreedy[2].slice(0, colon)}@${schemeCredsGreedy[3]}`,
        );
      }
      const schemeCredsLazy = trimmed.match(
        /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]+?)@(.*)$/iu,
      );
      if (schemeCredsLazy) add(`${schemeCredsLazy[1]}${schemeCredsLazy[3]}`);
    }
    const scp = trimmed.match(/^[^/@:\s]+@([^/@:\s]+:.+)$/u);
    if (scp) add(scp[1]);
    if (/^file:\/\/(?:localhost)?(?=\/)/iu.test(trimmed)) {
      add(trimmed.replace(/^file:\/\/(?:localhost)?/iu, ""));
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "file:") add(parsed.pathname);
      parsed.username = "";
      parsed.password = "";
      add(parsed.href);
    } catch {
      // Локальные пути и SCP-адреса не являются WHATWG URL.
    }
  }
  return [...seen].sort((a, b) => b.length - a.length);
}

function stripRemoteUrls(line: string, variants: readonly string[]): string {
  let result = line;
  for (const variant of variants) {
    result = stripLiteral(result, variant);
  }
  return result;
}

/** Выделяет диагностический текст строки вывода git push, вырезая известный адрес
 * remote и отбрасывая сводку refs, подсказки и постоянные отказы адресации. */
function pushDiagnostic(
  line: string,
  remoteVariants: readonly string[],
): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (
    /^To\s+/u.test(trimmed) ||
    /^hint:/iu.test(trimmed) ||
    /^error:\s+failed to push some refs to\b/iu.test(trimmed) ||
    /^!\s+\[rejected\]\b/u.test(trimmed) ||
    /^(?:[+\-*=]\s+\[|[0-9a-f]{4,}\.\.\.?[0-9a-f]{4,}\s)/u.test(trimmed) ||
    /^(?:remote:\s*)?(?:Enumerating|Counting|Delta compression|Compressing|Writing|Resolving|Total)\b/u.test(
      trimmed,
    ) ||
    /^fatal:\s+'.*'\s+does not appear to be a git repository$/iu.test(
      trimmed,
    ) ||
    /^fatal:\s+repository\s+'.*'\s+(?:not found|does not exist)\.?$/iu.test(
      trimmed,
    )
  ) {
    return null;
  }
  if (/^!\s+\[remote rejected\]\b/u.test(trimmed)) {
    const reason = trimmed.match(
      /^!\s+\[remote rejected\]\s+(?:\S+\s+->\s+)?\S+\s+\((.+)\)\s*$/u,
    )?.[1];
    return reason ? stripRemoteUrls(reason, remoteVariants) : null;
  }
  const cleaned = stripRemoteUrls(trimmed, remoteVariants);
  const unableToAccess =
    cleaned.match(/^fatal:\s+unable to access\s+'[^']*':\s*(.+)$/iu) ??
    cleaned.match(/^fatal:\s+unable to access\s+'.*':\s*(.+)$/iu);
  if (unableToAccess) return unableToAccess[1];
  return cleaned;
}

export function isTransientPushError(
  output: string,
  remoteUrls: readonly string[] = [],
): boolean {
  const variants = remoteUrlVariants(remoteUrls);
  for (const line of output.split(/\r?\n|\r/u)) {
    const diagnostic = pushDiagnostic(line, variants);
    if (diagnostic && TRANSIENT_PUSH_ERROR.test(diagnostic)) return true;
  }
  return false;
}

function pushDelaysMs(): readonly number[] {
  const override = process.env.IVA_TEST_PUSH_DELAYS_MS;
  if (!override) return PUSH_DELAYS_MS;
  const parsed = override.split(",").map((part) => Number(part.trim()));
  if (
    parsed.length !== PUSH_DELAYS_MS.length ||
    parsed.some((ms) => !Number.isFinite(ms) || ms < 0)
  )
    return PUSH_DELAYS_MS;
  return parsed;
}

/** Агентское дерево — динамическим импортом: юнит грузится и на установке, где agent/
 * нет или он переписан наполовину (scripts/authored-tree-guard.test.ts). */
async function authoredTree() {
  return {
    ...(await import("#lib/agent-wake.ts")),
    ...(await import("#lib/core-cap.ts")),
    ...(await import("#lib/telegram-format.ts")),
    ...(await import("#lib/vault-commit.ts")),
    ...(await import("../lib/telegram-send.ts")),
    ...(await import("./graph.ts")),
  };
}
let tree: Awaited<ReturnType<typeof authoredTree>>;
// Язык владельца (settings.language), как в v0.4.8: каждый Alert — парой en/ru.
let T: Awaited<ReturnType<typeof noticeTranslator>>;

// Сбой Brain получает агент, а не владелец (ADR-0040, W1896/W1897): строка пробуждения с
// сутью Alert и подсказкой, что сделать; агент разбирается и пишет владельцу сам. Недельный
// дроссель по существу (alertOnce, ADR-0007) прежний.
function send(key: string, text: string): Promise<boolean> {
  const id = tree.wakeAgent({
    key: `brain:${key}`,
    source: "brain",
    where: "Nightly Brain (vault backup, graph, search index)",
    reason: text,
  });
  // Строка в журнал запуска — всегда: по ней видно, что Brain отдал агенту.
  console.error(
    `brain alert: ${text} (${id === null ? "agent wake not written" : "to the agent"})`,
  );
  return Promise.resolve(id !== null);
}

async function commitOwnerChanges(): Promise<boolean> {
  const result = await tree.commitVaultSweep("brain: owner changes", vault);
  if (!result.ok) {
    console.error(`brain: backup commit failed: ${result.reason ?? "unknown"}`);
    return false;
  }
  await alertOversize(result.oversize ?? []);
  return true;
}

/** Файлы больше порога остались вне бэкапа: один Alert на набор, суть - имена (неделя
 * тишины на тот же набор); набор ушёл - запись забыта, рецидив заговорит сразу. */
async function alertOversize(paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return alertResolved(dataDir, "vault-oversize");
  const names = [...paths].sort();
  const list = names.map((name) => `• ${tree.escHtml(name)}`).join("\n");
  await alertOnce(dataDir, "vault-oversize", names.join("\n"), () =>
    send(
      "vault-oversize",
      T(
        `These vault files are larger than 90 MB, so they stay out of the backup (GitHub refuses them and the whole push would stop). They are still on the disk; the rest is backed up. Move them out of the vault or add them to its .gitignore:\n${list}`,
        `Эти файлы vault больше 90 МБ и остаются вне бэкапа (GitHub их не принимает, и не ушёл бы весь push). На диске они на месте, остальное бэкапится. Вынеси их из vault или добавь в его .gitignore:\n${list}`,
      ),
    ),
  );
}

// Граф - производные данные: .gitignore vault из шаблона исключает .graph/, в git он не идёт.
function refreshGraph(): boolean {
  try {
    tree.writeVaultGraph(vault);
    return true;
  } catch (error) {
    console.error("brain: graph failed:", error);
    return false;
  }
}

async function alertCoreCap(): Promise<void> {
  const core = join(vault, "CORE.md");
  if (!existsSync(core)) return;
  const length = readFileSync(core, "utf8").length;
  if (length <= tree.CORE_CAP) return;
  await alertOnce(dataDir, "core-over-cap", String(length), () =>
    send(
      "core-over-cap",
      T(
        `CORE.md is longer than ${tree.CORE_CAP} characters (${length}). Shorten it in the vault; Brain does not trim the file itself.`,
        `CORE.md длиннее ${tree.CORE_CAP} знаков (${length}). Сократи его в vault; Brain не режет файл автоматически.`,
      ),
    ),
  );
}

/** Индекс эмбеддингов hybrid-поиска (vault/.index), как в v0.4.8: только при hybrid; без
 * ключа embed-index сам выходит с кодом 0. Провал не отменяет бэкап, владелец слышит Alert. */
async function refreshEmbeddings(): Promise<boolean> {
  if (process.env.MEMORY_SEARCH_MODE !== "hybrid") return true;
  const script = join(import.meta.dirname, "embed-index.ts");
  const args = ["--env-file-if-exists=.env", script];
  const { status } = spawnSync(process.execPath, args, { stdio: "inherit" });
  if (status === 0) return true;
  console.error(`brain: embed-index failed (exit ${status})`);
  await alertOnce(dataDir, "embed-index", "failed", () =>
    send(
      "embed-index",
      T(
        "The hybrid search index was not rebuilt: new Cards are found by words only. Check the embeddings key and run: node --env-file=.env scripts/memory/embed-index.ts",
        "Индекс эмбеддингов не пересобран: новые Card находятся только по словам. Проверь ключ эмбеддингов и выполни: node --env-file=.env scripts/memory/embed-index.ts",
      ),
    ),
  );
  return false;
}

const run = (command: string, args: string[]) =>
  spawnSync(command, args, { cwd: vault, encoding: "utf8" });

// Alert дросселируется по сути (как "missing" в v0.4.8), текст локализуется отдельно:
// смена языка не делает ту же проблему новой.
type Missing = { essence: string; text: string };
const noRemote = (): Missing => ({
  essence: "missing",
  text: T(
    "Memory is not backed up: the vault has no git remote. On the server run: gh auth login (repo scope). Brain then creates a private iva-vault repository and turns the backup on.",
    "Память не бэкапится: у vault нет git remote. Зайди на сервер и выполни: gh auth login (scope repo). Brain сам создаст приватный репозиторий iva-vault и включит бэкап.",
  ),
});

/** origin vault: настроенный владельцем не трогается; нет — приватный iva-vault через уже
 * авторизованный gh. Уже существующий iva-vault привязывается, только если gh подтвердил,
 * что он приватный. null — remote есть, иначе суть и текст Alert. */
function ensureRemote(): Missing | null {
  const origin = () => run("git", ["remote", "get-url", "origin"]).status === 0;
  if (origin()) return null;
  if (run("gh", ["auth", "status"]).status !== 0) return noRemote();
  run("gh", ["auth", "setup-git"]);
  const create = ["repo", "create", "iva-vault", "--private", "--source"];
  if (!run("gh", [...create, vault, "--remote", "origin", "--push"]).status)
    return origin() ? null : noRemote();
  const login = run("gh", ["api", "user", "--jq", ".login"]).stdout.trim();
  const repo = `${login}/iva-vault`;
  const view = ["repo", "view", repo, "--json", "visibility", "--jq"];
  if (!login || run("gh", [...view, ".visibility"]).stdout.trim() !== "PRIVATE")
    return {
      essence: `not-private:${repo}`,
      text: T(
        `The vault backup is off: the repository ${repo} is not private or gh could not check it, so Brain did not attach it. Make it private (gh repo edit ${repo} --visibility private) or set your own origin.`,
        `Бэкап vault не включён: репозиторий ${repo} не приватный или gh не смог это проверить, Brain его не привязал. Сделай его приватным (gh repo edit ${repo} --visibility private) или укажи свой origin.`,
      ),
    };
  run("git", ["remote", "add", "origin", `https://github.com/${repo}.git`]);
  return origin() ? null : noRemote();
}

function originPushUrls(): string[] {
  const urls = run("git", ["remote", "get-url", "--push", "--all", "origin"]);
  if (urls.status !== 0) return [];
  return urls.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function pushBackup(): Promise<boolean> {
  // systemd keeps trailing .env comments. Check before gh repo create --push.
  if (/^\s*off\s*(?:#|$)/iu.test(process.env.IVA_VAULT_BACKUP ?? "")) {
    console.warn(
      "brain: vault push skipped (IVA_VAULT_BACKUP=off). Check your own backup.",
    );
    return true;
  }
  const missing = ensureRemote();
  if (missing) {
    console.error("brain: no private remote — backup skipped");
    await alertOnce(dataDir, "vault-remote", missing.essence, () =>
      send("vault-remote", missing.text),
    );
    return false;
  }
  const remoteUrls = originPushUrls();
  const delays = pushDelaysMs();
  const totalAttempts = delays.length + 1;
  let reason = "git push failed";
  for (let attempt = 0; attempt < totalAttempts; attempt++) {
    const push = run("git", ["push", "origin", "HEAD"]);
    if (push.status === 0) return true;
    reason = (push.stderr || push.stdout || "git push failed").trim();
    const output = `${push.stderr ?? ""}\n${push.stdout ?? ""}`;
    if (attempt < delays.length && isTransientPushError(output, remoteUrls)) {
      const delayMs = delays[attempt];
      console.error(
        `brain: backup push transient error (${attempt + 1}/${totalAttempts}), waiting ${delayMs}ms: ${reason}`,
      );
      await pause(delayMs);
      continue;
    }
    break;
  }
  console.error(`brain: backup push failed: ${reason}`);
  await alertOnce(dataDir, "brain-backup", reason, () =>
    send(
      "brain-backup",
      T(
        "The vault backup did not reach the git remote. Check `git -C vault push origin HEAD` and access to the remote.",
        "Бэкап vault не ушёл в git remote. Проверь `git -C vault push origin HEAD` и доступ к remote.",
      ),
    ),
  );
  return false;
}

async function main(): Promise<number> {
  vault = vaultDirOrExit();
  dataDir = resolveDataDir(process.cwd());
  if (!existsSync(vault)) {
    console.error(`brain: vault not found: ${vault}`);
    return 1;
  }
  T = await noticeTranslator();
  try {
    tree = await authoredTree();
  } catch (error) {
    console.error(`brain: agent tree did not load: ${String(error)}`);
    return 1;
  }
  // Индекс до коммита, как в v0.4.8: он уходит в бэкап той же ночью.
  const indexed = await refreshEmbeddings();
  const ownerCommitted = await commitOwnerChanges();
  const graphRefreshed = refreshGraph();
  await alertCoreCap();
  const backupOk = await pushBackup();
  return ownerCommitted && graphRefreshed && indexed && backupOk ? 0 : 1;
}

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry);
  } catch {
    return false;
  }
})();
if (isMain) process.exitCode = await main();
