export type CliPalette = {
  readonly g: string;
  readonly y: string;
  readonly r: string;
  readonly c: string;
  readonly b: string;
  readonly d: string;
  readonly x: string;
};

/** Colours off when the caller asked for no colour or has a dumb terminal. */
export function cliPalette(env?: NodeJS.ProcessEnv): CliPalette;

/** True only for the three bare forms that print help and nothing else. */
export function isHelpInvocation(argv: readonly string[]): boolean;

/** `iva help`: every command in one screen. */
export function printHelp(
  env?: NodeJS.ProcessEnv,
  log?: (line: string) => void,
): void;
