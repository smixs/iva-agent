/**
 * Декларативный экран плагина `sh.iva/menu.json` (ADR-0033, CONTEXT.md → Plugin screen).
 *
 * Закрытая локальная валидация без сети: битое поле или весь `menu.json` даёт диагностику
 * и никогда не валит остальные компоненты плагина и сам Bridge. Все команды проверяются
 * тем же `executableProblem`, что и `mcp.json` / `service.json`.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const PLUGIN_MENU_SCHEMA_URL =
  "https://iva-agent.com/schemas/1.0.0/menu.schema.json";
export const PLUGIN_MENU_FILE = "menu.json";

const ITEM_ID = /^[a-z0-9][a-z0-9_-]{0,15}$/u;
const ENV_KEY = /^[A-Z_][A-Z0-9_]*$/u;
const CONFIG_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/u;
const RESERVED_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "PLUGIN_ROOT",
  "PLUGIN_DATA",
]);

const MAX_FIELDS = 12;
const MAX_ACTIONS = 6;
const MAX_OPTIONS = 24;
const MIN_CMD_TIMEOUT_MS = 1_000;
const MAX_CMD_TIMEOUT_MS = 60_000;
const MIN_AUTH_TIMEOUT_MS = 30_000;
const MAX_AUTH_TIMEOUT_MS = 300_000;

const ROOT_FIELDS = new Set([
  "$schema",
  "title",
  "summary",
  "status",
  "fields",
  "actions",
]);
const CMD_FIELDS = new Set(["command", "args", "timeoutMs"]);
const FIELD_TYPES = new Set(["select", "toggle", "text", "secret"]);
const FIELD_TARGETS = new Set(["env", "config"]);
const ACTION_KINDS = new Set(["command", "auth-code"]);
const ACTION_STYLES = new Set(["default", "primary", "success", "danger"]);

export type LocalizedText =
  | string
  | { readonly en: string; readonly ru?: string };

export type PluginMenuCommand = {
  readonly command: string;
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
};

export type PluginMenuOption = {
  readonly value: string;
  readonly label: LocalizedText;
};

export type PluginMenuFieldBase = {
  readonly id: string;
  readonly label: LocalizedText;
  readonly target: "env" | "config";
  readonly key: string;
  readonly allowEmpty?: boolean;
};

export type PluginMenuField =
  | (PluginMenuFieldBase & {
      readonly type: "select";
      readonly options?: readonly PluginMenuOption[];
      readonly optionsCommand?: PluginMenuCommand;
      readonly emptyLabel?: LocalizedText;
    })
  | (PluginMenuFieldBase & {
      readonly type: "toggle";
      readonly onValue?: string;
      readonly offValue?: string;
    })
  | (PluginMenuFieldBase & {
      readonly type: "text" | "secret";
      readonly placeholder?: LocalizedText;
    });

export type PluginMenuActionStyle = "default" | "primary" | "success" | "danger";

export type PluginMenuAction = {
  readonly id: string;
  readonly label: LocalizedText;
  readonly kind: "command" | "auth-code";
  readonly command: string;
  readonly args?: readonly string[];
  readonly timeoutMs?: number;
  readonly style?: PluginMenuActionStyle;
  readonly prompt?: LocalizedText;
};

export type PluginMenu = {
  readonly title?: LocalizedText;
  readonly summary?: LocalizedText;
  readonly status?: PluginMenuCommand;
  readonly fields: readonly PluginMenuField[];
  readonly actions: readonly PluginMenuAction[];
};

export type ExecutableValidator = (
  root: string,
  command: unknown,
) => string | null;

export function localizeText(text: LocalizedText, lang: string): string {
  if (typeof text === "string") return text;
  if (lang === "ru" && typeof text.ru === "string" && text.ru.length > 0)
    return text.ru;
  return text.en;
}

function parseLocalized(raw: unknown): LocalizedText | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (!isRecord(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (key !== "en" && key !== "ru") return null;
  }
  if (typeof raw.en !== "string" || raw.en.trim().length === 0) return null;
  if (raw.ru !== undefined && typeof raw.ru !== "string") return null;
  const en = raw.en.trim();
  const ru = typeof raw.ru === "string" ? raw.ru.trim() : undefined;
  return ru ? { en, ru } : { en };
}

function parseCommand(
  root: string,
  raw: unknown,
  validateExecutable: ExecutableValidator,
  bounds: { readonly min: number; readonly max: number },
): PluginMenuCommand | string {
  if (!isRecord(raw)) return "must be an object";
  for (const key of Object.keys(raw)) {
    if (!CMD_FIELDS.has(key)) return `unknown field ${JSON.stringify(key)}`;
  }
  const problem = validateExecutable(root, raw.command);
  if (problem) return problem;
  let args: string[] | undefined;
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || !raw.args.every((a) => typeof a === "string"))
      return "args must be an array of strings";
    args = raw.args;
  }
  let timeoutMs: number | undefined;
  if (raw.timeoutMs !== undefined) {
    if (
      typeof raw.timeoutMs !== "number" ||
      !Number.isInteger(raw.timeoutMs) ||
      raw.timeoutMs < bounds.min ||
      raw.timeoutMs > bounds.max
    )
      return `timeoutMs must be an integer between ${bounds.min} and ${bounds.max}`;
    timeoutMs = raw.timeoutMs;
  }
  return {
    command: raw.command as string,
    ...(args ? { args } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function parseOptions(raw: unknown): readonly PluginMenuOption[] | string {
  if (!Array.isArray(raw)) return "options must be an array";
  if (raw.length > MAX_OPTIONS) return `at most ${MAX_OPTIONS} options allowed`;
  const out: PluginMenuOption[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) return "each option must be an object";
    if (typeof entry.value !== "string" || entry.value.length === 0)
      return "option value must be a non-empty string";
    if (seen.has(entry.value))
      return `duplicate option value ${JSON.stringify(entry.value)}`;
    const label = parseLocalized(entry.label ?? entry.value);
    if (!label) return "option label must be a string or { en, ru? }";
    seen.add(entry.value);
    out.push({ value: entry.value, label });
  }
  return out;
}

function parseField(
  root: string,
  raw: unknown,
  validateExecutable: ExecutableValidator,
): PluginMenuField | string {
  if (!isRecord(raw)) return "not an object";
  if (typeof raw.id !== "string" || !ITEM_ID.test(raw.id))
    return "id must match ^[a-z0-9][a-z0-9_-]{0,15}$";
  const label = parseLocalized(raw.label);
  if (!label) return "label must be a non-empty string or { en, ru? }";
  if (typeof raw.target !== "string" || !FIELD_TARGETS.has(raw.target))
    return 'target must be "env" or "config"';
  const target = raw.target as "env" | "config";
  if (typeof raw.key !== "string") return "key must be a string";
  if (target === "env") {
    if (!ENV_KEY.test(raw.key))
      return `env key ${JSON.stringify(raw.key)} must match ^[A-Z_][A-Z0-9_]*$`;
    if (RESERVED_ENV_KEYS.has(raw.key))
      return `env key ${JSON.stringify(raw.key)} is reserved by the client`;
  } else if (!CONFIG_KEY.test(raw.key)) {
    return `config key ${JSON.stringify(raw.key)} must match ^[A-Za-z_][A-Za-z0-9_-]*$`;
  }
  if (typeof raw.type !== "string" || !FIELD_TYPES.has(raw.type))
    return 'type must be "select", "toggle", "text" or "secret"';
  if (raw.allowEmpty !== undefined && typeof raw.allowEmpty !== "boolean")
    return "allowEmpty must be a boolean";
  const allowEmpty = raw.allowEmpty === true ? true : undefined;
  const base: PluginMenuFieldBase = {
    id: raw.id,
    label,
    target,
    key: raw.key,
    ...(allowEmpty ? { allowEmpty } : {}),
  };

  if (raw.type === "select") {
    let options: readonly PluginMenuOption[] | undefined;
    if (raw.options !== undefined) {
      const parsed = parseOptions(raw.options);
      if (typeof parsed === "string") return parsed;
      options = parsed;
    }
    let optionsCommand: PluginMenuCommand | undefined;
    if (raw.optionsCommand !== undefined) {
      const parsed = parseCommand(root, raw.optionsCommand, validateExecutable, {
        min: MIN_CMD_TIMEOUT_MS,
        max: MAX_CMD_TIMEOUT_MS,
      });
      if (typeof parsed === "string") return `optionsCommand: ${parsed}`;
      optionsCommand = parsed;
    }
    if (!options?.length && !optionsCommand)
      return "select field requires options or optionsCommand";
    let emptyLabel: LocalizedText | undefined;
    if (raw.emptyLabel !== undefined) {
      const parsed = parseLocalized(raw.emptyLabel);
      if (!parsed) return "emptyLabel must be a non-empty string or { en, ru? }";
      emptyLabel = parsed;
    }
    return {
      ...base,
      type: "select",
      ...(options ? { options } : {}),
      ...(optionsCommand ? { optionsCommand } : {}),
      ...(emptyLabel ? { emptyLabel } : {}),
    };
  }

  if (raw.type === "toggle") {
    if (raw.onValue !== undefined && typeof raw.onValue !== "string")
      return "onValue must be a string";
    if (raw.offValue !== undefined && typeof raw.offValue !== "string")
      return "offValue must be a string";
    return {
      ...base,
      type: "toggle",
      ...(typeof raw.onValue === "string" ? { onValue: raw.onValue } : {}),
      ...(typeof raw.offValue === "string" ? { offValue: raw.offValue } : {}),
    };
  }

  let placeholder: LocalizedText | undefined;
  if (raw.placeholder !== undefined) {
    const parsed = parseLocalized(raw.placeholder);
    if (!parsed) return "placeholder must be a non-empty string or { en, ru? }";
    placeholder = parsed;
  }
  return {
    ...base,
    type: raw.type as "text" | "secret",
    ...(placeholder ? { placeholder } : {}),
  };
}

function parseAction(
  root: string,
  raw: unknown,
  validateExecutable: ExecutableValidator,
): PluginMenuAction | string {
  if (!isRecord(raw)) return "not an object";
  if (typeof raw.id !== "string" || !ITEM_ID.test(raw.id))
    return "id must match ^[a-z0-9][a-z0-9_-]{0,15}$";
  const label = parseLocalized(raw.label);
  if (!label) return "label must be a non-empty string or { en, ru? }";
  if (typeof raw.kind !== "string" || !ACTION_KINDS.has(raw.kind))
    return 'kind must be "command" or "auth-code"';
  const kind = raw.kind as "command" | "auth-code";
  const bounds =
    kind === "auth-code"
      ? { min: MIN_AUTH_TIMEOUT_MS, max: MAX_AUTH_TIMEOUT_MS }
      : { min: MIN_CMD_TIMEOUT_MS, max: MAX_CMD_TIMEOUT_MS };
  const cmd = parseCommand(
    root,
    {
      command: raw.command,
      ...(raw.args !== undefined ? { args: raw.args } : {}),
      ...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs } : {}),
    },
    validateExecutable,
    bounds,
  );
  if (typeof cmd === "string") return cmd;

  let style: PluginMenuActionStyle | undefined;
  if (raw.style !== undefined) {
    if (typeof raw.style !== "string" || !ACTION_STYLES.has(raw.style))
      return 'style must be "default", "primary", "success" or "danger"';
    style = raw.style as PluginMenuActionStyle;
  }

  let prompt: LocalizedText | undefined;
  if (raw.prompt !== undefined) {
    const parsed = parseLocalized(raw.prompt);
    if (!parsed) return "prompt must be a non-empty string or { en, ru? }";
    prompt = parsed;
  }

  return {
    id: raw.id,
    label,
    kind,
    command: cmd.command,
    ...(cmd.args ? { args: cmd.args } : {}),
    ...(cmd.timeoutMs !== undefined ? { timeoutMs: cmd.timeoutMs } : {}),
    ...(style ? { style } : {}),
    ...(prompt ? { prompt } : {}),
  };
}

/**
 * Разобрать `sh.iva/menu.json`. Возвращает `PluginMenu` или `null` при фатальной ошибке
 * (не JSON, неверный `$schema`, неизвестное поле верхнего уровня). Битые отдельные поля
 * или действия пропускаются с диагностикой — остальные продолжают работать.
 */
export function parsePluginMenu(
  root: string,
  raw: unknown,
  validateExecutable: ExecutableValidator,
  diagnostics: string[],
  label = `sh.iva/${PLUGIN_MENU_FILE}`,
): PluginMenu | null {
  const skip = (why: string): null => {
    diagnostics.push(`${label}: ${why}; menu component skipped`);
    return null;
  };
  if (!isRecord(raw)) return skip("not a JSON object");
  if (raw.$schema !== undefined && raw.$schema !== PLUGIN_MENU_SCHEMA_URL)
    return skip(`$schema must be ${JSON.stringify(PLUGIN_MENU_SCHEMA_URL)}`);
  const unknown = Object.keys(raw).find((key) => !ROOT_FIELDS.has(key));
  if (unknown !== undefined)
    return skip(`unknown top-level field ${JSON.stringify(unknown)}`);

  let title: LocalizedText | undefined;
  if (raw.title !== undefined) {
    const parsed = parseLocalized(raw.title);
    if (!parsed) diagnostics.push(`${label}: title invalid; ignored`);
    else title = parsed;
  }

  let summary: LocalizedText | undefined;
  if (raw.summary !== undefined) {
    const parsed = parseLocalized(raw.summary);
    if (!parsed) diagnostics.push(`${label}: summary invalid; ignored`);
    else summary = parsed;
  }

  let status: PluginMenuCommand | undefined;
  if (raw.status !== undefined) {
    const parsed = parseCommand(root, raw.status, validateExecutable, {
      min: MIN_CMD_TIMEOUT_MS,
      max: MAX_CMD_TIMEOUT_MS,
    });
    if (typeof parsed === "string")
      diagnostics.push(`${label}: status skipped: ${parsed}`);
    else status = parsed;
  }

  const fields: PluginMenuField[] = [];
  if (raw.fields !== undefined) {
    if (!Array.isArray(raw.fields)) {
      diagnostics.push(`${label}: fields must be an array; ignored`);
    } else {
      const seenIds = new Set<string>();
      for (const [index, entry] of raw.fields.slice(0, MAX_FIELDS).entries()) {
        const parsed = parseField(root, entry, validateExecutable);
        if (typeof parsed === "string") {
          diagnostics.push(`${label}: fields[${index}] skipped: ${parsed}`);
          continue;
        }
        if (seenIds.has(parsed.id)) {
          diagnostics.push(
            `${label}: fields[${index}] skipped: duplicate id ${JSON.stringify(parsed.id)}`,
          );
          continue;
        }
        seenIds.add(parsed.id);
        fields.push(parsed);
      }
      if (raw.fields.length > MAX_FIELDS)
        diagnostics.push(`${label}: fields truncated to ${MAX_FIELDS}`);
    }
  }

  const actions: PluginMenuAction[] = [];
  if (raw.actions !== undefined) {
    if (!Array.isArray(raw.actions)) {
      diagnostics.push(`${label}: actions must be an array; ignored`);
    } else {
      const seenIds = new Set<string>();
      for (const [index, entry] of raw.actions.slice(0, MAX_ACTIONS).entries()) {
        const parsed = parseAction(root, entry, validateExecutable);
        if (typeof parsed === "string") {
          diagnostics.push(`${label}: actions[${index}] skipped: ${parsed}`);
          continue;
        }
        if (seenIds.has(parsed.id)) {
          diagnostics.push(
            `${label}: actions[${index}] skipped: duplicate id ${JSON.stringify(parsed.id)}`,
          );
          continue;
        }
        seenIds.add(parsed.id);
        actions.push(parsed);
      }
      if (raw.actions.length > MAX_ACTIONS)
        diagnostics.push(`${label}: actions truncated to ${MAX_ACTIONS}`);
    }
  }

  return {
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(status ? { status } : {}),
    fields,
    actions,
  };
}

/** Список команд, которые `sh.iva/menu.json` может запускать (для показа до `trust`). */
export function menuCommandLines(menu: PluginMenu | null | undefined): string[] {
  if (!menu) return [];
  const lines: string[] = [];
  if (menu.status) {
    lines.push(
      `menu status: ${[menu.status.command, ...(menu.status.args ?? [])].join(" ")}`,
    );
  }
  for (const field of menu.fields) {
    if (field.type === "select" && field.optionsCommand) {
      lines.push(
        `menu field ${field.id}: ${[field.optionsCommand.command, ...(field.optionsCommand.args ?? [])].join(" ")}`,
      );
    }
  }
  for (const action of menu.actions) {
    lines.push(
      `menu action ${action.id}: ${[action.command, ...(action.args ?? [])].join(" ")}`,
    );
  }
  return lines;
}
