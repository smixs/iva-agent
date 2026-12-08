// Вид для скилла statechart: подписи словами владельца, по дорожке на сервер хода.
// Двоеточий в подписях нет: Mermaid.js (GitHub, mermaid-cli) обрывает на нём подпись состояния.
type Vars = {
  engine: "eve" | "ivaBefore" | "ivaFixed";
  server: "woke" | "thinking" | "tool" | "turnDone" | "waiting";
  stream: "none" | "open" | "closed";
  heard: boolean;
  chat: "none" | "answer" | "notDone";
};

const LANES: Record<Vars["engine"], string> = {
  eve: "eve — работало",
  ivaBefore: "iva-core до T2334 — сломано",
  ivaFixed: "iva-core после T2334 — как в eve",
};

const place = (v: Vars): string => {
  if (v.chat === "answer") return "В чат уходит ответ Ивы";
  if (v.chat === "notDone")
    return "В чат уходит «Не выполнено» — ход не дал ответа";
  if (v.server === "woke") return "Проснулась по расписанию";
  if (v.server === "thinking" || v.server === "tool")
    return "Ход идёт, модель думает и зовёт инструменты";
  if (v.server === "turnDone")
    return v.stream === "open"
      ? "Модель ответила, сервер пишет «ход закончен»"
      : "Сервер закрыл поток на «ход закончен»";
  return v.heard
    ? "Граница хода «жду следующего» дошла до читателя"
    : "«Жду следующего» ушло в закрытый поток";
};

export const title = "Путь напоминания от расписания до итога в чат";

export const state = (v: Vars): string[] => [LANES[v.engine], place(v)];

export const group = (v: Vars): string => LANES[v.engine];

export const colors: Record<string, string> = {
  [LANES.eve]: "teal",
  [LANES.ivaBefore]: "orange",
  [LANES.ivaFixed]: "blue",
};

export const step = (action: string, _from: Vars, to: Vars): string => {
  switch (action) {
    case "StartTurn":
      return "Ива создаёт ход";
    case "CallTool":
      return "модель зовёт инструмент";
    case "ToolReturns":
      return "инструмент ответил";
    case "Answer":
      return to.stream === "closed"
        ? "модель ответила, сервер сразу закрыл поток"
        : "модель ответила";
    case "Boundary":
      return "сервер пишет «жду следующего»";
    case "ReaderEnds":
      return to.chat === "answer"
        ? "читатель дождался границы хода"
        : "поток кончился без границы хода";
    default:
      return "ход окончен";
  }
};
