// Проверки хода, которые owner-плагин ставит поверх модели (IVA-CHECKS-1218).
//
//   • replyCheck(text) — финальный текст хода до доставки. Строка = ошибка для модели:
//     ответ не уходит, в разговор добавляется сообщение с ошибкой и подсказкой, и модель
//     переписывает ответ на следующем шаге того же хода. Не больше MAX_REPLY_REJECTIONS
//     раз за ход, потом ответ уходит как есть (выход не теряется).
//   • toolCallGuard(call) — вызов инструмента до исполнения. Строка = отказ: инструмент
//     не запускается, модель получает ошибку с подсказкой вместо результата.
//
// Ядро знает только эти две точки; кто и с каким доверием их заполняет, решает
// authored-слой (agent/lib/turn-checks.ts): в eve-ядре нет plugins.json. Сбой, неверный
// тип и зависание дольше TURN_CHECK_TIMEOUT_MS считаются «замечаний нет»: проверка не
// может уронить ход. Тексты сообщений и аргументы инструментов здесь не логируются.

export type ReplyCheck = (
  text: string,
) => string | null | undefined | Promise<string | null | undefined>;
export type ToolCallInfo = {
  readonly toolName: string;
  readonly input: unknown;
};
export type ToolCallGuard = (
  call: ToolCallInfo,
) => string | null | undefined | Promise<string | null | undefined>;

export const TURN_CHECK_TIMEOUT_MS = 1_000;
export const MAX_REPLY_REJECTIONS = 2;
export const REPLY_CHECK_LABEL = "Проверка ответа";

let replyCheck: ReplyCheck | null = null;
let toolCallGuard: ToolCallGuard | null = null;

export function setReplyCheck(check: ReplyCheck | null): void {
  replyCheck = typeof check === "function" ? check : null;
}

export function setToolCallGuard(guard: ToolCallGuard | null): void {
  toolCallGuard = typeof guard === "function" ? guard : null;
}

async function bounded<T>(
  run: () => T | Promise<T>,
  what: string,
): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          console.error(`[iva-core] ${what} timeout`);
          resolve(null);
        }, TURN_CHECK_TIMEOUT_MS);
      }),
    ]);
  } catch {
    console.error(`[iva-core] ${what} threw`);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const nonEmpty = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

/** Ошибка для модели или null — ответ можно отдавать. */
export async function runReplyCheck(text: string): Promise<string | null> {
  const check = replyCheck;
  if (!check || !text) return null;
  return nonEmpty(await bounded(() => check(text), "reply check"));
}

/** Причина отказа для модели или null — инструмент можно запускать. */
export async function runToolCallGuard(
  call: ToolCallInfo,
): Promise<string | null> {
  const guard = toolCallGuard;
  if (!guard) return null;
  return nonEmpty(await bounded(() => guard(call), "tool call guard"));
}
