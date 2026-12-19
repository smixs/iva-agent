// Экранный итог неудачного перезапуска. Отдельно от systemd-control.ts: тот грузят iva update
// и iva doctor на установках без agent/, а пробуждение живёт в авторском дереве
// (scripts/authored-tree-guard.test.ts).
import { wakeOnScreenFailure } from "#lib/agent-wake-store.ts";
import { serviceManager } from "./service-manager.ts";

/**
 * Настройка сохранена, а перезапуск агента не прошёл: причина — агенту, экрану — обещание без
 * текста сбоя (ADR-0040, W1897/W1900).
 */
export function restartHanded(
  tr: (english: string, russian: string) => string,
  screen: string,
): string {
  wakeOnScreenFailure(
    screen,
    `${serviceManager() === "launchd" ? "launchctl kickstart" : "systemctl --user restart iva.service"} did not succeed`,
    {
      step: "restarting the agent to apply a new setting; the setting is saved",
    },
  );
  return tr(
    "Saved. I'll finish the restart myself and answer in the chat.",
    "Сохранила. Перезапуск доведу сама — отвечу в чате.",
  );
}
