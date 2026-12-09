// Вид для скилла statechart (модель HelperResult.tla): подписи словами владельца, по дорожке
// на ядро. Двоеточий в подписях нет: Mermaid.js обрывает на нём подпись состояния.
type Vars = {
  engine: "eve" | "iva";
  phase:
    | "asked"
    | "running"
    | "hung"
    | "finished"
    | "woken"
    | "told"
    | "unmarked"
    | "retold";
  result: "none" | "text" | "empty" | "deadline";
};

const LANES: Record<Vars["engine"], string> = {
  eve: "eve — работало",
  iva: "iva-core сейчас",
};

const FINISHED: Record<Vars["result"], string> = {
  none: "Итог помощника записан",
  text: "Итог помощника записан",
  empty: "Помощник закончил, итог пустой",
  deadline: "Помощник закрыт по сроку, итога нет",
};

const place = (v: Vars): string => {
  switch (v.phase) {
    case "asked":
      return "Ива поручила работу помощнику";
    case "running":
      return "Помощник работает в своей сессии";
    case "hung":
      return "Ход помощника завис без конца";
    case "finished":
      return FINISHED[v.result];
    case "woken":
      return "Bridge будит Иву «помощник закончил»";
    case "told":
      return "Итог рассказан Сергею и отмечен";
    case "unmarked":
      return "Итог рассказан, но не отмечен";
    default:
      return "Сергей пишет о другом, Ива снова пересказывает тот же итог";
  }
};

export const title = "Фоновая работа помощника, итог Сергею";

export const state = (v: Vars): string[] => [LANES[v.engine], place(v)];

export const group = (v: Vars): string => LANES[v.engine];

export const colors: Record<string, string> = {
  [LANES.eve]: "teal",
  [LANES.iva]: "blue",
};

export const step = (action: string, _from: Vars, to: Vars): string | null => {
  switch (action) {
    case "Claim":
      return "тик помощника берёт строку";
    case "Work":
      return "помощник пишет итог";
    case "HitLimit":
      return to.result === "text"
        ? "упёрся в предел шагов, последний шаг пишет итог"
        : "упёрся в предел шагов (limit 4)";
    case "Hang":
      return "бросок до начала хода (session-turn F11)";
    case "Deadline":
      return "истёк срок помощника";
    case "Wake":
      return "Bridge видит конец помощника";
    case "Tell":
      return to.phase === "told"
        ? "Ива рассказала, ответ ушёл, итог отмечен"
        : "Ива рассказала, конец хода снял чтение раньше ответа (delivery F1)";
    case "Retell":
      return "следующий ход, инструкция снова просит рассказать";
    case "RetoldEnds":
      return "ход кончился, отметки опять нет";
    default:
      return null;
  }
};
