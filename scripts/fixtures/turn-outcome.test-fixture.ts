import {
  failedTurnOutcome,
  outcomeFromFinalText,
  type TurnOutcome,
} from "../lib/reminder-turn.ts";

/** Итог тестового двойника хода той же формы, который теперь пишет ядро. */
export function outcomeForDouble(
  status: unknown,
  message?: unknown,
  failure?: unknown,
  cancelled?: unknown,
): TurnOutcome {
  if (cancelled === true)
    return failedTurnOutcome("the owner stopped the turn", { cancelled: true });
  if (typeof failure === "string" && failure.trim() !== "")
    return failedTurnOutcome(failure);
  if (status === "failed")
    return failedTurnOutcome(
      typeof message === "string" && message.trim() !== ""
        ? message
        : "test turn failed",
    );
  if (typeof message === "string") return outcomeFromFinalText(message);
  return outcomeFromFinalText("");
}

/** События старого сценарного потока, доведённые до контракта нового ядра. */
export function eventsWithCoreOutcomes<T extends { readonly type: string; readonly data?: unknown }>(
  events: readonly T[],
): T[] {
  let finalText: string | undefined;
  let terminalSeen = false;
  const out: T[] = [];
  for (const event of events) {
    if (event.type === "message.completed") {
      const text = (event.data as { readonly message?: unknown } | undefined)?.message;
      if (typeof text === "string") finalText = text;
    }
    const terminal =
      event.type === "turn.completed" ||
      event.type === "turn.failed" ||
      event.type === "turn.cancelled";
    if (
      !terminalSeen &&
      !terminal &&
      finalText !== undefined &&
      (event.type === "session.waiting" ||
        event.type === "session.completed" ||
        event.type === "session.failed")
    ) {
      terminalSeen = true;
      out.push({
        type: "turn.completed",
        data: { outcome: outcomeFromFinalText(finalText) },
      } as T);
    }
    if (!terminal) {
      out.push(event);
      continue;
    }
    terminalSeen = true;
    const data =
      typeof event.data === "object" && event.data !== null
        ? { ...(event.data as Record<string, unknown>) }
        : {};
    if (data.outcome === undefined) {
      if (event.type === "turn.completed" && finalText !== undefined)
        data.outcome = outcomeFromFinalText(finalText);
      if (event.type === "turn.failed" && typeof data.message === "string")
        data.outcome = failedTurnOutcome(data.message);
      if (event.type === "turn.cancelled")
        data.outcome = failedTurnOutcome("the owner stopped the turn", {
          cancelled: true,
        });
    }
    out.push({ ...event, data });
  }
  return out;
}
