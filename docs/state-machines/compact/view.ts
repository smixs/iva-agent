// Вид для скилла statechart (модель CompactNow.tla): подписи словами владельца, по дорожке
// на ядро. Двоеточий в подписях нет: Mermaid.js обрывает на нём подпись состояния.
type Vars = {
  engine: "eve" | "iva";
  phase: "sent" | "marked" | "summarizing" | "overlap" | "done";
  bg: boolean;
  two: boolean;
  summary: "none" | "whole" | "noTail" | "noPrior";
};

const LANES: Record<Vars["engine"], string> = {
  eve: "eve — работало",
  iva: "iva-core сейчас",
};

const place = (v: Vars): string => {
  switch (v.phase) {
    case "sent":
      return v.bg
        ? "Сергей шлёт /compact, фоновая свёртка ещё идёт"
        : "Сергей шлёт /compact";
    case "marked":
      return "В чате «Сожму разговор перед следующим ответом»";
    case "summarizing":
      return "Пересказчик читает старую историю";
    case "overlap":
      return "Две свёртки одной сессии идут разом";
    default:
      if (v.two)
        return "В чате «было → стало», а ACP может взять фоновый пересказ";
      if (v.summary === "noTail")
        return "В чате «было → стало», а новейшая часть старой истории пропала";
      if (v.summary === "noPrior")
        return "В чате «было → стало», а середина прошлого пересказа пропала";
      return v.engine === "eve"
        ? "История — пересказ и свежий хвост, Ива отвечает"
        : "История — пересказ и свежий хвост, в чате «было → стало»";
  }
};

export const title = "Сергей шлёт /compact, разговор свёрнут";

export const state = (v: Vars): string[] => [LANES[v.engine], place(v)];

export const group = (v: Vars): string => LANES[v.engine];

export const colors: Record<string, string> = {
  [LANES.eve]: "teal",
  [LANES.iva]: "blue",
};

export const step = (action: string, _from: Vars, to: Vars): string | null => {
  switch (action) {
    case "Mark":
      return "ставит пометку";
    case "NextMessage":
      return "Сергей пишет, свёртка перед шагом ждёт фоновую";
    case "CompactNow":
      return to.two
        ? "ядро сворачивает сразу, фоновую не видит (limit-compaction 5)"
        : "ядро сворачивает сразу";
    case "BothFinish":
      return "обе пишут пересказ, поздний побеждает";
    case "Summarize":
      if (to.engine === "eve")
        return "стенограмма ужата со старых, прошлый пересказ целым блоком";
      if (to.summary === "noTail")
        return "история длиннее 180 000 знаков (limit-compaction 1)";
      if (to.summary === "noPrior")
        return "прошлый пересказ длиннее 4 000 знаков (limit-compaction 3)";
      return "история и прошлый пересказ короткие";
    default:
      return null;
  }
};
