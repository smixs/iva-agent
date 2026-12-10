// Вид для скилла statechart (модель QuestionButtons.tla): подписи словами владельца, по дорожке
// на ядро. Двоеточий в подписях нет: Mermaid.js обрывает на нём подпись состояния.
type Vars = { engine: "eve" | "iva"; phase: string };

const LANES: Record<Vars["engine"], string> = {
  eve: "eve — работало",
  iva: "iva-core сейчас",
};

const PLACES: Record<string, string> = {
  thinking: "Ход идёт, Ива думает",
  needChoice: "Иве нужен выбор Сергея",
  parked: "Вопрос с кнопками в чате, ход ждёт ответа",
  waitingTap: "Ход кончился вопросом с кнопками",
  tapped: "Кнопка отмечена, нажатие едет сообщением",
  resumed: "Тот же ход продолжается с ответом",
  newTurn: "Новый ход идёт с выбором Сергея",
  done: "Итог в чате",
  guessed: "Итог без вопроса, Ива решила сама",
  lost: "Ответ принят и пропал, ход стоит",
};

export const title =
  "Ива спрашивает с кнопками, Сергей жмёт или пишет ответ, работа продолжается";

export const state = (v: Vars): string[] => [LANES[v.engine], PLACES[v.phase]];

export const group = (v: Vars): string => LANES[v.engine];

export const colors: Record<string, string> = {
  [LANES.eve]: "teal",
  [LANES.iva]: "blue",
};

const STEPS: Record<string, string> = {
  SolveAlone: "Ива справляется сама",
  NeedChoice: "нужен выбор Сергея",
  AskMidTurn: "Ива задаёт вопрос, ход паркуется",
  AskWithButtons: "Ива пишет вопрос с кнопками в ответе",
  TapButton: "Сергей жмёт, Bridge ставит отметку",
  TapBecomesMessage: "нажатие становится сообщением",
  FinishResumed: "Ива пишет итог с ответом",
  FinishNewTurn: "Ива пишет итог с выбором",
};

export const step = (action: string, from: Vars): string | null => {
  if (action === "TapMidTurn" || action === "TypeMidTurn") {
    return from.engine === "eve"
      ? "Сергей жмёт кнопку или отвечает reply, ответ доходит до хода"
      : "Сергей жмёт кнопку, отвечает reply или пишет в чат, ответ доходит до хода";
  }
  return STEPS[action] ?? null;
};
