// Вид SessionTurn.tla для скилла statechart: подписи словами кода iva-core.
// Двоеточий в подписях нет: Mermaid обрывает на нём подпись состояния.
const PHASE = {
  none: "не отправлен",
  queued: "в цепочке sessionQueues",
  prep: "turn.started, резолверы",
  loop: "между шагами",
  call: "вызов модели",
  done: "кончился",
  dropped: "выброшен, сессии нет",
  stuck: "застрял без конца",
  dead: "убит рестартом",
};

const STATUS = {
  idle: "сессия idle",
  running: "сессия running",
  reset: "сессия сброшена",
};

const seq = (s) => (Array.isArray(s) ? s : Object.values(s ?? {}));

const phaseOf = (v, t) => PHASE[seq(v.phase)[t - 1]] ?? "?";

export const title = "Сессия и ход iva-core, поток событий для Ивы";

export const state = (v) =>
  `${STATUS[v.status]} · ход 1 ${phaseOf(v, 1)} · ход 2 ${phaseOf(v, 2)}`;

export const group = (v) =>
  v.status === "reset"
    ? "сброс"
    : v.status === "running"
      ? "ход идёт"
      : "покой";

export const colors = { "ход идёт": "blue", покой: "teal", сброс: "orange" };

const emitted = (from, to) =>
  seq(to.log)
    .slice(seq(from.log).length)
    .map((e) => (e.x ? `${e.ty} ${e.x}` : e.ty))
    .join(", ");

const turnOf = (from, to) => {
  const a = seq(from.phase);
  const b = seq(to.phase);
  const i = b.findIndex((p, k) => p !== a[k]);
  return i >= 0 ? ` ${i + 1}` : "";
};

export const step = (action, from, to) => {
  const ev = emitted(from, to);
  const tail = ev ? ` → ${ev}` : "";
  switch (action) {
    case "Send":
      return `send() хода${turnOf(from, to)}${tail}`;
    case "StartOp":
      return `цепочка запускает ход${turnOf(from, to)}${tail}`;
    case "PrepDone":
      return `резолверы готовы, try runToolLoop`;
    case "PrepThrow":
      return `бросок до try${tail}`;
    case "StepStart":
      return `шаг цикла${tail}`;
    case "StepEnd":
      return `модель ответила${tail}`;
    case "Cancel":
      return `cancelTurn ${seq(to.answers).join(" ")}`;
    case "Reset":
      return "reset() сессии";
    case "BgDone":
      return `фоновая свёртка${tail}`;
    case "Restart":
      return "рестарт процесса";
    case "Done":
      return "конец сценария";
    case "Open":
      return `клиент открыл GET stream хода${turnOf(from, to) || ""}`;
    default:
      return action;
  }
};
