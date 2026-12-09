/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// T2368 (R283, W1087): load_skill в iva-core отдаёт текст инструкции живых скиллов владельца
// и плагинов, как отдавал eve (eve/packages/eve/src/execution/tools/load-skill.ts:21-46 до
// e299e022: тело SKILL.md без frontmatter).
//
// Тест сквозной: настоящий startIvaServer, настоящий резолвер agent/skills/custom.ts (живые
// скиллы из data/custom/agent/skills и data/custom/plugins), поддельная модель на первом шаге
// зовёт load_skill, ответы брокера читаются из потока событий сессии — тем же полем
// action.result, по которому идёт живой подсчёт на c1 (~/iva/data/sessions/*.json).
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { startIvaServer } from "eve/core/server";
import { writePluginsState } from "../agent/lib/plugin-store.ts";

function write(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

const CALLS = ["reply-format", "promise-trap", "viewer", "static-pack", "security-defense"] as const;

test("iva-core: load_skill returns instruction text for live owner, plugin and static skills (T2368)", async () => {
  const app = mkdtempSync(join(tmpdir(), "iva-core-skill-load-"));
  const data = join(app, "data");
  const capturePath = join(app, "captured-prompt.json");
  symlinkSync(join(process.cwd(), "node_modules"), join(app, "node_modules"));

  // Модель: шаг 0 — по вызову load_skill на каждое имя, шаг 1 — короткий ответ.
  write(
    app,
    "agent/agent.ts",
    `import { writeFileSync } from "node:fs";
const CALLS = ${JSON.stringify(CALLS)};
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 2, text: 2, reasoning: 0 },
};
let step = 0;
const model = {
  specificationVersion: "v3",
  provider: "test",
  modelId: "test-skill-load",
  supportedUrls: {},
  async doGenerate() {
    throw new Error("not used");
  },
  async doStream(options) {
    const call = step++;
    if (call === 0) writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(options.prompt), "utf8");
    const parts =
      call === 0
        ? [
            ...CALLS.map((name, i) => ({
              type: "tool-call",
              toolCallId: "call-" + i,
              toolName: "load_skill",
              input: JSON.stringify({ name }),
            })),
            { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
          ]
        : [
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "ok" },
            { type: "text-end", id: "t1" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
          ];
    return {
      stream: new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      }),
    };
  },
};
export default { model, limits: { maxStepsPerTurn: 5 } };
`,
  );
  write(
    app,
    "agent/channels/eve.ts",
    `import { eveChannel } from "eve/channels/eve";
export default eveChannel({ auth: () => ({ authenticator: "test", attributes: {} }) });
`,
  );
  // Настоящий резолвер живых скиллов — тот же файл, что на бою.
  write(
    app,
    "agent/skills/custom.ts",
    `export { default } from ${JSON.stringify(join(process.cwd(), "agent", "skills", "custom.ts"))};\n`,
  );

  // Статические скиллы сборки (поле content).
  write(
    app,
    "agent/skills/static-pack/SKILL.md",
    "---\nname: static-pack\ndescription: Static package skill.\n---\n\n# Static pack\n\nStatic body.\n",
  );
  write(
    app,
    "agent/skills/security-defense/SKILL.md",
    "---\nname: security-defense\ndescription: Static defense.\n---\n\nStatic defense body.\n",
  );

  // Живые скиллы владельца (поле markdown): пакет с соседним файлом, плоский .md и
  // одноимённый статическому — живой перекрывает статический, как в eve.
  write(
    data,
    "custom/agent/skills/reply-format/SKILL.md",
    "---\nname: reply-format\ndescription: How to format replies.\n---\n\n# Reply format\n\nShort paragraphs, no tables in Telegram.\n",
  );
  write(data, "custom/agent/skills/reply-format/references/examples.md", "# examples\n");
  write(
    data,
    "custom/agent/skills/promise-trap.md",
    "---\ndescription: Catch promises.\n---\n\nWrite every promise down.\n",
  );
  write(
    data,
    "custom/agent/skills/security-defense/SKILL.md",
    "---\nname: security-defense\ndescription: Owner defense.\n---\n\nOwner defense body.\n",
  );

  // Скилл включённого плагина (поле markdown, пакет).
  write(
    data,
    "custom/plugins/trace/skills/viewer/SKILL.md",
    "---\nname: viewer\ndescription: Show one turn.\n---\n\nOpen the trace.\n",
  );
  write(data, "custom/plugins/trace/skills/viewer/references/format.md", "# format\n");
  await writePluginsState(data, {
    marketplaces: [],
    plugins: [
      {
        name: "trace",
        source: "./trace",
        ref: "",
        sha: "",
        digest: "",
        enabled: true,
        trusted: false,
        installedAt: "2026-12-09T00:00:00.000Z",
      },
    ],
  });

  const prevData = process.env.ASSISTANT_DATA_DIR;
  const prevProbe = process.env.IVA_HEALTH_PROBE;
  process.env.ASSISTANT_DATA_DIR = data;
  process.env.IVA_HEALTH_PROBE = "1";

  const srv = await startIvaServer({ rootDir: app, host: "127.0.0.1", port: 0 });
  try {
    const base = `http://127.0.0.1:${String(srv.port)}`;
    const created = await fetch(`${base}/eve/v1/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "format this reply" }),
    });
    assert.equal(created.status, 200);
    const { sessionId } = (await created.json()) as { sessionId: string };
    const stream = await fetch(`${base}/eve/v1/session/${encodeURIComponent(sessionId)}/stream`);
    assert.equal(stream.status, 200);
    const events = (await stream.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> });

    const results = new Map<string, unknown>();
    for (const ev of events) {
      if (ev.type !== "action.result" || ev.data.toolName !== "load_skill") continue;
      results.set(String(ev.data.callId), ev.data.output);
    }
    const out = (name: (typeof CALLS)[number]) => results.get(`call-${String(CALLS.indexOf(name))}`);

    // Живой скилл владельца, пакет: текст без frontmatter и файлы пакета.
    assert.deepEqual(out("reply-format"), {
      name: "reply-format",
      description: "How to format replies.",
      content: "# Reply format\n\nShort paragraphs, no tables in Telegram.",
      files: ["references/examples.md"],
    });
    // Живой скилл владельца, плоский .md: файлов нет — поля files нет.
    assert.deepEqual(out("promise-trap"), {
      name: "promise-trap",
      description: "Catch promises.",
      content: "Write every promise down.",
    });
    // Скилл плагина.
    assert.deepEqual(out("viewer"), {
      name: "viewer",
      description: "Show one turn.",
      content: "Open the trace.",
      files: ["references/format.md"],
    });
    // Статический скилл — как раньше.
    assert.deepEqual(out("static-pack"), {
      name: "static-pack",
      description: "Static package skill.",
      content: "# Static pack\n\nStatic body.",
    });
    // Живой скилл с именем статического перекрывает его и отдаёт свой текст.
    assert.deepEqual(out("security-defense"), {
      name: "security-defense",
      description: "Owner defense.",
      content: "Owner defense body.",
    });

    // Каталог в системной подсказке видит все скиллы со своими описаниями.
    const prompt = JSON.parse(readFileSync(capturePath, "utf8")) as Array<{
      role: string;
      content: unknown;
    }>;
    const system = prompt
      .filter((m) => m.role === "system")
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .join("\n");
    for (const line of [
      "- promise-trap: Catch promises.",
      "- reply-format: How to format replies.",
      "- security-defense: Owner defense.",
      "- static-pack: Static package skill.",
      "- viewer: Show one turn.",
    ]) {
      assert.ok(system.includes(line), `catalog misses ${line}`);
    }
  } finally {
    await srv.close();
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    if (prevProbe === undefined) delete process.env.IVA_HEALTH_PROBE;
    else process.env.IVA_HEALTH_PROBE = prevProbe;
    rmSync(app, { recursive: true, force: true });
  }
});

test("iva-core: normalizeSkillDefinition brings {markdown} to {content} and keeps {content} as is (T2368)", async () => {
  // Импорт внутри теста: на коде до правки падает только этот тест, сквозной выше
  // показывает настоящую причину (нет поля content).
  const { normalizeSkillDefinition } = await import("eve/core/server");
  const files = { "references/a.md": new Uint8Array([35]) };

  // Статический скилл: тот же объект, без перемен.
  const staticSkill = { name: "s", description: "Static.", content: "Body." };
  assert.equal(normalizeSkillDefinition("s", staticSkill), staticSkill);

  // Живой скилл: тело без frontmatter, описание резолвера важнее шапки, файлы на месте.
  assert.deepEqual(
    normalizeSkillDefinition("own", {
      description: "From resolver.",
      markdown: "---\nname: own\ndescription: From header.\n---\n\n# Own\n\nDo it.\n",
      files,
      __eveKind: "skill",
    }),
    {
      description: "From resolver.",
      markdown: "---\nname: own\ndescription: From header.\n---\n\n# Own\n\nDo it.\n",
      files,
      __eveKind: "skill",
      content: "# Own\n\nDo it.",
    },
  );
  // Без описания у резолвера — из шапки; без шапки — весь текст и имя.
  assert.equal(
    normalizeSkillDefinition("h", { markdown: "---\ndescription: Header.\n---\nText\n" })?.description,
    "Header.",
  );
  assert.deepEqual(normalizeSkillDefinition("flat", { markdown: "  Plain text.  " }), {
    markdown: "  Plain text.  ",
    description: "flat",
    content: "Plain text.",
  });

  // Без текста скилл не годен.
  assert.equal(normalizeSkillDefinition("x", { description: "No text." }), null);
  assert.equal(normalizeSkillDefinition("x", null), null);
  assert.equal(normalizeSkillDefinition("x", "text"), null);
});
