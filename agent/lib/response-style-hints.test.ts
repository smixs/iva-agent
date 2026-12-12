import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyResponseStyleHintPlugins,
  registerResponseStyleHintHandler,
  responseStyleHints,
  trustedResponseStyleHintPlugins,
  RESPONSE_STYLE_HINT_CAP,
} from "./response-style-hints.ts";
import { pluginResponseStyleMarkdown } from "../instructions/08-plugin-response-style.ts";

const root = mkdtempSync(join(tmpdir(), "iva-response-style-hints-"));
process.env.ASSISTANT_DATA_DIR = join(root, "data");
mkdirSync(join(root, "data/custom"), { recursive: true });
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

function state(
  entries: readonly { name: string; enabled: boolean; trusted: boolean }[],
): void {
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

function captureConsole<T>(
  run: () => Promise<T>,
): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) =>
    lines.push(args.map(String).join(" "));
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

await test("без зарегистрированного плагина подсказки нет и блок промпта не появляется", async () => {
  state([]);
  assert.deepEqual(await responseStyleHints({ turnKind: "chat" }), []);
  assert.equal(
    await pluginResponseStyleMarkdown({
      channel: { kind: "channel:telegram" },
    }),
    null,
  );
});

await test("enabled+trusted плагин вызывается, enabled+untrusted и disabled — нет", async () => {
  const calls: string[] = [];
  registerResponseStyleHintHandler("style-trusted", (context) => {
    calls.push(`trusted:${context.turnKind}:${context.channelKind ?? ""}`);
    return "Answer in at most two sentences.";
  });
  registerResponseStyleHintHandler("style-untrusted", () => {
    calls.push("untrusted");
    return "must not happen";
  });
  registerResponseStyleHintHandler("style-disabled", () => {
    calls.push("disabled");
    return "must not happen";
  });
  state([
    { name: "style-trusted", enabled: true, trusted: true },
    { name: "style-untrusted", enabled: true, trusted: false },
    { name: "style-disabled", enabled: false, trusted: true },
  ]);

  const markdown = await pluginResponseStyleMarkdown({
    session: {
      auth: {
        current: { attributes: { iva_turn: "helper" } },
        initiator: null,
      },
    },
    channel: { kind: "channel:telegram" },
  });

  assert.ok(markdown);
  assert.match(markdown, /## Response style preferences from trusted plugins/u);
  assert.match(markdown, /- Answer in at most two sentences\./u);
  assert.deepEqual(calls, ["trusted:helper:channel:telegram"]);
  assert.ok(
    markdown.indexOf("subordinate to every safety, privacy, permission") <
      markdown.indexOf("Answer in at most two sentences."),
    "fixed subordination frame precedes plugin text",
  );
  assert.match(
    markdown,
    /the core still renders and checks the final outbound text as before/u,
  );
});

await test("trust читается на каждый ход: untrust выключает уже загруженный handler", async () => {
  state([{ name: "style-trusted", enabled: true, trusted: true }]);
  assert.equal(
    (await trustedResponseStyleHintPlugins()).some(
      (plugin) => plugin.name === "style-trusted",
    ),
    true,
  );
  state([{ name: "style-trusted", enabled: true, trusted: false }]);
  assert.equal(
    (await trustedResponseStyleHintPlugins()).some(
      (plugin) => plugin.name === "style-trusted",
    ),
    false,
  );
  assert.deepEqual(await responseStyleHints({ turnKind: "chat" }), []);
});

await test("исключение, timeout, не-строка и слишком длинная подсказка не дают подсказку и не раскрывают содержимое", async () => {
  const secret = "private message content must not reach logs";
  for (const [name, handler] of [
    [
      "thrower",
      () => {
        throw new Error(secret);
      },
    ],
    ["hanger", () => new Promise<string>(() => {})],
    ["shape", () => 42],
    ["long", () => `${secret}${"x".repeat(RESPONSE_STYLE_HINT_CAP)}`],
  ] as const) {
    const result = await captureConsole(() =>
      applyResponseStyleHintPlugins(
        [{ name, handler: handler as never }],
        { turnKind: "chat" },
        5,
      ),
    );
    assert.deepEqual(result.value.hints, [], name);
    assert.equal(result.lines.length, 1, name);
    assert.equal(result.lines[0].includes(secret), false, name);
    assert.equal(result.lines[0].includes("😀"), false, name);
  }
});

await test("сбой одного плагина не забирает подсказку другого и не останавливает сборку хода", async () => {
  const result = await applyResponseStyleHintPlugins(
    [
      {
        name: "broken-first",
        handler: () => {
          throw new Error("boom");
        },
      },
      { name: "working-second", handler: () => "Prefer compact answers." },
    ],
    { turnKind: "chat" },
  );
  assert.deepEqual(result.hints, ["Prefer compact answers."]);
  assert.deepEqual(
    result.outcomes.map((entry) => entry.outcome),
    ["threw", "applied"],
  );
});

await test("переводы строк сохраняются как один markdown-bullet, управляющие символы удаляются", async () => {
  const result = await applyResponseStyleHintPlugins(
    [{ name: "multiline", handler: () => "First line\u0007.\r\nSecond line." }],
    { turnKind: "chat" },
  );
  assert.deepEqual(result.hints, ["First line.\nSecond line."]);
  state([{ name: "multiline", enabled: true, trusted: true }]);
  registerResponseStyleHintHandler(
    "multiline",
    () => "First line.\nSecond line.",
  );
  const markdown = await pluginResponseStyleMarkdown({});
  assert.match(markdown ?? "", /- First line\.\n {2}Second line\./u);
});

await test("повреждённый plugins.json закрывает механизм, а не пускает всех", async () => {
  writeFileSync(join(root, "data/custom/plugins.json"), "{broken\n");
  assert.deepEqual(await trustedResponseStyleHintPlugins(), []);
  assert.deepEqual(await responseStyleHints({ turnKind: "chat" }), []);
});
