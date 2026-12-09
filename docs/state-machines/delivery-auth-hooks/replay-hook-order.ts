// Replay of finding F7 (docs/state-machines/findings/delivery-auth-hooks.md) on the real iva-core
// server (packages/iva-core/src/server.ts:359-371, :497-499). The hooks have the shape of Iva's:
// model-auth.ts handles step.completed and turn.failed (agent/hooks/model-auth.ts), trace.ts
// handles "*" (agent/hooks/trace.ts:528-556); both are synchronous, the trace hook records the
// order in which it receives events. Files are loaded in sorted order like Iva's agent/hooks/.
//
// Run from the repository root with node_modules installed: node docs/state-machines/delivery-auth-hooks/replay-hook-order.ts
// Exit 0: the trace hook sees the emit order (eve's behaviour). Exit 1: it does not (F7).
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
const appDir = mkdtempSync(join(tmpdir(), "iva-replay-hook-order-"));
process.env.ASSISTANT_DATA_DIR = join(appDir, "data");
process.env.IVA_HEALTH_PROBE = "1";
for (const d of ["channels", "hooks"])
  mkdirSync(join(appDir, "agent", d), { recursive: true });
symlinkSync(join(repo, "node_modules"), join(appDir, "node_modules"));
writeFileSync(
  join(appDir, "agent", "agent.ts"),
  `
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
export default { model: {
  specificationVersion: "v3", provider: "test", modelId: "replay", supportedUrls: {},
  async doGenerate() { throw new Error("unused"); },
  async doStream() {
    await new Promise((r) => setTimeout(r, 30));
    return { stream: new ReadableStream({ start(c) {
      c.enqueue({ type: "text-start", id: "t" });
      c.enqueue({ type: "text-delta", id: "t", delta: "answer" });
      c.enqueue({ type: "text-end", id: "t" });
      c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
      c.close();
    } }) };
  },
}, limits: { maxStepsPerTurn: 3 } };
`,
);
writeFileSync(
  join(appDir, "agent", "hooks", "model-auth.ts"),
  `import { defineHook } from "eve/hooks";
export default defineHook({ events: { "turn.failed": () => {}, "step.completed": () => {} } });
`,
);
writeFileSync(
  join(appDir, "agent", "hooks", "trace.ts"),
  `import { defineHook } from "eve/hooks";
export default defineHook({ events: { "*": (event) => { globalThis.__emitted.trace.push(event.type); } } });
`,
);
writeFileSync(
  join(appDir, "agent", "channels", "telegram.ts"),
  `import { defineChannel } from "eve/channels";
export default defineChannel({
  adapter: { createAdapterContext: ({ state, session }) => ({ state, session }) },
  routes: [{ method: "POST", path: "/replay/send", async handler(req, args) {
    const sess = await args.from("tg-chat-1").send("hello");
    return Response.json({ sessionId: sess.id });
  } }],
  events: {},
});
`,
);
const seen: { trace: string[] } = { trace: [] };
Object.assign(globalThis, { __emitted: seen });
const { startIvaServer } =
  await import("../../../packages/iva-core/src/server.ts");
const srv = await startIvaServer({
  rootDir: appDir,
  host: "127.0.0.1",
  port: 0,
});
let code: 0 | 1;
try {
  await fetch(`http://127.0.0.1:${String(srv.port)}/replay/send`, {
    method: "POST",
  });
  for (let i = 0; i < 60 && !seen.trace.includes("session.waiting"); i++)
    await new Promise((r) => setTimeout(r, 50));
  console.log(
    `emit order (tool-loop.ts:454-477, server.ts:597-612): step.completed, message.completed, turn.completed, session.waiting`,
  );
  console.log(`trace hook received: ${seen.trace.join(", ")}`);
  const step = seen.trace.indexOf("step.completed");
  const msg = seen.trace.indexOf("message.completed");
  code = step >= 0 && msg >= 0 && msg < step ? 1 : 0;
  console.log(
    code === 1
      ? "F7 reproduced: trace got message.completed before step.completed"
      : "trace got the emit order",
  );
} finally {
  await srv.close();
  rmSync(appDir, { recursive: true, force: true });
}
process.exit(code);
