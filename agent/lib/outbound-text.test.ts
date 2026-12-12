import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyOutboundTextPlugins,
  registerOutboundTextHandler,
  transformOutboundText,
  trustedOutboundTextPlugins,
} from "./outbound-text.ts";

const root = mkdtempSync(join(tmpdir(), "iva-outbound-text-"));
process.env.ASSISTANT_DATA_DIR = join(root, "data");
mkdirSync(join(root, "data/custom"), { recursive: true });
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

function state(entries: readonly { name: string; enabled: boolean; trusted: boolean }[]): void {
  writeFileSync(
    join(root, "data/custom/plugins.json"),
    `${JSON.stringify({
      marketplaces: [],
      plugins: entries.map((entry) => ({
        ...entry,
        source: `test://${entry.name}`,
        ref: "",
        sha: "",
        digest: "",
        installedAt: "2026-01-01T00:00:00.000Z",
      })),
    })}\n`,
  );
}

function captureConsole<T>(run: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  return run().then(
    (value) => {
      console.error = original;
      return { value, lines };
    },
    (error) => {
      console.error = original;
      throw error;
    },
  );
}

await test("без зарегистрированного плагина текст возвращается без преобразования", async () => {
  state([]);
  const input = "ordinary outbound text";
  assert.equal(await transformOutboundText(input), input);
});

await test("enabled+trusted плагин вызывается, enabled+untrusted и disabled — нет", async () => {
  const calls: string[] = [];
  registerOutboundTextHandler("unit-trusted", (text) => {
    calls.push(`trusted:${text}`);
    return `${text}!`;
  });
  registerOutboundTextHandler("unit-untrusted", (text) => {
    calls.push(`untrusted:${text}`);
    return "must not happen";
  });
  registerOutboundTextHandler("unit-disabled", (text) => {
    calls.push(`disabled:${text}`);
    return "must not happen";
  });
  state([
    { name: "unit-trusted", enabled: true, trusted: true },
    { name: "unit-untrusted", enabled: true, trusted: false },
    { name: "unit-disabled", enabled: false, trusted: true },
  ]);
  assert.equal(await transformOutboundText("base"), "base!");
  assert.deepEqual(calls, ["trusted:base"]);
});

await test("trust читается на каждую отправку: untrust выключает уже загруженный handler", async () => {
  state([{ name: "unit-trusted", enabled: true, trusted: true }]);
  assert.equal((await trustedOutboundTextPlugins()).some((plugin) => plugin.name === "unit-trusted"), true);
  state([{ name: "unit-trusted", enabled: true, trusted: false }]);
  assert.equal((await trustedOutboundTextPlugins()).some((plugin) => plugin.name === "unit-trusted"), false);
});

await test("исключение, timeout и не-строка откатывают цепочку к исходному тексту", async () => {
  for (const [name, handler] of [
    ["thrower", () => { throw new Error("synthetic failure"); }],
    ["hanger", () => new Promise<string>(() => {})],
    ["shape", () => 42],
  ] as const) {
    const input = `content for ${name} must stay private`;
    const result = await captureConsole(() =>
      applyOutboundTextPlugins(
        input,
        [
          { name: "first", handler: (text) => `${text} changed` },
          { name, handler: handler as never },
        ],
        5,
      ),
    );
    assert.equal(result.value.text, input, name);
    assert.equal(result.lines.length, 1, name);
    assert.equal(result.lines[0].includes(input), false, name);
    assert.equal(result.lines[0].includes("😀"), false, name);
  }
});

await test("сбой второго плагина не возвращает частично преобразованный текст первого", async () => {
  const input = "original";
  const result = await applyOutboundTextPlugins(input, [
    { name: "first", handler: () => "partially transformed" },
    { name: "second", handler: () => { throw new Error("boom"); } },
  ]);
  assert.equal(result.text, input);
  assert.deepEqual(result.outcomes.map((entry) => entry.outcome), ["applied", "threw"]);
});

await test("повреждённый plugins.json закрывает механизм, а не пускает всех", async () => {
  writeFileSync(join(root, "data/custom/plugins.json"), "{broken\n");
  assert.deepEqual(await trustedOutboundTextPlugins(), []);
  assert.equal(await transformOutboundText("byte stable"), "byte stable");
});
