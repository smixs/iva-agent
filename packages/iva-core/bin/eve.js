#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

const args = process.argv.slice(2);
const command = args[0] ?? "--help";

function parseFlag(name, fallback) {
  const idx = args.indexOf(name);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("-")) {
    return args[idx + 1];
  }
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : fallback;
}

function parseFrontmatterDescription(raw, fallback) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(raw);
  if (!m) return fallback;
  const d = /^description:\s*(.+)$/mu.exec(m[1]);
  return d ? d[1].trim().replace(/^["']|["']$/gu, "") : fallback;
}

function collectSummary(rootDir) {
  const agentDir = join(rootDir, "agent");
  const skills = [];
  const skillsDir = join(agentDir, "skills");
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        const md = join(skillsDir, entry.name, "SKILL.md");
        if (existsSync(md)) {
          skills.push({
            name: entry.name,
            description: parseFrontmatterDescription(readFileSync(md, "utf8"), entry.name),
          });
        }
      } else if (entry.name.endsWith(".md")) {
        const name = basename(entry.name, ".md");
        skills.push({
          name,
          description: parseFrontmatterDescription(readFileSync(join(skillsDir, entry.name), "utf8"), name),
        });
      }
    }
  }
  const tools = existsSync(join(agentDir, "tools"))
    ? readdirSync(join(agentDir, "tools"))
        .filter((f) => /\.(?:ts|js)$/u.test(f) && !f.endsWith(".test.ts"))
        .sort()
        .map((f) => f.replace(/\.(?:ts|js)$/u, ""))
    : [];
  const connections = existsSync(join(agentDir, "connections"))
    ? readdirSync(join(agentDir, "connections"))
        .filter((f) => /\.(?:ts|js)$/u.test(f) && !f.endsWith(".test.ts"))
        .sort()
        .map((f) => f.replace(/\.(?:ts|js)$/u, ""))
    : [];
  const extensions = [];
  const extDir = join(agentDir, "extensions");
  if (existsSync(extDir)) {
    for (const file of readdirSync(extDir).filter((f) => /\.(?:ts|js)$/u.test(f) && !f.endsWith(".test.ts")).sort()) {
      const ns = file.replace(/\.(?:ts|js)$/u, "");
      extensions.push(ns);
      const src = readFileSync(join(extDir, file), "utf8");
      const relMatch = /from\s+["']([^"']+)["']/u.exec(src);
      if (relMatch) {
        const pluginDir = resolve(extDir, relMatch[1]);
        const manifestPath = join(pluginDir, "dist", "extension", "_manifest.json");
        if (existsSync(manifestPath)) {
          try {
            const m = JSON.parse(readFileSync(manifestPath, "utf8"));
            for (const toolName of m.tools ?? []) {
              tools.push(`${ns}__${toolName}`);
            }
          } catch {
            /* ignore invalid manifest */
          }
        }
      }
    }
  }
  return {
    runtime: "iva-core",
    builtAt: new Date().toISOString(),
    skills,
    tools,
    connections,
    extensions,
  };
}

function runBuild(rootDir) {
  const outServerDir = join(rootDir, ".output", "server");
  const eveDir = join(rootDir, ".eve");
  mkdirSync(outServerDir, { recursive: true });
  mkdirSync(eveDir, { recursive: true });

  const summary = collectSummary(rootDir);
  writeFileSync(join(eveDir, "agent-summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");

  const entrySource = [
    `import { startIvaServer } from "eve/core/server";`,
    `const host = process.env.HOST ?? "127.0.0.1";`,
    `const port = Number(process.env.PORT ?? process.env.IVA_PORT ?? "8723");`,
    `const srv = await startIvaServer({ rootDir: process.cwd(), host, port });`,
    `console.log(\`[iva-core] listening on http://\${srv.host}:\${srv.port}\`);`,
    `for (const sig of ["SIGTERM", "SIGINT"]) {`,
    `  process.on(sig, async () => { await srv.close(); process.exit(0); });`,
    `}`,
    "",
  ].join("\n");
  writeFileSync(join(outServerDir, "index.mjs"), entrySource, "utf8");
  console.log(`[iva-core] build ready -> .output/server/index.mjs (${summary.tools.length} tools, ${summary.skills.length} skills)`);
}

async function runStart(rootDir, isDev) {
  if (isDev) process.env.EVE_DEV = "1";
  const host = parseFlag("--host", process.env.HOST ?? "127.0.0.1");
  const port = Number(parseFlag("--port", process.env.PORT ?? process.env.IVA_PORT ?? "8723"));
  const { startIvaServer } = await import("../src/server.ts");
  const srv = await startIvaServer({ rootDir, host, port });
  console.log(`[iva-core] ${isDev ? "dev" : "start"} listening on http://${srv.host}:${srv.port}`);
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      void srv.close().finally(() => process.exit(0));
    });
  }
}

function runExtension(rootDir) {
  const sub = args[1] ?? "build";
  if (sub === "init") {
    const tsconfig = join(rootDir, "tsconfig.json");
    if (!existsSync(tsconfig)) {
      writeFileSync(
        tsconfig,
        `${JSON.stringify(
          {
            compilerOptions: {
              target: "ES2022",
              module: "NodeNext",
              moduleResolution: "NodeNext",
              declaration: true,
              outDir: "dist",
              strict: true,
              skipLibCheck: true,
            },
            include: ["src/**/*.ts"],
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
    }
    return;
  }
  if (sub === "build") {
    const distDir = join(rootDir, "dist");
    const distExtDir = join(distDir, "extension");
    mkdirSync(distExtDir, { recursive: true });
    const foundToolsDir = [
      join(rootDir, "extension", "tools"),
      join(rootDir, "tools"),
      join(rootDir, "src", "tools"),
    ].find((d) => existsSync(d)) ?? null;
    const toolFiles = foundToolsDir
      ? readdirSync(foundToolsDir)
          .filter((f) => /\.(?:ts|js|mjs)$/u.test(f) && !f.endsWith(".test.ts"))
          .sort()
      : [];
    const extTools = toolFiles.map((f) => f.replace(/\.(?:ts|js|mjs)$/u, ""));
    const manifest = {
      formatVersion: 1,
      builtAt: new Date().toISOString(),
      tools: extTools,
    };
    writeFileSync(join(distExtDir, "_manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const authoredEntry = [
      join(rootDir, "extension", "extension.ts"),
      join(rootDir, "extension", "extension.js"),
      join(rootDir, "src", "extension.ts"),
      join(rootDir, "src", "extension.js"),
      join(rootDir, "extension.ts"),
      join(rootDir, "extension.js"),
    ].find((file) => existsSync(file)) ?? null;
    const authoredImport = authoredEntry
      ? `import authoredExtension from ${JSON.stringify(relative(distDir, authoredEntry).split("\\").join("/"))};`
      : "const authoredExtension = undefined;";
    writeFileSync(
      join(distDir, "index.mjs"),
      [
        // The extension carries its tools: the server registers them as <ns>__<tool>.
        // The author's extension/extension.ts carries capability properties such as
        // outboundText; generated tools win a name collision because they are the part
        // eve can verify by file layout.
        ...toolFiles.map((f, i) => `import t${i} from ${JSON.stringify(relative(distDir, join(foundToolsDir, f)).split("\\").join("/"))};`),
        authoredImport,
        `export const manifest = ${JSON.stringify(manifest)};`,
        `const generatedTools = { ${extTools.map((name, i) => `${JSON.stringify(name)}: t${i}`).join(", ")} };`,
        `export default function extension(config) {`,
        `  const authored = typeof authoredExtension === "function" ? authoredExtension(config) : (authoredExtension ?? {});`,
        `  const base = authored && typeof authored === "object" ? authored : {};`,
        `  return { ...base, __eveKind: "extension", manifest, tools: { ...(base.tools ?? {}), ...generatedTools } };`,
        `}`,
        "",
      ].join("\n"),
      "utf8",
    );
    const pkgPath = join(rootDir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (!pkg.main) {
          pkg.main = "./dist/index.mjs";
          writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
        }
      } catch {
        /* leave package.json untouched if invalid */
      }
    }
    return;
  }
  console.error(`Unknown extension subcommand: ${sub}`);
  process.exit(1);
}

const rootDir = resolve(process.cwd());
if (command === "--help" || command === "-h" || command === "help") {
  console.log(
    [
      "Usage: eve <command> [options]",
      "",
      "Commands:",
      "  build       Build Iva runtime output (.output/server/index.mjs + .eve/agent-summary.json)",
      "  start       Start the Iva runtime server",
      "  dev         Start the Iva runtime server in development mode (EVE_DEV=1)",
      "  extension   Build or initialize an Iva extension package",
    ].join("\n"),
  );
  process.exit(0);
}
if (command === "--version" || command === "-v") {
  console.log("1.0.0-iva.core");
  process.exit(0);
}
if (command === "build") {
  runBuild(rootDir);
} else if (command === "start") {
  await runStart(rootDir, false);
} else if (command === "dev") {
  await runStart(rootDir, true);
} else if (command === "extension") {
  runExtension(rootDir);
} else {
  console.error(`Unknown command: ${command}`);
  process.exit(1);
}
