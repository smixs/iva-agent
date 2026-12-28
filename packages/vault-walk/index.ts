import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// Один обход «все .md vault» для поиска, индекса ссылок, эмбеддингов и чистки. Технические
// каталоги пишут программы, карточек человека там нет: их пропускает каждый обход. Всё
// остальное — содержимое человека, и обход его видит; кому в названный каталог человека
// заходить нельзя (чистке — в archive, индексу ссылок — в attachments и backup), называет его
// сам. У glob и grep свой, короче (agent/lib/vault-file-search.ts): модель должна уметь
// прочитать любой файл человека по имени, даже в каталоге с техническим именем.
const TECHNICAL_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".obsidian",
  ".claude",
  ".trash",
  ".graph",
  ".index",
  ".cache",
  ".next",
  "dist",
  "node_modules",
  "__pycache__",
]);

export interface VaultWalkOptions {
  /** Каталоги человека, в которые этот обход не заходит, — сверх технических. */
  readonly skip?: readonly string[];
  /** Узнаёт о нечитаемом каталоге и может бросить, если обход обязан быть полным. */
  readonly onUnreadable?: (dir: string, error: unknown) => void;
}

/**
 * Каталог, который прочитал обход, и mtime его записи на момент чтения. Добавление,
 * удаление и переименование файла меняет mtime каталога, поэтому по штампам видно, что
 * список файлов не менялся и обход можно не повторять. Сравнивает штампы тот, кто кэширует.
 */
export interface VaultDirStamp {
  readonly path: string;
  readonly mtimeNs: bigint;
}

/**
 * Файлы обхода и штампы всех прочитанных каталогов. `complete` — false, если хотя бы один
 * каталог не прочитался или не отдал свой mtime: по такому обходу нельзя судить, что
 * список файлов полон, и кэшировать его нельзя.
 */
export interface VaultTree {
  readonly files: readonly string[];
  readonly dirs: readonly VaultDirStamp[];
  readonly complete: boolean;
}

/**
 * Все .md под `dir`, кроме технических каталогов и названных в `skip`: абсолютные пути по
 * алфавиту. Сам `dir` под пропуск не попадает. Нечитаемый каталог пропускается.
 */
export function vaultMarkdownFiles(
  dir: string,
  options: VaultWalkOptions = {},
): string[] {
  return [...vaultMarkdownTree(dir, options).files];
}

/** Тот же обход, но со штампами каталогов — для тех, кто держит список файлов у себя. */
export function vaultMarkdownTree(
  dir: string,
  options: VaultWalkOptions = {},
): VaultTree {
  const skip = new Set([...TECHNICAL_DIRS, ...(options.skip ?? [])]);
  const dirs: VaultDirStamp[] = [];
  let complete = true;
  const walk = (at: string): string[] => {
    // mtime берём ДО чтения каталога: если файл появится между stat и readdir, штамп
    // останется старым, следующий вызов увидит расхождение и перечитает каталог.
    const mtimeNs = directoryMtime(at);
    let entries;
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch (error) {
      complete = false;
      options.onUnreadable?.(at, error);
      return [];
    }
    if (mtimeNs === null) complete = false;
    else dirs.push({ path: at, mtimeNs });
    return entries
      .flatMap((entry) => {
        const path = join(at, entry.name);
        if (entry.isDirectory()) return skip.has(entry.name) ? [] : walk(path);
        return entry.isFile() && entry.name.endsWith(".md") ? [path] : [];
      })
      .sort();
  };
  return { files: walk(dir), dirs, complete };
}

function directoryMtime(dir: string): bigint | null {
  try {
    return statSync(dir, { bigint: true }).mtimeNs;
  } catch {
    return null;
  }
}
