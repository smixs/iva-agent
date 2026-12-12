// Настройки предела шагов хода — ключ `turnSteps` в data/settings.json (ADR-0035).
// Файл читается заново на каждом ходе через turnStepPolicyForTurn; правка применяется
// без пересборки и перезапуска. Значения по умолчанию живут только в eve/core/step-ceiling.

import {
  defaultTurnStepPolicy,
  TURN_COYOTE_STEPS_DEFAULT,
  TURN_RUNAWAY_MARGIN_STEPS_DEFAULT,
  TURN_STEP_CEILING_DEFAULTS,
  type TurnStepPolicy,
} from "eve/core/step-ceiling";
import type { HookContext } from "eve";
import { join } from "node:path";
import { dataDir } from "./data-dir.ts";
import { readSettings } from "./settings.ts";

export type TurnStepSettings = {
  readonly ceilings: Readonly<Record<string, number>>;
  readonly coyoteSteps: number;
  readonly runawayMarginSteps: number;
};

function integerIn(min: number, max: number) {
  return (value: unknown): value is number =>
    Number.isSafeInteger(value) &&
    (value as number) >= min &&
    (value as number) <= max;
}

const CEILING_VALID = integerIn(1, 10_000);
const COYOTE_VALID = integerIn(1, 1_000);
const RUNAWAY_MARGIN_VALID = integerIn(1, 5_000);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Действующие настройки предела шагов: мусор в поле заменяется значением по умолчанию. */
export function parseTurnSteps(
  settings: unknown,
  log: (line: string) => void = console.error,
): TurnStepSettings {
  const raw =
    isRecord(settings) && isRecord(settings.turnSteps)
      ? settings.turnSteps
      : {};
  const rawCeilings = isRecord(raw.ceilings) ? raw.ceilings : {};
  const ceilings: Record<string, number> = { ...TURN_STEP_CEILING_DEFAULTS };
  for (const kind of Object.keys(TURN_STEP_CEILING_DEFAULTS)) {
    if (!Object.hasOwn(rawCeilings, kind)) continue;
    if (CEILING_VALID(rawCeilings[kind]))
      ceilings[kind] = rawCeilings[kind];
    else log(`turnSteps: settings ceiling ${kind} is not valid, using default`);
  }

  const coyoteSteps = Object.hasOwn(raw, "coyoteSteps")
    ? COYOTE_VALID(raw.coyoteSteps)
      ? raw.coyoteSteps
      : TURN_COYOTE_STEPS_DEFAULT
    : TURN_COYOTE_STEPS_DEFAULT;
  if (Object.hasOwn(raw, "coyoteSteps") && !COYOTE_VALID(raw.coyoteSteps))
    log("turnSteps: settings field coyoteSteps is not valid, using default");

  const runawayMarginSteps = Object.hasOwn(raw, "runawayMarginSteps")
    ? RUNAWAY_MARGIN_VALID(raw.runawayMarginSteps)
      ? raw.runawayMarginSteps
      : TURN_RUNAWAY_MARGIN_STEPS_DEFAULT
    : TURN_RUNAWAY_MARGIN_STEPS_DEFAULT;
  if (
    Object.hasOwn(raw, "runawayMarginSteps") &&
    !RUNAWAY_MARGIN_VALID(raw.runawayMarginSteps)
  )
    log(
      "turnSteps: settings field runawayMarginSteps is not valid, using default",
    );

  return { ceilings, coyoteSteps, runawayMarginSteps };
}

export function turnKindOf(ctx: HookContext): string {
  return (
    [
      ctx.session.auth?.current?.attributes?.iva_turn,
      ctx.session.auth?.initiator?.attributes?.iva_turn,
    ].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    ) ?? "chat"
  );
}

/** Политика текущего хода; readSettings вызывает хозяин функции на каждом ходе. */
export function turnStepPolicyFromSettings(
  settings: unknown,
  turnKind: string,
): TurnStepPolicy {
  const parsed = parseTurnSteps(settings);
  return {
    ceilingSteps: parsed.ceilings[turnKind] ?? parsed.ceilings.chat,
    coyoteSteps: parsed.coyoteSteps,
    runawayMarginSteps: parsed.runawayMarginSteps,
  };
}

/** Свежая политика текущего хода из data/settings.json. */
export function turnStepPolicyForTurn(ctx: HookContext): TurnStepPolicy {
  const kind = turnKindOf(ctx);
  const fallback = defaultTurnStepPolicy(kind);
  try {
    const policy = turnStepPolicyFromSettings(
      readSettings(join(dataDir(), "settings.json")),
      kind,
    );
    return {
      ceilingSteps: policy.ceilingSteps || fallback.ceilingSteps,
      coyoteSteps: policy.coyoteSteps || fallback.coyoteSteps,
      runawayMarginSteps:
        policy.runawayMarginSteps || fallback.runawayMarginSteps,
    };
  } catch {
    return fallback;
  }
}
