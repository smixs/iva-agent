// Экран «🧩 Плагины» меню (/menu → 🧩, ADR-0033):
//   - список установленных плагинов + кнопка «➕ Установить из списка» (Marketplace);
//   - карточка плагина: Plugin mode, статус, управление (вкл/выкл, доверие, обновление, удаление)
//     и декларативный Plugin screen из `sh.iva/menu.json` (поля `<name>.env` / `<name>.config.json`,
//     действия и интерактивный вход `auth-code`);
//   - установка из Marketplace прямым тапом владельца через транзиентный юнит Bridge
//     (`iva plugin install-menu <name>`), без хода модели.
import { existsSync } from "node:fs";
import {
  handScreenFailure,
  screenHandedText,
  wakeOnScreenFailure,
} from "#lib/agent-wake-store.ts";
import {
  readPluginConfigState,
  readPluginEnv,
  writePluginConfigValue,
  writePluginEnvValue,
} from "#lib/plugin-config.ts";
import {
  localizeText,
  menuCommandLines,
  readPlugin,
  type PluginMenuAction,
  type PluginMenuField,
  type PluginMenuOption,
  type PluginReport,
} from "#lib/plugin-reader.ts";
import {
  findPlugin,
  pluginMode,
  pluginRoot,
  readPluginsState,
  type PluginEntry,
  type PluginMode,
} from "#lib/plugin-store.ts";
import {
  button,
  buttonRow,
  escapeRichText,
  menuBackLine,
  type RichButtonStyle,
} from "../telegram-buttons.ts";
import type { AwaitText } from "../tg-flow.ts";
import {
  loadMarketplaceCatalog,
  parseOptionsOutput,
  parseStatusOutput,
  restartPluginUnits,
  runPluginMenuCommand,
  startPluginAuthCode,
  type MarketplaceCard,
  type PluginAuthHandle,
  type PluginStatusView,
} from "./plugin-runner.ts";

const SID = "plg";
const PARENT = "r";
const MARKET_PER_PAGE = 6;
const STATUS_CACHE_TTL_MS = 30_000;

type Translate = (en: string, ru: string) => string;
type LaunchResult = { readonly ok: boolean; readonly error?: string };

interface PluginsMenuState {
  chatId: number;
  userId?: string | number;
  msgId?: number;
  screen: string;
  page: number;
  awaitText: AwaitText | null;
  data: {
    pluginName?: string;
    pluginOpts?: readonly PluginMenuOption[];
    pluginMarket?: readonly MarketplaceCard[];
    pluginConfigDirty?: string;
    [key: string]: unknown;
  };
}

interface PluginsMenuContext {
  deps: {
    dataDir: string;
    sc?: (args: string[]) => Promise<{ ok: boolean; err?: string }>;
    launchIva?: (unit: string, args: string[]) => Promise<LaunchResult>;
  };
  flows: {
    start: (
      chatId: number,
      userId: string,
      flow: string,
      extra: Record<string, unknown>,
    ) => PluginsMenuState;
    screen: (state: PluginsMenuState, text: string) => Promise<void>;
  };
  tr: Translate;
  getLang: () => string;
  show: (state: PluginsMenuState, screen: string) => Promise<void>;
}

const statusCache = new Map<string, { at: number; view: PluginStatusView }>();
const activeAuths = new Map<string, PluginAuthHandle>();

function authKey(st: PluginsMenuState): string {
  return `${st.chatId}:${st.userId ?? ""}`;
}

export function reapPluginAuth(st: PluginsMenuState): void {
  const key = authKey(st);
  const handle = activeAuths.get(key);
  if (!handle) return;
  activeAuths.delete(key);
  handle.cancel();
}

export function clearPluginMenuCacheForTests(): void {
  statusCache.clear();
  for (const handle of activeAuths.values()) handle.cancel();
  activeAuths.clear();
}

function modeBadge(mode: PluginMode, T: Translate): string {
  switch (mode) {
    case "full":
      return T("✅ enabled", "✅ включён");
    case "no-processes":
      return T("🔒 untrusted (skills only)", "🔒 без доверия (только скиллы)");
    case "paused":
      return T("⏸ paused", "⏸ выключен");
    case "off":
      return T("⏸ off", "⏸ выключен");
  }
}

function shortDot(mode: PluginMode): string {
  if (mode === "full") return "🟢";
  if (mode === "no-processes") return "🟡";
  return "⚪️";
}

function hasProcesses(report: PluginReport): boolean {
  return (
    Object.values(report.mcp).some((s) => s.type === "stdio") ||
    Object.keys(report.services).length > 0 ||
    menuCommandLines(report.menu).length > 0
  );
}

function hasTrustSurface(report: PluginReport): boolean {
  return report.code || hasProcesses(report);
}

function currentFieldValue(
  name: string,
  field: PluginMenuField,
  dataDir: string,
): string | boolean | undefined {
  if (field.target === "env") {
    const env = readPluginEnv(name, dataDir);
    return env[field.key];
  }
  const cfg = readPluginConfigState(name, dataDir);
  if (cfg.state !== "loaded") return undefined;
  const raw = cfg.values[field.key];
  if (typeof raw === "boolean" || typeof raw === "string") return raw;
  if (typeof raw === "number") return String(raw);
  return undefined;
}

function displayFieldValue(
  field: PluginMenuField,
  value: string | boolean | undefined,
  lang: string,
  T: Translate,
): string {
  if (field.type === "secret") {
    return value ? "••••••" : T("not set", "не задан");
  }
  if (field.type === "toggle") {
    const onVal = field.onValue ?? (field.target === "env" ? "1" : "true");
    const isOn =
      value === true ||
      String(value ?? "").toLowerCase() === onVal.toLowerCase() ||
      String(value ?? "").toLowerCase() === "true";
    return isOn ? T("On", "Вкл") : T("Off", "Выкл");
  }
  const str = typeof value === "string" ? value.trim() : "";
  if (!str) {
    if (field.type === "select" && field.emptyLabel)
      return localizeText(field.emptyLabel, lang);
    return T("default", "по умолчанию");
  }
  if (field.type === "select" && field.options) {
    const match = field.options.find((o) => o.value === str);
    if (match) return localizeText(match.label, lang);
  }
  return str.length > 28 ? `${str.slice(0, 27)}…` : str;
}

async function cachedStatus(
  name: string,
  report: PluginReport,
  dataDir: string,
  forceRefresh = false,
): Promise<PluginStatusView | null> {
  const spec = report.menu?.status;
  if (!spec) return null;
  const cacheKey = `${dataDir}\0${name}`;
  const hit = statusCache.get(cacheKey);
  if (!forceRefresh && hit && Date.now() - hit.at < STATUS_CACHE_TTL_MS) {
    return hit.view;
  }
  const res = await runPluginMenuCommand({ name, dataDir, spec });
  const view = parseStatusOutput(res);
  statusCache.set(cacheKey, { at: Date.now(), view });
  return view;
}

function invalidateStatus(dataDir: string, name: string): void {
  statusCache.delete(`${dataDir}\0${name}`);
}

function ensureData(st: PluginsMenuState): PluginsMenuState["data"] {
  if (!st.data) st.data = {};
  return st.data;
}

async function renderPluginList(
  st: PluginsMenuState,
  ctx: PluginsMenuContext,
): Promise<{ text: string }> {
  const T = ctx.tr;
  reapPluginAuth(st);
  const data = ensureData(st);
  st.page = 0;
  data.pluginName = undefined;
  data.pluginOpts = undefined;

  const state = await readPluginsState(ctx.deps.dataDir);
  const lines: string[] = [`# ${T("🧩 Plugins", "🧩 Плагины")}`];

  if (state.plugins.length === 0) {
    lines.push(
      T(
        "No plugins installed yet. Add one from the reviewed list below.",
        "Плагины ещё не установлены. Можно поставить готовый из списка ниже.",
      ),
    );
  } else {
    const buttons: string[] = [];
    for (const entry of state.plugins) {
      const mode = pluginMode(entry);
      const label = `${shortDot(mode)} ${entry.name}`;
      buttons.push(button(label, `iva_menu:${SID}:p:${entry.name}`));
    }
    lines.push(...buttons);
  }

  lines.push(
    button(
      T("➕ Install from Marketplace", "➕ Установить из списка"),
      `iva_menu:${SID}:m:0`,
      "success",
    ),
  );
  lines.push(menuBackLine(ctx, PARENT));
  return { text: lines.join("\n\n") };
}

async function renderPluginCard(
  st: PluginsMenuState,
  ctx: PluginsMenuContext,
  name: string,
  options?: { forceRefresh?: boolean; notice?: string },
): Promise<{ text: string }> {
  const T = ctx.tr;
  const lang = ctx.getLang();
  if (st.awaitText?.kind !== "plgauth") reapPluginAuth(st);
  const data = ensureData(st);
  st.page = 1;
  data.pluginName = name;
  data.pluginOpts = undefined;

  const state = await readPluginsState(ctx.deps.dataDir);
  const entry: PluginEntry | undefined = findPlugin(state, name);
  if (!entry) {
    return renderPluginList(st, ctx);
  }

  const root = pluginRoot(ctx.deps.dataDir, name);
  const report = existsSync(root) ? await readPlugin(root) : null;
  const mode = pluginMode(entry);
  const menu = report?.menu ?? null;
  const title = menu?.title ? localizeText(menu.title, lang) : name;

  const lines: string[] = [
    `# 🧩 ${escapeRichText(title)}`,
    `${T("State", "Состояние")}: ${modeBadge(mode, T)}${report?.manifest?.version ? ` · v${escapeRichText(report.manifest.version)}` : ""}`,
  ];

  if (menu?.summary) {
    lines.push(escapeRichText(localizeText(menu.summary, lang)));
  } else if (report?.manifest?.description) {
    lines.push(escapeRichText(report.manifest.description));
  }

  if (options?.notice) {
    lines.push(escapeRichText(options.notice));
  }

  if (!report) {
    // Плагин записан, а его файлов нет: вернуть их — дело Ивы (iva plugin sync), не владельца.
    // Путь и команда — агенту, экран без текста сбоя (ADR-0040, W1897/W1900).
    lines.push(
      handScreenFailure(
        `menu: plugin ${name} files`,
        `the plugin ${name} is installed, but its folder ${root} is gone; \`iva plugin sync\` puts it back`,
        T,
        { step: "reading the plugin folder for its card", dir: ctx.deps.dataDir },
      ),
    );
  } else if (mode === "no-processes" && hasTrustSurface(report)) {
    const cmds = [
      ...Object.entries(report.mcp)
        .filter(([, s]) => s.type === "stdio")
        .map(([k, s]) =>
          s.type === "stdio"
            ? `mcp ${k}: ${[s.command, ...(s.args ?? [])].join(" ")}`
            : "",
        ),
      ...Object.entries(report.services).map(
        ([k, s]) => `service ${k}: ${[s.command, ...(s.args ?? [])].join(" ")}`,
      ),
      ...menuCommandLines(menu),
    ].filter(Boolean);
    if (cmds.length > 0) {
      lines.push(
        [
          T(
            "This plugin wants to run processes on the server (currently untrusted):",
            "Плагин хочет запускать процессы на сервере (пока без доверия):",
          ),
          ...cmds.slice(0, 6).map((c) => `• ${escapeRichText(c)}`),
        ].join("\n"),
      );
    } else if (report.code) {
      lines.push(
        T(
          "This plugin carries code that works in full only when trusted.",
          "В этом плагине есть код, который полностью работает только с доверием.",
        ),
      );
    }
    lines.push(
      button(
        cmds.length === 0 && report.code
          ? T("🔓 Trust the plugin code", "🔓 Доверять коду плагина")
          : T("🔓 Trust and start", "🔓 Доверять и запустить"),
        `iva_menu:${SID}:tr:1`,
        "success",
      ),
    );
  } else if (mode === "full" && menu?.status) {
    const status = await cachedStatus(
      name,
      report,
      ctx.deps.dataDir,
      options?.forceRefresh,
    );
    if (status?.state === "error") {
      // Сбой плагина — агенту, экран без текста сбоя (ADR-0040, W1897). Карточку открывают
      // часто: одна строка пробуждения на ключ, пока агент её не получил, и не сверх бюджета.
      lines.push(
        handScreenFailure(
          `menu: plugin ${name} status`,
          [status.summary, status.detail, status.hint].filter(Boolean).join("\n"),
          T,
          { step: "reading the plugin status for its card", dir: ctx.deps.dataDir },
        ),
      );
    } else if (status) {
      const icon =
        status.state === "ok"
          ? "✅"
          : status.state === "auth_required" || status.state === "missing"
            ? "⚠️"
            : "ℹ️";
      const block = [
        `${icon} ${escapeRichText(status.summary)}`,
        ...(status.detail ? [escapeRichText(status.detail)] : []),
        ...(status.hint ? [escapeRichText(status.hint)] : []),
      ].join("\n");
      lines.push(block);
    }
  }

  // Действия (только для full / trusted)
  if (mode === "full" && menu && menu.actions.length > 0) {
    for (const action of menu.actions) {
      const style: RichButtonStyle | undefined =
        action.style === "success" || action.style === "danger"
          ? action.style
          : undefined;
      lines.push(
        button(
          localizeText(action.label, lang),
          `iva_menu:${SID}:ac:${action.id}`,
          style,
        ),
      );
    }
  }

  // Поля настроек (<name>.env / <name>.config.json)
  if (menu && menu.fields.length > 0) {
    for (const field of menu.fields) {
      const val = currentFieldValue(name, field, ctx.deps.dataDir);
      const label = localizeText(field.label, lang);
      const shown = displayFieldValue(field, val, lang, T);
      lines.push(button(`${label}: ${shown}`, `iva_menu:${SID}:f:${field.id}`));
    }
  }

  if (st.data.pluginConfigDirty === name) {
    lines.push(
      button(
        T("↻ Restart Iva to apply config", "↻ Перезапустить Иву для применения"),
        `iva_menu:${SID}:rst`,
        "success",
      ),
    );
  }

  // Управление плагином
  const manageRow: string[] = [];
  if (mode === "full" && menu?.status) {
    manageRow.push(button(T("🔄 Refresh", "🔄 Проверить"), `iva_menu:${SID}:rf`));
  }
  manageRow.push(
    entry.enabled
      ? button(T("⏸ Disable", "⏸ Выключить"), `iva_menu:${SID}:en:0`)
      : button(T("▶️ Enable", "▶️ Включить"), `iva_menu:${SID}:en:1`, "success"),
  );
  if (entry.trusted && report && hasTrustSurface(report)) {
    manageRow.push(
      button(T("🔒 Untrust", "🔒 Снять доверие"), `iva_menu:${SID}:tr:0`),
    );
  }
  lines.push(buttonRow(manageRow));

  lines.push(
    buttonRow([
      button(T("⬆️ Update", "⬆️ Обновить"), `iva_menu:${SID}:up`),
      button(T("🗑 Remove", "🗑 Удалить"), `iva_menu:${SID}:rm:ask`, "danger"),
    ]),
  );
  lines.push(button(T("‹ Plugins", "‹ Плагины"), `iva_menu:${SID}:o`));
  return { text: lines.join("\n\n") };
}

async function renderMarketplace(
  st: PluginsMenuState,
  ctx: PluginsMenuContext,
  page: number,
): Promise<{ text: string }> {
  const T = ctx.tr;
  const lang = ctx.getLang();
  const catalog = await loadMarketplaceCatalog(ctx.deps.dataDir);
  st.data.pluginMarket = catalog;

  const installed = new Set(
    (await readPluginsState(ctx.deps.dataDir)).plugins.map((p) => p.name),
  );
  const lines: string[] = [
    `# ${T("➕ Marketplace", "➕ Список плагинов")}`,
  ];

  if (catalog.length === 0) {
    wakeOnScreenFailure(
      "menu: plugin marketplace",
      "the marketplace plugin lists came back empty (network or `iva plugin list --available`)",
      { dir: ctx.deps.dataDir },
    );
    lines.push(screenHandedText(T));
  } else {
    const pages = Math.max(1, Math.ceil(catalog.length / MARKET_PER_PAGE));
    const cur = Math.min(Math.max(page, 0), pages - 1);
    const start = cur * MARKET_PER_PAGE;
    const slice = catalog.slice(start, start + MARKET_PER_PAGE);
    for (const [offset, card] of slice.entries()) {
      const idx = start + offset;
      const mark = installed.has(card.name) ? " ✓" : "";
      const tag = card.tagline
        ? ` — ${localizeText(card.tagline, lang)}`
        : "";
      const label = `${card.title}${mark}${tag}`.slice(0, 56);
      lines.push(button(label, `iva_menu:${SID}:mi:${idx}`));
    }
    if (pages > 1) {
      lines.push(
        buttonRow([
          button("‹", `iva_menu:${SID}:m:${cur > 0 ? cur - 1 : 0}`),
          button(`${cur + 1}/${pages}`, `iva_menu:${SID}:m:${cur}`),
          button("›", `iva_menu:${SID}:m:${cur + 1 < pages ? cur + 1 : cur}`),
        ]),
      );
    }
  }

  lines.push(button(T("‹ Plugins", "‹ Плагины"), `iva_menu:${SID}:o`));
  return { text: lines.join("\n\n") };
}

async function renderMarketplaceItem(
  st: PluginsMenuState,
  ctx: PluginsMenuContext,
  idx: number,
): Promise<{ text: string }> {
  const T = ctx.tr;
  const lang = ctx.getLang();
  const catalog =
    st.data.pluginMarket ?? (await loadMarketplaceCatalog(ctx.deps.dataDir));
  st.data.pluginMarket = catalog;
  const card = catalog[idx];
  if (!card) {
    return {
      text: [
        `# ${T("➕ Marketplace", "➕ Список плагинов")}`,
        T("This list has changed — open it again.", "Список обновился — открой его заново."),
        button(T("‹ Back", "‹ Назад"), `iva_menu:${SID}:m:0`),
      ].join("\n\n"),
    };
  }
  const installed = Boolean(
    findPlugin(await readPluginsState(ctx.deps.dataDir), card.name),
  );
  const summary = card.summary
    ? localizeText(card.summary, lang)
    : card.description;
  const runs = card.runs ? localizeText(card.runs, lang) : null;
  const lines: string[] = [
    `# 🧩 ${escapeRichText(card.title)}`,
    ...(summary ? [escapeRichText(summary)] : []),
    ...(runs ? [`${T("Runs", "Запускает")}: ${escapeRichText(runs)}`] : []),
    `${T("Keys", "Ключи")}: ${escapeRichText(card.keys.length > 0 ? card.keys.join(", ") : T("none", "нет"))}`,
    `${T("Network", "Сеть")}: ${escapeRichText(card.network.length > 0 ? card.network.join(", ") : T("none", "нет"))}`,
    ...(card.repository ? [escapeRichText(card.repository)] : []),
  ];

  if (installed) {
    lines.push(
      button(
        T("⚙️ Open installed plugin", "⚙️ Открыть установленный"),
        `iva_menu:${SID}:p:${card.name}`,
      ),
    );
  } else {
    lines.push(
      button(
        T("⬇️ Install and trust", "⬇️ Установить и доверять"),
        `iva_menu:${SID}:in:${idx}`,
        "success",
      ),
    );
  }
  lines.push(button(T("‹ Marketplace", "‹ К списку"), `iva_menu:${SID}:m:0`));
  return { text: lines.join("\n\n") };
}

async function applyFieldWrite(
  st: PluginsMenuState,
  ctx: PluginsMenuContext,
  name: string,
  field: PluginMenuField,
  value: string | boolean | null,
  report: PluginReport,
): Promise<string> {
  const T = ctx.tr;
  if (field.target === "env") {
    writePluginEnvValue(
      name,
      field.key,
      value === null ? null : String(value),
      ctx.deps.dataDir,
    );
    invalidateStatus(ctx.deps.dataDir, name);
    const mcpServers = Object.entries(report.mcp)
      .filter(([, s]) => s.type === "stdio")
      .map(([k]) => k);
    const services = Object.keys(report.services);
    const restarted = await restartPluginUnits({
      sc: ctx.deps.sc,
      dataDir: ctx.deps.dataDir,
      name,
      mcpServers,
      services,
    });
    return restarted > 0
      ? T(
          "Saved and restarted plugin service.",
          "Сохранено, юнит плагина перезапущен.",
        )
      : T("Saved.", "Сохранено.");
  }

  writePluginConfigValue(name, field.key, value, ctx.deps.dataDir);
  invalidateStatus(ctx.deps.dataDir, name);
  st.data.pluginConfigDirty = name;
  return T(
    "Saved. Tap Restart Iva to apply.",
    "Сохранено. Нажми «Перезапустить Иву» для применения.",
  );
}

async function launchPluginCli(
  st: PluginsMenuState,
  ctx: PluginsMenuContext,
  unitName: string,
  cliArgs: string[],
  progressText: string,
): Promise<void> {
  const T = ctx.tr;
  const launch = ctx.deps.launchIva;
  if (!launch) {
    await ctx.flows.screen(
      st,
      [
        `# ${T("🧩 Plugins", "🧩 Плагины")}`,
        T(
          `Run in terminal: iva ${cliArgs.join(" ")}`,
          `Выполни в терминале: iva ${cliArgs.join(" ")}`,
        ),
        button(T("‹ Plugins", "‹ Плагины"), `iva_menu:${SID}:o`),
      ].join("\n\n"),
    );
    return;
  }
  const res = await launch(unitName, cliArgs);
  if (!res.ok) {
    wakeOnScreenFailure(`menu: plugins ${cliArgs.slice(0, 2).join(" ")}`, res.error ?? "the command unit did not start", {
      step: `iva ${cliArgs.join(" ")} (${unitName})`,
      dir: ctx.deps.dataDir,
    });
    await ctx.flows.screen(
      st,
      [
        `# ${T("🧩 Plugins", "🧩 Плагины")}`,
        screenHandedText(T),
        button(T("‹ Plugins", "‹ Плагины"), `iva_menu:${SID}:o`),
      ].join("\n\n"),
    );
    return;
  }
  await ctx.flows.screen(
    st,
    [
      `# ${T("🧩 Plugins", "🧩 Плагины")}`,
      progressText,
      button(T("‹ Plugins", "‹ Плагины"), `iva_menu:${SID}:o`),
    ].join("\n\n"),
  );
}

async function loadPluginAndField(
  dataDir: string,
  name: string | undefined,
  fieldId: string | undefined,
): Promise<{
  entry: PluginEntry;
  report: PluginReport;
  field: PluginMenuField;
} | null> {
  if (!name || !fieldId) return null;
  const entry = findPlugin(await readPluginsState(dataDir), name);
  if (!entry) return null;
  const root = pluginRoot(dataDir, name);
  if (!existsSync(root)) return null;
  const report = await readPlugin(root);
  const field = report.menu?.fields.find((f) => f.id === fieldId);
  if (!field) return null;
  return { entry, report, field };
}

export default {
  parent: PARENT,

  async render(st: PluginsMenuState, ctx: PluginsMenuContext) {
    const data = ensureData(st);
    // «‹ Плагины» (o) сбрасывает страницу на 0, «Проверить» (rf) сохраняет её.
    if (st.page === 1 && data.pluginName) {
      return renderPluginCard(st, ctx, data.pluginName);
    }
    return renderPluginList(st, ctx);
  },

  async recover(
    verb: string,
    args: string[],
    event: { chatId: number; userId: string; messageId: number },
    ctx: PluginsMenuContext,
  ) {
    if (verb !== "p" || !args[0]) return undefined;
    const st = ctx.flows.start(event.chatId, event.userId, "menu", {
      screen: SID,
      page: 0,
      msgId: event.messageId,
      data: { pluginName: args[0] },
    });
    const view = await renderPluginCard(st, ctx, args[0], {
      forceRefresh: true,
    });
    await ctx.flows.screen(st, view.text);
    return true;
  },

  async on(
    verb: string,
    args: string[],
    st: PluginsMenuState,
    ctx: PluginsMenuContext,
  ) {
    const T = ctx.tr;
    const lang = ctx.getLang();

    if (verb === "p" && args[0]) {
      st.awaitText = null;
      const view = await renderPluginCard(st, ctx, args[0]);
      return ctx.flows.screen(st, view.text);
    }

    if (verb === "m") {
      st.awaitText = null;
      const page = Number.parseInt(args[0] ?? "0", 10) || 0;
      const view = await renderMarketplace(st, ctx, page);
      return ctx.flows.screen(st, view.text);
    }

    if (verb === "mi") {
      st.awaitText = null;
      const idx = Number.parseInt(args[0] ?? "-1", 10);
      const view = await renderMarketplaceItem(st, ctx, idx);
      return ctx.flows.screen(st, view.text);
    }

    if (verb === "in") {
      st.awaitText = null;
      const idx = Number.parseInt(args[0] ?? "-1", 10);
      const catalog =
        st.data.pluginMarket ?? (await loadMarketplaceCatalog(ctx.deps.dataDir));
      const card = catalog[idx];
      if (!card) return ctx.show(st, SID);
      const spec = `${card.name}@${card.marketplace}`;
      return launchPluginCli(
        st,
        ctx,
        "iva-plugin-install",
        ["plugin", "install-menu", spec],
        T(
          `⏳ Installing ${card.name}… Result and an Open button will arrive in chat once the build finishes.`,
          `⏳ Устанавливаю ${card.name}… Итог и кнопка открытия придут в чат после завершения сборки.`,
        ),
      );
    }

    const name = st.data.pluginName;
    if (!name) return ctx.show(st, SID);

    if (verb === "rf") {
      const view = await renderPluginCard(st, ctx, name, {
        forceRefresh: true,
      });
      return ctx.flows.screen(st, view.text);
    }

    if (verb === "en") {
      const on = args[0] === "1";
      invalidateStatus(ctx.deps.dataDir, name);
      return launchPluginCli(
        st,
        ctx,
        "iva-plugin-op",
        ["plugin", on ? "enable" : "disable", name],
        on
          ? T(`⏳ Enabling ${name}…`, `⏳ Включаю ${name}…`)
          : T(`⏳ Disabling ${name}…`, `⏳ Выключаю ${name}…`),
      );
    }

    if (verb === "tr") {
      const trust = args[0] === "1";
      invalidateStatus(ctx.deps.dataDir, name);
      const root = pluginRoot(ctx.deps.dataDir, name);
      const report = existsSync(root) ? await readPlugin(root) : null;
      const startsProcesses = report !== null && hasProcesses(report);
      let progressText: string;
      if (trust) {
        progressText = startsProcesses
          ? T(
              `⏳ Trusting ${name} and starting its processes…`,
              `⏳ Доверяю ${name} и запускаю его процессы…`,
            )
          : T(`⏳ Trusting ${name}…`, `⏳ Доверяю ${name}…`);
      } else {
        progressText = startsProcesses
          ? T(
              `⏳ Removing trust for ${name} and stopping its processes…`,
              `⏳ Снимаю доверие с ${name} и останавливаю процессы…`,
            )
          : T(
              `⏳ Removing trust for ${name}…`,
              `⏳ Снимаю доверие с ${name}…`,
            );
      }
      return launchPluginCli(
        st,
        ctx,
        "iva-plugin-op",
        ["plugin", trust ? "trust" : "untrust", name],
        progressText,
      );
    }

    if (verb === "up") {
      invalidateStatus(ctx.deps.dataDir, name);
      return launchPluginCli(
        st,
        ctx,
        "iva-plugin-op",
        ["plugin", "update", name],
        T(`⏳ Updating ${name}…`, `⏳ Обновляю ${name}…`),
      );
    }

    if (verb === "rm") {
      if (args[0] === "ask") {
        return ctx.flows.screen(
          st,
          [
            `# 🗑 ${escapeRichText(name)}`,
            T(
              `Remove plugin ${name}? Its data is kept.`,
              `Удалить плагин ${name}? Его данные сохранятся.`,
            ),
            buttonRow([
              button(T("Yes, remove", "Да, удалить"), `iva_menu:${SID}:rm:yes`, "danger"),
              button(T("Cancel", "Отмена"), `iva_menu:${SID}:p:${name}`),
            ]),
          ].join("\n\n"),
        );
      }
      if (args[0] === "yes") {
        invalidateStatus(ctx.deps.dataDir, name);
        st.data.pluginName = undefined;
        return launchPluginCli(
          st,
          ctx,
          "iva-plugin-op",
          ["plugin", "remove", name],
          T(`⏳ Removing ${name}…`, `⏳ Удаляю ${name}…`),
        );
      }
      return ctx.show(st, SID);
    }

    if (verb === "rst") {
      st.data.pluginConfigDirty = undefined;
      return launchPluginCli(
        st,
        ctx,
        "iva-restart",
        ["restart"],
        T("↻ Restarting Iva…", "↻ Перезапускаю Иву…"),
      );
    }

    if (verb === "f") {
      const loaded = await loadPluginAndField(ctx.deps.dataDir, name, args[0]);
      if (!loaded) {
        const view = await renderPluginCard(st, ctx, name);
        return ctx.flows.screen(st, view.text);
      }
      const { entry, report, field } = loaded;

      if (field.type === "toggle") {
        const cur = currentFieldValue(name, field, ctx.deps.dataDir);
        const onVal = field.onValue ?? (field.target === "env" ? "1" : "true");
        const offVal = field.offValue ?? (field.target === "env" ? "0" : "false");
        const isOn =
          cur === true ||
          String(cur ?? "").toLowerCase() === onVal.toLowerCase() ||
          String(cur ?? "").toLowerCase() === "true";
        const nextVal =
          field.target === "config" && !field.onValue && !field.offValue
            ? !isOn
            : isOn
              ? offVal
              : onVal;
        const notice = await applyFieldWrite(
          st,
          ctx,
          name,
          field,
          nextVal,
          report,
        );
        const view = await renderPluginCard(st, ctx, name, {
          forceRefresh: true,
          notice,
        });
        return ctx.flows.screen(st, view.text);
      }

      if (field.type === "select") {
        let opts: readonly PluginMenuOption[] = field.options ?? [];
        if (field.optionsCommand && pluginMode(entry) === "full") {
          const res = await runPluginMenuCommand({
            name,
            dataDir: ctx.deps.dataDir,
            spec: field.optionsCommand,
          });
          const dynamic = parseOptionsOutput(res.stdout);
          if (dynamic.length > 0) opts = dynamic;
        }
        st.data.pluginOpts = opts;
        const cur = String(
          currentFieldValue(name, field, ctx.deps.dataDir) ?? "",
        );
        const label = localizeText(field.label, lang);
        const lines: string[] = [
          `# ${escapeRichText(label)}`,
          ...(opts.length === 0
            ? [
                T(
                  "No options available yet (sign in first if this list comes from the server).",
                  "Список вариантов пока пуст (если список грузится с сервера — сначала выполни вход).",
                ),
              ]
            : opts.map((opt, idx) => {
                const mark = opt.value === cur ? " ✓" : "";
                return button(
                  `${localizeText(opt.label, lang)}${mark}`,
                  `iva_menu:${SID}:fs:${field.id}:${idx}`,
                );
              })),
          ...(field.allowEmpty
            ? [
                button(
                  `${field.emptyLabel ? localizeText(field.emptyLabel, lang) : T("Reset to default", "По умолчанию")}${cur === "" ? " ✓" : ""}`,
                  `iva_menu:${SID}:fc:${field.id}`,
                ),
              ]
            : []),
          button(T("‹ Back", "‹ Назад"), `iva_menu:${SID}:p:${name}`),
        ];
        return ctx.flows.screen(st, lines.join("\n\n"));
      }

      // text / secret
      if (field.type === "secret" && Number(st.chatId) <= 0) {
        return ctx.flows.screen(
          st,
          [
            `# ${escapeRichText(localizeText(field.label, lang))}`,
            T(
              "Secrets can only be entered in a private chat.",
              "Секрет можно вводить только в личном чате.",
            ),
            button(T("‹ Back", "‹ Назад"), `iva_menu:${SID}:p:${name}`),
          ].join("\n\n"),
        );
      }
      st.awaitText = {
        kind: "plgfield",
        secret: field.type === "secret",
        data: { name, fieldId: field.id },
      };
      const label = localizeText(field.label, lang);
      const hint = field.placeholder
        ? localizeText(field.placeholder, lang)
        : "";
      const prompt =
        field.type === "secret"
          ? T(
              "Send the value in the next message. I will delete your message right away.",
              "Пришли значение следующим сообщением — я сразу удалю его из чата.",
            )
          : T(
              `Send the new value in the next message.${hint ? ` Example: ${hint}` : ""}`,
              `Пришли новое значение следующим сообщением.${hint ? ` Например: ${hint}` : ""}`,
            );
      return ctx.flows.screen(
        st,
        [
          `# ${escapeRichText(label)}`,
          escapeRichText(prompt),
          ...(field.allowEmpty || field.type === "secret"
            ? [button(T("Clear value", "Очистить"), `iva_menu:${SID}:fc:${field.id}`)]
            : []),
          button(T("Cancel", "Отмена"), `iva_menu:${SID}:p:${name}`, "danger"),
        ].join("\n\n"),
      );
    }

    if (verb === "fs") {
      const [fieldId, rawIdx] = args;
      const loaded = await loadPluginAndField(ctx.deps.dataDir, name, fieldId);
      const idx = Number.parseInt(rawIdx ?? "-1", 10);
      const chosen = st.data.pluginOpts?.[idx];
      if (!loaded || !chosen) {
        const view = await renderPluginCard(st, ctx, name);
        return ctx.flows.screen(st, view.text);
      }
      const notice = await applyFieldWrite(
        st,
        ctx,
        name,
        loaded.field,
        chosen.value,
        loaded.report,
      );
      const view = await renderPluginCard(st, ctx, name, {
        forceRefresh: true,
        notice,
      });
      return ctx.flows.screen(st, view.text);
    }

    if (verb === "fc") {
      st.awaitText = null;
      const loaded = await loadPluginAndField(ctx.deps.dataDir, name, args[0]);
      if (!loaded) {
        const view = await renderPluginCard(st, ctx, name);
        return ctx.flows.screen(st, view.text);
      }
      const notice = await applyFieldWrite(
        st,
        ctx,
        name,
        loaded.field,
        null,
        loaded.report,
      );
      const view = await renderPluginCard(st, ctx, name, {
        forceRefresh: true,
        notice,
      });
      return ctx.flows.screen(st, view.text);
    }

    if (verb === "ac") {
      const actionId = args[0];
      const entry = findPlugin(await readPluginsState(ctx.deps.dataDir), name);
      const root = pluginRoot(ctx.deps.dataDir, name);
      if (!entry || pluginMode(entry) !== "full" || !existsSync(root)) {
        const view = await renderPluginCard(st, ctx, name);
        return ctx.flows.screen(st, view.text);
      }
      const report = await readPlugin(root);
      const action: PluginMenuAction | undefined = report.menu?.actions.find(
        (a) => a.id === actionId,
      );
      if (!action) {
        const view = await renderPluginCard(st, ctx, name);
        return ctx.flows.screen(st, view.text);
      }

      if (action.kind === "command") {
        const res = await runPluginMenuCommand({
          name,
          dataDir: ctx.deps.dataDir,
          spec: {
            command: action.command,
            args: action.args,
            timeoutMs: action.timeoutMs,
          },
        });
        invalidateStatus(ctx.deps.dataDir, name);
        const output =
          res.stdout || res.stderr || (res.ok ? "OK" : `exit ${res.code ?? "?"}`);
        if (!res.ok)
          wakeOnScreenFailure(`menu: plugin ${name} action`, output.slice(-1500), {
            step: `${action.command} ${(action.args ?? []).join(" ")}`,
            dir: ctx.deps.dataDir,
          });
        return ctx.flows.screen(
          st,
          [
            `# ${escapeRichText(localizeText(action.label, lang))}`,
            res.ok
              ? `✅ ${escapeRichText(output.slice(0, 1200))}`
              : screenHandedText(T),
            button(T("‹ Back", "‹ Назад"), `iva_menu:${SID}:p:${name}`),
          ].join("\n\n"),
        );
      }

      // auth-code
      if (Number(st.chatId) <= 0) {
        return ctx.flows.screen(
          st,
          [
            `# ${escapeRichText(localizeText(action.label, lang))}`,
            T(
              "Sign-in codes are sensitive — open a private chat.",
              "Код входа — секрет. Открой личный чат.",
            ),
            button(T("‹ Back", "‹ Назад"), `iva_menu:${SID}:p:${name}`),
          ].join("\n\n"),
        );
      }
      reapPluginAuth(st);
      const started = await startPluginAuthCode({
        name,
        dataDir: ctx.deps.dataDir,
        spec: {
          command: action.command,
          args: action.args,
          timeoutMs: action.timeoutMs,
        },
      });
      if ("error" in started) {
        wakeOnScreenFailure(`menu: plugin ${name} sign-in`, started.error, {
          step: `starting ${action.command}`,
          dir: ctx.deps.dataDir,
        });
        return ctx.flows.screen(
          st,
          [
            `# ${escapeRichText(localizeText(action.label, lang))}`,
            screenHandedText(T),
            button(T("‹ Back", "‹ Назад"), `iva_menu:${SID}:p:${name}`),
          ].join("\n\n"),
        );
      }
      activeAuths.set(authKey(st), started);
      st.awaitText = {
        kind: "plgauth",
        secret: true,
        data: { name, actionId: action.id },
      };
      const promptText = action.prompt
        ? localizeText(action.prompt, lang)
        : T(
            "Open the link above in your browser, approve sign-in, then paste the code (or final URL) here. Your message will be deleted.",
            "Открой ссылку выше в браузере, подтверди вход и пришли сюда код (или итоговый URL). Сообщение сразу удалю.",
          );
      return ctx.flows.screen(
        st,
        [
          `# ${escapeRichText(localizeText(action.label, lang))}`,
          started.url,
          escapeRichText(promptText),
          button(T("Cancel", "Отмена"), `iva_menu:${SID}:p:${name}`, "danger"),
        ].join("\n\n"),
      );
    }

    return ctx.show(st, SID);
  },

  texts: {
    async plgfield(
      text: string,
      _msg: unknown,
      st: PluginsMenuState,
      ctx: PluginsMenuContext,
    ) {
      const data = st.awaitText?.data as
        | { name?: string; fieldId?: string }
        | undefined;
      st.awaitText = null;
      const name = data?.name ?? st.data.pluginName;
      const loaded = await loadPluginAndField(
        ctx.deps.dataDir,
        name,
        data?.fieldId,
      );
      if (!loaded || !name) return ctx.show(st, SID);
      const value = text.trim();
      let notice: string;
      try {
        notice = await applyFieldWrite(
          st,
          ctx,
          name,
          loaded.field,
          value || null,
          loaded.report,
        );
      } catch (error) {
        // Значение в несколько строк — ввод владельца: просим ровно шаг. Иное — агенту (W1900).
        if (error instanceof Error && /single-line/u.test(error.message))
          notice = ctx.tr(
            "Send the value as one line.",
            "Пришли значение одной строкой.",
          );
        else {
          wakeOnScreenFailure(`menu: plugin ${name} settings`, error, {
            step: `writing the field ${loaded.field.id}`,
            dir: ctx.deps.dataDir,
          });
          notice = screenHandedText(ctx.tr);
        }
      }
      const view = await renderPluginCard(st, ctx, name, {
        forceRefresh: true,
        notice,
      });
      return ctx.flows.screen(st, view.text);
    },

    async plgauth(
      text: string,
      _msg: unknown,
      st: PluginsMenuState,
      ctx: PluginsMenuContext,
    ) {
      const T = ctx.tr;
      const data = st.awaitText?.data as { name?: string } | undefined;
      st.awaitText = null;
      const name = data?.name ?? st.data.pluginName ?? "";
      const key = authKey(st);
      const handle = activeAuths.get(key);
      activeAuths.delete(key);
      if (!handle) {
        const view = name
          ? await renderPluginCard(st, ctx, name, {
              notice: T(
                "Sign-in session expired — tap Sign in again.",
                "Сессия входа устарела — нажми «Войти» заново.",
              ),
            })
          : await renderPluginList(st, ctx);
        return ctx.flows.screen(st, view.text);
      }

      const res = await handle.submit(text.trim());
      if (name) invalidateStatus(ctx.deps.dataDir, name);
      const notice = res.ok
        ? T("✅ Signed in successfully.", "✅ Вход выполнен.")
        : (() => {
            wakeOnScreenFailure(`menu: plugin ${name} sign-in`, res.output, {
              step: "submitting the sign-in code",
              dir: ctx.deps.dataDir,
            });
            return T(
              "Sign-in is not finished. Tap «Sign in» and send the code again.",
              "Вход не завершён. Нажми «Войти» и пришли код ещё раз.",
            );
          })();
      const view = name
        ? await renderPluginCard(st, ctx, name, { forceRefresh: true, notice })
        : await renderPluginList(st, ctx);
      return ctx.flows.screen(st, view.text);
    },
  },
};
