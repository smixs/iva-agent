// Вид для скилла statechart: подписи словами владельца, по дорожке на сервер хода.
// Двоеточий в подписях нет: Mermaid.js (GitHub, mermaid-cli) обрывает на нём подпись состояния.
type Vars = {
  engine: "eve" | "ivaBefore" | "ivaFixed";
  server: "woke" | "thinking" | "tool" | "turnDone" | "waiting";
  stream: "none" | "open" | "closed";
  heard: boolean;
  chat: "none" | "answer" | "notDone" | "twice";
  text: boolean;
  dup: boolean;
};

const LANES: Record<Vars["engine"], string> = {
  eve: "eve — работало",
  ivaBefore: "iva-core до T2334 — сломано, починено",
  ivaFixed: "iva-core сейчас, после T2334",
};

const place = (v: Vars): string => {
  if (v.chat === "twice") return "В чат ушли два текста на одно напоминание";
  if (v.chat === "answer") return "В чат уходит ответ Ивы";
  if (v.chat === "notDone")
    return "В чат уходит «Не выполнено» — ход не дал ответа";
  if (v.server === "woke")
    return v.dup ? "Срабатывание взяли два тика" : "Проснулась по расписанию";
  if (v.server === "thinking" || v.server === "tool")
    return "Ход идёт, модель думает и зовёт инструменты";
  if (!v.text) return "Ход кончился на пределе шагов без итога";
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

export const step = (action: string, _from: Vars, to: Vars): string | null => {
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
    case "HitLimit":
      return to.text
        ? "упёрлась в предел шагов, последний шаг пишет итог"
        : "упёрлась в предел шагов (limit 4)";
    case "Boundary":
      return "сервер пишет «жду следующего»";
    case "ReaderEnds":
      if (to.chat === "answer") return "читатель дождался границы хода";
      return to.heard
        ? "граница дошла, а итога нет"
        : "поток кончился без границы хода";
    case "SecondTick":
      return "процесс стоял дольше 30 минут, следующий тик взял то же срабатывание (schedules S1)";
    case "SecondText":
      return "ход повтора шлёт второй текст";
    default:
      return null;
  }
};
