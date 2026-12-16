/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// TLA+ conformance: specs/OutboundText.tla (bare-Node plugin mount loading & failure isolation)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dirname, "../..");

test("OutboundText loader: loadOutboundPluginMounts loads enabled plugins and isolates a broken plugin build", () => {
  const tmp = mkdtempSync(join(tmpdir(), "iva-outbound-loader-"));
  try {
    const dataDir = join(tmp, "data");
    mkdirSync(join(dataDir, "custom"), { recursive: true });
    mkdirSync(join(tmp, "plugins/good/sh.iva/dist"), { recursive: true });
    mkdirSync(join(tmp, "plugins/broken/sh.iva/dist"), { recursive: true });
    mkdirSync(join(tmp, "plugins/disabled/sh.iva/dist"), { recursive: true });

    // Point agent/lib inside the fixture root via symlinks to real agent/lib modules
    const agentDir = join(tmp, "agent");
    mkdirSync(agentDir, { recursive: true });
    // Run inside a fresh Node child with ASSISTANT_DATA_DIR set so module-level `loading` cache is clean.
    writeFileSync(
      join(dataDir, "custom/plugins.json"),
      JSON.stringify({
        marketplaces: [],
        plugins: [
          {
            name: "good",
            enabled: true,
            trusted: true,
            source: "test://good",
            ref: "",
            sha: "",
            digest: "",
            installedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            name: "broken",
            enabled: true,
            trusted: true,
            source: "test://broken",
            ref: "",
            sha: "",
            digest: "",
            installedAt: "2026-01-01T00:00:00.000Z",
          },
          {
            name: "disabled",
            enabled: false,
            trusted: true,
            source: "test://disabled",
            ref: "",
            sha: "",
            digest: "",
            installedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    );
    writeFileSync(
      join(tmp, "plugins/good/sh.iva/dist/index.mjs"),
      `export default { outboundText: (text) => text + " [loaded]" };\n`,
    );
    writeFileSync(
      join(tmp, "plugins/broken/sh.iva/dist/index.mjs"),
      `throw new Error("broken plugin init");\n`,
    );
    writeFileSync(
      join(tmp, "plugins/disabled/sh.iva/dist/index.mjs"),
      `globalThis.__disabledLoaded = true; export default { outboundText: (text) => text + " [disabled]" };\n`,
    );

    const loaderUrl = pathToFileURL(
      join(ROOT, "scripts/lib/outbound-plugin-loader.ts"),
    ).href;
    const outboundUrl = pathToFileURL(
      join(ROOT, "agent/lib/outbound-text.ts"),
    ).href;

    // Invoke loader against an empty root (no plugins dir) to verify idempotent no-op + clean handling.
    const out = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import { symlinkSync } from "node:fs";
        symlinkSync(${JSON.stringify(join(ROOT, "agent/lib"))}, ${JSON.stringify(join(tmp, "agent/lib"))});
        const { loadOutboundPluginMounts } = await import(${JSON.stringify(loaderUrl)});
        const { transformOutboundText } = await import(${JSON.stringify(outboundUrl)});
        await loadOutboundPluginMounts(${JSON.stringify(tmp)});
        await loadOutboundPluginMounts(${JSON.stringify(tmp)});
        const res = await transformOutboundText("hello");
        console.log(JSON.stringify({ res, disabledLoaded: Boolean(globalThis.__disabledLoaded) }));
      `,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, ASSISTANT_DATA_DIR: dataDir },
        encoding: "utf8",
      },
    );
    const parsed = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as {
      res?: string;
      disabledLoaded?: boolean;
    };
    assert.equal(parsed.res, "hello [loaded]");
    assert.equal(parsed.disabledLoaded, false, "disabled plugin module must not be imported");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
