// Replay of finding F1 (docs/state-machines/findings/delivery-auth-hooks.md) on the real code:
// the iva-core server (packages/iva-core/src/server.ts) and Iva's helper outcome bookkeeping
// (agent/lib/helper-outcome.ts, agent/lib/helper-store.ts). The Telegram channel below has the
// await structure of agent/channels/telegram.ts: message.completed closes the draft and sends
// the reply through the Outbox before noteHelperReply (:862, :879-902), turn.completed calls
// finishHelperOutcomes first (:699-702). Telegram I/O is a short sleep.
//
// Run from the repository root with node_modules installed: node docs/state-machines/delivery-auth-hooks/replay-helper-mark.ts
// Prints the handler order and whether the helper outcome was marked delivered.
// Exit 0: the outcome is marked (eve's behaviour). Exit 1: it is not (finding F1 reproduced).
import "../../../scripts/lib/ts-esm-hooks.ts";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const appDir = mkdtempSync(join(tmpdir(), "iva-replay-helper-mark-"));
process.env.ASSISTANT_DATA_DIR = join(appDir, "data");
process.env.IVA_HEALTH_PROBE = "1";
mkdirSync(join(appDir, "agent", "channels"), { recursive: true });
mkdirSync(join(appDir, "agent", "tools"), { recursive: true });
symlinkSync(join(repo, "node_modules"), join(appDir, "node_modules"));

const s = await import("../../../agent/lib/helper-store.ts");
const chat = { id: "41", threadId: null };
const added = await s.addHelper(
  { task: "Find the document", may: "", chat },
  1000,
);
if (!added.ok) throw new Error("helper not added");
const row = await s.finalizeHelper(
  added.row.id,
  { kind: "pending", createdAt: 1000 },
  {
    outcome: "done",
    summary: "Document found",
    reason: null,
    model: "fixture",
    steps: 1,
    tokens: 12,
  },
  2000,
);
if (!row) throw new Error("helper not finalized");

const outcome = JSON.stringify(join(repo, "agent/lib/helper-outcome.ts"));
writeFileSync(
  join(appDir, "agent", "tools", "helper_read.ts"),
  `import { z } from "zod";
import { defineTool } from "eve/tools";
import { readHelperOutcome } from ${outcome};
export default defineTool({
  description: "Read a finished helper outcome",
  inputSchema: z.object({ id: z.string() }),
  async execute({ id }, ctx) {
    return readHelperOutcome(id, ${JSON.stringify(chat)}, { sessionId: ctx.session.id, turnId: ctx.session.turn.id });
  },
});
`,
);
writeFileSync(
  join(appDir, "agent", "agent.ts"),
  `let call = 0;
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
const model = {
  specificationVersion: "v3", provider: "test", modelId: "replay", supportedUrls: {},
  async doGenerate() { throw new Error("unused"); },
  async doStream() {
    const first = call++ === 0;
    await new Promise((r) => setTimeout(r, 30));
    return { stream: new ReadableStream({ start(c) {
      if (first) {
        c.enqueue({ type: "tool-call", toolCallId: "c1", toolName: "helper_read", input: JSON.stringify({ id: ${JSON.stringify(row.id)} }) });
        c.enqueue({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage });
      } else {
        c.enqueue({ type: "text-start", id: "t" });
        c.enqueue({ type: "text-delta", id: "t", delta: "The helper found the document." });
        c.enqueue({ type: "text-end", id: "t" });
        c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
      }
      c.close();
    } }) };
  },
};
export default { model, limits: { maxStepsPerTurn: 5 } };
`,
);
writeFileSync(
  join(appDir, "agent", "channels", "telegram.ts"),
  `import { defineChannel } from "eve/channels";
import { noteHelperReply, finishHelperOutcomes } from ${outcome};
const log = globalThis.__replayLog;
const io = (ms) => new Promise((r) => setTimeout(r, ms));
export default defineChannel({
  adapter: { createAdapterContext: ({ state, session }) => ({ state, session }) },
  routes: [{ method: "POST", path: "/replay/send", async handler(req, args) {
    const sess = await args.from("tg-chat-1").send((await req.json()).message);
    return Response.json({ sessionId: sess.id });
  } }],
  events: {
    async "message.completed"(data, channel, ctx) {
      if (data.finishReason === "tool-calls") return;
      log.push("message.completed: handler starts, closes the draft");
      await io(20);
      log.push("message.completed: Outbox sends the reply");
      await io(80);
      noteHelperReply({ sessionId: ctx.session.id, turnId: data.turnId }, data.message);
      log.push("message.completed: reply delivered, noteHelperReply");
    },
    async "turn.completed"(data, channel, ctx) {
      log.push("turn.completed: handler starts, finishHelperOutcomes");
      await finishHelperOutcomes({ sessionId: ctx.session.id, turnId: data.turnId }, Date.now());
    },
    "session.waiting"() { log.push("session.waiting"); },
  },
});
`,
);

const replayLog: string[] = [];
Object.assign(globalThis, { __replayLog: replayLog });
const { startIvaServer } =
  await import("../../../packages/iva-core/src/server.ts");
const srv = await startIvaServer({
  rootDir: appDir,
  host: "127.0.0.1",
  port: 0,
});
let code: 0 | 1;
try {
  const res = await fetch(`http://127.0.0.1:${String(srv.port)}/replay/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "What did the helper find?" }),
  });
  if (!res.ok) throw new Error(`send failed: ${String(res.status)}`);
  for (
    let i = 0;
    i < 100 &&
    !replayLog.includes("message.completed: reply delivered, noteHelperReply");
    i++
  )
    await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 200));
  const after = await s.getHelper(row.id);
  replayLog.forEach((line, i) => console.log(`${String(i + 1)}. ${line}`));
  console.log(
    `helper ${row.id} deliveredAt = ${String(after?.deliveredAt ?? null)}`,
  );
  const { helperOutcomesMarkdown } =
    await import("../../../agent/lib/helper-outcome.ts");
  console.log(
    `next turn's instruction (agent/instructions/41-helper-outcomes.ts): ${(await helperOutcomesMarkdown(chat)) || "(empty)"}`,
  );
  code = after?.deliveredAt == null ? 1 : 0;
  console.log(
    code === 1
      ? "F1 reproduced: the reply went out, the outcome stays undelivered and is offered again next turn"
      : "outcome marked delivered",
  );
} finally {
  await srv.close();
  rmSync(appDir, { recursive: true, force: true });
}
process.exit(code);
