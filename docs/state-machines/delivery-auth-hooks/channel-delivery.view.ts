// Вид для скилла statechart к specs/ChannelDelivery.tla: подписи словами владельца.
// Двоеточий в подписях нет: Mermaid обрывает на них подпись состояния.
// Функции модели над Turns == {1, 2} приходят объектом с ключами "1" и "2".
type Turn = 1 | 2;
type Core = "none" | "running" | "answered" | "ended";
type Kind = "started" | "message" | "end" | "boundary";
type Pc = "off" | "wait" | "close" | "cas" | "visit" | "done";
type Vars = {
  core: Record<Turn, Core>;
  h: Record<Kind, Record<Turn, Pc>>;
  rec: { st: "idle"; turn: 0 } | { st: "running"; turn: Turn };
  draft: Record<Turn, "none" | "open" | "closed" | "gone">;
  bcur: Record<Turn, number>;
  replied: Record<Turn, boolean>;
  entry: Record<Turn, "none" | "open" | "noted">;
  read: Turn[];
  delivered: Record<Turn, boolean>;
  early: boolean;
  foreign: boolean;
};

const TURNS: Turn[] = [1, 2];
const KINDS: Kind[] = ["started", "message", "end", "boundary"];
const TURN: Record<Core, string> = {
  none: "не начат",
  running: "идёт",
  answered: "ответ написан",
  ended: "кончился",
};

const busy = (v: Vars): boolean =>
  KINDS.some((k) =>
    TURNS.some((t) => v.h[k][t] !== "off" && v.h[k][t] !== "done"),
  );

const turnOf = (from: Vars, to: Vars): Turn => {
  for (const t of TURNS) {
    for (const k of KINDS) {
      if (from.h[k][t] !== to.h[k][t]) return t;
    }
    if (from.core[t] !== to.core[t]) return t;
    if (from.entry[t] !== to.entry[t]) return t;
  }
  return 1;
};

export const title = "Доставка событий хода в канал Telegram";

export const state = (v: Vars): string[] => {
  const chat =
    v.rec.st === "running"
      ? `чат занят ходом ${String(v.rec.turn)}`
      : "чат свободен";
  const drafts = TURNS.filter((t) => v.draft[t] === "open").map(
    (t) => `черновик ${String(t)}`,
  );
  return [
    `ход 1 ${TURN[v.core[1]]}, ход 2 ${TURN[v.core[2]]}`,
    [
      chat,
      ...drafts,
      busy(v) ? "обработчики работают" : "обработчики молчат",
    ].join(", "),
  ];
};

export const group = (v: Vars): string =>
  busy(v) ? "обработчики работают" : "тихо";

export const colors: Record<string, string> = {
  "обработчики работают": "orange",
  тихо: "teal",
};

export const step = (action: string, from: Vars, to: Vars): string => {
  const t = String(turnOf(from, to));
  switch (action) {
    case "StartTurn":
      return `ядро начинает ход ${t}`;
    case "ReadHelper":
      return `ход ${t} читает итог помощника`;
    case "Answer":
      return `ход ${t} пишет итоговый ответ`;
    case "End":
      return `ход ${t} кончается, ядро шлёт конец хода и «жду следующего»`;
    case "EmitBoundary":
      return `eve шлёт «жду следующего» хода ${t}`;
    case "StartedPublish":
      return `начало хода ${t} занимает чат и открывает черновик`;
    case "MessageDeliver":
      return `ответ хода ${t} дошёл до Telegram`;
    case "EndForget":
      return `конец хода ${t} закрывает свой черновик`;
    case "EndCas":
      return to.rec.st === from.rec.st
        ? `конец хода ${t} не трогает чат`
        : `конец хода ${t} освобождает чат`;
    case "BoundaryNext":
      return to.rec.st !== from.rec.st
        ? `«жду следующего» хода ${t} освобождает чат`
        : `«жду следующего» хода ${t} закрывает черновик`;
    case "Done":
      return "всё кончилось";
    default:
      return action;
  }
};
