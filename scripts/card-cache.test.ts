/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// readCards() в write_card читал и разбирал ВСЕ карточки на каждый вызов (7.3 мс на 293
// карточках, до двух раз за вызов). Здесь проверяется, что кэш по снимку файла (mtime в
// наносекундах, размер, inode) отдаёт тот же результат и ловит любую правку: внешнюю
// (ночной Brain, `git pull`), атомарную запись самим write_card, удаление и добавление.
// Запуск: node --test scripts/card-cache.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tempDir } from "./fixtures/temp-dir.ts";
import { cardCacheStats, readCards } from "../agent/tools/write_card.ts";
import { listCardFiles } from "../agent/lib/card-store.ts";

const body = (title: string, alias = ""): string =>
  [
    "---",
    "type: note",
    "description: test",
    ...(alias ? ["aliases:", `  - ${alias}`] : []),
    "---",
    "",
    `# ${title}`,
    "",
    "## Log",
    "",
    "## Related",
    "",
    "## History",
    "",
  ].join("\n");

function cardFile(
  vault: string,
  rel: string,
  title: string,
  alias = "",
): string {
  const file = join(vault, "cards", rel);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, body(title, alias), "utf8");
  return file;
}

function vaultWith(count: number): string {
  const vault = tempDir("iva-card-cache-");
  for (let i = 0; i < count; i += 1)
    cardFile(vault, `notes/note-${i}.md`, `Заметка ${i}`);
  return vault;
}

// Тик файловых часов на этой ФС — миллисекунды (coarse clock): без паузы ctime правки
// может совпасть с ctime прошлого чтения, и снимок их не отличит. Пауза делает сценарий
// честным: внешняя правка случилась ПОЗЖЕ нашего чтения, а не в том же тике.
const tick = (): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
};

const readDelta = (fn: () => void): { reads: number; scans: number } => {
  const before = { ...cardCacheStats };
  fn();
  return {
    reads: cardCacheStats.fileReads - before.fileReads,
    scans: cardCacheStats.scans - before.scans,
  };
};

test("список файлов тот же и в том же порядке, что listCardFiles", () => {
  const vault = vaultWith(12);
  cardFile(vault, "notes/deep/вложенная.md", "Вложенная");
  const cards = readCards(vault);
  assert.deepEqual(
    cards.map((card) => card.file),
    listCardFiles(vault),
  );
});

test("повторное чтение неизменного vault не читает файлы", () => {
  const vault = vaultWith(20);
  const first = readCards(vault);
  assert.equal(first.length, 20);
  const second = readDelta(() => {
    const again = readCards(vault);
    assert.equal(again.length, 20);
    assert.deepEqual(
      again.map((card) => card.path),
      first.map((card) => card.path),
    );
    assert.equal(again[0].title, first[0].title);
  });
  assert.deepEqual(second, { reads: 0, scans: 1 });
});

test("равнобайтная правка с восстановленным mtime видна на следующем чтении", () => {
  const vault = vaultWith(5);
  const file = join(vault, "cards", "notes", "note-4.md");
  const stamp = new Date(2026, 0, 1, 12, 0, 0);
  utimesSync(file, stamp, stamp);
  readCards(vault);
  tick();
  // Тот же размер байт в байт: «Заметка 4» → «Заметка 9», и mtime возвращён на место —
  // так выглядит правка снаружи для снимка mtime+размер. Ловится по ctime.
  writeFileSync(file, body("Заметка 9"), "utf8");
  utimesSync(file, stamp, stamp);
  const delta = readDelta(() => {
    const cards = readCards(vault);
    assert.equal(cards.length, 5);
    assert.equal(
      cards.find((card) => card.path === "cards/notes/note-4")?.title,
      "Заметка 9",
    );
  });
  assert.deepEqual(delta, { reads: 1, scans: 1 });
});

test("алиас, дописанный снаружи, виден без рестарта", () => {
  const vault = vaultWith(3);
  readCards(vault);
  const file = join(vault, "cards", "notes", "note-0.md");
  writeFileSync(file, body("Заметка 0", "Ромашка"), "utf8");
  const cards = readCards(vault);
  const target = cards.find((card) => card.path === "cards/notes/note-0");
  assert.deepEqual(target?.aliases, ["Ромашка"]);
});

test("атомарная замена файла (новый inode) ловится, даже если mtime совпал", () => {
  const vault = vaultWith(2);
  const file = join(vault, "cards", "notes", "note-1.md");
  const stamp = new Date(2026, 0, 1, 12, 0, 0);
  utimesSync(file, stamp, stamp);
  readCards(vault);
  // Как пишет writeFileAtomicSync: временный файл и rename поверх цели. Содержимое
  // другой длины, mtime принудительно тот же, что у прежнего файла.
  const tmp = `${file}.tmp-rename`;
  writeFileSync(tmp, body("Новая"), "utf8");
  utimesSync(tmp, stamp, stamp);
  renameSync(tmp, file);
  const cards = readCards(vault);
  assert.equal(
    cards.find((card) => card.path === "cards/notes/note-1")?.title,
    "Новая",
  );
});

test("удалённая карточка исчезает из выдачи, добавленная появляется", () => {
  const vault = vaultWith(4);
  readCards(vault);
  rmSync(join(vault, "cards", "notes", "note-2.md"));
  cardFile(vault, "notes/note-new.md", "Новая заметка");
  const delta = readDelta(() => {
    const cards = readCards(vault);
    assert.deepEqual(
      cards.map((card) => card.path),
      [
        "cards/notes/note-0",
        "cards/notes/note-1",
        "cards/notes/note-3",
        "cards/notes/note-new",
      ],
    );
  });
  // Прочитан только новый файл; удалённый и остальные — из кэша.
  assert.deepEqual(delta, { reads: 1, scans: 1 });
});

test("нечитаемая карточка пропускается и не кэшируется как валидная", () => {
  const vault = vaultWith(2);
  writeFileSync(
    join(vault, "cards", "notes", "broken.md"),
    "---\ntype: note\naliases: 'o'brien\n---\n\n# Сломанная\n",
    "utf8",
  );
  const first = readCards(vault);
  assert.deepEqual(
    first.map((card) => card.path),
    ["cards/notes/note-0", "cards/notes/note-1"],
  );
  const delta = readDelta(() => {
    const again = readCards(vault);
    assert.equal(again.length, 2);
  });
  // Сломанный файл перечитывается (и снова жалуется), здоровые — из кэша.
  assert.deepEqual(delta, { reads: 1, scans: 1 });
});
