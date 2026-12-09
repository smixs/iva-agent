// Вид для скилла statechart к specs/HookOrder.tla.
export const title = "Порядок событий у хуков Ивы";
export const state = (v) => {
  const n = Object.keys(v.s.ev).length;
  const last = n ? v.s.ev[n] : "ничего";
  return `${n} событий, последнее ${last}${v.s.bad ? ", Trace получил событие не по порядку" : ""}`;
};
export const step = (action) =>
  ({
    TurnStarted: "ход начался",
    StepWithText: "шаг модели с текстом",
    StepSilent: "шаг модели без текста",
    TurnCompleted: "ход кончился",
    TurnFailed: "ход упал",
    EmitPending: "eve шлёт второе событие пары",
    Microtask: "хуки продолжают обход",
    Done: "всё кончилось",
  })[action] ?? action;
