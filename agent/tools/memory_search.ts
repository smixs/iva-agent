import { defineTool } from "eve/tools";
import { z } from "zod";
import { readFile, stat } from "node:fs/promises";
import { readdirSync, readFileSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative, resolve, sep } from "node:path";
import { createRequire } from "node:module";
import { embedTexts, cosine, hasEmbeddingKey } from "../lib/embeddings.js";
import { cardIndex, cardTitle } from "../lib/card-index.js";
import { resolveVaultDir } from "@iva/vault-dir";
import { vaultDirErrorText } from "../lib/vault-error.ts";
import { isRecord } from "../../packages/guards/index.ts";
import { TECHNICAL_DIRS } from "../../packages/vault-walk/index.ts";

// node:sqlite — встроенный модуль (Node 24+). В ESM нет глобального require, поэтому
// поднимаем его через createRequire; грузим лениво внутри bm25Search (с fallback, если нет).
const nodeRequire = createRequire(import.meta.url);

// Поиск по долговременной памяти (vault). Заменяет «сырой grep» из MAP-протокола:
// BM25-ранжирование через встроенный node:sqlite FTS5 (ноль внешних зависимостей, ноль
// нативной сборки) + бесплатный graph-реранк по готовому vault/.graph/vault-graph.json
// (его пишет ночной Brain, scripts/memory/graph.ts). Деградирует мягко: любой сбой движка →
// подстрочный fallback, ход НЕ падает.

const DEFAULT_DIRS = ["cards", "summaries", "weekly", "monthly", "yearly"];
const MAX_SNIPPET = 240;

interface Doc {
  // КОНТРАКТ ПУТЕЙ: vault-relative, без ведущего "./" — ровно в таком виде путь уезжает
  // в hits[].file. read_file умеет резолвить такие пути от ASSISTANT_VAULT_DIR (см.
  // agent/tools/read_file.ts); менять формат в одиночку нельзя — иначе ENOENT у модели.
  path: string;
  title: string;
  meta: string; // ключевые скалярные поля фронтматтера (name/company/role/description/aliases…)
  body: string; // тело без раздела «## History»
  history: string; // раздел «## History»: ищется только с history
  tags: string;
  status: string;
  confidence: string;
  source: string;
}

// Снимок файла с диска — то, чем кэш отличает прежнюю версию от нынешней. Времена
// bigint'ом (наносекунды): числом (double) два mtime с разницей в 1 нс сливаются в одно
// и то же mtimeMs, и правка внутри одной миллисекунды не видна. Одних mtime+размера
// мало: правка того же размера с подставленным utimes того же mtime ими не ловится, а
// ctime так не подставить — его двигает любая запись (и атомарная замена: она ещё и
// inode меняет). Поэтому сверяем mtime, ctime, inode и размер.
interface FileStamp {
  mtimeNs: bigint;
  ctimeNs: bigint;
  ino: bigint;
  size: bigint;
}

const stampOf = (stats: FileStamp): FileStamp => ({
  mtimeNs: stats.mtimeNs,
  ctimeNs: stats.ctimeNs,
  ino: stats.ino,
  size: stats.size,
});

const sameStamp = (left: FileStamp, right: FileStamp): boolean =>
  left.mtimeNs === right.mtimeNs &&
  left.ctimeNs === right.ctimeNs &&
  left.ino === right.ino &&
  left.size === right.size;

// Разобранная карточка вместе со СНИМКОМ файла, по которому её узнают в следующий раз.
interface CachedDoc extends FileStamp {
  doc: Doc;
}

// Кэш живёт в модуле: ход агента вызывает поиск по нескольку раз, а vault между вызовами
// обычно не меняется. Ключ — абсолютный путь файла.
const docCache = new Map<string, CachedDoc>();

// Счётчики для тестов: сколько карточек реально прочитано с диска и сколько раз собран
// FTS-индекс. Больше их никто не читает — это единственный способ отличить попадание в
// кэш от повторной работы, не меряя время.
export const cacheStats = {
  fileReads: 0,
  indexBuilds: 0,
  haystackBuilds: 0,
  graphReads: 0,
  dirReads: 0,
  dirHits: 0,
  fileStats: 0,
  idfScans: 0,
};

// --- Обход vault по штампам каталогов ------------------------------------------------
//
// Список файлов в каталоге меняется вместе с самим каталогом (создание, удаление,
// переименование записи двигают ctime и mtime), поэтому каталог, чей СНИМОК (mtime,
// ctime, inode, размер) не изменился и уже «устоялся», отдаёт свой список без readdir.
// Содержимое САМОГО файла каталога не двигает (правка на месте), поэтому снимок каждого
// файла берётся по-прежнему отдельным stat — на нём держится обещание «правка извне
// видна сразу же» (закреплено тестом «кэш не меняет выдачу»). Экономия здесь — readdir
// по всем каталогам на каждый вызов плюс обход, который для этого нужен.
//
// Снимок каталога — тот же FileStamp и по той же причине: mtime подставляется (utimes в
// тестах, распаковка архивов, git checkout), и каталог с восстановленным mtime отдавал бы
// прежний список, не видя добавленного файла. ctime подставить нельзя — любая запись в
// каталоге его двигает, а rename ещё и inode меняет.

// Шаг файловых часов с запасом (тот же порог, что у проверки ссылок vault): штамп моложе
// этого порога ничего не доказывает — правка внутри одного шага часов его не меняет,
// поэтому свежий каталог перечитывается.
const STEP_GRACE_MS = 50;

// Что лежало в каталоге на момент чтения и каким был снимок самого каталога.
interface DirMemo {
  readonly stamp: FileStamp;
  readonly files: readonly string[];
  readonly subdirs: readonly string[];
}

// Ключ — корень vault: у разных vault'ов (тесты, копии) свои каталоги.
const SCAN_MEMO_LIMIT = 8;
const scanMemo = new Map<string, Map<string, DirMemo>>();

// Смотрим на ctime: именно он двигается при любой правке каталога, в том числе когда
// mtime подставлен старый.
const stampSettled = (stamp: FileStamp): boolean =>
  Date.now() - Number(stamp.ctimeNs / 1_000_000n) > STEP_GRACE_MS;

function memoFor(root: string): Map<string, DirMemo> {
  let memo = scanMemo.get(root);
  if (memo === undefined) {
    if (scanMemo.size >= SCAN_MEMO_LIMIT) scanMemo.clear();
    memo = new Map<string, DirMemo>();
    scanMemo.set(root, memo);
  }
  return memo;
}

// Тот же набор файлов и тот же порядок, что давал vaultMarkdownFiles: .md прямо в
// каталоге, затем подкаталоги, технические каталоги (.git, .obsidian…) пропускаются.
function scanMarkdown(
  dir: string,
  memo: Map<string, DirMemo>,
  out: string[],
): void {
  let stamp: FileStamp;
  try {
    const stats = statSync(dir, { bigint: true, throwIfNoEntry: false });
    if (stats === undefined || !stats.isDirectory()) {
      memo.delete(dir);
      return;
    }
    stamp = stampOf(stats);
  } catch {
    memo.delete(dir);
    return;
  }
  const cached = memo.get(dir);
  if (
    cached !== undefined &&
    sameStamp(cached.stamp, stamp) &&
    stampSettled(stamp)
  ) {
    cacheStats.dirHits++;
    for (const file of cached.files) out.push(file);
    for (const sub of cached.subdirs) scanMarkdown(sub, memo, out);
    return;
  }
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    memo.delete(dir);
    return;
  }
  cacheStats.dirReads++;
  const files: string[] = [];
  const subdirs: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!TECHNICAL_DIRS.has(entry.name)) subdirs.push(join(dir, entry.name));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(join(dir, entry.name));
    }
  }
  files.sort();
  subdirs.sort();
  // Снимок снят ДО readdir: правка во время чтения даст расхождение на следующем вызове.
  memo.set(dir, { stamp, files, subdirs });
  for (const file of files) out.push(file);
  for (const sub of subdirs) scanMarkdown(sub, memo, out);
}

export interface LoadedDocs {
  docs: Doc[];
  // Отпечаток набора файлов: по нему кэшируется собранный FTS-индекс.
  signature: string;
}

export async function loadDocs(scopeDirs: string[]): Promise<LoadedDocs> {
  const vault = resolveVaultDir(process.cwd());
  // scope приходит в тул свободными строками — их пишет МОДЕЛЬ, а её может завести
  // содержимое чужого сообщения. join(vault, "../..") уводил обход за пределы vault:
  // поиск читал бы .env, ключи и чужие репозитории, а куски их строк уезжали бы модели
  // в snippet. Каждый элемент резолвим и берём только те, что лежат внутри корня;
  // остальные молча отбрасываем — тул целиком построен на мягкой деградации, и ход
  // из-за кривого scope падать не должен.
  const root = resolve(vault);
  const roots = scopeDirs
    .map((dir) => resolve(root, dir))
    .filter((abs) => abs === root || abs.startsWith(root + sep));
  const memo = memoFor(root);
  const files: string[] = [];
  for (const abs of roots) {
    try {
      if (!(await stat(abs)).isDirectory()) continue;
    } catch {
      continue; /* нет такой директории — пропускаем */
    }
    const found: string[] = [];
    scanMarkdown(abs, memo, found);
    // vaultMarkdownFiles сортировал список целиком — держим тот же порядок, он входит
    // в отпечаток набора файлов.
    found.sort();
    files.push(...found);
  }
  // Vault меняется и ИЗВНЕ процесса — ночной Brain пишет карточки, `git pull` подтягивает
  // чужие. Поэтому кэш опирается не на своё знание о записях, а на снимок каждого файла:
  // mtime, ctime, inode и размер (FileStamp). stat — один syscall без чтения содержимого,
  // он на порядок дешевле readFile с разбором frontmatter, и перечитывается ровно та
  // карточка, чей снимок разъехался.
  const docs: Doc[] = [];
  const seen = new Set<string>();
  // Снимки ПРИНЯТЫХ документов этого прохода: подпись набора считается только по ним.
  // Битый или нечитаемый файл в набор не входит — и в подпись тоже, иначе он держал бы
  // прежнюю запись кэша FTS и правка «валидная → битая» не пересобрала бы индекс.
  const stamps: Array<{ file: string; stamp: FileStamp }> = [];
  // Отпечаток набора файлов пересчитывается только когда он мог измениться: если список
  // файлов тот же (тот же scope, та же длина), ни один снимок не разошёлся с docCache и
  // ничего не прочитано заново, sha1 по всем файлам считается впустую — на 3482 доках
  // это 2 мс на каждый поиск.
  const rootsKey = roots.join("\n");
  let changed =
    lastPrint === null ||
    lastPrint.root !== root ||
    lastPrint.vault !== vault ||
    lastPrint.rootsKey !== rootsKey ||
    lastPrint.count !== files.length;
  for (const file of files) {
    let stats: FileStamp;
    try {
      cacheStats.fileStats++;
      stats = stampOf(statSync(file, { bigint: true }));
    } catch {
      continue; // файл исчез между обходом и снимком
    }
    seen.add(file);
    const stamp = stats;

    const cached = docCache.get(file);
    if (cached !== undefined && sameStamp(cached, stamp)) {
      docs.push(cached.doc);
      stamps.push({ file, stamp });
      continue;
    }
    changed = true;

    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    cacheStats.fileReads++;
    const rel = relative(vault, file).split(sep).join("/");
    // Карточку, которую владелец сломал руками, пропускаем поимённо: одна кривая
    // кавычка не имеет права отменить поиск по всем остальным.
    const indexed = cardIndex(text, rel);
    if (indexed === null) {
      // Прежний разбор этого файла больше не годится: держать его в кэше нельзя.
      docCache.delete(file);
      continue;
    }
    const { fm, meta, body } = indexed;
    const parts = splitHistory(body);
    const doc: Doc = {
      path: rel,
      title: cardTitle(rel) || rel,
      meta,
      body: parts.body.slice(0, 8000),
      history: parts.history.slice(0, 8000),
      tags: fm.tags || "",
      status: (fm.status || "").toLowerCase(),
      confidence: (fm.confidence || "").toUpperCase(),
      source: fm.source || "",
    };
    docCache.set(file, { ...stamp, doc });
    docs.push(doc);
    stamps.push({ file, stamp });
  }
  // Удалённая карточка не должна держать память вечно. Чистим только то, что лежит в
  // просмотренных сейчас каталогах: вызов с узким scope не обязан выбрасывать из кэша
  // карточки, на которые он просто не смотрел.
  for (const file of docCache.keys())
    if (!seen.has(file) && roots.some((dir) => file.startsWith(dir + sep))) {
      docCache.delete(file);
      changed = true;
    }

  if (!changed && lastPrint !== null)
    return { docs, signature: lastPrint.signature };
  const fingerprint = createHash("sha1").update(vault).update("\n");
  for (const { file, stamp } of stamps)
    fingerprint
      .update(file)
      .update("\n")
      .update(String(stamp.mtimeNs))
      .update("\n")
      .update(String(stamp.ctimeNs))
      .update("\n")
      .update(String(stamp.ino))
      .update("\n")
      .update(String(stamp.size))
      .update("\n");
  const signature = fingerprint.digest("hex");
  lastPrint = { root, vault, rootsKey, count: files.length, signature };
  return { docs, signature };
}

// Раздел «## History» (до следующего «## ») — старые строки карточки. Без history поиск
// по ним не идёт: иначе карточка находится по тому, что уже неверно.
const HISTORY_HEADING = /^##[ \t]+(?:history|история)[ \t]*$/im;

export function splitHistory(body: string): { body: string; history: string } {
  const head = HISTORY_HEADING.exec(body);
  if (!head) return { body, history: "" };
  const rest = body.slice(head.index + head[0].length);
  const next = /^## /m.exec(rest);
  const end = next ? next.index : rest.length;
  return {
    body: body.slice(0, head.index) + rest.slice(end),
    history: rest.slice(0, end),
  };
}

// ё и е — одна буква и в карточке, и в запросе: «Аксёнов» находится по «Аксенов».
export const normalizeText = (text: string): string =>
  text.toLowerCase().replaceAll("ё", "е");

// Лёгкий стеммер русского: с конца слова снимается самое длинное окончание, после которого
// остаётся основа не короче трёх букв (у трёхбуквенного слова — двух: «Ивы» → «ив»). Дальше
// основа ищется по началу, как и раньше: «Ильёй» → «иль» находит «Илья». Латиница не меняется.
const RU_ENDINGS = [
  "иями",
  "ями",
  "ами",
  "ого",
  "его",
  "ому",
  "ему",
  "ыми",
  "ими",
  "ией",
  "ием",
  "иях",
  "ая",
  "яя",
  "ое",
  "ее",
  "ие",
  "ые",
  "ий",
  "ый",
  "ой",
  "ей",
  "ем",
  "ом",
  "ам",
  "ям",
  "ах",
  "ях",
  "ую",
  "юю",
  "ым",
  "им",
  "ов",
  "ев",
  "ья",
  "ью",
  "ия",
  "ию",
  "ии",
  "а",
  "я",
  "о",
  "е",
  "и",
  "ы",
  "у",
  "ю",
  "ь",
  "й",
];

export function stemRussian(token: string): string {
  if (!/^[а-я]+$/.test(token)) return token;
  const min = token.length <= 3 ? 2 : 3;
  for (const ending of RU_ENDINGS)
    if (token.endsWith(ending) && token.length - ending.length >= min)
      return token.slice(0, -ending.length);
  return token;
}

// Слова, по которым запрос сам смотрит в прошлое карточек.
const HISTORY_WORDS = /^(?:раньше|был|была|было|были|до|истори[яиюей]*)$/;

// Токены запроса — язык-АГНОСТИЧНО: любые буквенно-цифровые последовательности (Unicode),
// уникальные. Никаких стоп-слов и порогов длины: значимость слова определяется его редкостью
// в самом вольте (IDF, см. searchMemory), а не языковыми списками. Частое слово на любом языке
// (the / с / 的 / und) само получит нулевой вес.
function queryWords(query: string): string[] {
  return normalizeText(query).match(/[\p{L}\p{N}]+/gu) || [];
}

function contentTokens(query: string): string[] {
  return [...new Set(queryWords(query).map(stemRussian))];
}

// Токены → FTS5 MATCH: каждый как префиксный терм (морфология универсальна — суффиксы русского,
// финского, турецкого; для изолирующих языков префикс = точное совпадение), объединяем через OR.
// Шум от коротких общих префиксов гасит IDF-взвешенный coverage, а не порог длины.
function toFtsQuery(tokens: string[]): string {
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"*`).join(" OR ");
}

type GraphNodes = Record<string, { incoming?: string[]; outgoing?: string[] }>;

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function isGraphNodes(value: unknown): value is GraphNodes {
  if (!isRecord(value)) return false;
  return Object.values(value).every(
    (node) =>
      isRecord(node) &&
      (node.incoming === undefined || isStringArray(node.incoming)) &&
      (node.outgoing === undefined || isStringArray(node.outgoing)),
  );
}

function isVectorIndex(value: unknown): value is Record<string, number[]> {
  if (!isRecord(value)) return false;
  return Object.values(value).every(
    (vector) =>
      Array.isArray(vector) &&
      vector.every(
        (component) =>
          typeof component === "number" && Number.isFinite(component),
      ),
  );
}

// Читаем ночной adjacency-граф (scripts/memory/graph.ts). ASSISTANT_GRAPH_PATH — override для тестов.
// Граф — 600 КБ JSON на 901 узел, а читается он на КАЖДЫЙ поиск: parse 1.2 мс плюс
// валидация всех узлов 2.1 мс. Кэшируем разобранные узлы по СНИМКУ файла: граф пишет
// ночной Brain чужим процессом, поэтому ключ — снимок с диска, а не наше знание о записи.
// Неизменный граф стоит одного stat (микросекунды) вместо разбора 600 КБ.
//
// Снимок — mtime, размер, inode и ctime. Одних mtime+размера мало: Brain кладёт граф
// атомарно (временный файл + rename), а размер нового графа часто тот же — тогда mtime
// может совпасть с прежним (тот же тик часов или подставленный utimes), и кэш отдавал бы
// узлы прошлой ночи. rename всегда меняет inode, а запись — ctime; их и сверяем.
type CachedGraph = FileStamp & { nodes: GraphNodes };
const graphCache = new Map<string, CachedGraph>();

function loadGraph(): GraphNodes {
  const path =
    process.env.ASSISTANT_GRAPH_PATH ||
    join(resolveVaultDir(process.cwd()), ".graph", "vault-graph.json");
  try {
    const stamp = stampOf(statSync(path, { bigint: true }));
    const cached = graphCache.get(path);
    if (cached && sameStamp(cached, stamp)) return cached.nodes;
    cacheStats.graphReads++;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(parsed) || !isGraphNodes(parsed.nodes)) {
      // Битый граф не кэшируем: следующий поиск попробует прочитать его заново.
      graphCache.delete(path);
      return {};
    }
    graphCache.set(path, { ...stamp, nodes: parsed.nodes });
    return parsed.nodes;
  } catch (error) {
    graphCache.delete(path);
    console.error(
      `[memory] не смог прочитать граф vault (${path}): ${String(error)}`,
    );
    return {};
  }
}

// Link-distance (node_distance-реранк): min число хопов от каждого узла до ближайшего якоря.
// Якоря — топ-BM25-хиты (сущности, о которых запрос). BFS по обе стороны рёбер, кап maxHops.
function bfsDistances(
  graph: GraphNodes,
  anchors: string[],
  maxHops: number,
): Map<string, number> {
  const dist = new Map<string, number>();
  let frontier: string[] = [];
  for (const a of anchors) {
    if (graph[a]) {
      dist.set(a, 0);
      frontier.push(a);
    }
  }
  for (let hop = 1; hop <= maxHops && frontier.length; hop++) {
    const next: string[] = [];
    for (const node of frontier) {
      const n = graph[node];
      if (!n) continue;
      for (const nb of [...(n.outgoing ?? []), ...(n.incoming ?? [])]) {
        if (!dist.has(nb)) {
          dist.set(nb, hop);
          next.push(nb);
        }
      }
    }
    frontier = next;
  }
  return dist;
}

// --- Плагин: dense-слой + RRF (только MEMORY_SEARCH_MODE=hybrid) --------------------------

// Персистентный индекс эмбеддингов (сайдкар vault/.index/embeddings.json), строит embed-index.ts.
function loadEmbedIndex(): Record<string, number[]> | null {
  try {
    const raw = readFileSync(
      join(resolveVaultDir(process.cwd()), ".index", "embeddings.json"),
      "utf8",
    );
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    return isVectorIndex(parsed.vectors) ? parsed.vectors : null;
  } catch (error) {
    console.error(
      `[memory] не смог прочитать индекс эмбеддингов: ${String(error)}`,
    );
    return null;
  }
}

// Dense-ранжирование: эмбеддинг ЗАПРОСА (1 вызов) + косинус к закэшированным векторам карточек.
async function denseRanked(
  query: string,
  docs: Doc[],
  limit: number,
  signal?: AbortSignal,
): Promise<string[] | null> {
  const index = loadEmbedIndex();
  if (!index) return null;
  const [qvec] = await embedTexts([query], { signal });
  if (!qvec) return null;
  const scored: Array<{ path: string; s: number }> = [];
  for (const doc of docs) {
    const v = index[doc.path];
    if (v) scored.push({ path: doc.path, s: cosine(qvec, v) });
  }
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, limit).map((x) => x.path);
}

// RRF: сливаем несколько ранжированных списков по 1/(K+rank), игнорируя сырые скоры
// (BM25 unbounded, косинус [-1,1] — взвешивать нельзя, RRF снимает проблему).
function rrfFuse(lists: string[][], limit: number, K = 60): string[] {
  const score = new Map<string, number>();
  for (const list of lists) {
    list.forEach((path, i) =>
      score.set(path, (score.get(path) ?? 0) + 1 / (K + i)),
    );
  }
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map((e) => e[0]);
}

function snippet(body: string, tokens: string[]): string {
  const lower = normalizeText(body);
  let at = -1;
  for (const t of tokens) {
    const i = lower.indexOf(t);
    if (i !== -1 && (at === -1 || i < at)) at = i;
  }
  const start = at === -1 ? 0 : Math.max(0, at - 60);
  return body
    .slice(start, start + MAX_SNIPPET)
    .replace(/\s+/g, " ")
    .trim();
}

interface Hit {
  file: string;
  score: number;
  status: string;
  confidence: string;
  snippet: string;
}

// Возвращаем ПУТИ в порядке релевантности (лучший первым). Абсолютный bm25-скор для
// маленьких похожих карточек микроскопичен и нестабилен → дальше ранжируем по рангу (RRF-style),
// а не по сырому скору. Это же готовит слияние с dense-списком в плагине (RRF).

// Собранный FTS-индекс переживает вызов: пересборка с нуля на каждый запрос — это INSERT
// каждой карточки заново, самая дорогая часть поиска. Живёт ровно один индекс — на тот
// набор файлов, чей отпечаток совпал; изменился vault — прежний индекс закрывается.
// Плата — резидентная память: на вольте в 2000 карточек (≈8 МБ) кэш карточек вместе с
// индексом держат порядка 40 МБ. Раньше столько же выделялось и освобождалось на КАЖДЫЙ
// запрос; теперь память занята постоянно, но её порядок тот же.
let indexCache: {
  signature: string;
  db: import("node:sqlite").DatabaseSync;
} | null = null;

function ftsIndex(
  docs: Doc[],
  signature: string,
): import("node:sqlite").DatabaseSync {
  if (indexCache && indexCache.signature === signature) return indexCache.db;
  // node:sqlite встроен в Node 24+, грузится без флага (проверено). createRequire — т.к. ESM.
  const { DatabaseSync } = nodeRequire(
    "node:sqlite",
  ) as typeof import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE VIRTUAL TABLE d USING fts5(path UNINDEXED, title, meta, tags, body, history)",
    );
    const ins = db.prepare(
      "INSERT INTO d(path, title, meta, tags, body, history) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const doc of docs)
      ins.run(
        doc.path,
        ...[doc.title, doc.meta, doc.tags, doc.body, doc.history].map(
          normalizeText,
        ),
      );
  } catch (error) {
    // Недостроенный индекс не кэшируем и старый (рабочий) не трогаем — вызывающий уйдёт
    // в наивный поиск, а следующий вызов попробует собрать заново.
    db.close();
    throw error;
  }
  cacheStats.indexBuilds++;
  indexCache?.db.close();
  indexCache = { signature, db };
  return db;
}

// BM25 через node:sqlite FTS5. Бросает — вызывающий ловит и уходит в fallback.
function bm25Search(
  docs: Doc[],
  signature: string,
  ftsQuery: string,
  limit: number,
  history: boolean,
): string[] {
  const db = ftsIndex(docs, signature);
  const match = history ? ftsQuery : `{title meta tags body} : (${ftsQuery})`;
  // Веса колонок: title/meta важнее tags важнее body (bm25 меньше = релевантнее → ORDER BY asc).
  const rows = db
    .prepare(
      "SELECT path FROM d WHERE d MATCH ? ORDER BY bm25(d, 5.0, 5.0, 2.0, 1.0) LIMIT ?",
    )
    .all(match, limit * 4) as Array<{ path: string }>;
  return rows.map((r) => r.path);
}

// Текст карточки для подстрочных проверок — тот же, что видит FTS при этом history.
// normalizeText по title+meta+tags+body(+history) ВСЕХ карточек — 25 мс на 375 доках, и это
// на каждый поиск: termWeights и coverage ходят по стогу. Ключ кэша — сам объект Doc:
// loadDocs создаёт новый Doc ровно тогда, когда снимок файла разъехался, поэтому правка
// карточки сбрасывает стог сама, а WeakMap не держит удалённые карточки.
const haystackCache = new WeakMap<
  Doc,
  { plain?: string; withHistory?: string }
>();

function haystack(doc: Doc, history: boolean): string {
  const entry = haystackCache.get(doc);
  const hit = history ? entry?.withHistory : entry?.plain;
  if (hit !== undefined) return hit;
  cacheStats.haystackBuilds++;
  const text = normalizeText(
    [doc.title, doc.meta, doc.tags, doc.body, history ? doc.history : ""].join(
      " ",
    ),
  );
  if (entry) {
    if (history) entry.withHistory = text;
    else entry.plain = text;
  } else {
    haystackCache.set(doc, history ? { withHistory: text } : { plain: text });
  }
  return text;
}

// Fallback без sqlite: частота токенов, порядок по убыванию (грубо, но ход не падает).
function naiveSearch(
  docs: Doc[],
  tokens: string[],
  history: boolean,
): string[] {
  const scored: Array<{ path: string; s: number }> = [];
  for (const doc of docs) {
    const hay = haystack(doc, history);
    const title = normalizeText(doc.title);
    let s = 0;
    for (const t of tokens) {
      // Совпадение в заголовке не зависит от позиции в стоге — считаем один раз на токен.
      const inTitle = title.includes(t);
      let idx = hay.indexOf(t);
      while (idx !== -1) {
        s += inTitle ? 3 : 1;
        idx = hay.indexOf(t, idx + t.length);
      }
    }
    if (s > 0) scored.push({ path: doc.path, s });
  }
  scored.sort((a, b) => b.s - a.s);
  return scored.map((x) => x.path);
}

// Потолок запроса: цена поиска растёт с числом уникальных слов (каждый токен проходит по
// всем карточкам), и запрос в 100 000 токенов держал ход 14-25 с. Отказ явный — модель
// разобьёт запрос сама; тихое усечение молча меняло бы ответ на другой вопрос.
const MAX_QUERY_TOKENS = 64;
const MAX_QUERY_CHARS = 4000;

// Ответ тула: считается один раз, чтобы отказ и результат не разъезжались по форме.
type MemoryAnswer = {
  count: number;
  engine?: string;
  hits: Hit[];
  note?: string;
  ok?: boolean;
  error?: string;
};

function rejectLongQuery(detail: string): MemoryAnswer {
  return {
    count: 0,
    engine: "rejected",
    hits: [],
    note:
      `Запрос слишком длинный (${detail}): потолок ${MAX_QUERY_TOKENS} слов и ` +
      `${MAX_QUERY_CHARS} знаков — разбей запрос на несколько коротких`,
  };
}

// Потолки судятся до чтения вольта: отказ обязан быть дешёвым.
function tokenizeQuery(
  query: string,
): { tokens: string[] } | { rejected: MemoryAnswer } {
  if (query.length > MAX_QUERY_CHARS)
    return { rejected: rejectLongQuery(`${query.length} знаков`) };
  const tokens = contentTokens(query);
  if (tokens.length > MAX_QUERY_TOKENS)
    return { rejected: rejectLongQuery(`${tokens.length} слов`) };
  return { tokens };
}

// BM25 (FTS5) → пути в порядке релевантности, с мягкой деградацией в наивный поиск.
function rankByBm25(
  docs: Doc[],
  signature: string,
  tokens: string[],
  topN: number,
  history: boolean,
): { ranked: string[]; engine: string } {
  try {
    const ftsQuery = toFtsQuery(tokens);
    const ranked = ftsQuery
      ? bm25Search(docs, signature, ftsQuery, topN, history)
      : [];
    if (ranked.length > 0) return { ranked, engine: "bm25" };
    return {
      ranked: naiveSearch(docs, tokens, history),
      engine: "naive-empty-bm25",
    };
  } catch (error) {
    console.error(`[memory] BM25 упал, ищу наивно: ${String(error)}`);
    return {
      ranked: naiveSearch(docs, tokens, history),
      engine: "naive-fallback",
    };
  }
}

// Плагин: hybrid = BM25 ⊕ dense через RRF. Только при MEMORY_SEARCH_MODE=hybrid и наличии
// ключа/индекса. Любой сбой (нет ключа/индекса, сеть, отмена хода) → тихо остаёмся на чистом BM25.
async function mergeDense(
  ranked: string[],
  engine: string,
  input: { query: string; docs: Doc[]; topN: number; signal?: AbortSignal },
): Promise<{ ranked: string[]; engine: string }> {
  if (process.env.MEMORY_SEARCH_MODE !== "hybrid" || !hasEmbeddingKey())
    return { ranked, engine };
  try {
    const dense = await denseRanked(
      input.query,
      input.docs,
      input.topN * 4,
      input.signal,
    );
    if (!dense || dense.length === 0) return { ranked, engine };
    return {
      ranked: rrfFuse([ranked, dense], input.topN * 4),
      engine: "hybrid-rrf",
    };
  } catch {
    return { ranked, engine }; // fallback на BM25 — engine остаётся как есть
  }
}

// Веса терминов: язык-агностичное взвешивание — вес = IDF термина в самом вольте (частое слово
// на ЛЮБОМ языке — the/с/的/und — редкое → большое). Haystack каждой карточки считается один раз.
type TermWeights = {
  tokens: string[];
  idf: Map<string, number>;
  idfTotal: number;
  history: boolean;
};

// df токена (сколько документов корпуса содержат его подстрокой) мемоизируется на корпус:
// ключ — отпечаток набора файлов из loadDocs (sha1 по mtime+size каждого файла) плюс
// вариант history (стог с историей другой). Любая правка в vault меняет отпечаток и
// сбрасывает мемо сама; повторные слова запроса стог заново не сканируют. Первый поиск с
// новым токеном стоит столько же, сколько раньше: один проход по стогу каждого документа.
// Мемо — по корпусу, а не одно на модуль: поиск с history и без него идёт по разным
// стогам, и одна общая ячейка выбивала бы её на каждом чередующемся запросе.
// Последний посчитанный отпечаток набора файлов и на чём он держится.
let lastPrint: {
  root: string;
  vault: string;
  rootsKey: string;
  count: number;
  signature: string;
} | null = null;

const dfMemos = new Map<string, Map<string, number>>();
const DF_MEMO_CORPORA = 8;
const DF_MEMO_LIMIT = 4096;

function documentFrequencies(
  tokens: string[],
  docs: Doc[],
  history: boolean,
  signature: string,
): Map<string, number> {
  const key = `${signature}\u0000${history ? "1" : "0"}`;
  let counts = dfMemos.get(key) ?? null;
  if (counts === null) {
    if (dfMemos.size >= DF_MEMO_CORPORA) dfMemos.clear();
    counts = new Map<string, number>();
    dfMemos.set(key, counts);
  }
  if (counts.size + tokens.length > DF_MEMO_LIMIT) counts.clear();
  const missing = tokens.filter((t) => !counts.has(t));
  if (missing.length > 0) {
    cacheStats.idfScans++;
    const found = missing.map(() => 0);
    for (const doc of docs) {
      const hay = haystack(doc, history);
      let left = missing.length;
      // Слова запроса проверяются на документе вместе; как только в документе нашлись все
      // недостающие — остаток стога не смотрим.
      for (let i = 0; i < missing.length; i++) {
        if (hay.includes(missing[i])) {
          found[i]++;
          if (--left === 0) break;
        }
      }
    }
    missing.forEach((t, i) => counts.set(t, found[i]));
  }
  return counts;
}

function termWeights(
  tokens: string[],
  docs: Doc[],
  history: boolean,
  signature: string,
): TermWeights {
  const df = documentFrequencies(tokens, docs, history, signature);
  const idf = new Map<string, number>();
  for (const t of tokens) {
    const dfc = df.get(t) ?? 0;
    idf.set(t, Math.log((docs.length + 1) / (dfc + 1)) + 1); // сглажённый, >0; редкий термин → вес↑
  }
  const idfTotal = tokens.reduce((s, t) => s + (idf.get(t) ?? 0), 0) || 1;
  return { tokens, idf, idfTotal, history };
}

// Coverage: доля ВЕСА (не количества) терминов запроса, покрытых карточкой. Документ, совпавший
// лишь по одному общему токену («rush»→«Rushana»), покрывает малый вес → уступает тому, кто
// покрыл редкие, различающие термины. Работает на любом языке без списков — вес даёт корпус.
function coverage(doc: Doc, weights: TermWeights): number {
  if (weights.tokens.length === 0) return 1;
  const hay = haystack(doc, weights.history);
  let s = 0;
  for (const t of weights.tokens)
    if (hay.includes(t)) s += weights.idf.get(t) ?? 0;
  return s / weights.idfTotal;
}

// Близость к якорю: 0 хопов ×1.5, 1 хоп ×1.3, 2 хопа ×1.15, недостижим ×1.
const PROXIMITY = [1.5, 1.3, 1.15];
const proximityOf = (hops: number | undefined): number =>
  hops === undefined ? 1 : (PROXIMITY[hops] ?? 1.15);

// Ранговый скор (RRF-style, K=60) плюс графовый recall: сильные соседи якорей (1 хоп), которых
// лексика не подняла, добавляются с маленьким базовым скором — граф даёт recall, а не только реранк.
function baseScores(
  ranked: string[],
  dist: Map<string, number>,
  K: number,
): Map<string, number> {
  const baseScore = new Map<string, number>();
  ranked.forEach((path, i) => baseScore.set(path, 1 / (K + i)));
  const NEIGHBOR_BASE = 1 / (K + ranked.length + 5);
  for (const [noext, hop] of dist) {
    if (hop === 1 && !baseScore.has(noext + ".md"))
      baseScore.set(noext + ".md", NEIGHBOR_BASE);
  }
  return baseScore;
}

// Отменённое и заменённое видно только с history; неактивное — в выдаче, но ниже.
const HIDDEN = new Set(["superseded", "archived", "cancelled", "reverted"]);
const INACTIVE = "inactive";

// Link-distance реранк: якоря = топ-3 BM25-хита; BFS даёт близость каждой карточки к теме.
function scoreHits(input: {
  ranked: string[];
  engine: string;
  docs: Doc[];
  tokens: string[];
  topN: number;
  history: boolean;
  signature: string;
}): MemoryAnswer {
  const K = 60;
  const graph = loadGraph();
  const anchors = input.ranked.slice(0, 3).map((p) => p.replace(/\.md$/, ""));
  const dist = bfsDistances(graph, anchors, 2);
  const baseScore = baseScores(input.ranked, dist, K);
  const weights = termWeights(
    input.tokens,
    input.docs,
    input.history,
    input.signature,
  );
  const byPath = new Map(input.docs.map((d) => [d.path, d]));
  const scored: Hit[] = [];
  for (const [path, s0] of baseScore) {
    const doc = byPath.get(path);
    if (!doc || (HIDDEN.has(doc.status) && !input.history)) continue;
    const noext = path.replace(/\.md$/, "");
    const incoming = graph[noext]?.incoming?.length ?? 0;
    // Coverage — сильный множитель (0.3..1.3): покрыл весь смысл запроса → буст, один из многих → штраф.
    const cov = 0.3 + coverage(doc, weights);
    let score =
      s0 *
      cov *
      proximityOf(dist.get(noext)) *
      (1 + Math.min(incoming, 10) * 0.03);
    if (doc.status === INACTIVE) score *= 0.3;
    scored.push({
      file: doc.path,
      score: Number(score.toFixed(6)),
      status: doc.status,
      confidence: doc.confidence,
      snippet: snippet(
        input.history && doc.history ? doc.body + "\n" + doc.history : doc.body,
        input.tokens,
      ),
    });
  }
  scored.sort((a, b) => b.score - a.score);
  return {
    count: scored.length,
    engine: input.engine,
    hits: scored.slice(0, input.topN),
  };
}

async function searchMemoryInner(
  {
    query,
    limit,
    scope,
    history,
  }: {
    query: string;
    limit?: number;
    scope?: string[];
    history?: boolean;
  },
  signal?: AbortSignal,
): Promise<MemoryAnswer> {
  const parsed = tokenizeQuery(query);
  if ("rejected" in parsed) return parsed.rejected;
  const past =
    history ?? queryWords(query).some((word) => HISTORY_WORDS.test(word));
  const topN = limit ?? 12;
  const { docs, signature } = await loadDocs(
    scope && scope.length ? scope : DEFAULT_DIRS,
  );
  if (docs.length === 0)
    return { count: 0, hits: [] as Hit[], note: "vault пуст или недоступен" };
  const bm25 = rankByBm25(docs, signature, parsed.tokens, topN, past);
  const merged = await mergeDense(bm25.ranked, bm25.engine, {
    query,
    docs,
    topN,
    signal,
  });
  return scoreHits({
    ranked: merged.ranked,
    engine: merged.engine,
    docs,
    tokens: parsed.tokens,
    topN,
    history: past,
    signature,
  });
}

export default defineTool({
  description:
    "Поиск по долговременной памяти (карточки и саммари) вместо grep — первым делом " +
    "на «что я знаю про X», «как звали…», «когда решили…». Клади в ОДИН запрос все " +
    "известные написания сразу — русское и латинское, транслит, разговорное имя, — и " +
    "основную форму слова: русские окончания снимаются, ё = е, слово ищется по " +
    "началу; опечатка запросом не лечится. Раздел «## History» и карточки " +
    "superseded/archived/cancelled/reverted видны только с history: true " +
    "(включается сам, если в запросе «раньше», «было», «история», «до»). Возвращает " +
    "{ file, score, status, confidence, snippet }; открывай 1–3 лучших через read_file; " +
    "INFERRED — осторожно.",
  inputSchema: z.object({
    query: z.string().min(1).describe("Запрос: слова/имена/темы (до 64 слов)"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe("Хитов (по умолчанию 8)"),
    scope: z
      .array(z.string())
      .optional()
      .describe(
        "Поддиректории vault (по умолчанию cards, summaries, weekly/monthly/yearly)",
      ),
    history: z
      .boolean()
      .optional()
      .describe("Искать и в прошлом: раздел History и отменённые карточки"),
  }),
  execute: searchMemory,
});

/**
 * Точка входа тула: неверная настройка каталога вольта — отказ `ok:false` с текстом
 * резолвера, а не исключение на границе фреймворка. ctx — контекст хода от eve:
 * отменённый ход обрывает и поход в сеть за эмбеддингом запроса.
 */
export async function searchMemory(
  input: {
    query: string;
    limit?: number;
    scope?: string[];
    history?: boolean;
  },
  ctx?: { abortSignal?: AbortSignal },
): Promise<MemoryAnswer> {
  try {
    return await searchMemoryInner(input, ctx?.abortSignal);
  } catch (error) {
    const text = vaultDirErrorText(error);
    if (text !== null)
      return {
        count: 0,
        engine: "rejected",
        hits: [],
        note: text,
        ok: false,
        error: text,
      };
    throw error;
  }
}
