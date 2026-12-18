import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import {
  cp,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  freePort,
  prepareApp,
  runNode,
  startEve,
  stopEve,
  waitForHealth,
  type EveProcess,
} from "./lib/eve-app.ts";
import { envFor, post } from "./fixtures/restart-app.ts";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SUMMARY_PROMPT = "CONTEXT CHECKPOINT COMPACTION";
const SUMMARY_ANSWER = "DETACHED_COMPACTION_SUMMARY";

interface TraceRow {
  readonly kind: string;
  readonly name: string;
  readonly session: string;
  readonly turn: string;
}

interface DeferredGate {
  readonly promise: Promise<void>;
  release(): void;
}

function createGate(): DeferredGate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function startGatedProvider(): Promise<{
  readonly baseUrl: string;
  readonly requests: string[];
  holdSummary(marker: string): DeferredGate;
  holdChat(marker: string): DeferredGate;
  close(): Promise<void>;
}> {
  const requests: string[] = [];
  const summaryGates = new Map<string, DeferredGate>();
  const chatGates = new Map<string, DeferredGate>();
  const sockets = new Set<import("node:net").Socket>();

  const server: Server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += String(chunk);
    });
    request.on("end", () => {
      void (async () => {
        requests.push(body);
        const summary = body.includes(SUMMARY_PROMPT);
        const gates = summary ? summaryGates : chatGates;
        for (const [marker, gate] of gates) {
          if (body.includes(marker)) {
            await gate.promise;
          }
        }
        if (summary) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              id: "chatcmpl-compaction",
              object: "chat.completion",
              created: 1,
              model: "iva-trace-test",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: SUMMARY_ANSWER },
                  finish_reason: "stop",
                },
              ],
              usage: {
                prompt_tokens: 10,
                completion_tokens: 5,
                total_tokens: 15,
              },
            }),
          );
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          `data: ${JSON.stringify({
            id: "chatcmpl-chat",
            object: "chat.completion.chunk",
            created: 1,
            model: "iva-trace-test",
            choices: [
              { index: 0, delta: { content: "OK" }, finish_reason: null },
            ],
          })}\n\ndata: ${JSON.stringify({
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 5,
              total_tokens: 15,
            },
          })}\n\ndata: [DONE]\n\n`,
        );
      })();
    });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    holdSummary(marker: string) {
      const gate = createGate();
      summaryGates.set(marker, gate);
      return gate;
    },
    holdChat(marker: string) {
      const gate = createGate();
      chatGates.set(marker, gate);
      return gate;
    },
    close: async () => {
      for (const gate of summaryGates.values()) gate.release();
      for (const gate of chatGates.values()) gate.release();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function until(
  condition: () => boolean | Promise<boolean>,
  timeoutMs: number,
  message: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(message);
}

void test(
  "detached compaction.completed reaches trace hook after session.waiting and while next turn holds stream",
  { timeout: 180_000 },
  async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), "iva-bg-compaction-trace-"));
    const provider = await startGatedProvider();
    const eveLogs: string[] = [];
    let eve: EveProcess | null = null;
    t.after(async () => {
      await stopEve(eve);
      await provider.close();
      await rm(sandbox, { recursive: true, force: true });
    });

    const app = await prepareApp(sandbox);
    await cp(
      join(ROOT, "scripts/fixtures/restart-hang-channel.ts"),
      join(app, "agent/channels/restart-hang.ts"),
    );
    const port = await freePort();
    const bearer = randomBytes(24).toString("hex");
    const env: NodeJS.ProcessEnv = {
      ...envFor(sandbox, app, port, provider.baseUrl, bearer),
      OLLAMA_CONTEXT_WINDOW: "10000",
    };
    await writeFile(join(app, ".env"), `ASSISTANT_BEARER=${bearer}\n`, {
      mode: 0o600,
    });
    await runNode([join(app, "scripts/init-vault.mjs")], app, env, () => {});
    await runNode(
      [join(app, "node_modules/eve/bin/eve.js"), "build"],
      app,
      env,
      () => {},
    );

    eve = startEve(app, env, port, (line) => {
      eveLogs.push(line);
    });
    await waitForHealth(port, eve);

    const traceDir = join(app, "data", "trace");
    const replyFile = join(app, "data/restart-hang-replies.jsonl");

    const readSessionTrace = async (sessionId: string): Promise<TraceRow[]> => {
      const files = (await readdir(traceDir).catch(() => []))
        .filter((file) => file.endsWith(".jsonl"))
        .sort();
      const rows: TraceRow[] = [];
      for (const file of files) {
        const content = await readFile(join(traceDir, file), "utf8").catch(
          () => "",
        );
        for (const line of content.split("\n").filter(Boolean)) {
          const parsed = JSON.parse(line) as TraceRow;
          if (parsed.session === sessionId) rows.push(parsed);
        }
      }
      return rows;
    };

    const replyCountFor = async (sessionId: string): Promise<number> => {
      const content = await readFile(replyFile, "utf8").catch(() => "");
      return content
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { sessionId?: string })
        .filter((entry) => entry.sessionId === sessionId).length;
    };

    // Case 1: background compaction finishes after the turn has parked (session.waiting, writer released).
    const idleMarker = "IDLE_COMPACTION_MARKER";
    const idleSummaryGate = provider.holdSummary(idleMarker);
    const idleResponse = await post(port, bearer, "/restart-hang/send", {
      address: "idle-trace::",
      message: `${idleMarker} ${"detail ".repeat(12_000)}`,
    });
    assert.equal(idleResponse.status, 200);
    const { sessionId: idleSessionId } = (await idleResponse.json()) as {
      sessionId: string;
    };

    await until(
      () =>
        provider.requests.some(
          (body) => body.includes(SUMMARY_PROMPT) && body.includes(idleMarker),
        ),
      15_000,
      "provider did not receive idle compaction request",
    );
    await until(
      async () => (await replyCountFor(idleSessionId)) >= 1,
      30_000,
      "idle turn did not answer while compaction was held",
    );
    await until(
      async () =>
        (await readSessionTrace(idleSessionId)).some(
          (event) => event.name === "session.waiting",
        ),
      10_000,
      "idle turn did not park with session.waiting",
    );
    // Allow turnStep to exit and release its stream writer before releasing the summary.
    await new Promise((resolve) => setTimeout(resolve, 400));

    const idleBefore = await readSessionTrace(idleSessionId);
    assert.equal(
      idleBefore.filter((event) => event.name === "compaction.requested")
        .length,
      1,
    );
    assert.equal(
      idleBefore.filter((event) => event.name === "compaction.completed")
        .length,
      0,
    );

    idleSummaryGate.release();
    await until(
      async () =>
        (await readSessionTrace(idleSessionId)).some(
          (event) => event.name === "compaction.completed",
        ),
      10_000,
      "compaction.completed did not reach trace hook after session.waiting",
    );
    const idleAfter = await readSessionTrace(idleSessionId);
    assert.equal(
      idleAfter.filter((event) => event.name === "compaction.requested").length,
      1,
    );
    assert.equal(
      idleAfter.filter((event) => event.name === "compaction.completed").length,
      1,
    );

    // Case 2: background compaction finishes while the next turn already holds parentWritable.
    const overlapTurn1Marker = "OVERLAP_TURN1_MARKER";
    const overlapTurn2Marker = "OVERLAP_TURN2_MARKER";
    const overlapSummaryGate = provider.holdSummary(overlapTurn1Marker);
    const overlapChatGate = provider.holdChat(overlapTurn2Marker);

    const turn1Response = await post(port, bearer, "/restart-hang/send", {
      address: "overlap-trace::",
      message: `${overlapTurn1Marker} ${"detail ".repeat(12_000)}`,
    });
    assert.equal(turn1Response.status, 200);
    const { sessionId: overlapSessionId } = (await turn1Response.json()) as {
      sessionId: string;
    };

    await until(
      () =>
        provider.requests.some(
          (body) =>
            body.includes(SUMMARY_PROMPT) && body.includes(overlapTurn1Marker),
        ),
      15_000,
      "provider did not receive overlap compaction request",
    );
    await until(
      async () => (await replyCountFor(overlapSessionId)) >= 1,
      30_000,
      "overlap turn 1 did not answer",
    );
    await until(
      async () =>
        (await readSessionTrace(overlapSessionId)).some(
          (event) => event.name === "session.waiting",
        ),
      10_000,
      "overlap turn 1 did not park",
    );
    await new Promise((resolve) => setTimeout(resolve, 400));

    const turn2Response = await post(port, bearer, "/restart-hang/send", {
      address: "overlap-trace::",
      message: `${overlapTurn2Marker} continue while compacting`,
    });
    assert.equal(turn2Response.status, 200);

    // Turn 2 owns parentWritable from turn.started. Its history is over the threshold, so it
    // waits for the in-flight background pass instead of sending an over-threshold prompt.
    await until(
      async () =>
        (await readSessionTrace(overlapSessionId)).filter(
          (event) => event.name === "turn.started",
        ).length >= 2,
      15_000,
      "overlap turn 2 did not start while compaction was held",
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.ok(
      !provider.requests.some(
        (body) =>
          !body.includes(SUMMARY_PROMPT) && body.includes(overlapTurn2Marker),
      ),
      "overlap turn 2 sent an over-threshold prompt while compaction was in flight",
    );

    // Complete background compaction while turn 2 actively holds parentWritable.
    overlapSummaryGate.release();
    await until(
      async () =>
        (await readSessionTrace(overlapSessionId)).some(
          (event) => event.name === "compaction.completed",
        ),
      10_000,
      "compaction.completed did not reach trace hook while next turn held parentWritable",
    );
    await until(
      () =>
        provider.requests.some(
          (body) =>
            !body.includes(SUMMARY_PROMPT) && body.includes(overlapTurn2Marker),
        ),
      15_000,
      "overlap turn 2 did not reach provider after compaction settled",
    );
    await until(
      async () =>
        (await readSessionTrace(overlapSessionId)).filter(
          (event) => event.name === "step.started",
        ).length >= 2,
      10_000,
      "overlap turn 2 did not emit step.started after compaction settled",
    );

    // Release turn 2 and verify it completes cleanly without stream corruption.
    overlapChatGate.release();
    await until(
      async () => (await replyCountFor(overlapSessionId)) >= 2,
      15_000,
      "overlap turn 2 did not finish after detached compaction.completed",
    );
    await until(
      async () =>
        (await readSessionTrace(overlapSessionId)).filter(
          (event) => event.name === "turn.completed",
        ).length >= 2,
      10_000,
      "overlap turn 2 did not record turn.completed",
    );

    const overlapTrace = await readSessionTrace(overlapSessionId);
    assert.equal(
      overlapTrace.filter((event) => event.name === "compaction.requested")
        .length,
      1,
    );
    assert.equal(
      overlapTrace.filter((event) => event.name === "compaction.completed")
        .length,
      1,
    );

    const combinedLogs = eveLogs.join("\n");
    assert.doesNotMatch(
      combinedLogs,
      /ERR_INVALID_STATE|Writer is not bound|WritableStream is locked|Background compaction completion event failed/u,
      `unexpected eve runtime error in logs:\n${combinedLogs}`,
    );
  },
);
