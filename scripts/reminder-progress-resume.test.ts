// Изолированное возобновление reminder-хода: заглушка модели проходит источник,
// пишет внешний эффект и падает «провайдером» на втором источнике. Следующий
// ход получает durable прогресс в том же промпте: почту и запись не повторяет,
// а пропавший источник проверяет с сохранённой точки.
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { Client, type MessageStreamEvent } from "eve/client";
import { startIvaServer } from "eve/core/server";

const PROGRESS_TOOL = pathToFileURL(
  join(process.cwd(), "agent/tools/reminder_progress.ts"),
).href;

const AGENT = `const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const finish = (unified) => ({ type: "finish", finishReason: { unified, raw: unified }, usage });
const textOut = (text) => [
  { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: text },
  { type: "text-end", id: "t" }, finish("stop"),
];
const toolOut = (id, toolName, input) => [
  { type: "tool-call", toolCallId: id, toolName, input: JSON.stringify(input) },
  finish("tool-calls"),
];
const model = {
  specificationVersion: "v3", provider: "test", modelId: "resume-progress", supportedUrls: {},
  async doGenerate() { throw new Error("not used"); },
  async doStream(o) {
    const corpus = JSON.stringify(o.prompt);
    const second = corpus.includes("SECOND_TURN");
    const saved = corpus.includes("mail-1");
    const effectSaved = corpus.includes("write:mail-1");
    const key = second ? "second" : "first";
    const counts = globalThis.__resumeModelCalls ??= {};
    const n = (counts[key] ?? 0) + 1;
    counts[key] = n;
    let parts;
    if (!second || !saved || !effectSaved) {
      // Первый ход (или второй без прогресса — мутант теста): проверяем mail,
      // пишем эффект, затем падаем на bad как провайдер.
      if (n === 1) parts = toolOut("c1", "source", { name: "mail" });
      else if (n === 2) parts = toolOut("c2", "reminder_progress", { action: "source", reminderId: "trap", source: "mail", status: "done", cursor: "mail-1" });
      else if (n === 3) parts = toolOut("c3", "effect", { key: "write:mail-1" });
      else if (n === 4) parts = toolOut("c4", "reminder_progress", { action: "effect", reminderId: "trap", key: "write:mail-1" });
      else if (n === 5) parts = toolOut("c5", "source", { name: "bad" });
      else throw new Error("provider died mid-turn");
    } else {
      // Второй ход с прогрессом: mail и write уже закрыты, остаётся только bad.
      if (n === 1) parts = toolOut("r1", "source", { name: "bad" });
      else if (n === 2) parts = toolOut("r2", "reminder_progress", { action: "source", reminderId: "trap", source: "bad", status: "done", cursor: "bad-1" });
      else parts = textOut("resumed without duplicates");
    }
    return { stream: new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); c.close(); } }) };
  },
};
export default { model };
`;

function writeTool(dir: string, name: string, source: string): void {
  writeFileSync(join(dir, "agent", "tools", name), source);
}

async function startFixture() {
  const appDir = mkdtempSync(join(tmpdir(), "iva-reminder-resume-"));
  for (const dir of ["channels", "tools"])
    mkdirSync(join(appDir, "agent", dir), { recursive: true });
  mkdirSync(join(appDir, "data"), { recursive: true });
  symlinkSync(
    join(process.cwd(), "node_modules"),
    join(appDir, "node_modules"),
  );
  const bearer = "resume-progress-test";
  writeFileSync(join(appDir, "agent", "agent.ts"), AGENT);
  writeFileSync(
    join(appDir, "agent", "channels", "eve.ts"),
    `import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  auth: (req) => req.headers.get("authorization") === "Bearer ${bearer}"
    ? { authenticator: "iva-bearer", principalId: "test", attributes: { iva_turn: req.headers.get("x-iva-turn") ?? "chat" } }
    : null,
});
`,
  );
  writeTool(
    appDir,
    "source.ts",
    `import { z } from "zod";
import { defineTool } from "eve/tools";
export default defineTool({
  description: "fixture source",
  inputSchema: z.object({ name: z.string() }),
  async execute({ name }) {
    const calls = globalThis.__sourceCalls ??= {};
    calls[name] = (calls[name] ?? 0) + 1;
    if (name === "bad" && calls[name] === 1) throw new Error("chat unavailable");
    return { ok: true, cursor: name + "-1" };
  },
});
`,
  );
  writeTool(
    appDir,
    "effect.ts",
    `import { z } from "zod";
import { defineTool } from "eve/tools";
export default defineTool({
  description: "fixture external effect",
  inputSchema: z.object({ key: z.string() }),
  async execute({ key }) {
    const calls = globalThis.__effectCalls ??= {};
    calls[key] = (calls[key] ?? 0) + 1;
    return { ok: true };
  },
});
`,
  );
  writeTool(
    appDir,
    "reminder_progress.ts",
    `export { default } from ${JSON.stringify(PROGRESS_TOOL)};\n`,
  );
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const prevProbe = process.env.IVA_HEALTH_PROBE;
  process.env.ASSISTANT_DATA_DIR = join(appDir, "data");
  process.env.IVA_HEALTH_PROBE = "1";
  const srv = await startIvaServer({
    rootDir: appDir,
    host: "127.0.0.1",
    port: 0,
  });
  return {
    appDir,
    client: new Client({
      host: `http://127.0.0.1:${String(srv.port)}`,
      auth: { bearer },
      headers: { "x-iva-turn": "reminder" },
    }),
    close: async () => {
      await srv.close();
      if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
      else process.env.ASSISTANT_DATA_DIR = prevData;
      if (prevProbe === undefined) delete process.env.IVA_HEALTH_PROBE;
      else process.env.IVA_HEALTH_PROBE = prevProbe;
      rmSync(appDir, { recursive: true, force: true });
    },
  };
}

async function drain(stream: AsyncIterable<MessageStreamEvent>) {
  const out: MessageStreamEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

void test("interrupted reminder turn resumes from per-source progress without duplicate effects", async () => {
  const fx = await startFixture();
  type Counts = Record<string, number>;
  const g = globalThis as typeof globalThis & {
    __sourceCalls?: Counts;
    __effectCalls?: Counts;
    __resumeModelCalls?: Counts;
  };
  g.__sourceCalls = {};
  g.__effectCalls = {};
  g.__resumeModelCalls = {};
  try {
    const { reminderPrompt } = await import("./lib/reminder-turn.ts");
    const progressStore = await import("#lib/reminder-progress.ts");
    const tr = (en: string) => en;
    const fire = {
      id: "trap",
      text: "check mail and the bad chat; write down what matters",
      allowQuiet: true,
    };

    const first = await fx.client.sessions.create({
      message: reminderPrompt(fire, tr),
    });
    const firstEvents = await drain(first.response);
    assert.equal(
      firstEvents.some((event) => event.type === "turn.failed"),
      true,
      "fixture provider interruption must end the first turn",
    );
    assert.deepEqual(g.__sourceCalls, { mail: 1, bad: 1 });
    assert.deepEqual(g.__effectCalls, { "write:mail-1": 1 });

    const saved = await progressStore.readReminderProgress("trap");
    assert.equal(saved?.sources.mail?.cursor, "mail-1");
    assert.equal(
      saved?.sources.bad,
      undefined,
      "failed source left no done mark",
    );
    assert.notEqual(saved, null);
    const secondPrompt = `SECOND_TURN ${reminderPrompt(
      {
        ...fire,
        progress: progressStore.formatReminderProgressForPrompt(saved),
      },
      tr,
    )}`;
    const second = await fx.client.sessions.create({ message: secondPrompt });
    const secondEvents = await drain(second.response);
    assert.equal(
      secondEvents.some((event) => event.type === "turn.completed"),
      true,
      "second turn must finish",
    );

    assert.equal(g.__sourceCalls.mail, 1, "done source was not re-read");
    assert.equal(
      g.__effectCalls["write:mail-1"],
      1,
      "external effect was not repeated",
    );
    assert.equal(
      g.__sourceCalls.bad,
      2,
      "failed source gap was checked on the next turn",
    );
    const resumed = await progressStore.readReminderProgress("trap");
    assert.equal(resumed?.sources.mail?.status, "done");
    assert.equal(resumed?.sources.bad?.status, "done");
    assert.equal(resumed?.sources.bad?.cursor, "bad-1");
  } finally {
    delete g.__sourceCalls;
    delete g.__effectCalls;
    delete g.__resumeModelCalls;
    await fx.close();
  }
});
