// Ход-пробуждение по ошибке: незакрытые провалы расписаний и напоминаний (T20 п.3).
// Динамическая инструкция, как 30-owner-rules.ts: читает data/jobs.json и таблицу
// напоминаний на turn.started. Блок получает только ход-пробуждение (`isAgentWakeTurn`):
// ответы Brief, Watch, Insight, напоминаний и обычного чата уходят владельцу, а сбоев
// владелец не получает (ADR-0040, W1897). Нет провалов — пустая строка, ничего не стоит.
import { defineDynamic, defineInstructions } from "eve/instructions";
import { isAgentWakeTurn } from "../lib/agent-wake-store.ts";
import {
  brokenFailureSourceMarkdown,
  openFailures,
  openFailuresMarkdown,
} from "../lib/open-failures.ts";

export { openFailuresMarkdown } from "../lib/open-failures.ts";

export default defineDynamic({
  events: {
    "turn.started": async (_event, ctx) => {
      if (!isAgentWakeTurn(ctx)) return null;
      // Битая таблица фактов или напоминаний — тоже провал, о котором агент должен
      // узнать: он получает причину текстом и чинит сам, ход из-за неё не падает.
      try {
        const failures = await openFailures();
        return defineInstructions({
          role: "user",
          markdown: openFailuresMarkdown(failures),
        });
      } catch (error) {
        return defineInstructions({
          role: "user",
          markdown: brokenFailureSourceMarkdown(error),
        });
      }
    },
  },
});
