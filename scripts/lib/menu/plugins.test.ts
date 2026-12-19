/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registration promises. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  PLUGIN_MENU_SCHEMA_URL,
  PLUGIN_SCHEMA_URL,
} from "#lib/plugin-reader.ts";
import {
  readPluginConfigState,
  readPluginEnv,
} from "#lib/plugin-config.ts";
import {
  pluginRoot,
  writePluginsState,
} from "#lib/plugin-store.ts";
import { DEFAULT_MARKETPLACE, marketplaceSlug } from "../marketplace.ts";
import { marketplaceMenuCacheDir } from "./plugin-runner.ts";
import { createMenu } from "./index.ts";
import { clearPluginMenuCacheForTests } from "./plugins.ts";
import { createFlows } from "../tg-flow.ts";
import { tempDir } from "../../fixtures/temp-dir.ts";

function setupMenuEnv() {
  clearPluginMenuCacheForTests();
  const rootDir = tempDir("iva-plg-menu-");
  const dataDir = join(rootDir, "data");
  mkdirSync(dataDir, { recursive: true });

  const messages: Array<{ method: string; text: string }> = [];
  const scCalls: string[][] = [];
  const launched: Array<[string, string[]]> = [];
  let seq = 200;

  const tg = (method: string, params: Record<string, unknown>) => {
    const rich = params.rich_message as { markdown?: string } | undefined;
    const markup = params.reply_markup as
      | { inline_keyboard?: Array<Array<{ text?: string; callback_data?: string }>> }
      | undefined;
    const btnLines = (markup?.inline_keyboard ?? [])
      .flat()
      .map((b) => `[${b.text ?? ""}](${b.callback_data ?? ""})`)
      .join("\n");
    const baseText =
      typeof rich?.markdown === "string"
        ? rich.markdown
        : typeof params.text === "string"
          ? params.text
          : "";
    const text = btnLines ? `${baseText}\n${btnLines}` : baseText;
    messages.push({ method, text });
    return Promise.resolve({ ok: true, result: { message_id: seq++ } });
  };

  const flows = createFlows({ tg });
  const menu = createMenu({
    flows,
    tg,
    deps: {
      root: rootDir,
      dataDir,
      envPath: join(rootDir, ".env"),
      allowed: new Set(["42"]),
      deliver: () => Promise.resolve(true),
      admitSynthetic: () => Promise.resolve(true),
      handleModelCmd: () => undefined,
      handleThinkCmd: () => undefined,
      reply: () => Promise.resolve(),
      sc: (args: string[]) => {
        scCalls.push(args);
        return Promise.resolve({ ok: true });
      },
      launchIva: (unit: string, args: string[]) => {
        launched.push([unit, args]);
        return Promise.resolve({ ok: true });
      },
    },
  });

  const lastText = () =>
    [...messages]
      .reverse()
      .find(
        (m) => m.method === "sendMessage" || m.method === "editMessageText",
      )?.text ?? "";

  return { dataDir, menu, messages, scCalls, launched, lastText };
}

async function writeDemoPlugin(dataDir: string, trusted: boolean) {
  const dir = pluginRoot(dataDir, "demo");
  mkdirSync(join(dir, "sh.iva"), { recursive: true });
  writeFileSync(
    join(dir, "plugin.json"),
    JSON.stringify({
      $schema: PLUGIN_SCHEMA_URL,
      name: "demo",
      version: "0.2.0",
      description: "Demo plugin",
      extensions: { "sh.iva": {} },
    }),
  );
  writeFileSync(
    join(dir, "helper.mjs"),
    `
const mode = process.argv[2];
if (mode === "status") {
  const hasSecret = Boolean(process.env.TELEGRAM_BOT_TOKEN);
  console.log(JSON.stringify({
    state: "ok",
    summary: "Ready (model=" + (process.env.DEMO_MODEL || "auto") + ", secretLeak=" + hasSecret + ")",
  }));
} else if (mode === "models") {
  console.log(JSON.stringify([
    { value: "gemini-4-neon", label: "Gemini 4 Neon" },
    { value: "gemini-4-carbon", label: "Gemini 4 Carbon" },
  ]));
} else if (mode === "login") {
  console.log("Open: https://accounts.google.com/o/oauth2/auth?state=test");
  process.stdin.setEncoding("utf8");
  let buf = "";
  process.stdin.on("data", (d) => {
    buf += d;
    if (buf.includes("\\n")) {
      const code = buf.trim();
      if (code === "GOOD-CODE") {
        console.log("Signed in OK");
        process.exit(0);
      } else {
        console.error("Bad code");
        process.exit(1);
      }
    }
  });
}
`,
  );
  writeFileSync(
    join(dir, "sh.iva", "menu.json"),
    JSON.stringify({
      $schema: PLUGIN_MENU_SCHEMA_URL,
      title: { en: "Demo Plugin", ru: "Демо-плагин" },
      status: { command: "node", args: ["helper.mjs", "status"] },
      fields: [
        {
          id: "model",
          label: { en: "Model", ru: "Модель" },
          target: "env",
          key: "DEMO_MODEL",
          type: "select",
          allowEmpty: true,
          optionsCommand: { command: "node", args: ["helper.mjs", "models"] },
        },
        {
          id: "flag",
          label: "Strict mode",
          target: "config",
          key: "strict",
          type: "toggle",
        },
      ],
      actions: [
        {
          id: "login",
          label: { en: "Sign in", ru: "Войти" },
          kind: "auth-code",
          command: "node",
          args: ["helper.mjs", "login"],
          style: "success",
        },
      ],
    }),
  );

  await writePluginsState(dataDir, {
    plugins: [
      {
        name: "demo",
        source: "smixs/demo",
        ref: "main",
        sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        digest: "bbbbbbbbbbbb",
        enabled: true,
        trusted,
        installedAt: "2026-12-02T00:00:00Z",
      },
    ],
    marketplaces: [],
  });
}

async function writeCodeOnlyPlugin(dataDir: string, trusted: boolean) {
  const dir = pluginRoot(dataDir, "coded");
  mkdirSync(join(dir, "sh.iva"), { recursive: true });
  writeFileSync(
    join(dir, "plugin.json"),
    JSON.stringify({
      $schema: PLUGIN_SCHEMA_URL,
      name: "coded",
      version: "1.0.0",
      description: "Code-only plugin",
      extensions: { "sh.iva": {} },
    }),
  );
  writeFileSync(
    join(dir, "sh.iva", "package.json"),
    JSON.stringify({ name: "coded" }),
  );
  writeFileSync(join(dir, "sh.iva", "index.ts"), "export {};\n");
  writeFileSync(
    join(dir, "sh.iva", "tsconfig.json"),
    '{ "include": ["*.ts"] }\n',
  );

  await writePluginsState(dataDir, {
    plugins: [
      {
        name: "coded",
        source: "smixs/coded",
        ref: "main",
        sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        digest: "bbbbbbbbbbbb",
        enabled: true,
        trusted,
        installedAt: "2026-12-13T00:00:00Z",
      },
    ],
    marketplaces: [],
  });
}

test("Plugins returns from a plugin card to the list, while Refresh keeps the card", async () => {
  const { dataDir, menu, lastText } = setupMenuEnv();
  await writeDemoPlugin(dataDir, true);
  const st = await menu.open(10, "42");
  const tap = (data: string) =>
    menu.onCallback({
      id: `cb-${data}`,
      from: { id: "42" },
      message: { chat: { id: 10, type: "private" }, message_id: st.msgId! },
      data,
    });

  await tap("iva_menu:plg:o");
  const list = lastText();
  assert.match(list, /iva_menu:plg:p:demo/);
  await tap("iva_menu:plg:p:demo");
  assert.match(lastText(), /iva_menu:plg:o/);
  await tap("iva_menu:plg:o");
  assert.equal(lastText(), list);

  await tap("iva_menu:plg:p:demo");
  assert.match(lastText(), /iva_menu:plg:rf/);
  await tap("iva_menu:plg:rf");
  assert.match(lastText(), /iva_menu:plg:en:0/);
  st.awaitText = { kind: "plgfield", secret: false };
  await tap("iva_menu:plg:o");
  assert.equal(st.awaitText, null);
  assert.equal(lastText(), list);
});

test("untrusted plugin discloses commands and refuses to run status/actions until trusted", async () => {
  const { dataDir, menu, lastText } = setupMenuEnv();
  await writeDemoPlugin(dataDir, false);

  const st = await menu.open(10, "42");
  const tap = (data: string) =>
    menu.onCallback({
      id: `cb-${data}`,
      from: { id: "42" },
      message: { chat: { id: 10, type: "private" }, message_id: st.msgId! },
      data,
    });

  await tap("iva_menu:plg:o");
  assert.match(lastText(), /demo/);

  await tap("iva_menu:plg:p:demo");
  const card = lastText();
  assert.match(card, /menu status: node helper\.mjs status/);
  assert.match(card, /iva_menu:plg:tr:1/);
  assert.doesNotMatch(card, /Ready \(model=/);
  assert.doesNotMatch(card, /iva_menu:plg:ac:login/);
});

test("code-only plugin card offers trust and untrust without claiming processes", async () => {
  const { dataDir, menu, lastText, launched } = setupMenuEnv();
  await writeCodeOnlyPlugin(dataDir, false);

  const st = await menu.open(10, "42");
  const tap = (data: string) =>
    menu.onCallback({
      id: `cb-${data}`,
      from: { id: "42" },
      message: { chat: { id: 10, type: "private" }, message_id: st.msgId! },
      data,
    });

  await tap("iva_menu:plg:o");
  await tap("iva_menu:plg:p:coded");
  const card = lastText();
  assert.match(card, /iva_menu:plg:tr:1/);
  assert.doesNotMatch(card, /wants to run processes/u);

  await tap("iva_menu:plg:tr:1");
  assert.deepEqual(launched.at(-1), [
    "iva-plugin-op",
    ["plugin", "trust", "coded"],
  ]);
  assert.doesNotMatch(lastText(), /processes/u);

  await writeCodeOnlyPlugin(dataDir, true);
  await tap("iva_menu:plg:p:coded");
  assert.match(lastText(), /iva_menu:plg:tr:0/);
});

test("trusted plugin runs status with narrow env, updates live select field, restarts units, and completes auth-code flow", async () => {
  const prevTg = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "must-not-leak-to-plugin";
  try {
    const { dataDir, menu, lastText, scCalls } = setupMenuEnv();
    await writeDemoPlugin(dataDir, true);

    const st = await menu.open(10, "42");
    const tap = (data: string) =>
      menu.onCallback({
        id: `cb-${data}`,
        from: { id: "42" },
        message: { chat: { id: 10, type: "private" }, message_id: st.msgId! },
        data,
      });

    await tap("iva_menu:plg:o");
    await tap("iva_menu:plg:p:demo");
    assert.match(lastText(), /Ready \(model=auto, secretLeak=false\)/);

    // Live optionsCommand select -> writes DEMO_MODEL to demo.env
    await tap("iva_menu:plg:f:model");
    assert.match(lastText(), /Gemini 4 Neon/);
    assert.match(lastText(), /Gemini 4 Carbon/);
    await tap("iva_menu:plg:fs:model:1");
    assert.deepEqual(readPluginEnv("demo", dataDir), {
      DEMO_MODEL: "gemini-4-carbon",
    });
    assert.match(lastText(), /Ready \(model=gemini-4-carbon/);

    // Toggle config field -> writes demo.config.json and shows Restart Iva button
    await tap("iva_menu:plg:f:flag");
    assert.deepEqual(readPluginConfigState("demo", dataDir), {
      state: "loaded",
      values: { strict: true },
    });
    assert.match(lastText(), /iva_menu:plg:rst/);

    // Interactive auth-code login flow
    await tap("iva_menu:plg:ac:login");
    assert.match(
      lastText(),
      /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?state=test/,
    );
    await menu.onText(
      {
        message_id: 999,
        chat: { id: 10, type: "private" },
        from: { id: 42 },
        text: "GOOD-CODE",
      },
      st,
    );
    assert.match(lastText(), /✅/);
    assert.equal(scCalls.length, 0); // demo has no mcp/services declared
  } finally {
    if (prevTg === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevTg;
  }
});

test("Marketplace list shows cards and triggers install-menu via launchIva, and recover opens plugin card", async () => {
  const { dataDir, menu, lastText, launched } = setupMenuEnv();
  const cacheDir = marketplaceMenuCacheDir(
    dataDir,
    marketplaceSlug(DEFAULT_MARKETPLACE),
  );
  mkdirSync(join(cacheDir, ".agents", "plugins"), { recursive: true });
  writeFileSync(
    join(cacheDir, ".agents", "plugins", "marketplace.json"),
    JSON.stringify({
      name: "iva-plugins",
      plugins: [
        {
          name: "antigravity",
          source: {
            source: "url",
            url: "https://github.com/smixs/iva-antigravity",
            sha: "22ac630aee66e01e22ed565ccf5f86c842679c62",
          },
          description: "Gemini models via official agy acp",
        },
      ],
    }),
  );
  writeFileSync(
    join(cacheDir, "cards.json"),
    JSON.stringify({
      plugins: {
        antigravity: {
          title: "Antigravity",
          tagline: { en: "Gemini via agy acp", ru: "Gemini через agy acp" },
          runs: { en: "One stdio MCP server", ru: "Один stdio MCP-сервер" },
          keys: ["GEMINI_API_KEY"],
          network: ["daily-cloudcode-pa.googleapis.com"],
        },
      },
    }),
  );

  const st = await menu.open(10, "42");
  const tap = (data: string) =>
    menu.onCallback({
      id: `cb-${data}`,
      from: { id: "42" },
      message: { chat: { id: 10, type: "private" }, message_id: st.msgId! },
      data,
    });

  await tap("iva_menu:plg:o");
  await tap("iva_menu:plg:m:0");
  assert.match(lastText(), /Antigravity/);

  await tap("iva_menu:plg:mi:0");
  assert.match(lastText(), /GEMINI_API_KEY/);
  assert.match(lastText(), /daily-cloudcode-pa\.googleapis\.com/);

  await tap("iva_menu:plg:in:0");
  assert.deepEqual(launched, [
    ["iva-plugin-install", ["plugin", "install-menu", "antigravity@iva-plugins"]],
  ]);

  // Recover path: tapping "Open demo" from a standalone post-install message
  await writeDemoPlugin(dataDir, true);
  await menu.onCallback(
    {
      id: "cb-recover",
      from: { id: "42" },
      message: { chat: { id: 10, type: "private" }, message_id: 7777 },
      data: "iva_menu:plg:p:demo",
    },
    1001,
  );
  assert.match(lastText(), /Demo Plugin|Демо-плагин/);
});

test("a plugin card whose folder is gone hands the path and the sync command to the agent; the owner sees no command", async () => {
  const { rmSync } = await import("node:fs");
  const { listAgentWakes } = await import("#lib/agent-wake-store.ts");
  const { dataDir, menu, lastText } = setupMenuEnv();
  await writeDemoPlugin(dataDir, true);
  rmSync(pluginRoot(dataDir, "demo"), { recursive: true, force: true });
  const st = await menu.open(10, "42");
  const tap = (data: string) =>
    menu.onCallback({
      id: `cb-${data}`,
      from: { id: "42" },
      message: { chat: { id: 10, type: "private" }, message_id: st.msgId! },
      data,
    });
  await tap("iva_menu:plg:p:demo");
  assert.match(lastText(), /Занялась этим — отвечу в чате\./u);
  assert.doesNotMatch(lastText(), /iva plugin|нет на диске|plugin-data|Запусти/u);
  const rows = listAgentWakes(dataDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.key, "screen:menu: plugin demo files");
  assert.match(rows[0]?.reason ?? "", /iva plugin sync/u);
  // Удаление: данные остаются — словами, без пути.
  await writeDemoPlugin(dataDir, true);
  await tap("iva_menu:plg:p:demo");
  await tap("iva_menu:plg:rm:ask");
  assert.match(lastText(), /Удалить плагин demo\? Его данные сохранятся\./u);
  assert.doesNotMatch(lastText(), /data\//u);
});
