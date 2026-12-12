// Единственное место значений по умолчанию для предела шагов хода (CONTEXT.md Ceiling).
// Порог мягкий: он предупреждает модель и открывает coyote time, но сам ход не кончает.
// Кончает ход только страховка от зацикливания — на ceiling + coyote + runawayMargin шаге.

export interface TurnStepPolicy {
  /** Мягкий порог шагов хода: после него начинается coyote time, инструменты остаются. */
  readonly ceilingSteps: number;
  /** Сколько шагов после порога модель получает на штатное завершение с инструментами. */
  readonly coyoteSteps: number;
  /** Запас страховки после конца coyote time; по его исходу ход закрывается итогом. */
  readonly runawayMarginSteps: number;
}

/** Значения для длинных задач: автономные виды 100, Brief и чат 120, Helper 160. */
export const TURN_STEP_CEILING_DEFAULTS: Readonly<Record<string, number>> =
  Object.freeze({
    chat: 120,
    watch: 100,
    brief: 120,
    insight: 100,
    reminder: 100,
    signal: 100,
    alert: 100,
    helper: 160,
  });

export const TURN_COYOTE_STEPS_DEFAULT = 30;
export const TURN_RUNAWAY_MARGIN_STEPS_DEFAULT = 130;

export function defaultTurnStepPolicy(turnKind?: unknown): TurnStepPolicy {
  const kind = typeof turnKind === "string" ? turnKind : "chat";
  return {
    ceilingSteps:
      TURN_STEP_CEILING_DEFAULTS[kind] ?? TURN_STEP_CEILING_DEFAULTS.chat,
    coyoteSteps: TURN_COYOTE_STEPS_DEFAULT,
    runawayMarginSteps: TURN_RUNAWAY_MARGIN_STEPS_DEFAULT,
  };
}

/** Старый статический контракт maxStepsPerTurn: явный жёсткий предел без coyote time. */
export function legacyTurnStepPolicy(maxSteps: number): TurnStepPolicy {
  return { ceilingSteps: maxSteps, coyoteSteps: 0, runawayMarginSteps: 0 };
}

function integerAtLeast(min: number, value: unknown, fallback: number): number {
  return Number.isSafeInteger(value) && (value as number) >= min
    ? (value as number)
    : fallback;
}

/** Грязное значение из конфига не делает ход вечным: поле за полем возвращается безопасное число. Нулевые coyote/margin допустимы внутри ядра для legacy maxSteps; настройки Ивы валидирует agent/lib/turn-steps.ts строже. */
export function sanitizeTurnStepPolicy(
  value: unknown,
  fallback: TurnStepPolicy,
): TurnStepPolicy {
  const raw =
    typeof value === "object" && value !== null
      ? (value as Partial<TurnStepPolicy>)
      : {};
  return {
    ceilingSteps: integerAtLeast(1, raw.ceilingSteps, fallback.ceilingSteps),
    coyoteSteps: integerAtLeast(0, raw.coyoteSteps, fallback.coyoteSteps),
    runawayMarginSteps: integerAtLeast(
      0,
      raw.runawayMarginSteps,
      fallback.runawayMarginSteps,
    ),
  };
}

export function runawayStepOf(policy: TurnStepPolicy): number {
  return policy.ceilingSteps + policy.coyoteSteps + policy.runawayMarginSteps;
}
