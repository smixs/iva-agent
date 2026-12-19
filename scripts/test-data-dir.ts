// `npm test` грузит этот файл раньше тестов (`node --import`): весь прогон пишет данные во
// временный каталог, а не в `data/` клона и не в каталог живой Ивы из окружения. Иначе строки
// пробуждения из тестов (`data/agent-wakes/`) разбудили бы агента Ивы, которая работает в той же
// папке (ADR-0040, W1897). Каждый процесс файла тестов создаёт свой каталог и снимает его при
// выходе; процессы, которые тест запускает сам, получают каталог через окружение.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TEST_DATA_DIR_ENV = "IVA_TEST_DATA_DIR";

if (process.env[TEST_DATA_DIR_ENV] === undefined) {
  const dir = mkdtempSync(join(tmpdir(), "iva-test-data-"));
  process.env[TEST_DATA_DIR_ENV] = dir;
  process.env.ASSISTANT_DATA_DIR = dir;
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
} else {
  process.env.ASSISTANT_DATA_DIR = process.env[TEST_DATA_DIR_ENV];
}
