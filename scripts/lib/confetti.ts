// Конфетти Telegram: сообщение об успехе приходит с анимацией на весь экран.
//
// `message_effect_id` (Bot API 7.4) принимают методы send*, и только в личном чате. Правка старого
// сообщения эффекта не даёт, поэтому «Ура» — всегда новое сообщение. Номера эффектов Telegram в
// документации не публикует; этот проверен в Iva Cloud.
import { CONFETTI_EFFECT_ID } from "../../packages/iva-core/src/turn-outcome.ts";
import { screenPayload } from "./telegram-buttons.ts";

type Send = (
  method: string,
  params: Record<string, unknown>,
) => Promise<unknown>;

const accepted = (answer: unknown) =>
  (answer as { ok?: unknown } | null)?.ok === true;

/** Новое сообщение с конфетти. Telegram отказал эффекту — то же сообщение уходит без него. */
export async function celebrate(
  send: Send,
  chatId: string | number,
  markdown: string,
  extra: Record<string, unknown> = {},
): Promise<boolean> {
  const payload = screenPayload(markdown);
  const method = "rich_message" in payload ? "sendRichMessage" : "sendMessage";
  const body = { chat_id: chatId, ...payload, ...extra };
  if (
    Number(chatId) > 0 &&
    accepted(
      await send(method, { ...body, message_effect_id: CONFETTI_EFFECT_ID }),
    )
  )
    return true;
  return accepted(await send(method, body));
}
