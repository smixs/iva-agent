// Один дом для authored-дерева и операционных скриптов: обе половины установки обязаны
// выбрать один и тот же чат.
// Адресаты сообщений Ивы без хода пользователя.
//   notificationChat — Report и предложения обновлений: TELEGRAM_DIGEST_CHAT_ID, иначе владелец.
//   ownerChat — личный чат владельца (первый id Allowlist): Watch, Brief, Signal, ответ агента после
//   провала задания. Туда идёт почта и переписка, а тап кнопки принимается только в личном чате.
export function notificationChat(
  env: Record<string, string | undefined> = process.env,
): string {
  const digest = String(env.TELEGRAM_DIGEST_CHAT_ID ?? "").trim();
  return digest || ownerChat(env);
}

export function ownerChat(
  env: Record<string, string | undefined> = process.env,
): string {
  return (
    String(env.TELEGRAM_ALLOWED_USER_IDS ?? "")
      .split(/[,\s]+/)
      .map((id) => id.trim())
      .find(Boolean) ?? ""
  );
}

/** Select only a topic, never a recipient. Non-owner destinations are untouched. */
export function ownerTopic(
  chat: string,
  kind: "brief" | "watch" | "system",
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (!/^[1-9]\d*$/u.test(chat) || chat !== ownerChat(env)) return undefined;
  const id = env[`TELEGRAM_${kind.toUpperCase()}_THREAD_ID`]?.trim();
  if (!id) return undefined;
  if (!/^[1-9]\d*$/u.test(id) || Number(id) > 2147483647)
    throw new Error(`Invalid Telegram ${kind} topic`);
  return id;
}
