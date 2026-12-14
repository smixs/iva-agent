// Stand-in for agy acp, not for the Gemini HTTP protocol. Save actual stdio lines.
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const [out, turn, total, peak] = process.argv.slice(2);
const send = (o) => console.log(JSON.stringify({ jsonrpc: "2.0", ...o }));
let isSummary = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  appendFileSync(out, line + "\n");
  let result = {};
  if (method === "initialize")
    result = {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
      authMethods: [],
    };
  if (method === "session/new") {
    isSummary =
      params._meta?.antigravity.systemPrompt.append.startsWith(
        "You are performing",
      );
    result = { sessionId: isSummary ? "summary" : `sim-${turn}` };
  }
  if (method === "session/resume") result = { sessionId: params.sessionId };
  if (method === "session/prompt") {
    const update = (u) =>
      send({
        method: "session/update",
        params: { sessionId: params.sessionId, update: u },
      });
    if (+peak)
      update({
        sessionUpdate: "usage_update",
        usage: { inputTokens: +peak, outputTokens: 4 },
      });
    update({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text:
          isSummary && /(fallback|peak)\.ndjson$/.test(out)
            ? "Not shorter. ".repeat(30)
            : "Answer.",
      },
    });
    result = {
      stopReason: "end_turn",
      usage: { inputTokens: isSummary ? 40000 : +total, outputTokens: 4 },
    };
  }
  send({ id, result });
}
