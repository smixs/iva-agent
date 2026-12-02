/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registration. */
// Tests for `packages/antigravity-command` and `scripts/lib/antigravity-cli-status.ts`.
// Uses a fake executable `agy` ACP stdio server in a temporary directory plus
// fast-check property tests for environment isolation and Gemini model filtering.
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import fc from "fast-check";
import {
  ANTIGRAVITY_CONTEXT_WINDOW,
  ANTIGRAVITY_DEFAULT_HELPER_MODEL,
  ANTIGRAVITY_DEFAULT_MODEL,
  ANTIGRAVITY_INSTALL_HINT,
  ANTIGRAVITY_LOGIN_HINT,
  ANTIGRAVITY_REASONING_LEVELS,
  antigravityNotFound,
  buildAntigravityChildEnv,
  isGeminiModelId,
  resolveAntigravity,
} from "../../packages/antigravity-command/index.ts";
import {
  antigravityModelLabel,
  antigravityReasoningLevels,
  antigravityStatus,
  listAntigravityModels,
  probeAntigravityModel,
  startAntigravityLogin,
} from "./antigravity-cli-status.ts";

const SEED = 20261202;

const tempRoots: string[] = [];
test.after(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true });
});

function scratch(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `iva-${prefix}-`));
  tempRoots.push(dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface FakeAgyConfig {
  mode:
    | "ready-available"
    | "ready-config-options"
    | "ready-empty-models"
    | "auth-code"
    | "auth-message"
    | "hang";
  tier?: unknown;
  version?: string;
  acceptedModels?: string[];
  envDumpFile?: string;
  rpcLogFile?: string;
  pidFile?: string;
}

/** Creates an executable fake `agy` script with embedded behavior config (no test env vars needed). */
function makeFakeAgy(t: TestContext, config: FakeAgyConfig): string {
  const dir = scratch(t, "fake-agy");
  const file = join(dir, "agy");
  const script = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";

const cfg = ${JSON.stringify(config)};
const args = process.argv.slice(2);

if (cfg.pidFile) {
  writeFileSync(cfg.pidFile, String(process.pid));
}
if (cfg.envDumpFile) {
  writeFileSync(cfg.envDumpFile, JSON.stringify(process.env));
}

if (args[0] !== "acp") {
  process.stderr.write("expected acp subcommand\\n");
  process.exit(2);
}

const send = (payload) => {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\\n");
};

const logRpc = (msg) => {
  if (cfg.rpcLogFile) {
    appendFileSync(cfg.rpcLogFile, JSON.stringify(msg) + "\\n");
  }
};

if (cfg.mode === "hang") {
  setInterval(() => {}, 1000);
} else {
  let buf = "";
  process.stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx = buf.indexOf("\\n");
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        const msg = JSON.parse(line);
        logRpc(msg);
        handle(msg);
      }
      idx = buf.indexOf("\\n");
    }
  });
}

function handle(msg) {
  if (msg.method === "initialize") {
    // Emit a non-JSON line and a notification before replying to test parser resilience.
    process.stdout.write("starting acp server\\n");
    send({ method: "session/update", params: { status: "booting" } });
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Fake Antigravity ACP", version: cfg.version ?? "1.5.21" },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    if (cfg.mode === "auth-code") {
      send({
        id: msg.id,
        error: { code: -32000, message: "Authentication required" },
      });
      return;
    }
    if (cfg.mode === "auth-message") {
      send({
        id: msg.id,
        error: { code: -32603, message: "Please sign in with Google credentials first" },
      });
      return;
    }
    if (cfg.mode === "ready-empty-models") {
      send({
        id: msg.id,
        result: {
          sessionId: "sess-empty",
          models: {
            availableModels: [
              { modelId: "claude-opus-5-5", name: "Claude Opus 5.5" },
              { modelId: "gpt-5", name: "GPT-5" },
            ],
          },
          _meta: { antigravity: { tier: "free" } },
        },
      });
      return;
    }
    if (cfg.mode === "ready-config-options") {
      send({
        id: msg.id,
        result: {
          sessionId: "sess-cfg",
          models: {
            availableModels: [
              { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
              { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
              { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
            ],
          },
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gemini-4-neon",
              options: [
                { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
                { value: "gemini-4-hydrogen" },
                { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
                { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
                { value: "gpt-5", name: "GPT-5" },
              ],
            },
          ],
          _meta: {
            antigravity: {
              tier: cfg.tier ?? { name: "Google AI Ultra", id: "g1-ultra-tier" },
            },
          },
        },
      });
      return;
    }
    send({
      id: msg.id,
      result: {
        sessionId: "sess-avail",
        models: {
          availableModels: [
            { modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
            { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
            { modelId: "models/gemini-2.5-pro", name: "Gemini 2.5 Pro" },
            { modelId: "claude-fable-5-2", name: "Fable 5.2" },
            { modelId: "gpt-4o", name: "GPT-4o" },
            { modelId: "o3-mini", name: "o3-mini" },
          ],
        },
        _meta: { antigravity: { tier: cfg.tier ?? "pro" } },
      },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    const accepted = cfg.acceptedModels ?? ["gemini-4-neon", "gemini-4-carbon"];
    const value = msg.params?.value;
    if (msg.params?.configId === "model" && accepted.includes(value)) {
      send({ id: msg.id, result: { configOptions: [] } });
    } else {
      send({
        id: msg.id,
        error: { code: -32602, message: "Unknown model ID: " + String(value) },
      });
    }
    return;
  }

  if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
    return;
  }

  send({ id: msg.id, error: { code: -32601, message: "Method not found" } });
}
`;
  writeFileSync(file, script);
  chmodSync(file, 0o755);
  return file;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, maxMs = 1_500): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

test("shared package constants and model helpers match the Antigravity contract", () => {
  assert.equal(ANTIGRAVITY_DEFAULT_MODEL, "gemini-4-neon");
  assert.equal(ANTIGRAVITY_DEFAULT_HELPER_MODEL, "gemini-4-carbon");
  assert.equal(ANTIGRAVITY_CONTEXT_WINDOW, 1_000_000);
  assert.deepEqual(ANTIGRAVITY_REASONING_LEVELS, [
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  assert.match(ANTIGRAVITY_INSTALL_HINT, /antigravity\.google\/download/u);
  assert.match(ANTIGRAVITY_LOGIN_HINT, /agy acp --login/u);

  assert.equal(antigravityModelLabel("gemini-4-neon"), "Gemini 4 Neon");
  assert.equal(antigravityModelLabel("gemini-4-carbon"), "Gemini 4 Carbon");
  assert.equal(antigravityModelLabel("gemini-4-hydrogen"), "Gemini 4 Hydrogen");
  assert.equal(antigravityModelLabel("gemini-custom-exp"), "gemini-custom-exp");
  assert.deepEqual(antigravityReasoningLevels("gemini-4-neon"), [
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  assert.deepEqual(antigravityReasoningLevels("gemini-4-carbon"), [
    "low",
    "medium",
    "high",
  ]);
  assert.deepEqual(
    antigravityReasoningLevels("gemini-pro-orchestrator-neon"),
    [],
  );
  assert.deepEqual(antigravityReasoningLevels("gemini-pro-orchestrator"), []);
  assert.deepEqual(
    antigravityReasoningLevels("gemini-pro-orchestrator-argon"),
    [],
  );
  assert.deepEqual(antigravityReasoningLevels(), [
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
});

test("antigravityStatus extracts Gemini models from availableModels and filters out non-Gemini IDs", async (t) => {
  const rpcLogFile = join(scratch(t, "rpc-log"), "rpc.jsonl");
  const fake = makeFakeAgy(t, {
    mode: "ready-available",
    tier: "pro",
    version: "1.5.21",
    rpcLogFile,
  });

  const status = await antigravityStatus({ ANTIGRAVITY_COMMAND: fake });
  assert.equal(status.installed, true);
  assert.equal(status.loggedIn, true);
  assert.equal(status.ready, true);
  assert.equal(status.tier, "pro");
  assert.equal(status.version, "1.5.21");
  assert.equal(status.hint, "");
  assert.deepEqual(
    status.models.map((m) => m.id),
    ["gemini-4-neon", "gemini-4-carbon", "models/gemini-2.5-pro"],
  );
  assert.deepEqual(status.models[0], {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon",
    reasoningLevels: ["low", "medium", "high", "xhigh"],
  });

  const methods = readFileSync(rpcLogFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { method: string }).method);
  assert.deepEqual(methods, ["initialize", "session/new", "session/close"]);

  const listed = await listAntigravityModels({ ANTIGRAVITY_COMMAND: fake });
  assert.deepEqual(listed, status.models);
});

test("antigravityStatus prefers clean model IDs from configOptions and reads object tier", async (t) => {
  const fake = makeFakeAgy(t, {
    mode: "ready-config-options",
    tier: { name: "Google AI Ultra", id: "g1-ultra-tier" },
    version: "1.5.21",
  });

  const status = await antigravityStatus({ AGY_COMMAND: fake });
  assert.equal(status.ready, true);
  assert.equal(status.tier, "Google AI Ultra");
  assert.equal(status.version, "1.5.21");
  assert.deepEqual(
    status.models.map((m) => ({ id: m.id, label: m.label })),
    [
      { id: "gemini-4-neon", label: "Gemini 4 Neon" },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
    ],
  );
});

test("antigravityStatus reports logged-out on auth_required (-32000) and message auth errors", async (t) => {
  const authCode = makeFakeAgy(t, { mode: "auth-code", version: "1.5.21" });
  const statusCode = await antigravityStatus({ ANTIGRAVITY_COMMAND: authCode });
  assert.equal(statusCode.installed, true);
  assert.equal(statusCode.loggedIn, false);
  assert.equal(statusCode.ready, false);
  assert.equal(statusCode.version, "1.5.21");
  assert.equal(statusCode.hint, ANTIGRAVITY_LOGIN_HINT);
  assert.deepEqual(statusCode.models, []);

  const authMsg = makeFakeAgy(t, { mode: "auth-message" });
  const statusMsg = await antigravityStatus({ ANTIGRAVITY_COMMAND: authMsg });
  assert.equal(statusMsg.installed, true);
  assert.equal(statusMsg.loggedIn, false);
  assert.equal(statusMsg.ready, false);
  assert.equal(statusMsg.hint, ANTIGRAVITY_LOGIN_HINT);

  await assert.rejects(
    listAntigravityModels({ ANTIGRAVITY_COMMAND: authCode }),
    /agy acp --login/u,
  );
});

test("listAntigravityModels throws when server returns only non-Gemini models", async (t) => {
  const empty = makeFakeAgy(t, { mode: "ready-empty-models" });
  const status = await antigravityStatus({ ANTIGRAVITY_COMMAND: empty });
  assert.equal(status.ready, true);
  assert.deepEqual(status.models, []);

  await assert.rejects(
    listAntigravityModels({ ANTIGRAVITY_COMMAND: empty }),
    /no available Gemini models/u,
  );
});

test("missing binary returns installed=false with actionable hint and resolveAntigravity honors precedence", async (t) => {
  const brokenPrimary = await antigravityStatus({
    ANTIGRAVITY_COMMAND: "/nonexistent/agy-primary",
  });
  assert.equal(brokenPrimary.installed, false);
  assert.equal(brokenPrimary.loggedIn, false);
  assert.equal(brokenPrimary.ready, false);
  assert.match(
    brokenPrimary.hint,
    /ANTIGRAVITY_COMMAND=\/nonexistent\/agy-primary/u,
  );

  const brokenAlias = await antigravityStatus({
    AGY_COMMAND: "/nonexistent/agy-alias",
  });
  assert.equal(brokenAlias.installed, false);
  assert.match(brokenAlias.hint, /AGY_COMMAND=\/nonexistent\/agy-alias/u);

  await assert.rejects(
    listAntigravityModels({ ANTIGRAVITY_COMMAND: "/nonexistent/agy-primary" }),
    /ANTIGRAVITY_COMMAND/u,
  );

  // Verify resolution order: ANTIGRAVITY_COMMAND > AGY_COMMAND > PATH > ${home}/.local/bin
  const root = scratch(t, "resolve-order");
  const binPath = join(root, "path-bin");
  const homeDir = join(root, "home");
  const localBin = join(homeDir, ".local", "bin");
  const nonExec = join(root, "not-exec");
  mkdirSync(binPath, { recursive: true });
  mkdirSync(localBin, { recursive: true });

  const makeStub = (file: string): string => {
    writeFileSync(file, "#!/bin/sh\nexit 0\n");
    chmodSync(file, 0o755);
    return file;
  };
  writeFileSync(nonExec, "#!/bin/sh\nexit 0\n");
  chmodSync(nonExec, 0o644);

  const pathAgy = makeStub(join(binPath, "agy"));
  const localAgy = makeStub(join(localBin, "agy"));
  const explicitA = makeStub(join(root, "agy-a"));
  const explicitB = makeStub(join(root, "agy-b"));

  assert.equal(
    resolveAntigravity(
      { ANTIGRAVITY_COMMAND: explicitA, AGY_COMMAND: explicitB, PATH: binPath },
      homeDir,
    ),
    explicitA,
  );
  assert.equal(
    resolveAntigravity({ AGY_COMMAND: explicitB, PATH: binPath }, homeDir),
    explicitB,
  );
  assert.equal(resolveAntigravity({ PATH: binPath }, homeDir), pathAgy);
  assert.equal(resolveAntigravity({ PATH: "" }, homeDir), localAgy);
  assert.equal(
    resolveAntigravity({ ANTIGRAVITY_COMMAND: nonExec }, homeDir),
    null,
  );
  assert.equal(
    resolveAntigravity({ ANTIGRAVITY_COMMAND: root }, homeDir),
    null,
  );
  assert.match(
    antigravityNotFound({ PATH: binPath }, homeDir),
    new RegExp(
      ANTIGRAVITY_INSTALL_HINT.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"),
      "u",
    ),
  );
});

test("probeAntigravityModel verifies valid and invalid models via session/set_config_option", async (t) => {
  const rpcLogFile = join(scratch(t, "probe-log"), "rpc.jsonl");
  const fake = makeFakeAgy(t, {
    mode: "ready-available",
    acceptedModels: ["gemini-4-neon", "gemini-4-carbon"],
    rpcLogFile,
  });

  const valid = await probeAntigravityModel("gemini-4-carbon", {
    ANTIGRAVITY_COMMAND: fake,
  });
  assert.deepEqual(valid, { ok: true });

  const invalid = await probeAntigravityModel("nonexistent-model", {
    ANTIGRAVITY_COMMAND: fake,
  });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error ?? "", /Unknown model ID: nonexistent-model/u);

  const empty = await probeAntigravityModel("   ", {
    ANTIGRAVITY_COMMAND: fake,
  });
  assert.equal(empty.ok, false);

  const missing = await probeAntigravityModel("gemini-4-neon", {
    ANTIGRAVITY_COMMAND: "/nonexistent/agy",
  });
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /ANTIGRAVITY_COMMAND/u);

  const authFake = makeFakeAgy(t, { mode: "auth-code" });
  const unauth = await probeAntigravityModel("gemini-4-neon", {
    ANTIGRAVITY_COMMAND: authFake,
  });
  assert.equal(unauth.ok, false);
  assert.equal(unauth.error, ANTIGRAVITY_LOGIN_HINT);

  const methods = readFileSync(rpcLogFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as { method: string }).method);
  assert.deepEqual(methods, [
    "initialize",
    "session/new",
    "session/set_config_option",
    "session/close",
    "initialize",
    "session/new",
    "session/set_config_option",
    "session/close",
  ]);
});

test("spawned agy child receives allowlisted env only and never receives TELEGRAM_BOT_TOKEN or foreign API keys", async (t) => {
  const envDumpFile = join(scratch(t, "env-dump"), "child-env.json");
  const fake = makeFakeAgy(t, {
    mode: "ready-available",
    envDumpFile,
  });

  const status = await antigravityStatus({
    ANTIGRAVITY_COMMAND: fake,
    HOME: "/home/user",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    XDG_CONFIG_HOME: "/home/user/.config",
    HTTPS_PROXY: "http://proxy.internal:8080",
    GEMINI_API_KEY: "gem-test-key",
    GOOGLE_CLOUD_PROJECT: "my-gcp-project",
    TELEGRAM_BOT_TOKEN: "123456:SECRET_BOT_TOKEN",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    OPENAI_API_KEY: "sk-openai-secret",
    OPENROUTER_API_KEY: "sk-or-secret",
    OPENCODE_API_KEY: "sk-oc-secret",
    OLLAMA_API_KEY: "sk-ollama-secret",
    DEEPGRAM_API_KEY: "dg-secret",
    TAVILY_API_KEY: "tvly-secret",
    CUSTOM_PRIVATE_SECRET: "should-never-leak",
  });
  assert.equal(status.ready, true);

  const childEnv = JSON.parse(readFileSync(envDumpFile, "utf8")) as Record<
    string,
    string
  >;
  assert.equal(childEnv.HOME, "/home/user");
  assert.equal(childEnv.LANG, "en_US.UTF-8");
  assert.equal(childEnv.LC_ALL, "en_US.UTF-8");
  assert.equal(childEnv.XDG_CONFIG_HOME, "/home/user/.config");
  assert.equal(childEnv.HTTPS_PROXY, "http://proxy.internal:8080");
  assert.equal(childEnv.GEMINI_API_KEY, "gem-test-key");
  assert.equal(childEnv.GOOGLE_CLOUD_PROJECT, "my-gcp-project");
  assert.ok(
    childEnv.PATH?.split(delimiter).includes(dirname(process.execPath)),
    "child PATH must include node bin dir",
  );

  for (const forbidden of [
    "TELEGRAM_BOT_TOKEN",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "OPENCODE_API_KEY",
    "OLLAMA_API_KEY",
    "DEEPGRAM_API_KEY",
    "TAVILY_API_KEY",
    "CUSTOM_PRIVATE_SECRET",
    "ANTIGRAVITY_COMMAND",
  ]) {
    assert.equal(
      forbidden in childEnv,
      false,
      `${forbidden} must not leak into agy child env`,
    );
  }
});

test("timeout aborts hung agy process and kills its process group", async (t) => {
  const dir = scratch(t, "hang-pid");
  const pidFile = join(dir, "child.pid");
  const grandchildPidFile = join(dir, "grandchild.pid");
  const fake = join(dir, "agy");
  writeFileSync(
    fake,
    `#!/bin/sh
echo $$ > ${JSON.stringify(pidFile)}
sleep 60 &
echo $! > ${JSON.stringify(grandchildPidFile)}
wait
`,
  );
  chmodSync(fake, 0o755);

  const startedAt = Date.now();
  const status = await antigravityStatus(
    { ANTIGRAVITY_COMMAND: fake },
    { timeoutMs: 500 },
  );
  const elapsedMs = Date.now() - startedAt;

  assert.equal(status.installed, true);
  assert.equal(status.loggedIn, false);
  assert.equal(status.ready, false);
  assert.match(status.hint, /timed out/iu);
  assert.ok(elapsedMs < 5_000, `expected fast timeout, took ${elapsedMs}ms`);

  const pid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(pid) && pid > 0, `invalid pid: ${pid}`);
  assert.equal(
    await waitForPidExit(pid),
    true,
    `hung agy child pid ${pid} must be killed`,
  );

  const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
  assert.ok(
    Number.isInteger(grandchildPid) && grandchildPid > 0,
    `invalid grandchild pid: ${grandchildPid}`,
  );
  assert.equal(
    await waitForPidExit(grandchildPid),
    true,
    `hung agy grandchild pid ${grandchildPid} must be killed with process group`,
  );
});

test(`property: buildAntigravityChildEnv never leaks secrets and keeps allowlisted keys (seed ${SEED})`, () => {
  const upperWord = fc
    .string({ minLength: 1, maxLength: 12 })
    .map((s) => s.replace(/[^A-Z0-9]/giu, "").toUpperCase())
    .filter((s) => s.length > 0);

  const secretKeyArb = fc.oneof(
    upperWord.map((w) => `${w}_TOKEN`),
    upperWord.map((w) => `${w}_SECRET`),
    upperWord.map((w) => `TELEGRAM_${w}`),
    upperWord.map((w) => `OPENAI_${w}`),
    upperWord.map((w) => `ANTHROPIC_${w}`),
    upperWord.map((w) => `OPENROUTER_${w}`),
    upperWord.map((w) => `OPENCODE_${w}`),
    upperWord.map((w) => `OLLAMA_${w}`),
    upperWord.map((w) => `DEEPGRAM_${w}`),
    upperWord.map((w) => `TAVILY_${w}`),
    // Even adversarial LC_/XDG_ names ending in _TOKEN or _SECRET must never leak.
    upperWord.map((w) => `LC_${w}_TOKEN`),
    upperWord.map((w) => `XDG_${w}_SECRET`),
  );

  const allowedKeyArb = fc.oneof(
    fc.constantFrom(
      "HOME",
      "USER",
      "LOGNAME",
      "LANG",
      "TERM",
      "TMPDIR",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "no_proxy",
      "NODE_EXTRA_CA_CERTS",
      "SSL_CERT_FILE",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_CLOUD_PROJECT",
      "GOOGLE_CLOUD_LOCATION",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_GENAI_USE_VERTEXAI",
    ),
    upperWord
      .filter((w) => !/(?:TOKEN|SECRET|PASSWORD)$/u.test(w))
      .map((w) => `LC_${w}`),
    upperWord
      .filter((w) => !/(?:TOKEN|SECRET|PASSWORD)$/u.test(w))
      .map((w) => `XDG_${w}`),
  );

  fc.assert(
    fc.property(
      fc.array(
        fc.tuple(secretKeyArb, fc.string({ minLength: 1, maxLength: 32 })),
        {
          minLength: 1,
          maxLength: 20,
        },
      ),
      fc.array(
        fc.tuple(allowedKeyArb, fc.string({ minLength: 0, maxLength: 32 })),
        {
          minLength: 0,
          maxLength: 10,
        },
      ),
      (secrets, allowed) => {
        const expectedAllowed = new Map<string, string>();
        const inherited: Record<string, string> = {};
        for (const [k, v] of allowed) {
          inherited[k] = v;
          expectedAllowed.set(k, v);
        }
        for (const [k, v] of secrets) {
          inherited[k] = v;
          expectedAllowed.delete(k);
        }

        const out = buildAntigravityChildEnv(inherited);

        for (const [k] of secrets) {
          assert.equal(
            k in out,
            false,
            `secret key ${k} leaked into child env`,
          );
        }
        for (const [k, v] of expectedAllowed) {
          assert.equal(out[k], v, `allowed key ${k} was dropped`);
        }
        assert.ok(
          out.PATH.split(delimiter).includes(dirname(process.execPath)),
          "PATH must always include node bin directory",
        );
      },
    ),
    { seed: SEED, numRuns: 100 },
  );
});

test(`property: isGeminiModelId accepts Gemini IDs and rejects non-Gemini families (seed ${SEED})`, () => {
  const safeToken = fc
    .string({ minLength: 1, maxLength: 14 })
    .map((s) => s.replace(/[^a-z0-9]/giu, "").toLowerCase())
    .filter(
      (s) =>
        s.length > 0 &&
        !/(?:claude|gpt|o1|o3|o4|sonnet|opus|haiku|fable|gemini)/iu.test(s),
    );

  const geminiIdArb = fc.oneof(
    fc.constant("gemini"),
    fc
      .tuple(fc.constantFrom("-", "_", ".", "/"), safeToken)
      .map(([sep, suffix]) => `gemini${sep}${suffix}`),
    fc
      .tuple(safeToken, safeToken)
      .map(([ns, suffix]) => `${ns}/gemini-${suffix}`),
  );

  const nonGeminiIdArb = fc.oneof(
    fc
      .tuple(
        fc.constantFrom(
          "claude",
          "gpt",
          "o1",
          "o3",
          "sonnet",
          "opus",
          "fable",
          "haiku",
        ),
        safeToken,
      )
      .map(([family, suffix]) => `${family}-${suffix}`),
    fc.constantFrom("claude", "gpt", "o1", "o3", "sonnet", "opus", "fable"),
    safeToken,
    fc.constantFrom("", " ", "   \t\n "),
  );

  fc.assert(
    fc.property(geminiIdArb, nonGeminiIdArb, (geminiId, otherId) => {
      assert.equal(isGeminiModelId(geminiId), true, geminiId);
      assert.equal(isGeminiModelId(geminiId.toUpperCase()), true, geminiId);
      assert.equal(isGeminiModelId(`  ${geminiId}  `), true, geminiId);

      assert.equal(isGeminiModelId(otherId), false, otherId);
      assert.equal(isGeminiModelId(otherId.toUpperCase()), false, otherId);
      assert.equal(isGeminiModelId(`  ${otherId}  `), false, otherId);
    }),
    { seed: SEED, numRuns: 100 },
  );
});

test("startAntigravityLogin extracts Google sign-in URL, forwards pasted code, and cancels cleanly", async (t) => {
  const dir = scratch(t, "login-flow");
  const fakeBin = join(dir, "fake-agy-login");
  writeFileSync(
    fakeBin,
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] !== "acp" || args[1] !== "--login") process.exit(2);
console.log("Open this URL to sign in: https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=abc123.");
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  if (buf.includes("\\n")) {
    const code = buf.trim();
    if (code === "GOOD-CODE-42") {
      console.log("Signed in successfully.");
      process.exit(0);
    } else {
      console.error("Invalid authorization code.");
      process.exit(1);
    }
  }
});
`,
    "utf8",
  );
  chmodSync(fakeBin, 0o755);

  const started = await startAntigravityLogin({
    ANTIGRAVITY_COMMAND: fakeBin,
    PATH: process.env.PATH,
  });
  assert.equal("error" in started, false);
  if ("error" in started) return;
  assert.equal(
    started.url,
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=abc123",
  );
  const okRes = await started.submit("  GOOD-CODE-42  ");
  assert.equal(okRes.ok, true);
  assert.match(okRes.output, /Signed in successfully/u);

  const started2 = await startAntigravityLogin({
    ANTIGRAVITY_COMMAND: fakeBin,
    PATH: process.env.PATH,
  });
  assert.equal("error" in started2, false);
  if ("error" in started2) return;
  started2.cancel();
});
