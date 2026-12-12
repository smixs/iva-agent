// Вид SessionTurn.tla для скилла statechart: подписи словами кода iva-core.
// Двоеточий в подписях нет: Mermaid обрывает на нём подпись состояния.
// Последовательность модели приходит массивом или объектом с ключами "1", "2", …;
// множество — массивом.
type Seq<T> = readonly T[] | Record<string, T> | undefined;
type Ev = { ty: string; x: string };
type Vars = {
  status: "idle" | "running" | "reset";
  phase: Seq<string>;
  log: Seq<Ev>;
  answers: Seq<string>;
};

const PHASE: Record<string, string> = {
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

const STATUS: Record<Vars["status"], string> = {
  idle: "сессия idle",
  running: "сессия running",
  reset: "сессия сброшена",
};

const seq = <T>(s: Seq<T>): readonly T[] =>
  Array.isArray(s)
    ? (s as readonly T[])
    : Object.values<T>((s ?? {}) as Record<string, T>);

const phaseOf = (v: Vars, t: number): string =>
  PHASE[seq(v.phase)[t - 1]] ?? "?";

export const title = "Сессия и ход iva-core, поток событий для Ивы";

export const state = (v: Vars): string =>
  `${STATUS[v.status]} · ход 1 ${phaseOf(v, 1)} · ход 2 ${phaseOf(v, 2)}`;

export const group = (v: Vars): string =>
  v.status === "reset"
    ? "сброс"
    : v.status === "running"
      ? "ход идёт"
      : "покой";

export const colors: Record<string, string> = {
  "ход идёт": "blue",
  покой: "teal",
  сброс: "orange",
};

const emitted = (from: Vars, to: Vars): string =>
  seq(to.log)
    .slice(seq(from.log).length)
    .map((e) => (e.x ? `${e.ty} ${e.x}` : e.ty))
    .join(", ");

const turnOf = (from: Vars, to: Vars): string => {
  const a = seq(from.phase);
  const b = seq(to.phase);
  const i = b.findIndex((p, k) => p !== a[k]);
  return i >= 0 ? ` ${String(i + 1)}` : "";
};

export const step = (action: string, from: Vars, to: Vars): string => {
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
