import { darwinLockCommand, LOCKF } from "../../packages/lock-command/index.ts";

type LockOptions = { file: string; command?: string } & (
  { waitSeconds: number } | { nonBlocking: true }
);

export function lockCommand(
  options: LockOptions,
  platform: NodeJS.Platform = process.platform,
  available?: (file: string) => boolean,
): { command: string; args: string[] } {
  const command =
    platform === "darwin" ? darwinLockCommand(available) : undefined;
  if (command === LOCKF)
    return {
      command,
      args: [
        "-t",
        "waitSeconds" in options ? String(options.waitSeconds) : "0",
        options.file,
      ],
    };
  return {
    command: options.command ?? command ?? "flock",
    args: [
      ...("waitSeconds" in options
        ? ["-w", String(options.waitSeconds)]
        : ["-n", "-E", "75"]),
      options.file,
    ],
  };
}
