/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registration promises. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PLUGIN_MENU_SCHEMA_URL,
  PLUGIN_SCHEMA_URL,
  menuCommandLines,
  readPlugin,
} from "./plugin-reader.ts";
import {
  readPluginConfigState,
  readPluginEnv,
  writePluginConfigValue,
  writePluginEnvValue,
} from "./plugin-config.ts";

function mktemp(prefix: string): string {
  const dir = join(
    tmpdir(),
    `${prefix}${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

test("readPlugin parses valid sh.iva/menu.json and reports its commands", async () => {
  const dir = mktemp("iva-pmenu-ok-");
  try {
    mkdirSync(join(dir, "sh.iva"), { recursive: true });
    writeFileSync(
      join(dir, "plugin.json"),
      JSON.stringify({
        $schema: PLUGIN_SCHEMA_URL,
        name: "demo",
        extensions: { "sh.iva": {} },
      }),
    );
    writeFileSync(
      join(dir, "sh.iva", "menu.json"),
      JSON.stringify({
        $schema: PLUGIN_MENU_SCHEMA_URL,
        title: { en: "Demo", ru: "Демо" },
        status: { command: "node", args: ["status.ts"], timeoutMs: 5000 },
        fields: [
          {
            id: "model",
            label: { en: "Model", ru: "Модель" },
            target: "env",
            key: "DEMO_MODEL",
            type: "select",
            allowEmpty: true,
            optionsCommand: { command: "node", args: ["models.ts"] },
          },
          {
            id: "flag",
            label: "Enable flag",
            target: "config",
            key: "enabledFlag",
            type: "toggle",
          },
          {
            id: "token",
            label: "API Key",
            target: "env",
            key: "DEMO_API_KEY",
            type: "secret",
          },
        ],
        actions: [
          {
            id: "login",
            label: { en: "Sign in", ru: "Войти" },
            kind: "auth-code",
            command: "node",
            args: ["login.ts"],
            style: "success",
          },
        ],
      }),
    );

    const report = await readPlugin(dir);
    assert.deepEqual(report.diagnostics, []);
    assert.ok(report.menu);
    assert.equal(report.menu.fields.length, 3);
    assert.equal(report.menu.actions.length, 1);
    assert.deepEqual(menuCommandLines(report.menu), [
      "menu status: node status.ts",
      "menu field model: node models.ts",
      "menu action login: node login.ts",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readPlugin rejects reserved env keys and escaping executables without breaking other fields", async () => {
  const dir = mktemp("iva-pmenu-bad-");
  try {
    mkdirSync(join(dir, "sh.iva"), { recursive: true });
    writeFileSync(
      join(dir, "plugin.json"),
      JSON.stringify({
        $schema: PLUGIN_SCHEMA_URL,
        name: "badmenu",
        extensions: { "sh.iva": {} },
      }),
    );
    writeFileSync(
      join(dir, "sh.iva", "menu.json"),
      JSON.stringify({
        status: { command: "./../escape.sh" },
        fields: [
          {
            id: "badenv",
            label: "Path",
            target: "env",
            key: "PATH",
            type: "text",
          },
          {
            id: "good",
            label: "Good",
            target: "env",
            key: "GOOD_KEY",
            type: "text",
          },
        ],
        actions: [
          {
            id: "badcmd",
            label: "Bad",
            kind: "command",
            command: "sh -c echo",
          },
        ],
      }),
    );

    const report = await readPlugin(dir);
    assert.ok(report.menu);
    assert.equal(report.menu.status, undefined);
    assert.equal(report.menu.fields.length, 1);
    assert.equal(report.menu.fields[0]?.id, "good");
    assert.equal(report.menu.actions.length, 0);
    assert.equal(report.diagnostics.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writePluginEnvValue and writePluginConfigValue round-trip cleanly and delete keys", () => {
  const dataDir = mktemp("iva-pcfg-");
  try {
    writePluginEnvValue("demo", "FOO", "bar baz", dataDir);
    writePluginEnvValue("demo", "NUM", "42", dataDir);
    assert.deepEqual(readPluginEnv("demo", dataDir), {
      FOO: "bar baz",
      NUM: "42",
    });

    writePluginEnvValue("demo", "FOO", null, dataDir);
    assert.deepEqual(readPluginEnv("demo", dataDir), { NUM: "42" });

    assert.throws(
      () => writePluginEnvValue("demo", "BAD", "line1\nline2", dataDir),
      /single-line/u,
    );

    writePluginConfigValue("demo", "city", "Tashkent", dataDir);
    writePluginConfigValue("demo", "strict", true, dataDir);
    assert.deepEqual(readPluginConfigState("demo", dataDir), {
      state: "loaded",
      values: { city: "Tashkent", strict: true },
    });

    writePluginConfigValue("demo", "city", null, dataDir);
    assert.deepEqual(readPluginConfigState("demo", dataDir), {
      state: "loaded",
      values: { strict: true },
    });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
