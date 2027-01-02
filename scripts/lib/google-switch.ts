// Предложение перейти на официальное подключение Google: владельцу с прежним `gws` раз в неделю
// до 1 февраля 2027, когда правила Google перестают его допускать. Кнопка открывает первый шаг
// экрана «Google» (scripts/lib/menu/gws.ts). После этой даты модуль можно удалить.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeJson } from "./version-store.ts";
import { button } from "./telegram-buttons.ts";
import { gwscliBin, onOldGoogle } from "./menu/gws-auth.ts";

const DEADLINE_MS = Date.parse("2027-02-01T00:00:00Z");
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
// Таймер дёргает проверку раз в сутки с разбросом: неделя без запаса стала бы восемью днями.
const SLACK_MS = 60 * 60 * 1000;

const statePath = (storage: string) => join(storage, "google-switch.json");

function lastOfferedMs(storage: string): number {
  try {
    const saved = JSON.parse(readFileSync(statePath(storage), "utf8")) as {
      offeredAtMs?: unknown;
    };
    return Number(saved.offeredAtMs) || 0;
  } catch {
    return 0;
  }
}

export function googleSwitchDue(storage: string, now: number): boolean {
  return (
    now < DEADLINE_MS &&
    onOldGoogle() &&
    existsSync(gwscliBin()) &&
    now - lastOfferedMs(storage) >= WEEK_MS - SLACK_MS
  );
}

export function googleSwitchText(locale: string): string {
  const ru = locale === "ru";
  return [
    ru
      ? "**Пора обновить подключение Google**"
      : "**Time to refresh your Google connection**",
    ru
      ? "С 1 февраля Google пускает ИИ-помощников только через новую официальную систему. Нужно переключиться, чтобы я и дальше видела почту, календарь и Диск."
      : "From February 1, Google lets AI assistants in only through its new official system. Switch over so I keep seeing your mail, calendar and Drive.",
    ru
      ? "Это два шага и пара минут, удобнее с компьютера. Остальное сделаю сама."
      : "It's two steps and a couple of minutes, easiest on a computer. I'll do the rest.",
    button(ru ? "Переключить" : "Switch", "iva_menu:gws:do:start", "success"),
  ].join("\n\n");
}

/** Отметка пишется после доставки: неушедшее предложение повторит завтрашняя проверка. */
export async function offerGoogleSwitch(
  storage: string,
  locale: string,
  send: (text: string) => Promise<unknown>,
  now = Date.now(),
): Promise<boolean> {
  if (!googleSwitchDue(storage, now)) return false;
  await send(googleSwitchText(locale));
  writeJson(statePath(storage), { offeredAtMs: now });
  return true;
}
