import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

export const LOCKF = "/usr/bin/lockf";

function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

// Sonoma has no lockf. launchd may not inherit the shell's Homebrew PATH.
export function darwinLockCommand(available = executable): string | undefined {
  if (available(LOCKF)) return LOCKF;
  const dirs = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...(process.env.PATH ?? "").split(delimiter),
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const file = join(dir, "flock");
    if (available(file)) return file;
  }
  return undefined;
}
