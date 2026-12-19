export { defineExtension } from "./definitions.ts";
export const EXTENSION_SLUG_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
export const CONNECTION_SLUG_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * Доверенная обработка исходящего текста до рендера и outbound-Gate (ADR-0037).
 * Плагин возвращает строку или Promise строки; ядро само ограничивает ожидание и
 * откатывает отправку к исходному тексту при сбое.
 */
export type OutboundTextContext = {
  readonly path: "chat" | "schedule" | "caption" | "status" | "notice";
  readonly mode: "rich" | "html" | "plain";
};
export type OutboundTextHandler = (
  text: string,
  context: OutboundTextContext,
) => string | Promise<string>;

/**
 * Подсказка стиля и длины ответа до хода модели (ADR-0038). Это не вторая
 * системная инструкция: ядро вставляет текст только в рамке presentation-only,
 * подчинённой правилам безопасности и владельца. Контекст намеренно узкий — вид
 * хода и канал, без содержимого сообщений.
 */
export type ResponseStyleHintContext = {
  readonly turnKind: string;
  readonly channelKind?: string;
};
export type ResponseStyleHintHandler = (
  context: ResponseStyleHintContext,
) => string | Promise<string>;

/**
 * Проверка финального ответа хода (IVA-CHECKS-1218): строка — ошибка с подсказкой для
 * модели, ответ не уходит и переписывается в том же ходе; null — замечаний нет.
 */
export type ReplyCheckHandler = (
  text: string,
) => string | null | Promise<string | null>;

/** Отказ вызову инструмента до исполнения: строка — ошибка для модели, null — можно. */
export type ToolCallGuardHandler = (call: {
  readonly toolName: string;
  readonly input: unknown;
}) => string | null | Promise<string | null>;
