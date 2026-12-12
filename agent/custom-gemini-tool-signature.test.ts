import assert from "node:assert/strict";
import test from "node:test";
import { stepCountIs, streamText, tool } from "ai";
import { z } from "zod";
import fc from "fast-check";
import { geminiToolSignatureMiddleware } from "./lib/custom-gemini-tool-signature.ts";

const GEMINI_OPENAI_BASE =
  "https://generativelanguage.googleapis.com/v1beta/openai";
const FIXTURE_SIGNATURE = "opaque-fixture-signature";

function sse(delta: unknown, finishReason: string, model: string) {
  const chunk = (value: unknown, finish_reason: string | null) =>
    "data: " +
    JSON.stringify({
      id: "fixture-response",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta: value, finish_reason }],
    }) +
    "\n\n";
  return new Response(
    chunk(delta, null) + chunk({}, finishReason) + "data: [DONE]\n\n",
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}

void test("custom official Gemini calls return the exact signature on the same tool result turn", async (t) => {
  const modelId = "gemini-fixture";
  const bodies: unknown[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      assert.equal(url, GEMINI_OPENAI_BASE + "/chat/completions");
      assert.ok(typeof init?.body === "string");
      bodies.push(JSON.parse(init.body));
      return Promise.resolve(
        bodies.length === 1
          ? sse(
              {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "fixture-call",
                    type: "function",
                    function: { name: "fixture_tool", arguments: "{}" },
                    extra_content: {
                      google: { thought_signature: FIXTURE_SIGNATURE },
                    },
                  },
                ],
              },
              "tool_calls",
              modelId,
            )
          : sse(
              { role: "assistant", content: "fixture complete" },
              "stop",
              modelId,
            ),
      );
    },
  );
  process.env.MODEL_PROVIDER = "custom";
  process.env.CUSTOM_BASE_URL = GEMINI_OPENAI_BASE;
  process.env.CUSTOM_MODEL = modelId;
  delete process.env.CUSTOM_API_KEY;
  const { makeTextModel } = await import("./provider.ts");
  const result = streamText({
    model: makeTextModel({
      model: modelId,
      chatModelSeesImages: () => Promise.resolve(false),
    }),
    prompt: "Use the mock tool",
    stopWhen: stepCountIs(2),
    maxRetries: 0,
    tools: {
      fixture_tool: tool({
        inputSchema: z.object({}),
        execute: () => Promise.resolve("fixture result"),
      }),
    },
  });
  assert.equal(await result.text, "fixture complete");
  assert.equal(bodies.length, 2);
  const second = bodies[1] as {
    messages: {
      role: string;
      tool_calls?: Array<{
        extra_content?: { google?: { thought_signature?: string } };
      }>;
    }[];
  };
  const assistant = second.messages.find(
    (message) => message.role === "assistant",
  );
  assert.equal(
    assistant?.tool_calls?.[0]?.extra_content?.google?.thought_signature,
    FIXTURE_SIGNATURE,
  );
  assert.ok(second.messages.some((message) => message.role === "tool"));

  const history = await result.responseMessages;
  for (const nextModel of [modelId, "gemini-different-fixture"]) {
    const followup = streamText({
      model: makeTextModel({
        model: nextModel,
        chatModelSeesImages: () => Promise.resolve(false),
      }),
      messages: [
        { role: "user", content: "Use the mock tool" },
        ...history,
        { role: "user", content: "Continue" },
      ],
      maxRetries: 0,
    });
    assert.equal(await followup.text, "fixture complete");
    const request = bodies.at(-1) as typeof second;
    const priorCall = request.messages.find(
      (message) => message.tool_calls?.length,
    )?.tool_calls?.[0];
    assert.ok(priorCall, "the control must still include the prior tool call");
    assert.equal(
      priorCall.extra_content?.google?.thought_signature,
      nextModel === modelId ? FIXTURE_SIGNATURE : undefined,
    );
  }
  assert.equal(bodies.length, 4);
});

void test("Gemini signature handling is not enabled for other endpoints or models", () => {
  fc.assert(
    fc.property(fc.domain(), (host) => {
      fc.pre(host.toLowerCase() !== "generativelanguage.googleapis.com");
      assert.equal(
        geminiToolSignatureMiddleware(
          `https://${host}/v1beta/openai`,
          "gemini-fixture",
        ),
        undefined,
      );
    }),
  );
  assert.equal(
    geminiToolSignatureMiddleware(GEMINI_OPENAI_BASE, "other-model"),
    undefined,
  );
  assert.equal(
    geminiToolSignatureMiddleware(
      "http://generativelanguage.googleapis.com/v1beta/openai",
      "gemini-fixture",
    ),
    undefined,
  );
});

void test("hostname casing does not change endpoint identity", () => {
  assert.notEqual(
    geminiToolSignatureMiddleware(
      "https://GENERATIVELANGUAGE.GOOGLEAPIS.COM/v1beta/openai",
      "gemini-fixture",
    ),
    undefined,
  );
  assert.equal(
    geminiToolSignatureMiddleware(
      "https://GENERATIVELANGUAGE.GOOGLEAPIS.COM/v1beta/other",
      "gemini-fixture",
    ),
    undefined,
  );
  assert.equal(
    geminiToolSignatureMiddleware(
      "https://user:pass@generativelanguage.googleapis.com/v1beta/openai",
      "gemini-fixture",
    ),
    undefined,
  );
});
