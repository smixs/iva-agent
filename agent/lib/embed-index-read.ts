// Чтение сайдкар-индекса эмбеддингов (vault/.index/embeddings.json) по нужным векторам.
//
// Файл пишет scripts/memory/embed-index.ts (tmp + rename) и он бывает десятки мегабайт:
// 2112 карточек × 1024 числа ≈ 45 МБ. Прежний loadEmbedIndex читал его целиком, парсил
// и проверял ВСЕ векторы на каждый поиск (замер 10WH: 175 мс и 369 МБ RSS, из них
// ~100 мс чтение и ~75 мс JSON.parse), хотя в области поиска (summaries — 64 документа)
// нужны единицы векторов.
//
// Здесь файл разбирается по требованию:
//   1) один раз на версию файла строится карта «путь → отрезок байт со значением»:
//      структура файла проверяется целиком (JSON-грамматика, ключи, массивы), сами
//      числа внутри неиспользуемых векторов не разбираются и в память не попадают;
//   2) на каждый поиск читаются и проверяются только отрезки документов своей области
//      (массив конечных чисел, как в прежнем isVectorIndex) — они же идут в косинус;
//   3) версия файла — отпечаток inode (dev:ino:size:mtimeNs:ctimeNs), снятый с того же
//      открытого дескриптора, из которого читаем. Сверяется на КАЖДОМ обращении, TTL нет:
//      переписанный или подменённый индекс виден сразу же. Если отпечаток изменился между
//      началом чтения и концом — данным не верим, возвращаем null (поиск остаётся на BM25).
// Битый/усечённый/оборванный файл структурно не разбирается → null → фолбэк на BM25,
// как и раньше.

import {
  closeSync,
  fstatSync,
  openSync,
  readSync,
  type BigIntStats,
} from "node:fs";

const WINDOW = 1 << 20; // окно чтения при разведке структуры файла, 1 МиБ

export interface EmbedVectorSpan {
  /** Смещение байта '[' в файле. */
  start: number;
  /** Смещение байта сразу за ']'. */
  end: number;
}

/** Счётчики для тестов и замеров: сколько раз разбиралась структура файла и сколько векторов прочитано. */
export const embedIndexStats = { scans: 0, vectors: 0 };

interface CachedIndex {
  file: string;
  stamp: string;
  /** null — файл с этим отпечатком структурно не разобрался. */
  spans: Map<string, EmbedVectorSpan> | null;
}

let cached: CachedIndex | null = null;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;

const isSpace = (b: number): boolean =>
  b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09;

// Окно поверх файла: читает по требованию и умеет искать байт нативно (Buffer#indexOf),
// чтобы не гонять 45 МБ байт-в-байт через JS.
export class FileWindow {
  private readonly buf = Buffer.allocUnsafe(WINDOW);
  private base = 0;
  private len = 0;

  private readonly fd: number;
  readonly size: number;

  constructor(fd: number, size: number) {
    this.fd = fd;
    this.size = size;
  }

  private inWindow(pos: number): boolean {
    return pos >= this.base && pos < this.base + this.len;
  }

  private fill(pos: number): boolean {
    if (pos < 0 || pos >= this.size) return false;
    const want = Math.min(this.buf.length, this.size - pos);
    const got = readSync(this.fd, this.buf, 0, want, pos);
    this.base = pos;
    this.len = got;
    return got > 0;
  }

  /** Байт по смещению; -1 за концом файла. */
  byte(pos: number): number {
    if (!this.inWindow(pos) && !this.fill(pos)) return -1;
    return this.buf[pos - this.base];
  }

  /** Ближайшее вхождение байта `value` начиная с pos; -1 — до конца файла нет. */
  find(value: number, from: number): number {
    let pos = from;
    while (pos < this.size) {
      if (!this.inWindow(pos) && !this.fill(pos)) return -1;
      const idx = this.buf
        .subarray(0, this.len)
        .indexOf(value, pos - this.base);
      if (idx !== -1) return this.base + idx;
      pos = this.base + this.len;
    }
    return -1;
  }

  /** Сырые байты [from, to) — точным чтением, не окном (вектор ~10 КБ, окно 1 МиБ). */
  bytes(from: number, to: number): Buffer {
    const out = Buffer.allocUnsafe(Math.max(0, to - from));
    let done = 0;
    while (done < out.length) {
      const got = readSync(this.fd, out, done, out.length - done, from + done);
      if (got <= 0) break;
      done += got;
    }
    return out.subarray(0, done);
  }
}

function skipSpaces(w: FileWindow, pos: number): number {
  let p = pos;
  while (isSpace(w.byte(p))) p++;
  return p;
}

// Строка JSON: возвращает декодированное значение и позицию за закрывающей кавычкой.
function readString(
  w: FileWindow,
  pos: number,
): { value: string; next: number } | null {
  if (w.byte(pos) !== QUOTE) return null;
  let p = pos + 1;
  for (;;) {
    const b = w.byte(p);
    if (b < 0) return null;
    if (b === BACKSLASH) {
      p += 2;
      continue;
    }
    if (b === QUOTE) break;
    p++;
  }
  try {
    const value: unknown = JSON.parse(w.bytes(pos, p + 1).toString("utf8"));
    return typeof value === "string" ? { value, next: p + 1 } : null;
  } catch {
    return null;
  }
}

// Литерал/число: проверяем токен целиком (иначе "tru" или "1e" прошли бы как валидные).
const NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function skipScalar(w: FileWindow, pos: number): number {
  let p = pos;
  for (;;) {
    const b = w.byte(p);
    if (
      b < 0 ||
      b === COMMA ||
      b === CLOSE_BRACE ||
      b === CLOSE_BRACKET ||
      isSpace(b)
    )
      break;
    p++;
  }
  const token = w.bytes(pos, p).toString("utf8");
  if (token === "true" || token === "false" || token === "null") return p;
  NUMBER_RE.lastIndex = 0;
  return NUMBER_RE.test(token) && NUMBER_RE.lastIndex === token.length ? p : -1;
}

// Пропуск произвольного значения (нужен для model/embedModel/count/hashes).
function skipValue(w: FileWindow, pos: number): number {
  const b = w.byte(pos);
  if (b === QUOTE) {
    const s = readString(w, pos);
    return s ? s.next : -1;
  }
  if (b === OPEN_BRACE || b === OPEN_BRACKET) {
    let depth = 0;
    let p = pos;
    for (;;) {
      const c = w.byte(p);
      if (c < 0) return -1;
      if (c === QUOTE) {
        const s = readString(w, p);
        if (!s) return -1;
        p = s.next;
        continue;
      }
      if (c === OPEN_BRACE || c === OPEN_BRACKET) depth++;
      else if (c === CLOSE_BRACE || c === CLOSE_BRACKET) {
        depth--;
        if (depth === 0) return p + 1;
      }
      p++;
    }
  }
  return skipScalar(w, pos);
}

// Векторы: ключ → отрезок байт массива. Внутри массива только числа, поэтому конец —
// первый ']' (JSON-строка с ']' внутри сломает разбор → индекс считается битым).
function scanVectors(
  w: FileWindow,
  pos: number,
  spans: Map<string, EmbedVectorSpan>,
): number {
  if (w.byte(pos) !== OPEN_BRACE) return -1;
  let p = skipSpaces(w, pos + 1);
  if (w.byte(p) === CLOSE_BRACE) return p + 1;
  for (;;) {
    p = skipSpaces(w, p);
    const key = readString(w, p);
    if (!key) return -1;
    p = skipSpaces(w, key.next);
    if (w.byte(p) !== COLON) return -1;
    p = skipSpaces(w, p + 1);
    if (w.byte(p) !== OPEN_BRACKET) return -1;
    const end = w.find(CLOSE_BRACKET, p + 1);
    if (end < 0) return -1;
    spans.set(key.value, { start: p, end: end + 1 });
    p = skipSpaces(w, end + 1);
    const sep = w.byte(p);
    if (sep === COMMA) {
      p++;
      continue;
    }
    if (sep === CLOSE_BRACE) return p + 1;
    return -1;
  }
}

/** Разбор структуры файла целиком: карта путей на отрезки их векторов; null — файл не по формату. */
export function scanEmbedIndexStructure(
  w: FileWindow,
): Map<string, EmbedVectorSpan> | null {
  const spans = new Map<string, EmbedVectorSpan>();
  let p = skipSpaces(w, 0);
  if (w.byte(p) !== OPEN_BRACE) return null;
  p = skipSpaces(w, p + 1);
  if (w.byte(p) === CLOSE_BRACE) return null; // пустой верхний объект — векторов нет
  let hasVectors = false;
  for (;;) {
    p = skipSpaces(w, p);
    const key = readString(w, p);
    if (!key) return null;
    p = skipSpaces(w, key.next);
    if (w.byte(p) !== COLON) return null;
    p = skipSpaces(w, p + 1);
    if (key.value === "vectors") {
      spans.clear();
      p = scanVectors(w, p, spans);
      if (p < 0) return null;
      hasVectors = true;
    } else {
      p = skipValue(w, p);
      if (p < 0) return null;
    }
    p = skipSpaces(w, p);
    const sep = w.byte(p);
    if (sep === COMMA) {
      p++;
      continue;
    }
    if (sep === CLOSE_BRACE) {
      p++;
      break;
    }
    return null;
  }
  // Хвост после верхнего объекта — только пробелы: обрезанный или склеенный файл не принимаем.
  if (skipSpaces(w, p) !== w.size) return null;
  return hasVectors ? spans : null;
}

function stampOf(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function parseVector(raw: Buffer): number[] | null {
  try {
    const value: unknown = JSON.parse(raw.toString("utf8"));
    if (!Array.isArray(value)) return null;
    for (const component of value) {
      if (typeof component !== "number" || !Number.isFinite(component))
        return null;
    }
    return value as number[];
  } catch {
    return null;
  }
}

/**
 * Векторы только для запрошенных путей. `null`-эквивалент (`ok: false`) — индекс
 * отсутствует или испорчен: dense-слой выключается, поиск остаётся на BM25.
 */
export type ReadEmbedVectorsResult =
  | { ok: true; vectors: Map<string, number[]> }
  // log — стоит ли писать ошибку в лог: про отсутствующий/битый файл один раз на версию,
  // а не на каждый поиск.
  | { ok: false; error: string; log: boolean };

export function readEmbedVectors(
  file: string,
  paths: readonly string[],
): ReadEmbedVectorsResult {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (error) {
    return { ok: false, error: String(error), log: true };
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile())
      return { ok: false, error: `${file}: не обычный файл`, log: true };
    const stamp = stampOf(stat);
    if (cached?.file !== file || cached.stamp !== stamp) {
      const size = Number(stat.size);
      const spans = scanEmbedIndexStructure(new FileWindow(fd, size));
      cached = { file, stamp, spans };
      embedIndexStats.scans += 1;
      if (!spans) {
        return {
          ok: false,
          error: `${file}: структура индекса не разобрана`,
          log: true,
        };
      }
    }
    const spans = cached.spans;
    if (!spans) {
      return {
        ok: false,
        error: `${file}: структура индекса не разобрана`,
        log: false,
      };
    }

    const size = Number(stat.size);
    const window = new FileWindow(fd, size);
    const vectors = new Map<string, number[]>();
    for (const path of new Set(paths)) {
      const span = spans.get(path);
      if (!span) continue;
      const vector = parseVector(window.bytes(span.start, span.end));
      embedIndexStats.vectors += 1;
      if (!vector) {
        cached = { file, stamp, spans: null };
        return {
          ok: false,
          error: `${file}: вектор ${path} не массив конечных чисел`,
          log: true,
        };
      }
      vectors.set(path, vector);
    }
    // Пока читали, файл могли переписать на месте: отпечаток после чтения обязан совпасть.
    const after = fstatSync(fd, { bigint: true });
    if (stampOf(after) !== stamp) {
      cached = null;
      return {
        ok: false,
        error: `${file}: файл изменился во время чтения`,
        log: true,
      };
    }
    return { ok: true, vectors };
  } catch (error) {
    return { ok: false, error: String(error), log: true };
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* уже закрыт */
    }
  }
}

/** Сброс кэша — для тестов. */
export function resetEmbedIndexCache(): void {
  cached = null;
}
