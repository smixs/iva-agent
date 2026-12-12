// Вид для скилла statechart: свёртка и предел шагов в iva-core словами владельца.
// Двоеточий в подписях нет: Mermaid обрывает на нём подпись состояния.
type Vars = {
  proc: "up" | "down";
  turnPhase:
    | "idle"
    | "pre_apply"
    | "pre_check"
    | "pre_compact"
    | "acp_lock"
    | "acp_new"
    | "acp_resume"
    | "acp_prompt"
    | "acp_store_write"
    | "finish_turn"
    | "compact_now";
  stepIdx: number;
  coreCtxLost: boolean;
  bgPhase: "idle" | "running" | "acp_store_write" | "acp_done";
  sessPendingSum: number;
  sessPendingBase: number;
  sessEpoch: number;
};

const turn = (v: Vars): string => {
  if (v.proc === "down") return "Процесс лежит";
  switch (v.turnPhase) {
    case "idle":
      return "Ход не идёт";
    case "compact_now":
      return "Идёт /compact";
    case "pre_apply":
      return "Ход начат, готовый пересказ ещё не применён";
    case "pre_check":
    case "pre_compact":
      return v.stepIdx === 0
        ? "Первый шаг, свёртка перед шагом"
        : "Следующий шаг, свёртка перед шагом";
    case "finish_turn":
      return "Шаг кончился";
    default:
      return v.stepIdx === 0
        ? "Первый шаг, модель отвечает"
        : "Следующий шаг, модель отвечает";
  }
};
const summary = (v: Vars): string => {
  if (v.coreCtxLost) return "Старый пересказ лёг поверх новой свёртки";
  if (v.bgPhase !== "idle") return "Фоновый пересказ готовится";
  if (v.sessPendingSum > 0)
    return v.sessPendingBase === v.sessEpoch
      ? "Фоновый пересказ готов и свеж"
      : "Фоновый пересказ готов, но история уже свёрнута заново";
  return "Фонового пересказа нет";
};
export const title = "Свёртка истории в iva-core";
export const state = (v: Vars): Record<string, string> => ({
  Ход: turn(v),
  "Фоновый пересказ": summary(v),
});
export const step = (action: string, from: Vars, to: Vars): string => {
  switch (action) {
    case "StartTurn":
      return "приходит сообщение, начинается ход";
    case "ApplyPendingSummary":
      return "готовый пересказ применяется";
    case "ApplyPendingSkip":
      return "пересказ не применяется";
    case "PreStepStartCompact":
      return "история выше порога, свёртка перед шагом";
    case "PreStepSkipCompact":
      return "свёртка перед шагом не нужна";
    case "PreStepCompactDoneAcp":
    case "PreStepCompactDoneFallback":
      return "история свёрнута перед шагом";
    case "PreStepCompactNothing":
      return "сворачивать нечего";
    case "AcquireAcpLockAndDecide":
    case "AcpSessionNew":
    case "AcpSessionResumeOk":
    case "AcpSessionResumeFallback":
    case "AcpSessionPromptComplete":
    case "AcpStoreWriteCommit":
      return to.turnPhase === "finish_turn"
        ? "модель ответила"
        : "модель думает";
    case "StepContinue":
      return "модель позвала инструмент, ход идёт дальше";
    case "FinishTurn":
      return to.bgPhase === "running" && from.bgPhase === "idle"
        ? "ход кончился, запущен фоновый пересказ"
        : "ход кончился";
    case "CompactNowStart":
      return "владелец шлёт /compact";
    case "CompactNowDone":
      return "/compact свернул историю";
    case "CompactNowNothing":
      return "/compact ничего не свернул";
    case "BgAcpWriteStart":
    case "BgAcpWriteCommit":
      return "пересказчик пишет итог";
    case "BgRecordSession":
      return "фоновый пересказ готов";
    case "BgCompactionFail":
      return "фоновый пересказ не удался";
    case "Crash":
      return "процесс падает";
    case "Restart":
      return "процесс поднимается";
    case "Quiescent":
      return "всё спокойно";
    default:
      return action;
  }
};
