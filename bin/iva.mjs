#!/usr/bin/env node
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isHelpInvocation, printHelp } from "../scripts/cli/help.mjs";

const argv = process.argv.slice(2);

// `iva help` answers one screen of text and touches neither config nor data, so it
// must not pay for the CLI command graph: this module used to import main.ts (and
// with it every command module) just to print it. Everything else loads main.ts
// exactly as before.
if (isHelpInvocation(argv)) {
  printHelp();
} else {
  // A version is addressed through `current`, so everything the CLI writes down
  // (systemd units above all) names a path that outlives this particular version.
  const { stableRoot } = await import("../scripts/lib/version-layout.ts");
  const root = stableRoot(join(dirname(fileURLToPath(import.meta.url)), ".."));
  const { main } = await import("../scripts/cli/main.ts");
  main(root, argv);
}
