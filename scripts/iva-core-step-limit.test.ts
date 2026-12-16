/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// Предел шагов хода (CONTEXT.md Ceiling; T2913): мягкий порог не обрывает ход,
// модель получает coyote time с инструментами, а ход кончает только страховочная
// защита от зацикливания — итогом без инструментов и reason "runaway-protection".
// Модель: specs/SessionTurn.tla, specs/TurnStepCeiling.tla
// Инварианты: NoDanglingToolCalls, CeilingDoesNotCut, CoyoteWarned, OwnerStopCancels, RunawayNamed.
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

interface ModelCall {
  readonly tools: number;
  readonly lastUser: string;
  readonly ceilingNotes: number;
  readonly coyoteNotes: number;
  readonly runawayNotes: number;
}

// Модель зовёт инструмент, пока он ей дан. Обычный ход сам заканчивается на пятом
// вызове; «loop forever» не заканчивается никогда; «quick question» отвечает сразу.
const AGENT = `import { turnStepPolicyForTurn } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "agent/lib/turn-steps.ts")).href)};
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const finish = (unified) => ({ type: "finish", finishReason: { unified, raw: unified }, usage });
const model = {
  specificationVersion: "v3", provider: "test", modelId: "step-ceiling", supportedUrls: {},
  async doGenerate() { throw new Error("not used"); },
  async doStream(o) {
    const users = o.prompt.filter((m) => m.role === "user");
    const texts = users.map((m) => m.content.map((p) => p.text ?? "").join(""));
    const lastUser = texts.at(-1);
    const tools = (o.tools ?? []).length;
    const call = {
      tools,
      lastUser,
      ceilingNotes: texts.filter((t) => t.includes("soft ceiling")).length,
      coyoteNotes: texts.filter((t) => t.includes("Coyote step")).length,
      runawayNotes: texts.filter((t) => t.includes("Runaway protection")).length,
    };
    globalThis.__stepLimitCalls.push(call);
    const callNo = globalThis.__stepLimitCalls.length;
    const quick = texts.some((t) => t.includes("quick question"));
    const forever = texts.some((t) => t.includes("loop forever"));
    const slowLoop = texts.some((t) => t.includes("slow loop"));
    if (slowLoop && callNo >= 3) {
      await new Promise((resolve, reject) => {
        if (o.abortSignal?.aborted) return reject(o.abortSignal.reason ?? new Error("aborted"));
        const onAbort = () => reject(o.abortSignal?.reason ?? new Error("aborted"));
        o.abortSignal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    const useTool = tools > 0 && !quick && (forever || slowLoop || callNo <= 4);
    const parts = useTool
      ? [{ type: "tool-call", toolCallId: "call-" + callNo, toolName: "noop", input: "{}" }, finish("tool-calls")]
      : [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "summary " + callNo },
         { type: "text-end", id: "t" }, finish("stop")];
    return { stream: new ReadableStream({ start(c) { for (const p of parts) c.enqueue(p); c.close(); } }) };
  },
};
export default { model, limits: { turnStepPolicy: turnStepPolicyForTurn } };
`;

async function startFixture(settings: Record<string, unknown>) {
  const appDir = mkdtempSync(join(tmpdir(), "iva-step-ceiling-"));
  for (const dir of ["channels", "tools"])
    mkdirSync(join(appDir, "agent", dir), { recursive: true });
  mkdirSync(join(appDir, "data"), { recursive: true });
  symlinkSync(
    join(process.cwd(), "node_modules"),
    join(appDir, "node_modules"),
  );
  const bearer = "step-ceiling-test";
  writeFileSync(
    join(appDir, "data", "settings.json"),
    JSON.stringify(settings),
  );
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
    ? { authenticator: "step-ceiling", attributes: {} } : null,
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
    appDir,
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

function writeSettings(
  fx: { readonly appDir: string },
  settings: Record<string, unknown>,
): void {
  writeFileSync(
    join(fx.appDir, "data", "settings.json"),
    JSON.stringify(settings),
  );
}

test("the soft ceiling warns and lets the turn finish with tools; settings are reread on the next turn", async () => {
  const fx = await startFixture({
    turnSteps: { ceilings: { chat: 3 }, coyoteSteps: 2, runawayMarginSteps: 2 },
  });
  try {
    const created = await fx.client.sessions.create({ message: "finite job" });
    const evs = await drain(created.response);
    const steps = evs.filter((e) => e.type === "step.completed");
    assert.deepEqual(
      steps.map((e) => data(e).finishReason),
      ["tool-calls", "tool-calls", "tool-calls", "tool-calls", "stop"],
    );
    // Порог 3 пройден: четвёртый вызов модели всё ещё имеет инструменты и успешно зовёт их.
    assert.deepEqual(
      fx.calls.slice(0, 5).map((c) => c.tools > 0),
      [true, true, true, true, true],
    );
    assert.match(fx.calls[2]?.lastUser ?? "", /soft ceiling of 3 steps/u);
    assert.match(fx.calls[3]?.lastUser ?? "", /Coyote step 1 of 2/u);
    const done = evs.filter((e) => e.type === "turn.completed").at(-1);
    assert.equal(data(done).steps, 5);
    assert.equal(data(done).reason, undefined);
    assert.equal(data(done).finishReason, "stop");

    // Тот же процесс читает свежий порог из data/settings.json на следующем ходе.
    writeSettings(fx, {
      turnSteps: {
        ceilings: { chat: 1 },
        coyoteSteps: 2,
        runawayMarginSteps: 2,
      },
    });
    const quick = await drain(await created.session.send("quick question"));
    assert.equal(
      data(quick.filter((e) => e.type === "turn.completed").at(-1)).reason,
      undefined,
    );
    const quickCall = fx.calls.at(-1);
    assert.match(quickCall?.lastUser ?? "", /soft ceiling of 1 step/u);
    assert.equal(quickCall?.ceilingNotes, 1);
  } finally {
    await fx.close();
  }
});

test("a looping model ends through runaway protection with a tool-free summary and a named reason", async () => {
  const fx = await startFixture({
    turnSteps: { ceilings: { chat: 2 }, coyoteSteps: 2, runawayMarginSteps: 2 },
  });
  try {
    const created = await fx.client.sessions.create({
      message: "loop forever",
    });
    const evs = await drain(created.response);
    const steps = evs.filter((e) => e.type === "step.completed");
    // Страховка: 2 порог + 2 coyote + 2 запас защиты = шестой, финальный шаг без инструментов.
    assert.deepEqual(
      steps.map((e) => data(e).finishReason),
      [
        "tool-calls",
        "tool-calls",
        "tool-calls",
        "tool-calls",
        "tool-calls",
        "stop",
      ],
    );
    assert.deepEqual(
      fx.calls.map((c) => c.tools > 0),
      [true, true, true, true, true, false],
    );
    assert.match(fx.calls[2]?.lastUser ?? "", /Coyote step 1 of 2/u);
    assert.match(fx.calls[5]?.lastUser ?? "", /Runaway protection/u);
    const done = evs.filter((e) => e.type === "turn.completed").at(-1);
    assert.equal(data(done).steps, 6);
    assert.equal(data(done).reason, "runaway-protection");
    assert.equal(data(done).finishReason, "stop");
    assert.equal(evs.at(-1)?.type, "session.waiting");
  } finally {
    await fx.close();
  }
});

test("TurnStepCeiling OwnerStopCancels: cancelling a looping turn ends cancelled, not step-limit or runaway-protection", async () => {
  const fx = await startFixture({
    turnSteps: { ceilings: { chat: 2 }, coyoteSteps: 2, runawayMarginSteps: 2 },
  });
  try {
    const created = await fx.client.sessions.create({
      message: "slow loop",
    });
    const evs: MessageStreamEvent[] = [];
    let cancelled = false;
    let stepsDone = 0;
    for await (const ev of created.response) {
      evs.push(ev);
      if (ev.type === "step.completed") {
        stepsDone += 1;
        if (!cancelled && stepsDone >= 2) {
          cancelled = true;
          await created.session.cancel();
        }
      }
    }
    const cancelEv = evs.find((e) => e.type === "turn.cancelled");
    assert.ok(cancelEv, `expected turn.cancelled, got ${evs.map((e) => e.type).join(", ")}`);
    assert.equal(
      evs.some((e) => e.type === "turn.completed"),
      false,
      "cancelled turn must not finish as completed/runaway-protection",
    );
    assert.equal(evs.at(-1)?.type, "session.waiting");
  } finally {
    await fx.close();
  }
});
