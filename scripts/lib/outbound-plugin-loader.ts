// Загрузчик outbound-плагинов для процессов, которые идут мимо eve (cron-отправки).
// В процессе агента mount'ы уже загрузил loadAgentApp, и регистрация случилась как
// side effect. Bare-Node путь обязан сделать то же самое перед первым Outbox, но
// dynamic import не может жить в agent/: eve собирает authored tree одним чанком
// (scripts/authored-tree-guard.test.ts). Поэтому сканирование — здесь, в scripts/.
//
// Mount из agent/extensions здесь НЕ импортируется: он адресован bundler'у eve и
// использует package-import `plugins/<name>/sh.iva/.`, который bare Node как directory
// import не принимает. Здесь тот же контракт повторяется на dist/index.mjs напрямую.
import { existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { OutboundTextHandler } from "../../agent/lib/outbound-text.ts";

let loading: Promise<void> | null = null;

function scriptRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

function extensionObject(value: unknown): { outboundText?: unknown } | null {
  return value !== null && typeof value === "object"
    ? value
    : null;
}

async function importRoot(root: string, failures: string[]): Promise<void> {
  try {
    const agentLib = join(root, "agent", "lib");
    const dataDirModule = (await import(
      pathToFileURL(join(agentLib, "data-dir.ts")).href
    )) as typeof import("../../agent/lib/data-dir.ts");
    const store = (await import(
      pathToFileURL(join(agentLib, "plugin-store.ts")).href
    )) as typeof import("../../agent/lib/plugin-store.ts");
    const outbound = (await import(
      pathToFileURL(join(agentLib, "outbound-text.ts")).href
    )) as typeof import("../../agent/lib/outbound-text.ts");
    const config = (await import(
      pathToFileURL(join(agentLib, "plugin-config.ts")).href
    )) as typeof import("../../agent/lib/plugin-config.ts");
    const { state, damaged } = await store.readPluginsStateSafe(dataDirModule.dataDir());
    if (damaged) return;
    for (const entry of state.plugins) {
      // Mount существует у каждого enabled-плагина (plugin-build.ts), поэтому bare-путь
      // повторяет тот же контракт и здесь. Доверие проверяет реестр на каждой отправке:
      // код включённого, но недоверенного плагина загружается ядром, а его outbound-
      // обработчик не вызывается, пока владелец не доверил плагин.
      if (!entry.enabled) continue;
      try {
        const dist = join(root, "plugins", entry.name, "sh.iva", "dist", "index.mjs");
        if (!existsSync(dist)) continue;
        const loadedModule = (await import(pathToFileURL(dist).href)) as {
          default?: unknown;
        };
        const loaded = loadedModule.default;
        const extensionValue =
          typeof loaded === "function"
            ? (loaded as (config: unknown) => unknown)(config.readPluginConfig(entry.name))
            : loaded;
        const extension = extensionObject(extensionValue);
        if (typeof extension?.outboundText === "function")
          outbound.registerOutboundTextHandler(
            entry.name,
            extension.outboundText as OutboundTextHandler,
          );
      } catch {
        // Один битый plugin build не должен забирать обработчики остальных. Текст
        // исключения не журналируется: автор плагина мог повторить в нём сообщение.
        failures.push(entry.name);
      }
    }
  } catch {
    failures.push(root);
  }
}

/** Идемпотентно загрузить расширения активной версии. Повтор — десятки наносекунд на Map. */
export function loadOutboundPluginMounts(rootDir?: string): Promise<void> {
  if (loading) return loading;
  loading = (async () => {
    const roots = [rootDir, scriptRoot()].filter(
      (value, index, values): value is string =>
        typeof value === "string" && value.length > 0 && values.indexOf(value) === index,
    );
    const failures: string[] = [];
    for (const root of roots) await importRoot(root, failures);
    for (const failure of failures)
      console.error(`[plugin] outbound text extension load-failed: ${failure}`);
  })();
  return loading;
}
