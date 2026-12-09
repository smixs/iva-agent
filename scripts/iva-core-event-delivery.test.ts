/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// iva-core delivers the events of a session to the channel handler one by one, as eve did
// (eve workflow-steps.ts:395-407), and a turn goes on only after the previous turn's handlers
// returned. Findings D1 and D8 of docs/state-machines/FINDINGS.md; model specs/ChannelDelivery.tla
// (Mode = "queue").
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
import { startIvaServer } from "eve/core/server";

const AGENT = `let call = 0;
const log = globalThis.__ivaDeliveryLog;
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
export default { limits: { maxStepsPerTurn: 3 }, model: {
  specificationVersion: "v3", provider: "test", modelId: "delivery", supportedUrls: {},
  async doGenerate() { throw new Error("unused"); },
  async doStream() {
    const n = ++call;
    log.push("model " + n);
    await new Promise((r) => setTimeout(r, 20));
    return { stream: new ReadableStream({ start(c) {
      c.enqueue({ type: "text-start", id: "t" });
      c.enqueue({ type: "text-delta", id: "t", delta: "answer " + n });
      c.enqueue({ type: "text-end", id: "t" });
      c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
      c.close();
    } }) };
  },
} };
`;

// Each handler awaits Telegram-like I/O; message.completed sends the reply the longest.
const CHANNEL = `import { defineChannel } from "eve/channels";
const log = globalThis.__ivaDeliveryLog;
const io = { "message.completed": 60, "session.waiting": 60 };
const handler = (type) => async (data) => {
  log.push("start " + type + " " + data.turnId);
  await new Promise((r) => setTimeout(r, io[type] ?? 5));
  log.push("end " + type + " " + data.turnId);
};
export default defineChannel({
  adapter: { createAdapterContext: ({ state, session }) => ({ state, session }) },
  routes: [{ method: "POST", path: "/test/send", async handler(req, args) {
    const sess = await args.from("tg-chat-1").send((await req.json()).message, { turnPolicy: "queue" });
    return Response.json({ sessionId: sess.id });
  } }],
  events: Object.fromEntries(["turn.started", "message.completed", "turn.completed", "session.waiting"]
    .map((type) => [type, handler(type)])),
});
`;

async function runTurns(messages: number): Promise<string[]> {
  const appDir = mkdtempSync(join(tmpdir(), "iva-event-delivery-"));
  mkdirSync(join(appDir, "agent", "channels"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(appDir, "node_modules"));
  writeFileSync(join(appDir, "agent", "agent.ts"), AGENT);
  writeFileSync(join(appDir, "agent", "channels", "telegram.ts"), CHANNEL);
  const log: string[] = [];
  const g = globalThis as Record<string, unknown>;
  g.__ivaDeliveryLog = log;
  const prev = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = join(appDir, "data");
  const srv = await startIvaServer({ rootDir: appDir, host: "127.0.0.1", port: 0 });
  try {
    for (let i = 1; i <= messages; i++) {
      const res = await fetch(`http://127.0.0.1:${String(srv.port)}/test/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: `message ${String(i)}` }),
      });
      assert.equal(res.ok, true);
    }
    const ends = () => log.filter((l) => l.startsWith("end session.waiting")).length;
    for (let i = 0; i < 100 && ends() < messages; i++)
      await new Promise((r) => setTimeout(r, 20));
    return log;
  } finally {
    await srv.close();
    delete g.__ivaDeliveryLog;
    if (prev === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prev;
    rmSync(appDir, { recursive: true, force: true });
  }
}

test("a channel handler returns before the next event of the session is delivered (D1)", async () => {
  const log = await runTurns(1);
  assert.deepEqual(
    log.filter((l) => !l.startsWith("model")),
    ["turn.started", "message.completed", "turn.completed", "session.waiting"].flatMap(
      (type) => [`start ${type} turn_0`, `end ${type} turn_0`],
    ),
  );
});

test("the next turn goes on only after the previous turn's handlers returned (D8)", async () => {
  const log = await runTurns(2);
  const at = (line: string) => {
    const i = log.indexOf(line);
    assert.notEqual(i, -1, `${line} missing in ${log.join(" | ")}`);
    return i;
  };
  assert.ok(at("end session.waiting turn_0") < at("start turn.started turn_1"), log.join(" | "));
  assert.ok(at("end turn.started turn_1") < at("model 2"), log.join(" | "));
});
