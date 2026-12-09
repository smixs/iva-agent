// Replay of finding F2 (docs/state-machines/findings/delivery-auth-hooks.md) on the real code:
// the iva-core server and its session queue (packages/iva-core/src/server.ts:664-694), and Iva's
// chat record writers publishTelegramTurnStarted (agent/lib/telegram-turn-start.ts:330-402) and
// finishTelegramStatus (agent/lib/telegram-draft.ts:804-835). The channel mirrors
// agent/channels/telegram.ts: turn.started retires the old status message (a short sleep) and
// publishes (:663-677); turn.completed and session.waiting call finishTelegramStatus with and
// without turnId (:706-711, :737-742). The sleep in session.waiting stands for
// closeTelegramDraftTurn waiting on the draft's last edit (telegram-draft.ts:628-643, up to 10 s).
// The owner's second message arrives while turn 1 runs and is queued by iva-core (policy queue).
//
// Run from the repository root with node_modules installed: node docs/state-machines/delivery-auth-hooks/replay-next-turn-claim.ts
// Exit 0: the chat record claims turn 2 while it runs (eve's behaviour). Exit 1: it does not (F2).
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
const appDir = mkdtempSync(join(tmpdir(), "iva-replay-next-turn-"));
process.env.ASSISTANT_DATA_DIR = join(appDir, "data");
process.env.IVA_HEALTH_PROBE = "1";
mkdirSync(join(appDir, "agent", "channels"), { recursive: true });
mkdirSync(join(appDir, "data"), { recursive: true });
symlinkSync(join(repo, "node_modules"), join(appDir, "node_modules"));
const lib = (p: string) => JSON.stringify(join(repo, p));

writeFileSync(
  join(appDir, "agent", "agent.ts"),
  `import { getChatStatus, chatKeyOf } from ${lib("agent/lib/run-status.ts")};
const log = globalThis.__replayLog;
let call = 0;
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
const model = {
  specificationVersion: "v3", provider: "test", modelId: "replay", supportedUrls: {},
  async doGenerate() { throw new Error("unused"); },
  async doStream() {
    const n = ++call;
    await new Promise((r) => setTimeout(r, n === 1 ? 100 : 150));
    const st = getChatStatus(chatKeyOf("41"));
    log.push("model of turn " + n + " answers; chat record: " + (st?.status ?? "none") + " " + (st?.turnId ?? "-"));
    return { stream: new ReadableStream({ start(c) {
      c.enqueue({ type: "text-start", id: "t" });
      c.enqueue({ type: "text-delta", id: "t", delta: "answer " + n });
      c.enqueue({ type: "text-end", id: "t" });
      c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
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
import { getChatStatus, setChatStatusIf, chatKeyOf } from ${lib("agent/lib/run-status.ts")};
import { publishTelegramTurnStarted } from ${lib("agent/lib/telegram-turn-start.ts")};
import { finishTelegramStatus } from ${lib("agent/lib/telegram-draft.ts")};
const log = globalThis.__replayLog;
const io = (ms) => new Promise((r) => setTimeout(r, ms));
const tg = { chatId: "41", request: async () => ({ ok: true, body: true }) };
const chatKey = chatKeyOf("41");
const show = () => { const st = getChatStatus(chatKey); return (st?.status ?? "none") + " " + (st?.turnId ?? "-"); };
export default defineChannel({
  adapter: { createAdapterContext: ({ state, session }) => ({ state, session }) },
  routes: [{ method: "POST", path: "/replay/send", async handler(req, args) {
    const sess = await args.from("tg-chat-1").send((await req.json()).message, { turnPolicy: "queue" });
    return Response.json({ sessionId: sess.id });
  } }],
  events: {
    async "turn.started"(data, channel, ctx) {
      await io(5);
      await publishTelegramTurnStarted({ chatKey, sessionId: ctx.session.id, turnId: data.turnId, draftId: 7,
        getStatusImpl: getChatStatus, setStatusIfImpl: setChatStatusIf });
      log.push("turn.started of " + data.turnId + " published; chat record: " + show());
    },
    async "turn.completed"(data, channel, ctx) {
      await finishTelegramStatus({ telegram: tg }, ctx.session.id, "completed", data.turnId);
      log.push("turn.completed of " + data.turnId + " finished; chat record: " + show());
    },
    async "session.waiting"(data, channel, ctx) {
      await io(60);
      await finishTelegramStatus({ telegram: tg }, ctx.session.id, "completed", undefined);
      log.push("session.waiting of " + data.turnId + " finished; chat record: " + show());
    },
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
const send = (message: string) =>
  fetch(`http://127.0.0.1:${String(srv.port)}/replay/send`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message }),
  });
let code: 0 | 1;
try {
  await send("first message");
  await new Promise((r) => setTimeout(r, 40));
  await send("second message while turn 1 runs");
  for (
    let i = 0;
    i < 60 &&
    replayLog.filter((l) => l.startsWith("session.waiting")).length < 2;
    i++
  )
    await new Promise((r) => setTimeout(r, 50));
  replayLog.forEach((line, i) => console.log(`${String(i + 1)}. ${line}`));
  const turn2 = replayLog.find((l) => l.startsWith("model of turn 2"));
  code = turn2?.endsWith("running turn_1") ? 0 : 1;
  console.log(
    code === 1
      ? "F2 reproduced: turn 2 runs while the chat record does not claim it"
      : "the chat record claims turn 2 while it runs",
  );
} finally {
  await srv.close();
  rmSync(appDir, { recursive: true, force: true });
}
process.exit(code);
