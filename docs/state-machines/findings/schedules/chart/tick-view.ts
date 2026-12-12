// Секундный тик напоминаний: одно разовое напоминание от срока до текста в чате.
// Функции модели над Ticks и Kids приходят объектом с ключами "1", "2", ….
type TickState =
  "idle" | "due" | "claim" | "close" | "list" | "dispatch" | "done";
type Kid = {
  kind: "none" | "normal" | "retry";
  st: "none" | "run" | "sent" | "done";
};
type Vars = {
  firing: number;
  delivered: boolean;
  abandoned: boolean;
  expired: boolean;
  kid: Record<number, Kid | undefined>;
  pc: Record<number, TickState>;
  texts: number;
  claims: number;
};

const KIDS = [1, 2, 3, 4];
const TICKS = [1, 2, 3];
const FLY = new Set<TickState>(["due", "claim", "close", "list", "dispatch"]);
const row = (v: Vars): string => {
  if (v.firing === 0) return "Напоминание ждёт срока";
  if (v.delivered) return "Доставка записана";
  if (v.abandoned) return "Закрыто как брошенное, ждёт тихого повтора";
  return v.expired
    ? "Сработало, окно жизни 30 мин прошло"
    : "Сработало, ход в окне жизни";
};
const kids = (v: Vars): string => {
  const live = KIDS.filter(
    (k) => v.kid[k] && (v.kid[k].st === "run" || v.kid[k].st === "sent"),
  );
  const ticks = TICKS.filter((t) => FLY.has(v.pc[t])).length;
  const turns =
    live.length === 0
      ? "ходов нет"
      : live
          .map((k) =>
            v.kid[k]?.kind === "normal" ? "обычный ход" : "ход повтора",
          )
          .join(" и ");
  return `тиков в работе ${String(ticks)}, ${turns}, текстов в чате ${String(v.texts)}`;
};
export const title = "Напоминание от срока до текста в чате";
export const state = (v: Vars): string[] => [row(v), kids(v)];
export const group = (v: Vars): string =>
  v.texts > 1
    ? "Текст ушёл дважды"
    : v.texts === 1
      ? "Текст в чате"
      : "Текста ещё нет";
export const colors: Record<string, string> = {
  "Текста ещё нет": "blue",
  "Текст в чате": "teal",
  "Текст ушёл дважды": "pink",
};
export const step = (action: string, from: Vars, to: Vars): string | null => {
  switch (action) {
    case "TickStart":
      return "наступает секунда, хозяин зовёт тик";
    case "Due":
    case "Claim":
      return to.claims > from.claims ? "тик берёт строку" : "тик смотрит сроки";
    case "Close":
      return to.abandoned && !from.abandoned
        ? "тик закрывает срабатывание как брошенное"
        : "тик ищет брошенные";
    case "List":
      return "тик читает таблицу";
    case "Dispatch":
      return "тик запускает ходы";
    case "KidSend":
      return to.texts > from.texts
        ? "ход шлёт текст в чат"
        : "ход повтора видит исход и уходит";
    case "KidRecord":
      return "ход записывает доставку";
    case "Expire":
      return "процесс стоит дольше 30 мин";
    default:
      return null;
  }
};
