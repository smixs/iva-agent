// Вид для скилла statechart к specs/ChannelDelivery.tla: подписи словами владельца.
// Двоеточий в подписях нет: Mermaid обрывает на них подпись состояния.
const TURN = {
  none: "не начат",
  running: "идёт",
  answered: "ответ написан",
  ended: "кончился",
};

const busy = (v) =>
  Object.values(v.h).some((byTurn) =>
    Object.values(byTurn).some((pc) => pc !== "off" && pc !== "done"),
  );

const turnOf = (from, to) => {
  for (const t of [1, 2]) {
    for (const k of ["started", "message", "end", "boundary"]) {
      if (from.h[k][t] !== to.h[k][t]) return t;
    }
    if (from.core[t] !== to.core[t]) return t;
    if (from.entry[t] !== to.entry[t]) return t;
  }
  return 1;
};

export const title = "Доставка событий хода в канал Telegram";

export const state = (v) => {
  const chat =
    v.rec.st === "running" ? `чат занят ходом ${v.rec.turn}` : "чат свободен";
  const drafts = [1, 2]
    .filter((t) => v.draft[t] === "open")
    .map((t) => `черновик ${t}`);
  return [
    `ход 1 ${TURN[v.core[1]]}, ход 2 ${TURN[v.core[2]]}`,
    [
      chat,
      ...drafts,
      busy(v) ? "обработчики работают" : "обработчики молчат",
    ].join(", "),
  ];
};

export const group = (v) => (busy(v) ? "обработчики работают" : "тихо");

export const colors = { "обработчики работают": "orange", тихо: "teal" };

export const step = (action, from, to) => {
  const t = turnOf(from, to);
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
