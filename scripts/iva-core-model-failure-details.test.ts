/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// I-71 (R290-1, T2433): сбой модели в iva-core несёт details и объект error (обещание eve:
// harness/emission.ts:129-160, harness/model-call-error.ts:44-106, semantic-errors/rules/model-provider.ts:29).
// Все четыре потребителя проверяются на реальных событиях startIvaServer, без заглушек полей.
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client, type MessageStreamEvent } from "eve/client";
import { startIvaServer } from "eve/core/server";
import { buildModelFailurePayload } from "eve/core/tool-loop";
import { foldHelperSnapshot } from "../agent/lib/helper-snapshot.ts";
import { modelAuthFailure } from "../agent/lib/model-auth.ts";
import { telegramFailureMessage } from "../agent/lib/telegram-failure-notice.ts";
import { traceDay, traceFilePath } from "../agent/lib/trace.ts";
import { reduceTurnEvents } from "./lib/reminder-turn.ts";

type Scenario =
  | "mid-answer-break"
  | "auth-401-plain"
  | "auth-403-upstream"
  | "terminal-400-schema"
  | "terminal-400-array-body"
  | "terminal-400-array-data"
  | "empty-step"
  | "no-output-error";

const BEARER = "i71-test-bearer";
const LIMIT = { timeout: 10_000 };

function agentSource(scenario: Scenario): string {
  return `
const usage = {
  inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};
export default {
  model: {
    specificationVersion: "v3",
    provider: "test",
    modelId: "i71-${scenario}",
    supportedUrls: {},
    async doGenerate() { throw new Error("unused"); },
    async doStream() {
      const scenario = ${JSON.stringify(scenario)};
      if (scenario === "mid-answer-break") {
        return {
          stream: new ReadableStream({
            start(c) {
              c.enqueue({ type: "text-start", id: "t1" });
              c.enqueue({ type: "text-delta", id: "t1", delta: "Начало ответа..." });
              c.enqueue({
                type: "error",
                error: new Error("terminated"),
              });
              c.close();
            },
          }),
        };
      }
      if (scenario === "auth-401-plain") {
        throw Object.assign(new Error("Request failed"), { statusCode: 401 });
      }
      if (scenario === "auth-403-upstream") {
        const upstream = Object.assign(new Error("Forbidden"), {
          name: "AI_APICallError",
          statusCode: 403,
          responseBody: JSON.stringify({ error: { message: "Invalid API key provided" } }),
        });
        throw Object.assign(new Error("Access denied"), { cause: upstream });
      }
      if (scenario === "terminal-400-schema") {
        throw Object.assign(new Error("Bad Request"), {
          name: "AI_APICallError",
          statusCode: 400,
          responseBody: JSON.stringify({
            error: { message: "invalid_json_schema found at $.tools[0]" },
          }),
        });
      }
      if (scenario === "terminal-400-array-body" || scenario === "terminal-400-array-data") {
        const body = [
          {
            error: {
              message:
                "Function call is missing a thought_signature in functionCall parts: private_tool",
            },
          },
        ];
        throw Object.assign(new Error("Bad Request"), {
          name: "AI_APICallError",
          statusCode: 400,
          ...(scenario === "terminal-400-array-body"
            ? { responseBody: JSON.stringify(body) }
            : { data: body }),
        });
      }
      if (scenario === "empty-step") {
        return {
          stream: new ReadableStream({
            start(c) {
              c.enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage,
              });
              c.close();
            },
          }),
        };
      }
      if (scenario === "no-output-error") {
        throw Object.assign(
          new Error("No output generated. Check the stream for errors."),
          { name: "AI_NoOutputGeneratedError" },
        );
      }
      throw new Error("unknown scenario");
    },
  },
};
`;
}

const eveChannelSource = `import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  auth: (req) => req.headers.get("authorization") === "Bearer ${BEARER}"
    ? { authenticator: "i71-test", attributes: {} }
    : null,
});
`;

async function runScenario(
  scenario: Scenario,
  t: test.TestContext,
): Promise<{
  readonly events: readonly MessageStreamEvent[];
  readonly sessionId: string;
}> {
  const origSetTimeout = globalThis.setTimeout;
  t.mock.method(
    globalThis,
    "setTimeout",
    (...args: Parameters<typeof setTimeout>) => {
      const [cb, delay, ...rest] = args;
      if (
        typeof cb === "function" &&
        cb.name === "done" &&
        (delay === 5_000 || delay === 10_000)
      ) {
        return origSetTimeout(cb, 0, ...rest);
      }
      return origSetTimeout(cb, delay, ...rest);
    },
  );
  const app = mkdtempSync(join(tmpdir(), `iva-i71-${scenario}-`));
  mkdirSync(join(app, "agent", "channels"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(app, "node_modules"));
  writeFileSync(join(app, "agent", "agent.ts"), agentSource(scenario));
  writeFileSync(join(app, "agent", "channels", "eve.ts"), eveChannelSource);
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const prevProbe = process.env.IVA_HEALTH_PROBE;
  process.env.ASSISTANT_DATA_DIR = join(app, "data");
  process.env.IVA_HEALTH_PROBE = "1";
  const srv = await startIvaServer({
    rootDir: app,
    host: "127.0.0.1",
    port: 0,
  });
  try {
    const client = new Client({
      host: `http://127.0.0.1:${String(srv.port)}`,
      auth: { bearer: BEARER },
    });
    const { response, session } = await client.sessions.create({
      message: "Какая погода?",
    });
    const events: MessageStreamEvent[] = [];
    for await (const ev of response) events.push(ev);
    return { events, sessionId: session.id };
  } finally {
    await srv.close();
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    if (prevProbe === undefined) delete process.env.IVA_HEALTH_PROBE;
    else process.env.IVA_HEALTH_PROBE = prevProbe;
    rmSync(app, { recursive: true, force: true });
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value),
  );
  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  assert.equal(typeof value, "string");
  return value as string;
}

async function feedTraceHook(
  event: MessageStreamEvent,
  sessionId: string,
  captureContent: boolean,
): Promise<Record<string, unknown>> {
  const traceDataDir = mkdtempSync(join(tmpdir(), "iva-i71-trace-"));
  const prevData = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = traceDataDir;
  writeFileSync(
    join(traceDataDir, "settings.json"),
    JSON.stringify({ captureContent }),
  );
  try {
    const { default: traceHook } = await import("../agent/hooks/trace.ts");
    const star = traceHook.events?.["*"] as (
      ev: MessageStreamEvent,
      ctx: unknown,
    ) => Promise<void> | void;
    await star(event, {
      session: { id: sessionId, turn: { id: "turn_0", sequence: 1 }, auth: {} },
      channel: { kind: "channel:telegram" },
    });
    const lines = readFileSync(traceFilePath(traceDay(), traceDataDir), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const last = lines.at(-1);
    assert.ok(last, "trace hook wrote no line");
    return last;
  } finally {
    if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = prevData;
    rmSync(traceDataDir, { recursive: true, force: true });
  }
}

test(
  "mid-answer break: turn.failed feeds failure-notice (Try again + repeats) and trace (errorId, attempts, answerStarted, errorCode)",
  LIMIT,
  async (t) => {
    const { events, sessionId } = await runScenario("mid-answer-break", t);
    const failed = events.find((e) => e.type === "turn.failed");
    assert.ok(
      failed,
      `expected turn.failed, got ${JSON.stringify(events.map((e) => e.type))}`,
    );
    const data = asRecord(failed.data);
    const errObj = asRecord(data.error);
    const details = asRecord(data.details);

    assert.equal(data.code, "MODEL_CALL_FAILED");
    assert.equal(errObj.code, "MODEL_CALL_FAILED");
    assert.equal(typeof details.errorId, "string");
    assert.ok((details.errorId as string).length > 0);
    assert.equal(details.attempts, 3);
    assert.equal(details.answerStarted, true);

    // Consumer 1: telegram-failure-notice -> error-humanizer
    const notice = telegramFailureMessage(
      {
        message: asString(data.message),
        details: data.details,
        question: "Какая погода?",
      },
      "claude",
    );
    assert.match(notice, /Anthropic/u);
    assert.match(notice, /на середине ответа|in the middle of the answer/u);
    assert.match(notice, /повторила 2 раза|tried again 2 times/u);
    assert.match(
      notice,
      /<tg-button type="callback_data" data="(Повторить|Try again)">/u,
    );
    assert.doesNotMatch(notice, new RegExp(details.errorId as string, "u"));

    // Consumer 2: agent/hooks/trace.ts with captureContent: false
    const traced = await feedTraceHook(failed, sessionId, false);
    const tracedData = asRecord(traced.data);
    assert.equal(tracedData.code, "MODEL_CALL_FAILED");
    assert.equal(tracedData.errorCode, "MODEL_CALL_FAILED");
    assert.equal(tracedData.errorId, details.errorId);
    assert.equal(tracedData.attempts, 3);
    assert.equal(tracedData.answerStarted, true);
  },
);

test(
  "401/403 without status in message: turn.failed details feed modelAuthFailure and failure-notice",
  LIMIT,
  async (t) => {
    const res401 = await runScenario("auth-401-plain", t);
    const failed401 = res401.events.find((e) => e.type === "turn.failed");
    assert.ok(failed401, "expected turn.failed for 401");
    const data401 = asRecord(failed401.data);
    const details401 = asRecord(data401.details);
    assert.equal(details401.statusCode, 401);
    assert.equal(details401.attempts, 1);
    assert.equal(typeof details401.errorId, "string");

    // Consumer 3: agent/lib/model-auth.ts
    assert.equal(modelAuthFailure(data401, "claude"), "claude");
    const notice401 = telegramFailureMessage(
      { message: asString(data401.message), details: data401.details },
      "claude",
    );
    assert.match(
      notice401,
      /Нужно снова войти в Claude|sign in to Claude again/u,
    );

    const res403 = await runScenario("auth-403-upstream", t);
    const failed403 = res403.events.find((e) => e.type === "turn.failed");
    assert.ok(failed403, "expected turn.failed for 403");
    const data403 = asRecord(failed403.data);
    const details403 = asRecord(data403.details);
    assert.equal(details403.statusCode, 403);
    assert.equal(details403.upstreamStatusCode, 403);
    assert.equal(details403.apiErrorMessage, "Invalid API key provided");
    assert.equal(modelAuthFailure(data403, "openrouter"), "openrouter");
  },
);

test(
  "terminal 400: session.failed carries details and error.code for trace and failure-notice",
  LIMIT,
  async (t) => {
    const { events, sessionId } = await runScenario("terminal-400-schema", t);
    const turnFailed = events.find((e) => e.type === "turn.failed");
    const sessionFailed = events.find((e) => e.type === "session.failed");
    assert.ok(turnFailed, "expected turn.failed");
    assert.ok(sessionFailed, "expected session.failed");

    const sData = asRecord(sessionFailed.data);
    const sErr = asRecord(sData.error);
    const sDetails = asRecord(sData.details);
    assert.equal(sData.code, "MODEL_CALL_FAILED");
    assert.equal(sErr.code, "MODEL_CALL_FAILED");
    assert.equal(sDetails.statusCode, 400);
    assert.equal(sDetails.upstreamStatusCode, 400);
    assert.equal(
      sDetails.apiErrorMessage,
      "invalid_json_schema found at $.tools[0]",
    );
    assert.equal(
      sDetails.errorId,
      asRecord(asRecord(turnFailed.data).details).errorId,
    );

    const notice = telegramFailureMessage(
      { message: asString(sData.message), details: sData.details },
      "codex",
    );
    assert.match(notice, /\$\.tools\[0\]/u);

    const traced = await feedTraceHook(sessionFailed, sessionId, false);
    const tracedData = asRecord(traced.data);
    assert.equal(tracedData.errorCode, "MODEL_CALL_FAILED");
    assert.equal(tracedData.errorId, sDetails.errorId);
    assert.equal(tracedData.attempts, 1);
  },
);

test("terminal 400 array parsing keeps single-object rules and ignores unusable bodies", () => {
  const failure = (fields: Record<string, unknown>) =>
    buildModelFailurePayload(
      Object.assign(new Error("Bad Request"), {
        name: "AI_APICallError",
        statusCode: 400,
        ...fields,
      }),
    );

  assert.equal(
    failure({
      data: [
        null,
        { error: { message: "   " } },
        { error: { message: "first usable array error" } },
        { error: { message: "second array error" } },
      ],
    }).details.apiErrorMessage,
    "first usable array error",
  );

  const long = "x".repeat(801);
  const truncated = failure({ data: [{ error: { message: long } }] }).details
    .apiErrorMessage;
  assert.equal(typeof truncated, "string");
  assert.equal((truncated as string).length, 800);
  assert.ok((truncated as string).endsWith("…"));

  for (const fields of [
    { data: [] },
    { data: [{ error: {} }, { message: 400 }] },
    { responseBody: "" },
    { responseBody: "[" },
  ]) {
    assert.equal(failure(fields).details.apiErrorMessage, undefined);
  }
});

test(
  "terminal 400 array body/data: apiErrorMessage reaches humanizeProviderError and the owner sees the reason",
  LIMIT,
  async (t) => {
    const raw =
      "Function call is missing a thought_signature in functionCall parts: private_tool";
    for (const scenario of [
      "terminal-400-array-body",
      "terminal-400-array-data",
    ] as const) {
      const { events } = await runScenario(scenario, t);
      const failed = events.find((e) => e.type === "session.failed");
      assert.ok(failed, `${scenario}: expected session.failed`);

      const data = asRecord(failed.data);
      const details = asRecord(data.details);
      assert.equal(details.statusCode, 400);
      assert.equal(details.upstreamStatusCode, 400);
      assert.equal(details.apiErrorMessage, raw);

      const notice = telegramFailureMessage(
        { message: asString(data.message), details: data.details },
        "antigravity",
      );
      assert.match(
        notice,
        /нет подписи вызова инструмента|tool call signature is missing/u,
      );
      assert.doesNotMatch(notice, /private_tool/u);
      assert.doesNotMatch(notice, /не разобрала|could not read/u);
    }
  },
);

test(
  "empty model response (empty step and AI_NoOutputGeneratedError): semanticErrorId and empty-response consumers",
  LIMIT,
  async (t) => {
    for (const scenario of ["empty-step", "no-output-error"] as const) {
      const { events } = await runScenario(scenario, t);
      const failed = events.find((e) => e.type === "turn.failed");
      assert.ok(
        failed,
        `${scenario}: expected turn.failed, got ${JSON.stringify(events.map((e) => e.type))}`,
      );
      assert.equal(
        events.at(-1)?.type,
        "session.waiting",
        `${scenario}: empty model response must remain recoverable`,
      );

      const data = asRecord(failed.data);
      const errObj = asRecord(data.error);
      const details = asRecord(data.details);
      assert.equal(errObj.code, "MODEL_CALL_FAILED");
      assert.equal(details.semanticErrorId, "empty-model-response");
      assert.equal(typeof details.errorId, "string");
      assert.equal(details.attempts, 1);
      assert.match(
        String(data.message),
        /The model did not return a response/u,
      );

      // Consumer 4 (post-T2391 replacement for deleted agent/lib/model-response.ts):
      // helper-snapshot and reminder-turn consume turn.failed directly, while semanticErrorId preserves the eve contract.
      const helperState = foldHelperSnapshot(events);
      assert.equal(helperState.outcome, "failed");
      assert.match(
        helperState.reason ?? "",
        /The model did not return a response/u,
      );

      // T2392: the core carries one turn outcome next to details/error; the reader takes it as is.
      const outcome = asRecord(data.outcome);
      assert.equal(outcome.kind, "failed");
      assert.match(
        String(outcome.reason),
        /The model did not return a response/u,
      );

      const reminderState = reduceTurnEvents(events);
      assert.equal(reminderState.status, "waiting");
      assert.equal(reminderState.outcome?.kind, "failed");
      assert.match(
        reminderState.outcome?.kind === "failed"
          ? reminderState.outcome.reason
          : "",
        /The model did not return a response/u,
      );
    }
  },
);
