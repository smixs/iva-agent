import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isHelpInvocation, printHelp } from "./help.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const CLI = join(ROOT, "bin/iva.mjs");

function runCli(args: readonly string[], nodeArgs: readonly string[] = []) {
  return spawnSync(process.execPath, [...nodeArgs, CLI, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", TERM: "dumb" },
  });
}

void test("only the three bare help forms take the fast path", () => {
  for (const argv of [["help"], ["--help"], ["-h"]])
    assert.equal(isHelpInvocation(argv), true, argv.join(" "));
  for (const argv of [
    [],
    ["help", "extra"],
    ["signal", "--help"],
    ["update", "--help"],
    ["help", "--help"],
    ["unknown"],
  ])
    assert.equal(isHelpInvocation(argv), false, argv.join(" "));
});

void test("the fast path prints exactly what the CLI help command prints", () => {
  const lines: string[] = [];
  printHelp({ NO_COLOR: "1" }, (line) => lines.push(line));
  const printed = lines.join("\n");
  for (const argv of [["help"], ["--help"], ["-h"]]) {
    const out = runCli(argv);
    assert.equal(out.status, 0, out.stderr || out.stdout);
    assert.equal(out.stdout, `${printed}\n`, argv.join(" "));
  }
  // The same screen through the ordinary dispatch: no arguments and a nested flag.
  assert.equal(runCli([]).stdout, `${printed}\n`);
  assert.equal(runCli(["signal", "--help"]).stdout, `${printed}\n`);
});

void test("help loads no TypeScript: it runs with type stripping off", () => {
  // Every .ts import fails under --no-experimental-strip-types, so a successful run
  // proves the help screen is reached without loading the command graph.
  const fast = runCli(["help"], ["--no-experimental-strip-types"]);
  assert.equal(fast.status, 0, fast.stderr || fast.stdout);
  assert.equal(fast.stdout, runCli(["help"]).stdout);
});
