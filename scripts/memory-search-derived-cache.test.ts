/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// Производные данные memory_search — нормализованный «стог» карточки (haystack) и разобранный
// граф vault — считаются один раз, а не на каждый поиск. Проверяем именно кэш (счётчиками, не
// временем) и то, что он не протухает: правка карточки пересобирает её стог, новый граф
// подхватывается, битый граф не залипает в кэше.

import "./lib/ts-esm-hooks.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const VAULT = mkdtempSync(join(tmpdir(), "iva-memsearch-derived-"));
process.env.ASSISTANT_VAULT_DIR = VAULT;
const GRAPH = join(VAULT, "graph.json");
process.env.ASSISTANT_GRAPH_PATH = GRAPH;
mkdirSync(join(VAULT, "cards"), { recursive: true });
process.on("exit", () => rmSync(VAULT, { recursive: true, force: true }));

const card = (name: string, body: string): string =>
  `---\ntype: contact\nname: ${name}\nstatus: active\n---\n\n# ${name}\n\n${body}\n`;

const cardPath = (slug: string): string => join(VAULT, "cards", `${slug}.md`);

writeFileSync(cardPath("alpha"), card("Альфа", "Монтаж и наладка."));
writeFileSync(cardPath("beta"), card("Бета", "Поставка станков."));

// Один узел без рёбер: граф валиден, но на ранжирование пока не влияет.
const graph = (incoming: string[]): string =>
  JSON.stringify({ nodes: { "cards/alpha": { incoming, outgoing: [] } } });
writeFileSync(GRAPH, graph([]));

const { searchMemory, cacheStats } =
  await import("../agent/tools/memory_search.ts");

// Тик файловых часов на этой ФС — миллисекунды (coarse clock): без паузы ctime правки
// может совпасть с ctime прошлого чтения, и снимок их не отличит. Пауза делает сценарий
// честным: правка случилась ПОЗЖЕ нашего чтения, а не в том же тике.
const tick = (): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
};

const delta = (
  before: typeof cacheStats,
  key: keyof typeof cacheStats,
): number => cacheStats[key] - before[key];

test("повторный поиск не пересобирает стог и не перечитывает граф", async () => {
  await searchMemory({ query: "монтаж" }); // прогрев

  const before = { ...cacheStats };
  const first = await searchMemory({ query: "монтаж" });
  assert.equal(
    delta(before, "haystackBuilds"),
    0,
    "стог берётся из кэша, а не собирается заново",
  );
  assert.equal(delta(before, "graphReads"), 0, "граф не перечитывается");

  const again = await searchMemory({ query: "монтаж" });
  assert.deepEqual(again, first, "кэш не меняет выдачу");
});

test("стог собирается по одному разу на карточку и только для нужного history", async () => {
  // Запрос из двух слов: веса терминов считаются по нормированному стогу, поэтому
  // обход документов идёт именно здесь (однословный запрос в объединённом дереве
  // берёт вес термина без стога — это отдельно проверяет тест про df ниже).
  await searchMemory({ query: "монтаж станков" }); // прогрев: оба документа без history
  const before = { ...cacheStats };

  await searchMemory({ query: "монтаж станков", history: true });
  assert.equal(
    delta(before, "haystackBuilds"),
    2,
    "вариант с history — отдельный стог, по одному на карточку",
  );

  const after = { ...cacheStats };
  await searchMemory({ query: "монтаж станков", history: true });
  assert.equal(delta(after, "haystackBuilds"), 0);
});

test("правка карточки пересобирает стог только её", async () => {
  await searchMemory({ query: "монтаж" }); // прогрев
  const before = { ...cacheStats };

  writeFileSync(
    cardPath("beta"),
    card("Бета", "Поставка станков и шеф-монтаж."),
  );
  const res = await searchMemory({ query: "шеф-монтаж" });

  assert.ok(res.hits.some((hit) => hit.file === "cards/beta.md"));
  // Один перечитанный Doc (beta) → один новый стог; у alpha снимок файла тот же.
  assert.equal(delta(before, "haystackBuilds"), 1);
});

test("новый граф подхватывается, неизменный — нет", async () => {
  await searchMemory({ query: "альфа" }); // прогрев на графе без рёбер
  const cold = await searchMemory({ query: "альфа" });
  const coldScore = cold.hits.find((h) => h.file === "cards/alpha.md")?.score;
  assert.ok(coldScore !== undefined, "карточка в выдаче");

  const before = { ...cacheStats };
  writeFileSync(GRAPH, graph(["cards/beta", "cards/x", "cards/y"]));
  const warm = await searchMemory({ query: "альфа" });
  const warmScore = warm.hits.find((h) => h.file === "cards/alpha.md")?.score;

  assert.equal(delta(before, "graphReads"), 1, "изменённый граф перечитан");
  assert.ok(
    warmScore !== undefined && warmScore > coldScore,
    `входящие рёбра дают буст: ${String(coldScore)} → ${String(warmScore)}`,
  );

  const after = { ...cacheStats };
  const repeat = await searchMemory({ query: "альфа" });
  assert.equal(delta(after, "graphReads"), 0, "второй раз граф не читается");
  assert.deepEqual(repeat, warm);
});

test("граф, заменённый атомарно с прежним mtime и тем же размером, виден", async () => {
  const stamp = new Date(2026, 0, 1, 12, 0, 0);
  const withEdges = graph(["cards/beta", "cards/x", "cards/y"]);
  const flat = graph([]);
  // Длина файла байт в байт та же: JSON терпит хвостовые пробелы, а размер входит в ключ кэша.
  assert.ok(withEdges.length > flat.length);
  writeFileSync(GRAPH, flat + " ".repeat(withEdges.length - flat.length));
  utimesSync(GRAPH, stamp, stamp);
  await searchMemory({ query: "альфа" });
  const cold = await searchMemory({ query: "альфа" });
  const coldScore = cold.hits.find((h) => h.file === "cards/alpha.md")?.score;
  assert.ok(coldScore !== undefined, "карточка в выдаче");

  // Как пишет ночной Brain: временный файл и rename поверх, mtime подставлен тот же.
  const tmp = `${GRAPH}.tmp`;
  writeFileSync(tmp, withEdges);
  utimesSync(tmp, stamp, stamp);
  renameSync(tmp, GRAPH);

  const before = { ...cacheStats };
  const warm = await searchMemory({ query: "альфа" });
  const warmScore = warm.hits.find((h) => h.file === "cards/alpha.md")?.score;

  assert.equal(delta(before, "graphReads"), 1, "новый inode — граф перечитан");
  assert.ok(
    warmScore !== undefined && warmScore > coldScore,
    `входящие рёбра дают буст: ${String(coldScore)} → ${String(warmScore)}`,
  );
});

test("битый граф не залипает в кэше и не ломает поиск", async () => {
  await searchMemory({ query: "монтаж" });
  writeFileSync(GRAPH, "{ это не json");
  const broken = await searchMemory({ query: "монтаж" });
  assert.ok(broken.hits.length > 0, "поиск деградирует, а не падает");

  const before = { ...cacheStats };
  writeFileSync(GRAPH, graph(["cards/beta"]));
  await searchMemory({ query: "монтаж" });
  assert.equal(
    delta(before, "graphReads"),
    1,
    "после починки граф читается заново",
  );
});

test("обход идёт по штампам каталогов: повторный поиск не перечитывает каталоги", async () => {
  await searchMemory({ query: "монтаж" }); // прогрев
  await new Promise((r) => setTimeout(r, 80)); // штамп каталога устоялся
  await searchMemory({ query: "монтаж" }); // запоминает устоявшийся штамп
  const before = { ...cacheStats };

  const res = await searchMemory({ query: "монтаж" });
  assert.equal(delta(before, "dirReads"), 0, "каталоги не перечитываются");
  assert.ok(delta(before, "dirHits") > 0, "список .md взят из кэша каталога");
  // Снимок каждого файла — всё равно свежий stat: правка на месте обязана быть видна.
  assert.ok(delta(before, "fileStats") > 0, "файлы проверяются по снимку");
  assert.ok(res.hits.length > 0);
});

test("каталог с восстановленным mtime не скрывает добавленный файл", async () => {
  await searchMemory({ query: "монтаж" }); // прогрев
  await new Promise((r) => setTimeout(r, 80)); // штамп каталога устоялся
  await searchMemory({ query: "монтаж" }); // запоминает устоявшийся штамп
  const dirStamp = statSync(join(VAULT, "cards")).mtime;

  tick();
  writeFileSync(cardPath("delta"), card("Delta", "Кварц и стеллаж"));
  // Как распаковка архива или чек-аут: mtime каталога вернули на прежний.
  utimesSync(join(VAULT, "cards"), dirStamp, dirStamp);

  const res = await searchMemory({ query: "кварц" });
  assert.ok(
    res.hits.some((h) => h.file === "cards/delta.md"),
    "добавленный файл найден, хотя mtime каталога прежний",
  );
});

test("правка того же размера с восстановленным mtime видна на следующем поиске", async () => {
  const stamp = new Date(2026, 0, 1, 12, 0, 0);
  writeFileSync(cardPath("epsilon"), card("Epsilon", "Кварц"));
  utimesSync(cardPath("epsilon"), stamp, stamp);
  const first = await searchMemory({ query: "кварц" });
  assert.ok(
    first.hits.some((h) => h.file === "cards/epsilon.md"),
    "карточка в выдаче до правки",
  );

  // Та же длина тела (5 букв) и тот же mtime — так делает put() в edge.sh.
  tick();
  writeFileSync(cardPath("epsilon"), card("Epsilon", "Слюда"));
  utimesSync(cardPath("epsilon"), stamp, stamp);

  const second = await searchMemory({ query: "слюда" });
  assert.ok(
    second.hits.some((h) => h.file === "cards/epsilon.md"),
    "правка видна, хотя размер и mtime прежние",
  );
  const stale = await searchMemory({ query: "кварц" });
  assert.ok(
    !stale.hits.some((h) => h.file === "cards/epsilon.md"),
    "старое тело не осталось в кэше",
  );
});

test("IDF не пересканирует стог на повторных словах запроса", async () => {
  const cold = { ...cacheStats };
  await searchMemory({ query: "стеллаж шкаф" }); // два новых слова для корпуса
  assert.equal(
    delta(cold, "idfScans"),
    1,
    "новые слова — один проход по стогу",
  );

  const warm = { ...cacheStats };
  await searchMemory({ query: "стеллаж шкаф" });
  assert.equal(delta(warm, "idfScans"), 0, "df слов берётся из мемо корпуса");

  const fresh = { ...cacheStats };
  await searchMemory({ query: "стойка пульт" }); // ещё два новых слова
  assert.equal(
    delta(fresh, "idfScans"),
    1,
    "новые слова — один проход по стогу",
  );

  // Одно слово: в объединённом дереве (#473) вес термина берётся без стога и прохода
  // нет вовсе, на одной #479 — один проход. Общее для обоих: повтор слова не сканирует.
  const single = { ...cacheStats };
  await searchMemory({ query: "шкаф" });
  assert.ok(
    delta(single, "idfScans") <= 1,
    "одно слово — не больше одного прохода по стогу",
  );

  const again = { ...cacheStats };
  await searchMemory({ query: "шкаф" });
  assert.equal(delta(again, "idfScans"), 0, "повтор слова стог не сканирует");
});
