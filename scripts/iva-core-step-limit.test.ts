/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// Предел шагов хода (CONTEXT.md Ceiling; D5 в docs/state-machines/FINDINGS.md, I-03 в ISSUES.md):
// последний шаг идёт без инструментов, модель пишет итог и называет предел, turn.completed
// несёт reason "step-limit". Модель: specs/SessionTurn.tla, инварианты NoDanglingToolCalls, LimitNamed.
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
import test from "node:test";
import { Client, type MessageStreamEvent } from "eve/client";
import { startIvaServer } from "eve/core/server";

interface ModelCall {
  readonly tools: number;
  readonly lastUser: string;
  readonly notes: number;
}

// Модель зовёт инструмент, пока он ей дан; без инструментов или на «quick» пишет текст.
const AGENT = `const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const finish = (unified) => ({ type: "finish", finishReason: { unified, raw: unified }, usage });
let n = 0;
const model = {
  specificationVersion: "v3", provider: "test", modelId: "step-limit", supportedUrls: {},
  async doGenerate() { throw new Error("not used"); },
  async doStream(o) {
    const users = o.prompt.filter((m) => m.role === "user");
    const texts = users.map((m) => m.content.map((p) => p.text ?? "").join(""));
    const lastUser = texts.at(-1);
    const tools = (o.tools ?? []).length;
    const notes = texts.filter((t) => t.startsWith("Step limit")).length;
    globalThis.__stepLimitCalls.push({ tools, lastUser, notes });
    const parts = tools > 0 && !lastUser.includes("quick")
      ? [{ type: "tool-call", toolCallId: "call-" + n++, toolName: "noop", input: "{}" }, finish("tool-calls")]
      : [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "summary " + n++ },
         { type: "text-end", id: "t" }, finish("stop")];
    return { stream: new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); c.close(); } }) };
  },
};
export default { model, limits: { maxStepsPerTurn: 2 } };
`;

async function startFixture() {
  const appDir = mkdtempSync(join(tmpdir(), "iva-step-limit-"));
  for (const dir of ["channels", "tools"])
    mkdirSync(join(appDir, "agent", dir), { recursive: true });
  symlinkSync(
    join(process.cwd(), "node_modules"),
    join(appDir, "node_modules"),
  );
  const bearer = "step-limit-test";
  writeFileSync(
    join(appDir, "agent", "tools", "noop.ts"),
    `import { z } from "zod";
import { defineTool } from "eve/tools";
export default defineTool({ description: "noop", inputSchema: z.object({}), async execute() { return { ok: true }; } });
`,
  );
  writeFileSync(join(appDir, "agent", "agent.ts"), AGENT);
  writeFileSync(
    join(appDir, "agent", "channels", "eve.ts"),
    `import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  auth: (req) => req.headers.get("authorization") === "Bearer ${bearer}"
    ? { authenticator: "step-limit", attributes: {} } : null,
});
`,
  );
  const calls: ModelCall[] = [];
  const g = globalThis as Record<string, unknown>;
  g.__stepLimitCalls = calls;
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
    calls,
    client: new Client({
      host: `http://127.0.0.1:${String(srv.port)}`,
      auth: { bearer },
    }),
    close: async () => {
      await srv.close();
      delete g.__stepLimitCalls;
      if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
      else process.env.ASSISTANT_DATA_DIR = prevData;
      if (prevProbe === undefined) delete process.env.IVA_HEALTH_PROBE;
      else process.env.IVA_HEALTH_PROBE = prevProbe;
      rmSync(appDir, { recursive: true, force: true });
    },
  };
}

async function drain(
  stream: AsyncIterable<MessageStreamEvent>,
): Promise<MessageStreamEvent[]> {
  const out: MessageStreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

const data = (e: MessageStreamEvent | undefined) =>
  (e?.data ?? {}) as Record<string, unknown>;

test("a turn at the step limit ends with a tool-free summary step and turn.completed reason step-limit", async () => {
  const fx = await startFixture();
  try {
    const created = await fx.client.sessions.create({
      message: "do the long job",
    });
    const evs = await drain(created.response);
    const steps = evs.filter((e) => e.type === "step.completed");
    assert.deepEqual(
      steps.map((e) => data(e).finishReason),
      ["tool-calls", "stop"],
    );
    // Последний вызов модели — без инструментов и с указанием назвать предел.
    assert.deepEqual(
      fx.calls.map((c) => c.tools > 0),
      [true, false],
    );
    assert.match(
      fx.calls[1]?.lastUser ?? "",
      /Step limit of this turn reached \(2 steps\)/u,
    );
    const final = evs.filter((e) => e.type === "message.completed").at(-1);
    assert.equal(data(final).finishReason, "stop");
    assert.match(String(data(final).message), /^summary /u);
    assert.equal(
      data(evs.find((e) => e.type === "turn.completed")).reason,
      "step-limit",
    );
    assert.equal(evs.at(-1)?.type, "session.waiting");

    // Ход, кончившийся до предела, предел не называет; указание не осталось в истории.
    const quick = await drain(await created.session.send("quick question"));
    // Поток второго хода повторяет журнал сессии с начала (F9): берём его последний turn.completed.
    const quickDone = quick.filter((e) => e.type === "turn.completed").at(-1);
    assert.equal(data(quickDone).steps, 1);
    assert.equal(data(quickDone).reason, undefined);
    assert.ok((fx.calls[2]?.tools ?? 0) > 0);
    assert.equal(fx.calls[2]?.lastUser, "quick question");
    assert.equal(fx.calls[2]?.notes, 0);
  } finally {
    await fx.close();
  }
});
