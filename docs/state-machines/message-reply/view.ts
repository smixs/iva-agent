// Вид для скилла statechart (модель MessageReply.tla): подписи словами владельца, по дорожке
// на ядро. Двоеточий в подписях нет: Mermaid.js обрывает на нём подпись состояния.
type Vars = {
  engine: "eve" | "iva";
  msg: "queued" | "taken" | "lost";
  turn: "none" | "thinking" | "answered" | "ended";
  chat: "busy" | "free";
  reply: "none" | "sending" | "delivered";
};

const LANES: Record<Vars["engine"], string> = {
  eve: "eve — работало",
  iva: "iva-core сейчас",
};

const place = (v: Vars): string => {
  if (v.msg === "lost") return "Сообщение пропало, ответа не будет";
  if (v.msg === "queued") return "Сообщение ждёт, Ива ещё отвечает на прошлое";
  if (v.turn === "none") return "Сергей написал, Ива свободна";
  if (v.turn === "ended") {
    if (v.reply === "delivered") return "Ответ в чате, чат свободен";
    if (v.reply === "sending") return "Чат свободен, а ответ ещё в пути";
    return "Ход кончился без ответа";
  }
  if (v.chat === "free") return "Ход идёт, а чат считается свободным";
  if (v.turn === "thinking")
    return "Чат занят, Ива печатает и зовёт инструменты";
  return v.reply === "delivered"
    ? "Ответ в чате, ход закрывается"
    : "Ответ написан и уходит в Telegram";
};

export const title = "Сергей пишет Иве, ответ приходит в чат";

export const state = (v: Vars): string[] => [LANES[v.engine], place(v)];

export const group = (v: Vars): string => LANES[v.engine];

export const colors: Record<string, string> = {
  [LANES.eve]: "teal",
  [LANES.iva]: "blue",
};

export const step = (action: string): string | null => {
  switch (action) {
    case "TurnStarts":
      return "ход занимает чат и открывает черновик";
    case "PrevEndsClean":
      return "прошлый ход кончился, новый занял чат";
    case "Answer":
      return "модель написала ответ";
    case "HitLimit":
      return "упёрлась в предел шагов, пишет итог";
    case "Deliver":
      return "ответ дошёл до Telegram";
    case "TurnEnds":
      return "ход кончился, чат свободен";
    default:
      return null;
  }
};
