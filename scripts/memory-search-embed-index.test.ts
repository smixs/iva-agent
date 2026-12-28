/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// Самостоятельный разбор индекса эмбеддингов (agent/lib/embed-index-read.ts): поиск читает
// только векторы документов своей области, отпечаток источника сверяется на каждом обращении,
// а битый/усечённый/подменённый файл молча выключает dense-слой (поиск остаётся на BM25).
import "./lib/ts-esm-hooks.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const VAULT = mkdtempSync(join(tmpdir(), "iva-memsearch-eindex-"));
process.env.ASSISTANT_VAULT_DIR = VAULT;
process.env.MEMORY_SEARCH_MODE = "hybrid";
process.env.MEMORY_EMBED_URL = "http://127.0.0.1:9/v1/embeddings";
mkdirSync(join(VAULT, "cards"), { recursive: true });
mkdirSync(join(VAULT, ".index"), { recursive: true });
process.on("exit", () => rmSync(VAULT, { recursive: true, force: true }));

const INDEX = join(VAULT, ".index", "embeddings.json");

const CARD_A =
  "---\ntype: contact\nname: Иван Петров\nstatus: active\n---\n\n" +
  "# Иван Петров\n\nПодрядчик по монтажу.\n";
const CARD_B =
  "---\ntype: contact\nname: Пётр Сидоров\nstatus: active\n---\n\n" +
  "# Пётр Сидоров\n\nВторой подрядчик по монтажу.\n";
writeFileSync(join(VAULT, "cards", "ivan.md"), CARD_A);
writeFileSync(join(VAULT, "cards", "petr.md"), CARD_B);

const { embedIndexStats, readEmbedVectors, resetEmbedIndexCache } =
  await import("../agent/lib/embed-index-read.ts");
const { searchMemory } = await import("../agent/tools/memory_search.ts");

type Index = {
  model?: string;
  embedModel?: string;
  count?: number;
  vectors: Record<string, unknown>;
  hashes?: Record<string, string>;
};

function writeIndex(index: Index, pretty = false): void {
  writeFileSync(INDEX, JSON.stringify(index, null, pretty ? 2 : 0));
}

function countScans(): number {
  return embedIndexStats.scans;
}

function readOne(path: string): ReturnType<typeof readEmbedVectors> {
  return readEmbedVectors(INDEX, [path]);
}

// --- юнит: чтение по отрезкам ---

test("читает вектор запрошенного документа, не разбирая остальные", () => {
  resetEmbedIndexCache();
  const vectors: Record<string, number[]> = {};
  for (let i = 0; i < 200; i++) {
    vectors[`cards/unrelated-${i}.md`] = Array.from(
      { length: 32 },
      (_, k) => i + k,
    );
  }
  vectors["cards/ivan.md"] = [1, 0, 0, 0];
  writeIndex({ model: "stub", vectors, hashes: { "cards/ivan.md": "abc" } });

  const scansBefore = countScans();
  const result = readOne("cards/ivan.md");
  assert.equal(result.ok, true);
  assert.ok(result.ok && result.vectors.get("cards/ivan.md"));
  assert.deepEqual(
    result.ok && result.vectors.get("cards/ivan.md"),
    [1, 0, 0, 0],
  );
  // Векторы читаются только запрошенные, а не все 201.
  assert.equal(result.ok && result.vectors.size, 1);
  assert.equal(countScans() - scansBefore, 1);

  // Повторное обращение с тем же отпечатком: структуру не пересканируем, вектор читаем заново.
  const vectorsBefore = embedIndexStats.vectors;
  const second = readOne("cards/ivan.md");
  assert.equal(second.ok, true);
  assert.equal(countScans() - scansBefore, 1);
  assert.equal(embedIndexStats.vectors - vectorsBefore, 1);
  assert.deepEqual(
    second.ok && second.vectors.get("cards/ivan.md"),
    [1, 0, 0, 0],
  );
});

test("несколько запрошенных путей: отсутствующие просто пропускаются", () => {
  writeIndex({
    model: "stub",
    vectors: {
      "cards/ivan.md": [1, 0],
      "cards/petr.md": [0, 1],
      "cards/ghost.md": [0, 0],
    },
  });
  const result = readEmbedVectors(INDEX, [
    "cards/ivan.md",
    "cards/petr.md",
    "cards/ghost.md",
    "cards/none.md",
  ]);
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  assert.deepEqual(
    [...result.vectors.keys()],
    ["cards/ivan.md", "cards/petr.md", "cards/ghost.md"],
  );
  assert.deepEqual(result.vectors.get("cards/petr.md"), [0, 1]);
});

test("форматированный JSON с hashes и вложенными полями читается так же", () => {
  writeIndex(
    {
      model: "stub",
      embedModel: "m",
      count: 2,
      hashes: { "cards/ivan.md": "a{b}c]d", "cards/petr.md": "e" },
      vectors: { "cards/ivan.md": [1, 0, 0, 0], "cards/petr.md": [0, 1, 0, 0] },
    },
    true,
  );
  const result = readOne("cards/ivan.md");
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.ok && result.vectors.get("cards/ivan.md"),
    [1, 0, 0, 0],
  );
});

test("подмена источника: переписано с тем же размером и обнулённым mtime — всё равно видно", () => {
  writeIndex({ model: "stub", vectors: { "cards/ivan.md": [1, 0, 0, 0] } });
  const before = readOne("cards/ivan.md");
  assert.deepEqual(
    before.ok && before.vectors.get("cards/ivan.md"),
    [1, 0, 0, 0],
  );

  const stat = statSync(INDEX);
  // Тот же размер строки (числа той же ширины) + попытка вернуть старое mtime.
  writeIndex({ model: "stub", vectors: { "cards/ivan.md": [0, 0, 0, 1] } });
  utimesSync(INDEX, stat.atime, stat.mtime);
  assert.equal(statSync(INDEX).size, stat.size);

  const after = readOne("cards/ivan.md");
  assert.equal(after.ok, true);
  assert.deepEqual(
    after.ok && after.vectors.get("cards/ivan.md"),
    [0, 0, 0, 1],
  );
});

test("битый и усечённый файл — отказ без исключения, потом починка читается сразу", () => {
  writeIndex({
    model: "stub",
    vectors: { "cards/ivan.md": [1, 0, 0, 0], "cards/petr.md": [0, 1, 0, 0] },
  });
  assert.equal(readOne("cards/ivan.md").ok, true);

  const size = statSync(INDEX).size;
  truncateSync(INDEX, Math.floor(size / 2));
  const truncated = readOne("cards/ivan.md");
  assert.equal(truncated.ok, false);

  writeFileSync(INDEX, "");
  assert.equal(readOne("cards/ivan.md").ok, false);

  writeFileSync(INDEX, '{"vectors": {"cards/ivan.md": [1, 0, 0, 0]}} хвост');
  assert.equal(readOne("cards/ivan.md").ok, false);

  writeFileSync(INDEX, '{"vectors": []}');
  assert.equal(readOne("cards/ivan.md").ok, false);

  writeFileSync(INDEX, '{"model": "stub"}');
  assert.equal(readOne("cards/ivan.md").ok, false);

  writeFileSync(INDEX, '{"vectors": {"cards/ivan.md": ["oops", 1]}}');
  assert.equal(readOne("cards/ivan.md").ok, false);

  // 1e999 → Infinity: Number.isFinite отсекает, как прежний isVectorIndex.
  writeFileSync(INDEX, '{"vectors": {"cards/ivan.md": [1e999, 0]}}');
  assert.equal(readOne("cards/ivan.md").ok, false);

  writeIndex({ model: "stub", vectors: { "cards/ivan.md": [1, 2, 3, 4] } });
  const fixed = readOne("cards/ivan.md");
  assert.equal(fixed.ok, true);
  assert.deepEqual(
    fixed.ok && fixed.vectors.get("cards/ivan.md"),
    [1, 2, 3, 4],
  );
});

test("нет файла — отказ (поиск уйдёт в BM25), без исключения", () => {
  unlinkSync(INDEX);
  const result = readOne("cards/ivan.md");
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.log, true);
});

test("чужая кривая запись в индексе не мешает читать нужные векторы", () => {
  resetEmbedIndexCache();
  writeIndex({
    model: "stub",
    vectors: { "cards/ivan.md": [1, 0, 0, 0], "cards/ghost.md": ["oops", 1] },
  });
  const result = readOne("cards/ivan.md");
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.ok && result.vectors.get("cards/ivan.md"),
    [1, 0, 0, 0],
  );
});

test("конкурентная перезапись (tmp+rename и на месте): результат всегда целый", () => {
  resetEmbedIndexCache();
  const v1 = { model: "stub", vectors: { "cards/ivan.md": [1, 0, 0, 0] } };
  const v2 = { model: "stub", vectors: { "cards/ivan.md": [0, 0, 0, 1] } };
  writeIndex(v1);
  for (let i = 0; i < 40; i++) {
    const next = i % 2 === 0 ? v2 : v1;
    if (i % 3 === 0) {
      // оборванная запись на месте: файл на миг усечён
      writeFileSync(INDEX, JSON.stringify(next).slice(0, 20));
    } else if (i % 3 === 1) {
      const tmp = `${INDEX}.tmp`;
      writeFileSync(tmp, JSON.stringify(next));
      renameSync(tmp, INDEX);
    } else {
      writeFileSync(INDEX, JSON.stringify(next));
    }
    const result = readOne("cards/ivan.md");
    if (result.ok) {
      const vector = result.vectors.get("cards/ivan.md");
      assert.equal(vector?.length, 4);
      assert.ok(
        JSON.stringify(vector) === "[1,0,0,0]" ||
          JSON.stringify(vector) === "[0,0,0,1]",
        `неожиданный вектор: ${JSON.stringify(vector)}`,
      );
    }
  }
  writeIndex(v1);
  assert.equal(readOne("cards/ivan.md").ok, true);
});

// --- интеграция: поиск в hybrid-режиме ---

function stubFetch(): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = () =>
    Promise.resolve(
      new Response(JSON.stringify({ data: [{ embedding: [1, 0, 0, 0] }] }), {
        status: 200,
      }),
    );
  return () => {
    globalThis.fetch = original;
  };
}

test("поиск: валидный индекс даёт hybrid-rrf, битый и отсутствующий — тихий откат на BM25", async () => {
  const restore = stubFetch();
  try {
    writeIndex({
      model: "stub",
      vectors: { "cards/ivan.md": [1, 0, 0, 0], "cards/petr.md": [0, 1, 0, 0] },
    });
    const hybrid = await searchMemory({ query: "монтаж" });
    assert.equal(hybrid.engine, "hybrid-rrf");
    assert.ok(hybrid.hits.some((hit) => hit.file === "cards/ivan.md"));

    // Индекс усечён посреди записи: поиск не падает и остаётся на BM25.
    const size = statSync(INDEX).size;
    writeFileSync(
      INDEX,
      JSON.stringify({
        model: "stub",
        vectors: {
          "cards/ivan.md": [1, 0, 0, 0],
          "cards/petr.md": [0, 1, 0, 0],
        },
      }).slice(0, Math.floor(size / 2)),
    );
    const broken = await searchMemory({ query: "монтаж" });
    assert.equal(broken.error, undefined);
    assert.equal(broken.engine, "bm25");
    assert.ok(broken.hits.length > 0);

    // Индекса нет вовсе.
    unlinkSync(INDEX);
    const missing = await searchMemory({ query: "монтаж" });
    assert.equal(missing.error, undefined);
    assert.equal(missing.engine, "bm25");
    assert.ok(missing.hits.length > 0);

    // Починили — dense-слой вернулся без перезапуска.
    writeIndex({ model: "stub", vectors: { "cards/ivan.md": [1, 0, 0, 0] } });
    const again = await searchMemory({ query: "монтаж" });
    assert.equal(again.engine, "hybrid-rrf");
  } finally {
    restore();
  }
});

test("поиск: вектор нужного документа испорчен — как раньше, откат на BM25", async () => {
  const restore = stubFetch();
  try {
    writeIndex({
      model: "stub",
      vectors: { "cards/ivan.md": ["oops"], "cards/petr.md": [0, 1, 0, 0] },
    });
    const result = await searchMemory({ query: "монтаж" });
    assert.equal(result.error, undefined);
    assert.equal(result.engine, "bm25");
    assert.ok(result.hits.length > 0);
  } finally {
    restore();
  }
});

test("поиск: индекс без единого вектора своей области — эмбеддинг запроса не тратится", async () => {
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = () => {
    requests += 1;
    throw new Error("сеть не должна вызываться");
  };
  try {
    writeIndex({ model: "stub", vectors: { "cards/ghost.md": [1, 0, 0, 0] } });
    const result = await searchMemory({ query: "монтаж" });
    assert.equal(requests, 0);
    assert.equal(result.engine, "bm25");
    assert.ok(result.hits.length > 0);
  } finally {
    globalThis.fetch = original;
  }
});
