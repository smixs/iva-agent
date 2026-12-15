/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
// Guard for Antigravity ACP provider compliance & architectural invariants (ADR-0034):
//   1. Unmodified `agy acp` stdio integration only — zero raw Google OAuth/Cloud Code endpoints,
//      zero OAuth token extraction, zero secret leakage in ACP child env or MCP specs.
//   2. Gemini-only catalog boundary enforced in shared package `packages/antigravity-command`.
//   3. Provider wired consistently across runtime, context-window, catalog, colleagues, and TLA+.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  MODEL_PROVIDER_NAMES,
  MODEL_PROVIDERS,
} from "../agent/lib/model-provider.ts";
import { COLLEAGUE_ROLE_SPECS } from "../agent/lib/colleagues.ts";
import { providerContextWindow } from "../packages/context-window/index.ts";
import {
  ANTIGRAVITY_CONTEXT_WINDOW,
  ANTIGRAVITY_DEFAULT_MODEL,
  buildAntigravityChildEnv,
  isGeminiModelId,
} from "../packages/antigravity-command/index.ts";
import { CATALOG } from "./lib/model-catalog.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

const ANTIGRAVITY_RUNTIME_FILES = [
  "agent/lib/antigravity-acp.ts",
  "packages/antigravity-command/index.ts",
  "scripts/lib/antigravity-cli-status.ts",
  "scripts/iva-acp-tools-mcp.ts",
] as const;

const FORBIDDEN_PROXY_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: "Google OAuth token endpoint", re: /oauth2\.googleapis\.com/iu },
  {
    name: "Cloud Code private API",
    re: /cloudcode-pa(?:\.googleapis\.com)?/iu,
  },
  {
    name: "Google OAuth authorize URL",
    re: /accounts\.google\.com\/o\/oauth2/iu,
  },
  { name: "Raw OAuth refresh_token grant", re: /\brefresh_token\b/u },
  {
    name: "Direct Antigravity token file read",
    re: /\.antigravity\/.*(?:token|oauth|cred)/iu,
  },
];

test("Antigravity ACP files never embed raw Google OAuth or Cloud Code proxy paths", () => {
  for (const rel of ANTIGRAVITY_RUNTIME_FILES) {
    const abs = join(ROOT, rel);
    assert.ok(existsSync(abs), `missing file: ${rel}`);
    const source = readFileSync(abs, "utf8");
    for (const rule of FORBIDDEN_PROXY_PATTERNS) {
      assert.equal(
        rule.re.test(source),
        false,
        `${rel} matched forbidden proxy pattern (${rule.name})`,
      );
    }
  }
});

test("antigravity provider is wired consistently across runtime, catalog, context-window, colleagues and TLA+", () => {
  assert.ok(MODEL_PROVIDER_NAMES.includes("antigravity"));
  assert.equal(MODEL_PROVIDERS.antigravity.modelVar, "ANTIGRAVITY_MODEL");
  assert.equal(
    MODEL_PROVIDERS.antigravity.defaultModel,
    ANTIGRAVITY_DEFAULT_MODEL,
  );
  assert.equal(CATALOG.antigravity.modelVar, "ANTIGRAVITY_MODEL");
  assert.equal(CATALOG.antigravity.keyVar, null);
  assert.equal(CATALOG.antigravity.visionVar, null);
  assert.equal(
    providerContextWindow("antigravity", ANTIGRAVITY_DEFAULT_MODEL),
    ANTIGRAVITY_CONTEXT_WINDOW,
  );
  for (const [role, spec] of Object.entries(COLLEAGUE_ROLE_SPECS)) {
    assert.ok(
      spec.preferredProviders.includes("antigravity"),
      `colleague role ${role} missing antigravity in preferredProviders`,
    );
    assert.ok(
      typeof spec.recommendedModels.antigravity === "string" &&
        isGeminiModelId(spec.recommendedModels.antigravity),
      `colleague role ${role} recommendedModels.antigravity must be a Gemini model`,
    );
  }
  for (const specFile of [
    "specs/AcpSessionLifecycle.tla",
    "specs/AcpSessionLifecycle.cfg",
    "specs/AcpSessionLifecycle-no-lock.cfg",
    "specs/AcpSessionLifecycle-no-fallback.cfg",
    "specs/AcpSessionLifecycle-no-cancel-cleanup.cfg",
    "specs/acp-session-check.sh",
    "docs/adr/0034-antigravity-acp-provider.md",
  ]) {
    assert.ok(existsSync(join(ROOT, specFile)), `missing ${specFile}`);
  }
});

test("both configuration guides list the providers and their background model defaults", () => {
  for (const file of ["docs/configuration.md", "docs/ru/configuration.md"]) {
    const lines = readFileSync(join(ROOT, file), "utf8").split("\n");
    const providers = lines.find((line) =>
      line.startsWith("| `MODEL_PROVIDER`"),
    );
    const helpers = lines.find((line) => line.startsWith("| `HELPER_MODEL`"));
    const on = file.includes("/ru/") ? "у" : "on";
    for (const name of MODEL_PROVIDER_NAMES) {
      const model = MODEL_PROVIDERS[name].defaultHelperModel;
      if (model) {
        const pair = `\`${model}\` ${on} \`${name}\``;
        assert.ok(helpers?.includes(pair), `${file}: missing ${pair}`);
      }
      assert.ok(providers?.includes(`\`${name}\``), `${file}: missing ${name}`);
    }
  }
});

test("Gemini-only filter rejects non-Gemini models and child env blocks secrets", () => {
  for (const allowed of [
    "gemini-4-neon",
    "gemini-4-carbon",
    "gemini-3-pro-high",
    "gemini-2.5-flash",
  ]) {
    assert.equal(isGeminiModelId(allowed), true, allowed);
  }
  for (const denied of [
    "claude-sonnet-4-6",
    "claude-opus-4-6",
    "claude-fable-5-2",
    "gpt-5.5",
    "o3-mini",
    "o4-mini",
    "",
  ]) {
    assert.equal(isGeminiModelId(denied), false, denied);
  }
  const childEnv = buildAntigravityChildEnv({
    HOME: "/tmp/home",
    PATH: "/usr/bin",
    TELEGRAM_BOT_TOKEN: "123456:secret",
    ASSISTANT_BEARER: "bearer-secret",
    OPENAI_API_KEY: "sk-openai",
    OPENROUTER_API_KEY: "sk-or",
    OLLAMA_API_KEY: "ollama-key",
    DEEPGRAM_API_KEY: "dg-key",
    TAVILY_API_KEY: "tvly-key",
  });
  for (const secretKey of [
    "TELEGRAM_BOT_TOKEN",
    "ASSISTANT_BEARER",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
    "OLLAMA_API_KEY",
    "DEEPGRAM_API_KEY",
    "TAVILY_API_KEY",
  ]) {
    assert.equal(childEnv[secretKey], undefined, `leaked ${secretKey}`);
  }
});
