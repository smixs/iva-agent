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
  oldQuestion: "В чате вопрос с кнопками со времён eve",
  lost: "Нажатие принято и пропало, ход стоит",
};

export const title =
  "Ива спрашивает с кнопками, Сергей жмёт, работа продолжается";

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
  GuessWithoutAsking: "инструмента вопроса нет (input-question F1, I-15)",
  AskWithButtons: "Ива пишет вопрос с кнопками в ответе",
  TapMidTurn: "Сергей жмёт, ответ доходит до хода",
  TapButton: "Сергей жмёт, Bridge ставит отметку",
  TapBecomesMessage: "нажатие становится сообщением",
  FinishResumed: "Ива пишет итог с ответом",
  FinishNewTurn: "Ива пишет итог с выбором",
  TapOldQuestion:
    "Сергей жмёт, ядро отвечает «принято» и выбрасывает (input-question F2, I-16)",
};

export const step = (action: string): string | null => STEPS[action] ?? null;
