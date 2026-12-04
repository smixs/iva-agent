import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import fc from "fast-check";
import {
  nodeExecutableForShim,
  refreshOwnedShim,
  shimScript,
} from "./version-layout.ts";

void test("property: shim uses a runnable Node 24+ from the same Homebrew formula", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("node", "node@24", "node@24.1", "node@26"),
      fc.integer({ min: 1, max: 45 }),
      fc.nat(999),
      fc.constantFrom(
        "ready",
        "missing",
        "dangling",
        "foreign formula",
        "not executable",
        "failed probe",
        "not a Node version",
      ),
      (formula, major, suffix, state) => {
        const root = mkdtempSync(join(tmpdir(), "iva-shim-node-"));
        try {
          const old = join(root, "Cellar", formula, "old", "bin/node");
          const candidateFormula =
            state === "foreign formula" ? "other" : formula;
          const keg = join(root, "Cellar", candidateFormula, `new-${suffix}`);
          const target = join(keg, "bin/node");
          const link = join(root, "opt", formula);
          const opt = join(link, "bin/node");
          mkdirSync(dirname(old), { recursive: true });
          mkdirSync(dirname(link), { recursive: true });
          if (state !== "missing") symlinkSync(keg, link);
          if (state !== "dangling") {
            mkdirSync(dirname(target), { recursive: true });
            const version =
              state === "not a Node version"
                ? "unrelated"
                : `v${major}.1.${suffix}`;
            writeFileSync(
              target,
              `#!/bin/sh\nprintf '%s\\n' '${version}'\nexit ${state === "failed probe" ? 1 : 0}\n`,
              { mode: state === "not executable" ? 0o644 : 0o755 },
            );
          }
          const expected = state === "ready" && major >= 24 ? opt : old;
          assert.equal(nodeExecutableForShim(old, "darwin"), expected);
          assert.equal(nodeExecutableForShim(old, "linux"), old);
          const nvm = join(root, ".nvm/versions/node/v24.1.0/bin/node");
          assert.equal(nodeExecutableForShim(nvm, "darwin"), nvm);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    ),
    { numRuns: 150 },
  );
});

void test("a node from a different keg may be selected after Homebrew moves opt", (t) => {
  const root = mkdtempSync(join(tmpdir(), "iva-shim-node-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = join(root, "Cellar/node@24/old/bin/node");
  const newer = join(root, "Cellar/node@24/new/bin/node");
  const opt = join(root, "opt/node@24/bin/node");
  for (const node of [old, newer, opt])
    mkdirSync(dirname(node), { recursive: true });
  writeFileSync(old, "#!/bin/sh\nprintf '%s\\n' v24.1.0\n", { mode: 0o755 });
  writeFileSync(newer, "#!/bin/sh\nprintf '%s\\n' v24.2.0\n", { mode: 0o755 });
  symlinkSync(newer, opt);
  assert.equal(nodeExecutableForShim(old, "darwin"), opt);
});

void test(
  "a refreshed shim runs through Homebrew opt after the previous keg is removed",
  { skip: process.platform !== "darwin" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "iva-shim-node-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const oldKeg = join(root, "Cellar/node@24/old");
    const newKeg = join(root, "Cellar/node@24/new");
    const old = join(oldKeg, "bin/node");
    const newer = join(newKeg, "bin/node");
    const opt = join(root, "opt/node@24");
    const home = join(root, "iva");
    const entrypoint = join(home, "bin/iva.mjs");
    const shim = join(root, "commands/iva");
    for (const file of [old, newer, opt, entrypoint])
      mkdirSync(dirname(file), { recursive: true });

    // Delegate to the real test runner's Node without relocating its libraries.
    const node = process.execPath.replaceAll("'", "'\\''");
    for (const executable of [old, newer])
      writeFileSync(executable, `#!/bin/sh\nexec '${node}' "$@"\n`, {
        mode: 0o755,
      });
    symlinkSync(newKeg, opt);
    writeFileSync(
      entrypoint,
      'console.log("Iva entry point", process.argv[2]);\n',
    );

    assert.equal(refreshOwnedShim(shim, home, old, join(home, "data")), true);
    assert.equal(
      readFileSync(shim, "utf8")
        .split("\n")
        .find((line) => line.startsWith("exec ")),
      `exec "${join(opt, "bin/node")}" "$IVA_ROOT/bin/iva.mjs" "$@"`,
    );

    rmSync(oldKeg, { recursive: true });
    assert.equal(
      execFileSync(shim, ["version"], { encoding: "utf8" }).trim(),
      "Iva entry point version",
    );
  },
);

void test(
  "an existing owned Cellar shim survives a Homebrew opt switch",
  { skip: process.platform !== "darwin" },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), "iva-shim-node-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const oldKeg = join(root, "Cellar/node@24/24.1.0");
    const newKeg = join(root, "Cellar/node@24/24.2.0");
    const old = join(oldKeg, "bin/node");
    const newer = join(newKeg, "bin/node");
    const opt = join(root, "opt/node@24");
    const home = join(root, "iva");
    const data = join(home, "data");
    const entrypoint = join(home, "bin/iva.mjs");
    const shim = join(root, "commands/iva");
    for (const file of [old, newer, opt, entrypoint, shim])
      mkdirSync(dirname(file), { recursive: true });

    const node = process.execPath.replaceAll("'", "'\\''");
    for (const [executable, version] of [
      [old, "24.1.0"],
      [newer, "24.2.0"],
    ])
      writeFileSync(
        executable,
        `#!/bin/sh\nif [ "$1" = "--version" ]; then printf '%s\\n' 'v${version}'; exit; fi\nIVA_TEST_KEG='${version}' exec '${node}' "$@"\n`,
        { mode: 0o755 },
      );
    symlinkSync(oldKeg, opt);
    writeFileSync(
      entrypoint,
      "console.log(process.env.IVA_TEST_KEG, process.argv[2]);\n",
    );
    writeFileSync(shim, shimScript(home, old, data), { mode: 0o755 });

    assert.equal(refreshOwnedShim(shim, home, old, data), true);
    const stableShim = shimScript(home, join(opt, "bin/node"), data);
    assert.equal(readFileSync(shim, "utf8"), stableShim);
    const runShim = () =>
      execFileSync(shim, ["version"], { encoding: "utf8" }).trim();
    assert.equal(runShim(), "24.1.0 version");

    const nextOpt = join(root, "opt/node@24-next");
    symlinkSync(newKeg, nextOpt);
    renameSync(nextOpt, opt);
    rmSync(oldKeg, { recursive: true });

    assert.equal(runShim(), "24.2.0 version");
    assert.equal(readFileSync(shim, "utf8"), stableShim);
  },
);

void test("refreshing a foreign shim never probes the Homebrew candidate", (t) => {
  const root = mkdtempSync(join(tmpdir(), "iva-shim-node-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const shim = join(root, "iva");
  const witness = join(root, "probed");
  const opt = join(root, "opt/node/bin/node");
  const old = join(root, "Cellar/node/old/bin/node");
  const target = join(root, "Cellar/node/new/bin/node");
  mkdirSync(dirname(target), { recursive: true });
  mkdirSync(dirname(opt), { recursive: true });
  writeFileSync(
    target,
    `#!/bin/sh\n: > "${witness}"\nprintf '%s\\n' v24.2.0\n`,
    {
      mode: 0o755,
    },
  );
  symlinkSync(target, opt);
  const foreign = "#!/bin/sh\necho foreign\n";
  writeFileSync(shim, foreign, { mode: 0o755 });
  assert.equal(
    refreshOwnedShim(shim, join(root, "app"), old, join(root, "data")),
    false,
  );
  assert.equal(readFileSync(shim, "utf8"), foreign);
  assert.equal(existsSync(witness), false);
});
