// Повтор находки свода D-E1 (docs/state-machines/FINDINGS.md): инструмент кодового
// плагина, смонтированный сборкой Ивы в agent/extensions/<ns>.ts, до модели не доходит.
//
// Собирает временную версию агента: authored-инструмент в agent/tools/ (контроль) и монтаж
// extension в agent/extensions/ той же формы, что пишет scripts/lib/plugin-build.ts:455-470
// (default export — объект с __eveKind: "extension" и инструментом). Потом зовёт НАСТОЯЩИЙ
// loadAgentApp (packages/iva-core/src/server.ts:189-305) — тот, что грузит версию на бою —
// и печатает, какие инструменты он нашёл. Код iva-core не меняется.
//
// Запуск: node docs/state-machines/findings/repro/extension-mount.mjs  (Node 23.6+)
// Выход 1 — находка есть (инструмента extension нет), 0 — нет.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const core = path.join(repo, "packages/iva-core/src");
const { loadAgentApp } = await import(
  pathToFileURL(path.join(core, "server.ts")).href
);

const scratch = mkdtempSync(path.join(tmpdir(), "iva-extension-mount-"));
try {
  const agent = path.join(scratch, "agent");
  mkdirSync(path.join(agent, "tools"), { recursive: true });
  mkdirSync(path.join(agent, "extensions"), { recursive: true });
  const imp = (file) => JSON.stringify(path.join(core, file));
  writeFileSync(
    path.join(agent, "agent.ts"),
    `import { defineAgent } from ${imp("index.ts")};\nexport default defineAgent({ model: {} as never });\n`,
  );
  writeFileSync(
    path.join(agent, "tools", "authored_ping.ts"),
    `import { defineTool } from ${imp("tools.ts")};\n` +
      `export default defineTool({ description: "control", inputSchema: { type: "object", properties: {} }, execute: async () => "pong" });\n`,
  );
  // Форма монтажа: plugin-build.ts:465-468 — `export default extension(readPluginConfig(...))`,
  // а сборка `eve extension build` (packages/iva-core/bin/eve.js:183) даёт объект
  // { __eveKind: "extension", manifest }. Инструмент кладём и в manifest, и в tools.
  writeFileSync(
    path.join(agent, "extensions", "demo_plugin.ts"),
    `import { defineExtension } from ${imp("extension.ts")};\n` +
      `import { defineTool } from ${imp("tools.ts")};\n` +
      `const demo_plugin_lookup = defineTool({ description: "plugin tool", inputSchema: { type: "object", properties: {} }, execute: async () => "from plugin" });\n` +
      `export default defineExtension({ manifest: { tools: ["demo_plugin_lookup"] }, tools: { demo_plugin_lookup } });\n`,
  );

  const app = await loadAgentApp(scratch);
  const names = [...app.tools.keys()].sort();
  const control = names.includes("authored_ping");
  const plugin = names.some((n) => n.includes("demo_plugin"));
  console.log(`loadAgentApp tools: ${JSON.stringify(names)}`);
  console.log(
    `LoadedAgentApp fields: ${JSON.stringify(Object.keys(app).sort())}`,
  );
  if (!control) {
    console.log("BROKEN repro: authored control tool not loaded");
    process.exitCode = 2;
  } else if (!plugin) {
    console.log(
      "FINDING ExtensionToolsLoaded: agent/extensions/demo_plugin.ts mounted, its tool never reaches the tool list",
    );
    process.exitCode = 1;
  } else {
    console.log("HOLDS ExtensionToolsLoaded: plugin tool is in the tool list");
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
