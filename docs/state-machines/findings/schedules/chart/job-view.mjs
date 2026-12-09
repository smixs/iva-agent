// Тик proactive раз в полчаса: что видит владелец — прогоны и открытый провал.
const RUNS = [1, 2, 3];
const LIVE = new Set(["admit", "spawned", "work", "hung", "exited", "recorded"]);
const run = (v, i, alone) => {
  const s = v.st[i];
  if (s === "admit" || s === "spawned") return "стартует";
  if (s === "work") return "работает под замком";
  if (s === "hung")
    return alone && v.fired && v.slot > v.start[i] ? "завис, срабатывание :30 слито в него" : "завис и держит замок";
  if (!v.ok[i]) return "кончился провалом";
  return v.worked[i] ? "кончился успехом" : "нашёл замок занятым и вышел 0";
};
const runs = (v) => {
  const live = RUNS.filter((i) => LIVE.has(v.st[i]));
  if (live.length === 0) return "Прогонов нет, ждёт cron";
  if (live.length === 1) return `Один прогон ${run(v, live[0], true)}`;
  return `Старый прогон ${run(v, live[0], false)}, новый ${run(v, live[1], false)}`;
};
const failure = (v) => {
  if (v.falseClose) return "Провал закрыт пустым успехом";
  return v.last.ok ? "Открытого провала нет" : "Провал открыт";
};
export const title = "Тик proactive в :00 и :30, прогоны и провал";
export const state = (v) => [failure(v), runs(v)];
export const group = (v) => failure(v);
export const colors = {
  "Открытого провала нет": "teal",
  "Провал открыт": "orange",
  "Провал закрыт пустым успехом": "pink",
};
const started = (a, b) => RUNS.some((i) => a.st[i] === "none" && b.st[i] !== "none");
export const step = (action, from, to) => {
  switch (action) {
    case "Fire": return started(from, to) ? "наступает :00 или :30, хозяин зовёт прогон" : "наступает :30, Nitro сливает срабатывание в живой прогон";
    case "Admit": return "бронь свободна или истекла, прогон допущен";
    case "Skip": return "бронь ещё жива, прогон пропущен";
    case "Lock": return RUNS.some((i) => to.st[i] === "work" && from.st[i] !== "work") ? "ребёнок берёт замок" : "замок занят, ребёнок выходит 0";
    case "Finish": return "прогон кончается до срока";
    case "Hang": return "прогон зависает";
    case "Kill": return "срок вышел, SIGTERM";
    case "Fact": return "раннер пишет факт";
    case "Complete": return "раннер снимает бронь";
    case "Advance": return "проходит полчаса";
    default: return null;
  }
};
