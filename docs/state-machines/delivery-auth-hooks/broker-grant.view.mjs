// Вид для скилла statechart к specs/BrokerGrant.tla: подписи словами владельца.
const PH = {
  before: "не начат",
  live: "идёт",
  cancelled: "отменён",
  ended: "кончился",
};
const G = { none: "нет гранта", valid: "грант действует", gone: "гранта нет" };
const turnOf = (from, to) =>
  [1, 2].find(
    (i) =>
      from.ph[i] !== to.ph[i] ||
      from.g[i] !== to.g[i] ||
      from.calls[i] !== to.calls[i] ||
      from.todo[i] !== to.todo[i],
  ) ?? 1;

export const title = "Грант брокера на ход";

export const state = (v) => [
  `ход 1 ${PH[v.ph[1]]}, ход 2 ${PH[v.ph[2]]}`,
  `${G[v.g[1]]} у хода 1, ${G[v.g[2]]} у хода 2, прошло ${v.clock} из ${v.exp[1] || "—"}`,
];

export const step = (action, from, to) => {
  const i = turnOf(from, to);
  switch (action) {
    case "BeginTurn":
      return `начинается ход ${i}`;
    case "Issue":
      return `ходу ${i} выдан грант на 30 минут`;
    case "Cancel":
      return `владелец останавливает ход ${i}`;
    case "Tick":
      return "проходит время";
    case "TodoAdd":
      return `ход ${i} добавляет пункт в список дел`;
    case "AcpVerify":
      return to.calls[i] === "verified"
        ? `ACP-агент хода ${i} зовёт инструмент, брокер пускает`
        : `ACP-агент хода ${i} зовёт инструмент, брокер отвечает 401`;
    case "AcpExecute":
      return `брокер исполняет вызов хода ${i} или отказывает`;
    case "EndTurn":
      return `ход ${i} кончается`;
    case "Done":
      return "всё кончилось";
    default:
      return action;
  }
};
