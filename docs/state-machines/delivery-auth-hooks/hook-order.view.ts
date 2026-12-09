// Вид для скилла statechart к specs/HookOrder.tla.
// Последовательность модели приходит объектом с ключами "1", "2", …; пустая — {}.
type Vars = {
  s: {
    ev: Record<number, string>;
    mq: Record<number, Record<number, number>>;
    last: Record<string, number>;
    bad: boolean;
  };
  pc: "start" | "step" | "over";
  pend: Record<number, string>;
  steps: number;
};

const STEPS: Record<string, string> = {
  TurnStarted: "ход начался",
  StepWithText: "шаг модели с текстом",
  StepSilent: "шаг модели без текста",
  TurnCompleted: "ход кончился",
  TurnFailed: "ход упал",
  EmitPending: "eve шлёт второе событие пары",
  Microtask: "хуки продолжают обход",
  Done: "всё кончилось",
};

export const title = "Порядок событий у хуков Ивы";

export const state = (v: Vars): string => {
  const n = Object.keys(v.s.ev).length;
  const last = n ? v.s.ev[n] : "ничего";
  return `${String(n)} событий, последнее ${last}${v.s.bad ? ", Trace получил событие не по порядку" : ""}`;
};

export const step = (action: string): string => STEPS[action] ?? action;
