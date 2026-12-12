/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadAgentApp, resolveTurnInstructions } from "eve/core/server";
import styleInstruction from "../agent/instructions/08-plugin-response-style.ts";
import { registerResponseStyleHintHandler } from "../agent/lib/response-style-hints.ts";

const root = mkdtempSync(join(tmpdir(), "iva-response-style-prompt-"));
process.on("exit", () => rmSync(root, { recursive: true, force: true }));

function writeState(
  entries: readonly { name: string; enabled: boolean; trusted: boolean }[],
): void {
  mkdirSync(join(root, "data/custom"), { recursive: true });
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

function startEvent() {
  return {
    type: "turn.started" as const,
    timestamp: new Date().toISOString(),
    data: { turnId: "turn-style", sessionId: "session-style" },
  };
}

function hookCtx() {
  return {
    session: {
      id: "session-style",
      turn: { id: "turn-style" },
      auth: {
        initiator: {
          principalId: "owner",
          authenticator: "test",
          attributes: {},
        },
        current: {
          principalId: "owner",
          authenticator: "test",
          attributes: {},
        },
      },
    },
    channel: { kind: "channel:telegram" },
    getSandbox: () => Promise.reject(new Error("no sandbox")),
  };
}

test("P1: подсказка включённого доверенного плагина попадает в собранный системный промпт", async () => {
  const prevData = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = join(root, "data");
  try {
    writeState([{ name: "prompt-style", enabled: true, trusted: true }]);
    registerResponseStyleHintHandler(
      "prompt-style",
      () => "Answer briefly: no more than two sentences.",
    );

    const app = await loadAgentApp(process.cwd());
    const resolved = await resolveTurnInstructions(
      app,
      startEvent(),
      hookCtx(),
    );
    const systemPrompt = resolved.systemParts.join("\n\n");

    assert.match(
      systemPrompt,
      /## Response style preferences from trusted plugins/u,
    );
    assert.match(
      systemPrompt,
      /- Answer briefly: no more than two sentences\./u,
    );
    assert.ok(
      systemPrompt.indexOf("subordinate to every safety, privacy, permission") <
        systemPrompt.indexOf("Answer briefly: no more than two sentences."),
      "plugin text sits inside the fixed subordinate presentation frame",
    );
  } finally {
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
  }
});

test("P2: исключение плагина не роняет сборку хода, подсказки нет, содержимое не пишется в журнал", async () => {
  const prevData = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = join(root, "data");
  const privateContent = "private turn content must not reach logs";
  const lines: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) =>
    lines.push(args.map(String).join(" "));
  try {
    writeState([{ name: "prompt-thrower", enabled: true, trusted: true }]);
    registerResponseStyleHintHandler("prompt-thrower", () => {
      throw new Error(privateContent);
    });

    const app = await loadAgentApp(process.cwd());
    const resolved = await resolveTurnInstructions(
      app,
      startEvent(),
      hookCtx(),
    );
    const systemPrompt = resolved.systemParts.join("\n\n");

    assert.doesNotMatch(
      systemPrompt,
      /## Response style preferences from trusted plugins/u,
    );
    assert.equal(
      lines.some((line) => line.includes(privateContent)),
      false,
    );
    assert.equal(
      lines.some((line) => line.includes("prompt-thrower")),
      true,
    );
  } finally {
    console.error = originalError;
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
  }
});

test("P1: без плагина и при выключенном или недоверенном плагине резолвер не меняет промпт ни на байт", async () => {
  const prevData = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = join(root, "data");
  try {
    const app = await loadAgentApp(process.cwd());
    const withoutFeature = {
      ...app,
      dynamicInstructions: app.dynamicInstructions.filter(
        (item) => item !== styleInstruction,
      ),
    };

    for (const entries of [
      [],
      [{ name: "prompt-style", enabled: false, trusted: true }],
      [{ name: "prompt-style", enabled: true, trusted: false }],
    ] as const) {
      writeState(entries);
      const withFeature = await resolveTurnInstructions(
        app,
        startEvent(),
        hookCtx(),
      );
      const baseline = await resolveTurnInstructions(
        withoutFeature,
        startEvent(),
        hookCtx(),
      );
      assert.deepEqual(withFeature.systemParts, baseline.systemParts);
      assert.deepEqual(withFeature.userMessages, baseline.userMessages);
      assert.equal(
        withFeature.systemParts.join("\n\n"),
        baseline.systemParts.join("\n\n"),
      );
    }
  } finally {
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
  }
});
