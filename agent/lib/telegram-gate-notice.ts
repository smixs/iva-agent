// Как решение inbound-Gate объясняется модели. Тексты нужны и медиа-шагу, и
// текстовому, поэтому живут в одном месте: расхождение формулировок означало бы,
// что модель по-разному понимает одну и ту же пометку.
//
// Ни один из текстов НЕ отменяет доставку: помеченный вход всё равно едет в ход,
// но обёрнутый предупреждением — блокировать вход целиком означало бы молча
// терять сообщения владельца.
import { INJECTION_WARNINGS } from "eve/core/compaction";
import { tr } from "./i18n.ts";
import type { SanitizeResult } from "./security-gate.ts";

export function injectionWarning(): string {
  return tr(...INJECTION_WARNINGS);
}

// Гейт режет вход по защитному лимиту. Модель должна знать, что видит не всё, и
// где лежит полная запись — иначе она ответит по обрезку как по целому.
export function inboundTruncationNotice(
  result: Pick<SanitizeResult, "truncatedChars">,
  fullRecordPath?: string,
): string | null {
  if (result.truncatedChars <= 0) return null;
  const count = result.truncatedChars;
  const source = fullRecordPath
    ? tr(
        ` Full saved record: ${fullRecordPath}`,
        ` Полная сохранённая запись: ${fullRecordPath}`,
      )
    : "";
  return tr(
    `[Input truncated by the safety limit: ${count} Unicode character${count === 1 ? "" : "s"} omitted.${source}]`,
    `[Вход усечён защитным лимитом: пропущено ${count} Unicode-символов.${source}]`,
  );
}
