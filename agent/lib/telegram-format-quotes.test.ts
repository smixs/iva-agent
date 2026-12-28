import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

await test("blockquote parsing advances across embedded line separators", () => {
  // A synchronous loop would block a test runner timeout in this process.
  const source = new URL("./telegram-format.ts", import.meta.url).href;
  const inputs = ["\u2028", "\u2029", "\r"].map((sep) => `x${sep}y`);
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { mdToTelegramHtml } from ${JSON.stringify(source)}
       const lines = ${JSON.stringify(inputs)}
       process.stdout.write(mdToTelegramHtml(lines.map(s => "> " + s).join("\\n")))`,
    ],
    { encoding: "utf8", timeout: 5000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `<blockquote>${inputs.join("\n")}</blockquote>`);
});
