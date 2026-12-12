// Pinned tested versions for subscription CLI runtimes (ADR-0035 W974).
// Checking emits a warning rather than blocking execution (principle 1).

export const PINNED_CLI_VERSIONS = Object.freeze({
  antigravity: "1.5.25",
  claude: "2.1.0",
});

export type PinnedCliTool = keyof typeof PINNED_CLI_VERSIONS;

export interface CliVersionCheck {
  readonly tool: PinnedCliTool;
  readonly pinned: string;
  readonly installed: string | null;
  readonly status: "match" | "newer" | "older" | "unknown";
  readonly warning?: string;
}

function parseSemver(raw: string | null | undefined): [number, number, number] | null {
  if (!raw) return null;
  const m = /(\d+)\.(\d+)\.(\d+)/u.exec(raw);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function checkPinnedCliVersion(
  tool: PinnedCliTool,
  installedRaw: string | null | undefined,
): CliVersionCheck {
  const pinned = PINNED_CLI_VERSIONS[tool];
  const parsedInstalled = parseSemver(installedRaw);
  const parsedPinned = parseSemver(pinned);
  if (!parsedInstalled || !parsedPinned) {
    return {
      tool,
      pinned,
      installed: installedRaw ?? null,
      status: "unknown",
      warning: `Could not parse installed ${tool} version (${String(installedRaw ?? "missing")}); tested pinned version is ${pinned}.`,
    };
  }
  const installed = parsedInstalled.join(".");
  const cmp = compareSemver(parsedInstalled, parsedPinned);
  if (cmp === 0) return { tool, pinned, installed, status: "match" };
  if (cmp > 0) {
    return {
      tool,
      pinned,
      installed,
      status: "newer",
      warning: `${tool} ${installed} is newer than tested pinned version ${pinned}.`,
    };
  }
  return {
    tool,
    pinned,
    installed,
    status: "older",
    warning: `${tool} ${installed} is older than tested pinned version ${pinned}; please update.`,
  };
}
