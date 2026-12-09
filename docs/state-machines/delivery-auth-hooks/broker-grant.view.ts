// Вид для скилла statechart к specs/BrokerGrant.tla: подписи словами владельца.
// Функции модели над T == {1, 2} приходят объектом с ключами "1" и "2".
type Turn = 1 | 2;
type Phase = "before" | "live" | "cancelled" | "ended";
type Grant = "none" | "valid" | "gone";
type Vars = {
  ph: Record<Turn, Phase>;
  g: Record<Turn, Grant>;
  exp: Record<Turn, number>;
  aborted: Record<Turn, boolean>;
  clock: number;
  calls: Record<Turn, "none" | "verified" | "done">;
  todo: Record<Turn, boolean>;
  addedIn: Turn[];
  refusedLive: boolean;
  lateRun: boolean;
};

const TURNS: Turn[] = [1, 2];
const PH: Record<Phase, string> = {
  before: "не начат",
  live: "идёт",
  cancelled: "отменён",
  ended: "кончился",
};
const G: Record<Grant, string> = {
  none: "нет гранта",
  valid: "грант действует",
  gone: "гранта нет",
};
const turnOf = (from: Vars, to: Vars): Turn =>
  TURNS.find(
    (i) =>
      from.ph[i] !== to.ph[i] ||
      from.g[i] !== to.g[i] ||
      from.calls[i] !== to.calls[i] ||
      from.todo[i] !== to.todo[i],
  ) ?? 1;

export const title = "Грант брокера на ход";

export const state = (v: Vars): string[] => [
  `ход 1 ${PH[v.ph[1]]}, ход 2 ${PH[v.ph[2]]}`,
  `${G[v.g[1]]} у хода 1, ${G[v.g[2]]} у хода 2, прошло ${String(v.clock)} из ${v.exp[1] ? String(v.exp[1]) : "—"}`,
];

export const step = (action: string, from: Vars, to: Vars): string => {
  const i = turnOf(from, to);
  switch (action) {
    case "BeginTurn":
      return `начинается ход ${String(i)}`;
    case "Issue":
      return `ходу ${String(i)} выдан грант на 30 минут`;
    case "Cancel":
      return `владелец останавливает ход ${String(i)}`;
    case "Tick":
      return "проходит время";
    case "TodoAdd":
      return `ход ${String(i)} добавляет пункт в список дел`;
    case "AcpVerify":
      return to.calls[i] === "verified"
        ? `ACP-агент хода ${String(i)} зовёт инструмент, брокер пускает`
        : `ACP-агент хода ${String(i)} зовёт инструмент, брокер отвечает 401`;
    case "AcpExecute":
      return `брокер исполняет вызов хода ${String(i)} или отказывает`;
    case "EndTurn":
      return `ход ${String(i)} кончается`;
    case "Done":
      return "всё кончилось";
    default:
      return action;
  }
};
