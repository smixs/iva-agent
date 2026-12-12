// Вид для скилла statechart (модель specs/InputQuestion.tla): подписи словами владельца.
// Двоеточий в подписях нет: Mermaid.js обрывает на нём подпись состояния.
// Множество модели (lost) приходит массивом.
type Vars = {
  phase: "running" | "parked" | "continuing" | "done";
  intent: "none" | "ask" | "answer";
  asked: boolean;
  shown: boolean;
  lost: readonly unknown[];
  resolvedBy: "none" | "tap" | "reply" | "dismiss";
  answers: number;
  newTurns: number;
};

const place = (v: Vars): string => {
  if (v.lost.length > 0) return "Ответ владельца принят и пропал, ход стоит";
  if (v.phase === "running") {
    if (v.intent === "ask") return "Иве нужен выбор владельца";
    if (v.intent === "answer") return "Ива справляется сама";
    return "Ход идёт, Ива думает";
  }
  if (v.phase === "parked")
    return v.shown
      ? "Вопрос с кнопками в чате, ход ждёт ответа"
      : "Ход ждёт ответа, вопрос ещё не в чате";
  if (v.phase === "continuing")
    return v.shown
      ? "Ход продолжается с ответом, кнопки ещё видны"
      : "Ход продолжается с ответом";
  if (v.intent === "ask" && !v.asked) return "Итог без вопроса владельцу";
  return v.shown ? "Итог в чате, кнопки ещё видны" : "Итог в чате";
};

export const title = "Вопрос владельцу посреди хода";

export const state = (v: Vars): string => place(v);

export const group = (v: Vars): string => {
  if (
    v.lost.length > 0 ||
    (v.phase === "done" && v.intent === "ask" && !v.asked)
  )
    return "сломано";
  if (v.phase === "parked" || v.phase === "continuing") return "вопрос";
  return "ход";
};

export const colors: Record<string, string> = {
  сломано: "orange",
  вопрос: "blue",
  ход: "teal",
};

const lostMore = (from: Vars, to: Vars): boolean =>
  to.lost.length > from.lost.length;

export const step = (action: string, from: Vars, to: Vars): string | null => {
  switch (action) {
    case "Decide":
      return to.intent === "ask"
        ? "Иве нужен выбор владельца"
        : "Ива решает сама";
    case "Ask":
      return "Ива задаёт вопрос, ход паркуется";
    case "Finish":
      return from.phase === "continuing"
        ? "Ива пишет итог с ответом"
        : "Ива пишет итог";
    case "PostQuestion":
      return "вопрос с кнопками приходит в чат";
    case "Tap":
      return "владелец жмёт кнопку";
    case "DeliverTap":
      if (lostMore(from, to)) return "нажатие принято и выброшено";
      if (to.answers > from.answers) return "нажатие доходит до хода";
      if (to.newTurns > from.newTurns)
        return "лишнее нажатие становится сообщением";
      return "лишнее нажатие гаснет";
    case "Reply":
      if (lostMore(from, to)) return "reply принят и выброшен";
      if (to.resolvedBy === "dismiss" && from.resolvedBy !== "dismiss")
        return "reply уходит сообщением, вопрос закрыт пропуском";
      if (to.answers > from.answers) return "reply доходит до хода";
      return "reply становится сообщением";
    case "Settle":
      return "кнопки снимаются";
    case "Done":
      return null;
    default:
      return action;
  }
};
