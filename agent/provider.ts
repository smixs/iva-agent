import {
  resolveOpenCodeProtocol,
  type OpenCodeProtocol,
} from "@iva/opencode-protocol";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  APICallError,
  wrapLanguageModel,
  type LanguageModelMiddleware,
} from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  imageMediaType,
  imageRefsIn,
  MAX_ATTACHED_IMAGES,
  MAX_ATTACHED_IMAGE_BYTES,
  MAX_IMAGE_BYTES,
} from "./lib/attachment-ref.ts";
import { resolveAttachmentPath } from "./lib/telegram-media-cache.ts";
import { makeClaudeCliModel } from "./lib/claude-cli.ts";
import {
  makeAntigravityAcpModel,
  type AcpMcpServer,
  type AcpPermissionProfile,
  type AcpThinkingEffort,
} from "./lib/antigravity-acp.ts";
import { dataDir, resolveDataDir } from "./lib/data-dir.ts";
import { readPluginEnv } from "./lib/plugin-config.ts";
import { expandPluginPlaceholders, readPlugin } from "./lib/plugin-reader.ts";
import {
  pluginDataDir,
  pluginMode,
  pluginRoot,
  readPluginsState,
} from "./lib/plugin-store.ts";
import {
  CODEX_BASE_URL,
  codexAuthHeaders,
  forceRefreshAccessToken,
} from "./lib/codex-auth.ts";
import { providerContextWindow } from "../packages/context-window/index.ts";
import {
  MODEL_PROVIDERS,
  REPLAY_REASONING_VARS,
  resolveModelProvider,
  type ModelProviderName,
} from "./lib/model-provider.ts";
import { CANONICAL_REASONING_EFFORTS as EFFORTS } from "../packages/reasoning-levels/index.ts";
import { toolNameWireMiddleware } from "./lib/tool-wire-name.ts";
import { repeatGuardMiddleware } from "./lib/repeat-guard.ts";
import { generateViaStream } from "./lib/generate-via-stream.ts";
import { compactionUsageMiddleware, type UsageLabel } from "./lib/usage-tap.ts";
import { isRecord } from "../packages/guards/index.ts";
import { getActiveBrokerEnv } from "eve/core/tool-loop";
import { compactionThreshold } from "./lib/compaction.ts";

type WrappableModel = Parameters<typeof wrapLanguageModel>[0]["model"];
type ModelStreamPart =
  Awaited<
    ReturnType<ReturnType<typeof wrapLanguageModel>["doStream"]>
  >["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

// Единый источник конфигурации провайдера модели. Имя, текстовую и vision-модель выбирает
// resolveModelProvider — раз при старте и одинаково для рантайма и учёта расхода; неизвестное
// MODEL_PROVIDER валит загрузку модуля здесь же, до первого запроса к провайдеру.
// ollama/opencode/openrouter — OpenAI-совместимы (chat/completions, статичный ключ из .env).
// codex — личная подписка OpenAI (ChatGPT): Responses API + OAuth-токен (data/codex-auth.json,
// `iva login`). claude — подписка Claude Pro/Max через установленный Claude Code CLI: ни
// адреса, ни ключа, ход уходит процессу `claude` (agent/lib/claude-cli.ts).
// custom — тот же OpenAI-совместимый провод, но адрес задаёт владелец
// (CUSTOM_BASE_URL): чужой прокси, vLLM, LiteLLM, вендорская подписка. Имена моделей и их
// дефолты живут в agent/lib/model-provider.ts (там же и переменные *_VISION_MODEL); здесь
// остаётся то, что из .env не задаётся ни у кого: адрес и ключ. Окно задаёт общий packages/context-window.
const selected = resolveModelProvider();
const PROVIDER = selected.name;

// Читается ровно в одном месте — PROVIDERS[PROVIDER] ниже, поэтому запись выбранного
// провайдера в поле соседа невозможна. satisfies держит таблицу полной.
const PROVIDERS = {
  ollama: {
    // OLLAMA_BASE_URL — не пользовательская настройка, а шов для тестов: replica-смоук
    // подставляет сюда локальный mock-провайдер (scripts/lib/mock-openai-server.ts).
    baseURL: process.env.OLLAMA_BASE_URL ?? "https://ollama.com/v1",
    apiKey: process.env.OLLAMA_API_KEY,
  },
  opencode: {
    // Продукт переименован Zen → Go, но API живёт на легаси-пути /zen/ (у /go/v1 — 404).
    baseURL: "https://opencode.ai/zen/go/v1",
    apiKey: process.env.OPENCODE_API_KEY,
  },
  kimi: {
    baseURL: "https://api.kimi.com/coding/v1",
    apiKey: process.env.KIMI_API_KEY,
  },
  openrouter: {
    baseURL: "https://openrouter.ai/api/v1",
    apiKey: process.env.OPENROUTER_API_KEY,
  },
  codex: {
    baseURL: CODEX_BASE_URL,
    apiKey: undefined, // авторизация — OAuth-токен подписки, не статичный ключ (см. codexFetch)
  },
  claude: {
    // Адрес никто не открывает: модель — процесс `claude`, и строка называет вендора в
    // журнале и в провайдер-опциях. Ключа нет намеренно: авторизацию держит CLI (подписка
    // владельца), и ключ в .env увёл бы ход мимо подписки — agent/lib/claude-cli.ts такой
    // .env отвергает, а не молча берёт его.
    baseURL: "process://claude",
    apiKey: undefined,
  },
  antigravity: {
    // Официальный немодифицированный `agy acp` (ACP v1, ADR-0034): вход держит сам CLI
    // (`agy acp --login`), без OAuth-прокси и без ключа в .env.
    baseURL: "acp://antigravity",
    apiKey: undefined,
  },
  custom: {
    // Адрес целиком задаёт владелец, вместе с суффиксом вида /v1 — как у ollama
    // (https://ollama.com/v1). Хвостовой слэш срезаем: к адресу приклеивается /chat/completions.
    // Пустое значение ловится ниже: таблица строится целиком на загрузке модуля, и падать
    // на чужой переменной ей нельзя.
    baseURL: (process.env.CUSTOM_BASE_URL ?? "").trim().replace(/\/+$/, ""),
    // Ключ необязателен: локальный или self-hosted эндпоинт живёт без авторизации, и тогда
    // openai-compatible не ставит заголовок Authorization вовсе.
    apiKey: process.env.CUSTOM_API_KEY,
  },
} as const satisfies Record<
  ModelProviderName,
  {
    baseURL: string;
    apiKey: string | undefined;
  }
>;

export const providerName = PROVIDER;
export const providerConfig = {
  ...PROVIDERS[PROVIDER],
  contextWindow: providerContextWindow(PROVIDER, selected.model),
  textModel: selected.model,
  opencodeProtocol:
    selected.name === "opencode"
      ? resolveOpenCodeProtocol(process.env.OPENCODE_PROTOCOL)
      : undefined,
  opencodeVisionProtocol:
    selected.name === "opencode"
      ? resolveOpenCodeProtocol(
          process.env.OPENCODE_VISION_PROTOCOL,
          "OPENCODE_VISION_PROTOCOL",
        )
      : undefined,
  // Модель для картинок — из того же резолвера (переменные *_VISION_MODEL, дефолты там же).
  // У codex это та же текстовая модель: подписка мультимодальна.
  visionModel: selected.visionModel,
};

// Адрес чужого эндпоинта не угадывается: без него запрос ушёл бы в пустую строку и агент
// молчал бы, не назвав причину. Отказ здесь же, на загрузке модуля, — как у неизвестного
// MODEL_PROVIDER, и ровно тем же списком обязательных ключей ругается `iva doctor`.
if (providerName === "custom" && !providerConfig.baseURL)
  throw new Error(
    "MODEL_PROVIDER=custom requires CUSTOM_BASE_URL (OpenAI-compatible base, e.g. https://api.example.com/v1) — run: iva config",
  );

// --- OpenCode Go: что провайдер требует от клиента --------------------------------------------
// С сентября 2026 Go принимает запрос только от клиента, который (1) называет себя своим
// User-Agent, а не именем SDK, и (2) шлёт стабильный ID диалога в x-opencode-session. Без них
// каждый ход падает 4xx MissingSessionID (https://opencode.ai/docs/go/#where-can-i-use-it).
// ID диалога — sessionId eve: agent.ts получает его на session.started и строит модель под
// него. Там, где сессии нет (планировщик, vision-пробник, describeImage), идёт один ID на
// процесс: заголовок обязан быть всегда, пустой не уходит никогда. Остальным провайдерам
// заголовки не достаются — их провод остаётся ровно таким, каким был.
function readOwnVersion(): string {
  // От cwd, не от import.meta.url: authored-модули инлайнятся в кэш eve (см. lib/data-dir.ts).
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(process.cwd(), "package.json"), "utf8"),
    );
    if (isRecord(parsed) && typeof parsed.version === "string") {
      const version = parsed.version.trim();
      if (version.length > 0) return version;
    }
  } catch {
    /* версия нужна только для User-Agent — без неё ход не падает */
  }
  return "0";
}
export const IVA_USER_AGENT = `iva/${readOwnVersion()}`;
const PROCESS_SESSION_ID = `iva-${randomUUID()}`;

/**
 * ID диалога на проводе: sessionId eve как есть, без него — ID процесса. Им подписан
 * x-opencode-session у Go и prompt_cache_key у Codex.
 */
function wireSessionId(sessionId?: string): string {
  const id = (sessionId ?? "").trim();
  return id.length > 0 ? id : PROCESS_SESSION_ID;
}

/** Заголовки клиента для провайдера. Требует их только Go; остальным — ничего. */
export function providerRequestHeaders(
  sessionId?: string,
  provider: ModelProviderName = providerName,
): Record<string, string> | undefined {
  if (provider !== "opencode") return undefined;
  return {
    "x-opencode-session": wireSessionId(sessionId),
    "user-agent": IVA_USER_AGENT,
  };
}

/** Возвращает ли провайдер рассуждение прошлых шагов обратно модели. */
export function providerReplaysReasoning(
  provider: ModelProviderName = providerName,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const flag = REPLAY_REASONING_VARS[provider];
  if (flag !== undefined) return env[flag] === "1";
  if (!MODEL_PROVIDERS[provider].replaysReasoning) return false;
  if (provider !== "opencode") return true;
  const protocol =
    provider === providerName
      ? providerConfig.opencodeProtocol
      : resolveOpenCodeProtocol(env.OPENCODE_PROTOCOL);
  return protocol === "chat-completions";
}

function providerEndpoint(
  provider: ModelProviderName,
  env: NodeJS.ProcessEnv = process.env,
): { readonly baseURL: string; readonly apiKey: string | undefined } {
  if (provider === providerName) {
    return {
      baseURL: providerConfig.baseURL,
      apiKey: providerConfig.apiKey,
    };
  }
  switch (provider) {
    case "ollama":
      return {
        baseURL: env.OLLAMA_BASE_URL ?? "https://ollama.com/v1",
        apiKey: env.OLLAMA_API_KEY,
      };
    case "opencode":
      return {
        baseURL: "https://opencode.ai/zen/go/v1",
        apiKey: env.OPENCODE_API_KEY,
      };
    case "kimi":
      return { baseURL: PROVIDERS.kimi.baseURL, apiKey: env.KIMI_API_KEY };
    case "openrouter":
      return {
        baseURL: "https://openrouter.ai/api/v1",
        apiKey: env.OPENROUTER_API_KEY,
      };
    case "codex":
      return { baseURL: CODEX_BASE_URL, apiKey: undefined };
    case "claude":
      return { baseURL: "process://claude", apiKey: undefined };
    case "antigravity":
      return { baseURL: "process://antigravity", apiKey: undefined };
    case "custom":
      return {
        baseURL: (env.CUSTOM_BASE_URL ?? "").trim().replace(/\/+$/, ""),
        apiKey: env.CUSTOM_API_KEY,
      };
  }
}

// AI SDK ставит свой User-Agent (`ai/… ai-sdk/… runtime/node.js`) поверх заголовков
// провайдера — ровно то «имя SDK», которое Go отказывается принимать. Поэтому у Go свой
// fetch: имя клиента ставится в самом запросе, после SDK. ID диалога SDK не трогает,
// он едет обычными заголовками модели.
export const opencodeFetch: typeof fetch = (input, init) => {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  headers.set("user-agent", IVA_USER_AGENT);
  return fetch(input, { ...init, headers });
};

// THINKING_EFFORT (.env, пишут /model и /think в Telegram): reasoning-усилие модели.
// Codex получает его через providerOptions.openai.reasoningEffort ниже. Ollama Cloud
// и OpenCode Go говорят на OpenAI-compatible chat/completions; eve передаёт им
// provider-agnostic reasoning как reasoning_effort (см. compatibleThinkingEffort).
// Уровни — из общего каталога мастера, чтобы кнопки и рантайм не разъезжались.
const effortRaw = (process.env.THINKING_EFFORT ?? "").toLowerCase();
export const thinkingEffort = EFFORTS.includes(effortRaw)
  ? effortRaw
  : undefined;
const COMPATIBLE_EFFORTS = ["low", "medium", "high"] as const;
type CompatibleEffort = (typeof COMPATIBLE_EFFORTS)[number];
// CUSTOM_REASONING=1 (.env): владелец custom-эндпоинта подтверждает, что тот понимает
// reasoning_effort (Meta Model API, vLLM с reasoning-моделью). По умолчанию — не шлём.
const customReasoning =
  selected.name === "custom" && process.env.CUSTOM_REASONING === "1";
const kimiLevels = new Map<string, "low" | "high" | "max">([
  ["low", "low"],
  ["medium", "high"],
  ["high", "high"],
  ["xhigh", "max"],
  ["max", "max"],
]);
export const compatibleThinkingEffort: CompatibleEffort | "max" | undefined =
  selected.name === "kimi"
    ? selected.model === "kimi-for-coding-highspeed"
      ? undefined
      : kimiLevels.get(effortRaw)
    : (selected.compatibleReasoning || customReasoning) &&
        (COMPATIBLE_EFFORTS as readonly string[]).includes(effortRaw)
      ? (effortRaw as CompatibleEffort)
      : undefined;

// --- Codex (подписка ChatGPT): Responses API через @ai-sdk/openai ----------------------------
// Кастомный fetch: перед КАЖДЫМ запросом подставляет свежий Bearer + ChatGPT-Account-ID
// (getAccessToken рефрешит истёкший токен) и форсит store:false — бэкенд подписки stateless,
// историю eve шлёт целиком каждый ход. Тело патчим здесь же (точка правки, если бэкенд строже).
type CodexAuthExpiredError = Error & { code: "CODEX_AUTH_EXPIRED" };

function codexAuthExpiredError(cause?: unknown): CodexAuthExpiredError {
  return Object.assign(
    new Error(
      "Codex auth rejected (401 token_expired); run `iva login` to sign in again",
      cause === undefined ? undefined : { cause },
    ),
    { code: "CODEX_AUTH_EXPIRED" as const },
  );
}

function isCodexAuthFailureCode(value: unknown): boolean {
  return value === "token_expired" || value === "invalid_token";
}

async function isCodexAuthFailure(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  let text: string;
  try {
    text = await response.clone().text();
  } catch {
    return true;
  }
  if (text.trim().length === 0) return true;
  try {
    const body: unknown = JSON.parse(text);
    if (
      isRecord(body) &&
      (isCodexAuthFailureCode(body.code) ||
        isCodexAuthFailureCode(body.error) ||
        (isRecord(body.error) && isCodexAuthFailureCode(body.error.code)))
    )
      return true;
  } catch {
    /* не-JSON может всё ещё назвать код ошибки */
  }
  return /\b(?:token_expired|invalid_token)\b/u.test(text);
}

async function codexRequestHeaders(
  init: RequestInit | undefined,
): Promise<Headers> {
  const headers = new Headers(init?.headers);
  for (const [key, value] of Object.entries(await codexAuthHeaders()))
    headers.set(key, value);
  return headers;
}

const CODEX_TURN_STATE_LIMIT = 256;
const CODEX_TURN_STATE_TTL_MS = 30 * 60_000;
const codexTurnStateBySession = new Map<
  string,
  { readonly token: string; readonly savedAtMs: number }
>();

function rememberCodexTurnState(
  sessionKey: string | null,
  response: Response,
  nowMs = Date.now(),
): void {
  if (!sessionKey) return;
  if (response.status >= 400) {
    // Drop stale sticky routing token on any HTTP error so retries re-route cleanly.
    codexTurnStateBySession.delete(sessionKey);
    return;
  }
  const turnState = response.headers.get("x-codex-turn-state")?.trim();
  if (!turnState) return;
  // Move key to the end (LRU eviction above CODEX_TURN_STATE_LIMIT).
  codexTurnStateBySession.delete(sessionKey);
  codexTurnStateBySession.set(sessionKey, { token: turnState, savedAtMs: nowMs });
  if (codexTurnStateBySession.size > CODEX_TURN_STATE_LIMIT) {
    const oldest = codexTurnStateBySession.keys().next().value;
    if (oldest !== undefined) codexTurnStateBySession.delete(oldest);
  }
}

/**
 * Приклеить заголовки кэш-роутинга Codex-бэкенда (`session_id` + sticky `x-codex-turn-state`).
 * Проверено 2026-12-16 на `gpt-6.3-astra`: без HTTP-заголовка `session_id` бэкенд
 * `chatgpt.com/backend-api/codex/responses` всегда возвращает `cached_tokens: 0` даже при
 * `prompt_cache_key` в JSON-теле; с `session_id` + `x-codex-turn-state` кэш работает (~99%).
 */
export function applyCodexCacheRoutingHeaders(
  headers: Headers,
  sessionKey: string | null,
  nowMs = Date.now(),
): void {
  if (!sessionKey) return;
  headers.set("session_id", sessionKey);
  const entry = codexTurnStateBySession.get(sessionKey);
  if (!entry) return;
  if (nowMs - entry.savedAtMs > CODEX_TURN_STATE_TTL_MS) {
    codexTurnStateBySession.delete(sessionKey);
    return;
  }
  headers.set("x-codex-turn-state", entry.token);
}

/** Сброс таблицы sticky turn-state (для тестов). */
export function clearCodexTurnStateCache(): void {
  codexTurnStateBySession.clear();
}

export const codexFetch: typeof fetch = async (input, init) => {
  let headers = await codexRequestHeaders(init);
  let body = init?.body;
  let cacheSessionKey: string | null = null;
  if (
    typeof body === "string" &&
    String((input as Request).url ?? input).endsWith("/responses")
  ) {
    try {
      const j: unknown = JSON.parse(body);
      if (!isRecord(j)) throw new TypeError("Responses body is not an object");
      if (typeof j.prompt_cache_key === "string" && j.prompt_cache_key.trim().length > 0) {
        cacheSessionKey = j.prompt_cache_key.trim();
      }
      j.store = false;
      delete j.previous_response_id;
      // eve 0.47+ инжектит это поле для моделей openai/*, приватный бэкенд подписки его не понимает
      // и отвечает 400.
      delete j.safety_identifier;
      // store:false → бэкенд ничего не персистит, поэтому любой server-side id в input — это эхо
      // прошлого ответа, которого на сервере уже нет: item_reference (ссылка без контента) и даже
      // echoed id у инлайн-item ловят "Item '<id>' not found. Items are not persisted...".
      // Контент истории уже инлайнится целиком (store:false задан на этапе сборки тела, см.
      // codexProviderOptions), поэтому ссылки режем, а id-эхо у остальных item'ов вычищаем.
      const input = j.input;
      if (Array.isArray(input)) {
        const filteredInput = input.filter(
          (item) => !isRecord(item) || item.type !== "item_reference",
        );
        for (const item of filteredInput) if (isRecord(item)) delete item.id;
        j.input = filteredInput;
      }
      body = JSON.stringify(j);
    } catch {
      /* не JSON — не трогаем */
    }
  }
  applyCodexCacheRoutingHeaders(headers, cacheSessionKey);
  const response = await fetch(input, { ...init, headers, body });
  rememberCodexTurnState(cacheSessionKey, response);
  if (typeof body !== "string" || !(await isCodexAuthFailure(response)))
    return response;

  try {
    await forceRefreshAccessToken();
    headers = await codexRequestHeaders(init);
    applyCodexCacheRoutingHeaders(headers, cacheSessionKey);
  } catch (cause) {
    throw codexAuthExpiredError(cause);
  }

  const retry = await fetch(input, { ...init, headers, body });
  rememberCodexTurnState(cacheSessionKey, retry);
  if (retry.status === 401) throw codexAuthExpiredError();
  return retry;
};

// Провайдер-опции codex на этапе СБОРКИ тела (не пост-фактум в codexFetch): store:false
// и reasoning-усилие из THINKING_EFFORT по умолчанию; явные опции вызова сильнее.
// store:false: без него @ai-sdk/openai берёт store:true по умолчанию и реплеит прошлые ответы
// ассистента как item_reference (голая ссылка на msg_-item, без контента); codexFetch затем
// ставит store:false — и stateless-бэкенд подписки не находит item → сессия падает со второго
// запроса ("Item ... not found. Items are not persisted when store is set to false").
// store:false заставляет SDK инлайнить историю целиком.
// reasoningSummary:null гасит побочный эффект SDK: при заданном reasoningEffort он сам
// добавляет summary:"detailed" в reasoning-блок. Summary нам не нужен (обратно модели едет
// encrypted_content, владельцу рассуждение не показывается), а лишний параметр — лишний шанс
// на 400 от бэкенда.
// forceReasoning:true: SDK решает «рассуждающая ли модель» по префиксу id (o1/o3/gpt-5…) и
// для незнакомой серии молча выбрасывает reasoningEffort ("not supported for non-reasoning
// models"), шлёт system вместо developer и не просит reasoning.encrypted_content. Живой
// прогон 23.09.2026: gpt-6-sol и gpt-6-luna уходили без reasoning. Все модели подписки
// рассуждающие (у каждой supported_reasoning_levels в /models), поэтому флаг общий.
// strict:false на каждом инструменте - явно, как Hermes в своём Codex-адаптере. AI SDK поле
// не шлёт, а Responses API без него включает строгий режим сам: тогда все поля схемы
// обязательны, и модель забивает необязательные мусором (живой прогон 13.09.2026:
// luna слала в remind `cron: ":"`, `id: ":? "`, получала «give exactly one of at or cron»
// и повторяла это 33 раза, пока висело «Работаю»).
// promptCacheKey (в теле prompt_cache_key) — ID диалога, как у Codex CLI: бэкенд по нему
// ведёт шаги одного диалога к одному кэшу, и префикс прошлого шага читается из кэша. Без
// ключа соседние шаги попадали в кэш через раз. Без сессии ключ — ID процесса (wireSessionId).
// wrapGenerate: бэкенд подписки принимает только stream:true, на запрос без стрима отвечает
// 400. generateText (пересказ истории eve между ходами и страховка внутри хода, declared nodes)
// поэтому идёт стримом, ответ собирается в результат doGenerate (generateViaStream).
// doGenerate у codex не вызывается никогда. Внутренний doStream идёт мимо
// modelFirstChunkDeadlineMiddleware из makeTextModel, поэтому срок первой части тот же,
// вызовом его wrapStream.
export function codexProviderOptions(
  sessionId?: string,
): LanguageModelMiddleware {
  const promptCacheKey = wireSessionId(sessionId);
  return {
    transformParams: ({ params }) =>
      Promise.resolve({
        ...params,
        tools: params.tools?.map((tool) =>
          tool.type === "function" ? { ...tool, strict: false } : tool,
        ),
        providerOptions: {
          ...params.providerOptions,
          openai: {
            ...(thinkingEffort
              ? { reasoningEffort: thinkingEffort, reasoningSummary: null }
              : {}),
            ...params.providerOptions?.openai,
            store: false,
            forceReasoning: true,
            promptCacheKey,
          },
        },
      }),
    wrapGenerate: (options) =>
      generateViaStream(
        () => modelFirstChunkDeadlineMiddleware.wrapStream!(options),
        options.params.abortSignal,
      ),
  };
}

/**
 * Строит Codex-модель (Responses API подписки). Общая для agent.ts и vision.ts; sessionId —
 * ключ кэша промпта (см. codexProviderOptions).
 */
export function makeCodexModel(
  model: string = providerConfig.textModel,
  sessionId?: string,
) {
  const openai = createOpenAI({
    baseURL: CODEX_BASE_URL,
    apiKey: "chatgpt-subscription",
    fetch: codexFetch,
  });
  return wrapLanguageModel({
    model: openai.responses(model),
    middleware: codexProviderOptions(sessionId),
  });
}

// --- Картинки из Vault → в запрос модели ----------------------------------------------------
// Модель чата, которая сама видит картинки, получает пиксели, а не пересказ vision-модели.
// В тексте хода едет путь (`vault/attachments/<дата>/<файл>`), а байты по нему дочитывает
// этот middleware и дописывает file-part в то же user-сообщение.
//
// ГДЕ ИСКАТЬ ССЫЛКУ: строки `context`, которые канал вернул из onMessage, eve кладёт
// КАЖДУЮ отдельным сообщением с role "user" — перед сообщением владельца
// (eve/dist/src/harness/tool-loop.js: `for(let e of I.context) z.push({content:e,role:"user"})`).
// Поэтому смотрим все user-сообщения промпта, а не только последнее.
//
// ИНВАРИАНТ: история хода на диске остаётся текстом. Байты живут ровно в одном запросе —
// в сессии и в Vault лежит путь, поэтому реплей истории не тащит за собой base64.
// Промпт в том виде, в каком его видит middleware: спека провайдера, не пользовательская
// форма сообщений. Берём из самого типа middleware, чтобы не тянуть @ai-sdk/provider.
type ModelPrompt = Parameters<
  NonNullable<LanguageModelMiddleware["transformParams"]>
>[0]["params"]["prompt"];
type ModelMessage = ModelPrompt[number];

function isUserMessage(
  message: ModelMessage,
): message is Extract<ModelMessage, { role: "user" }> {
  return (
    isRecord(message) &&
    message.role === "user" &&
    Array.isArray(message.content)
  );
}

function imageRefsInMessage(
  message: Extract<ModelMessage, { role: "user" }>,
): string[] {
  const refs: string[] = [];
  for (const part of message.content) {
    if (part?.type !== "text") continue;
    for (const rel of imageRefsIn(part.text))
      if (!refs.includes(rel)) refs.push(rel);
  }
  return refs;
}

function readVaultImage(rel: string): Uint8Array {
  // Путь на диске собирает и проверяет резолвер кэша медиа — единственное место, где
  // rel-путь вложения превращается в абсолютный, с проверкой границ vault/attachments.
  const path = resolveAttachmentPath(rel);
  if (!path) throw new Error(`вложение недоступно: ${rel}`);
  const file = readFileSync(path);
  return new Uint8Array(file.buffer, file.byteOffset, file.byteLength);
}

/**
 * Дописывает картинки Vault в user-сообщения промпта. Файлы читает readImage, поэтому
 * ядро проверяется без файловой системы.
 *
 * Едут ПОСЛЕДНИЕ MAX_ATTACHED_IMAGES ссылок промпта (по последнему упоминанию каждой) и
 * только пока хватает бюджета байтов — почему потолок обязателен, написано в
 * agent/lib/attachment-ref.ts. Что не поместилось, остаётся в ходе путём, и каждая такая
 * картинка называет себя строкой в журнале.
 */
export function attachVaultImages(
  prompt: ModelPrompt,
  { readImage }: { readImage: (rel: string) => Uint8Array },
): ModelPrompt {
  if (!Array.isArray(prompt)) return prompt;
  const mentions: { index: number; rel: string }[] = [];
  prompt.forEach((message, index) => {
    if (!isUserMessage(message)) return;
    for (const rel of imageRefsInMessage(message)) {
      // Дедуп по последнему упоминанию: пересланная заново картинка считается свежей.
      const seen = mentions.findIndex((mention) => mention.rel === rel);
      if (seen >= 0) mentions.splice(seen, 1);
      mentions.push({ index, rel });
    }
  });

  const files = new Map<
    number,
    Extract<ModelMessage, { role: "user" }>["content"]
  >();
  // Что не влезло в счётчик — называем поимённо: молчаливая пропажа кадра из альбома
  // выглядит как «Ива не увидела картинку» и не объясняется ничем.
  for (const { rel } of mentions.slice(0, -MAX_ATTACHED_IMAGES))
    console.error(
      `[vision] картинок в промпте больше ${MAX_ATTACHED_IMAGES}, ${rel} не прикладываю`,
    );

  // От свежих к старым: бюджет достаётся последней картинке, а не первой.
  const queue = mentions.slice(-MAX_ATTACHED_IMAGES).reverse();
  let budget = MAX_ATTACHED_IMAGE_BYTES;
  for (const [position, { index, rel }] of queue.entries()) {
    const mediaType = imageMediaType(rel);
    if (!mediaType) continue;
    let data: Uint8Array;
    try {
      data = readImage(rel);
    } catch (error) {
      // Файла нет или он не читается — ход важнее картинки, идём без неё.
      console.error(`[vision] картинку ${rel} из Vault не прочитал:`, error);
      continue;
    }
    if (data.byteLength === 0 || data.byteLength > MAX_IMAGE_BYTES) {
      console.error(
        data.byteLength === 0
          ? `[vision] картинка ${rel} пустая, иду без неё`
          : `[vision] картинка ${rel} больше потолка, иду без неё`,
      );
      continue;
    }
    if (data.byteLength > budget) {
      // Дальше только более старые картинки: режем хвост целиком, чтобы выбор не зависел
      // от того, чей размер удачно совпал с остатком бюджета.
      for (const rest of queue.slice(position))
        console.error(
          `[vision] бюджет картинок исчерпан, ${rest.rel} не прикладываю`,
        );
      break;
    }
    budget -= data.byteLength;
    const attached = files.get(index) ?? [];
    // Тегированная форма обязательна: плоское `data: bytes` провайдеры спецификации v4
    // сериализуют в null и получают ошибку вместо картинки. filename провайдеры для
    // картинок не читают — не шлём.
    attached.unshift({ type: "file", mediaType, data: { type: "data", data } });
    files.set(index, attached);
  }
  if (files.size === 0) return prompt;
  return prompt.map((message, index) => {
    const attached = files.get(index);
    if (!attached || !isUserMessage(message)) return message;
    return { ...message, content: [...message.content, ...attached] };
  });
}

/**
 * Прикладывает картинки Vault к промпту. Предикат «текстовая модель видит картинки»
 * приходит параметром, а не импортом `vision.ts`: vision сам зовёт `makeTextModel()`
 * для пробника, и этот импорт замыкал цикл provider ↔ vision. Форма — как у эффектов
 * telegram-media: потребитель (agent.ts, declared nodes, vision) отдаёт свою реализацию.
 */
export type ImageCapability = () => Promise<boolean>;

export function attachImagesMiddleware(
  chatModelSeesImages: ImageCapability,
): LanguageModelMiddleware {
  return {
    async transformParams({ params }) {
      // Ссылки ищем ДО пробника: ход без картинок не будит сеть, и сам пробник (он идёт
      // через makeTextModel, то есть через этот же middleware) не ждёт собственного вердикта.
      if (!Array.isArray(params.prompt)) return params;
      const hasRefs = params.prompt.some(
        (message) =>
          isUserMessage(message) && imageRefsInMessage(message).length > 0,
      );
      if (!hasRefs) return params;
      if (!(await chatModelSeesImages())) return params;
      return {
        ...params,
        prompt: attachVaultImages(params.prompt, { readImage: readVaultImage }),
      };
    },
  };
}

// Silent provider streams can keep a turn open indefinitely.
// Remove when eve forwards ai SDK `timeout.firstChunkMs` to ToolLoopAgent (vercel/ai#17315 added the option; no eve issue yet).
export const MODEL_FIRST_CHUNK_TIMEOUT_MS = 90_000;

const CONTENT_BEARING_STREAM_PART_TYPES = new Set([
  "text-delta",
  "reasoning-delta",
  "tool-input-delta",
  "tool-call",
  "tool-input-start",
  "text-start",
  "reasoning-start",
  "file",
  "source",
]);

type ModelFirstChunkTimeoutError = Error & {
  code: "MODEL_FIRST_CHUNK_TIMEOUT";
};

function makeModelFirstChunkTimeoutError(): ModelFirstChunkTimeoutError {
  return Object.assign(
    new Error(
      `Model produced no output for ${MODEL_FIRST_CHUNK_TIMEOUT_MS / 1_000}s`,
    ),
    { code: "MODEL_FIRST_CHUNK_TIMEOUT" as const },
  );
}

export const modelFirstChunkDeadlineMiddleware: LanguageModelMiddleware = {
  async wrapStream({ model, params }) {
    const timeoutError = makeModelFirstChunkTimeoutError();
    const timeoutController = new AbortController();
    const abortSignal = params.abortSignal
      ? AbortSignal.any([params.abortSignal, timeoutController.signal])
      : timeoutController.signal;
    let outputController:
      ReadableStreamDefaultController<ModelStreamPart> | undefined;
    let cancelProviderStream: (reason?: unknown) => Promise<void> = () =>
      Promise.resolve();
    let ended = false;
    let timedOut = false;
    let rejectDeadline: (reason: unknown) => void = () => undefined;

    const deadlineReached = new Promise<never>((_resolve, reject) => {
      rejectDeadline = reject;
    });
    const clearDeadline = () => {
      clearTimeout(deadline);
      params.abortSignal?.removeEventListener("abort", clearDeadline);
    };
    const deadline = setTimeout(() => {
      if (ended) return;
      ended = true;
      timedOut = true;
      timeoutController.abort(timeoutError);
      outputController?.error(timeoutError);
      void cancelProviderStream(timeoutError).catch(() => undefined);
      rejectDeadline(timeoutError);
    }, MODEL_FIRST_CHUNK_TIMEOUT_MS);

    if (params.abortSignal?.aborted) clearDeadline();
    else
      params.abortSignal?.addEventListener("abort", clearDeadline, {
        once: true,
      });

    const providerResult = model.doStream({ ...params, abortSignal });
    let result: Awaited<typeof providerResult>;
    try {
      result = await Promise.race([providerResult, deadlineReached]);
    } catch (error) {
      clearDeadline();
      if (timedOut) {
        void providerResult.then(
          ({ stream }) => stream.cancel(timeoutError).catch(() => undefined),
          () => undefined,
        );
      }
      throw error;
    }

    const { stream, ...rest } = result;
    const reader = stream.getReader();
    cancelProviderStream = (reason) => reader.cancel(reason);

    return {
      ...rest,
      stream: new ReadableStream<ModelStreamPart>({
        start(controller) {
          outputController = controller;
          void (async () => {
            try {
              for (;;) {
                const part = await reader.read();
                if (ended) return;
                if (part.done) {
                  ended = true;
                  clearDeadline();
                  controller.close();
                  return;
                }
                if (CONTENT_BEARING_STREAM_PART_TYPES.has(part.value.type))
                  clearDeadline();
                controller.enqueue(part.value);
              }
            } catch (error) {
              if (ended) return;
              ended = true;
              clearDeadline();
              controller.error(error);
            }
          })();
        },
        cancel(reason) {
          ended = true;
          clearDeadline();
          return reader.cancel(reason);
        },
      }),
    };
  },
};

// --- Схема инструмента, которую провайдер не принимает --------------------------------------
// OpenAI (codex) отвергает ВЕСЬ запрос, если у любого инструмента в `pattern` стоит lookaround:
// «Invalid JSON schema: regex lookaround is not supported. Found at $.properties.….pattern»,
// 400, `param: tools` (пакет пользователя 13.09.2026: календарный инструмент с полем attendees, источник в пакете не различим - личный слой data/custom или подключение;
// ход умирал до первого слова модели). Инструменты приходят откуда угодно - плагины,
// подключения eve, свои - а граница с провайдером одна, эта. Как у Hermes (issue #42631):
// отказ по схеме = вырезать такие `pattern` из инструментов ЭТОГО запроса и повторить один раз.
// Остальная схема, включая описание поля, остаётся: модель по-прежнему видит, что от неё ждут.
const LOOKAROUND_PATTERN = /\(\?<?[=!]/u;

/** Копия схемы без `pattern` с lookaround на любой глубине; `dropped` считает вырезанные. */
export function withoutLookaroundPatterns(
  schema: unknown,
  dropped = { count: 0 },
): unknown {
  if (Array.isArray(schema))
    return schema.map((item) => withoutLookaroundPatterns(item, dropped));
  if (!isRecord(schema)) return schema;
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (
      key === "pattern" &&
      typeof value === "string" &&
      LOOKAROUND_PATTERN.test(value)
    ) {
      dropped.count++;
      continue;
    }
    copy[key] = withoutLookaroundPatterns(value, dropped);
  }
  return copy;
}

export function isToolSchemaRejection(error: unknown): boolean {
  return (
    APICallError.isInstance(error) &&
    error.statusCode === 400 &&
    /invalid[ _-]?json[ _-]?schema/iu.test(error.message)
  );
}

export const toolSchemaRetryMiddleware: LanguageModelMiddleware = {
  async wrapStream({ doStream, model, params }) {
    try {
      return await doStream();
    } catch (error) {
      if (!isToolSchemaRejection(error) || !params.tools?.length) throw error;
      const dropped = { count: 0 };
      const tools = params.tools.map((tool) =>
        tool.type === "function"
          ? {
              ...tool,
              inputSchema: withoutLookaroundPatterns(
                tool.inputSchema,
                dropped,
              ) as typeof tool.inputSchema,
            }
          : tool,
      );
      if (dropped.count === 0) throw error; // не та схема: чинить нечего, ошибка наружу
      console.error(
        `[provider] the provider rejected a tool schema; retrying without ${dropped.count} regex pattern(s) with lookaround`,
      );
      return model.doStream({ ...params, tools });
    }
  },
};

// --- Соседние user-сообщения ------------------------------------------------------------------
// Строка времени (agent/instructions/now.ts) приходит user-сообщением перед вводом владельца, и
// eve их не склеивает. Часть chat-шаблонов (vLLM, llama.cpp) отвергает две реплики одной роли
// подряд, поэтому граница с провайдером отдаёт их одним сообщением: всем вендорам, одним правилом.
type UserMessage = Extract<ModelMessage, { role: "user" }>;

function mergeUserMessages(first: UserMessage, next: UserMessage): UserMessage {
  const content: UserMessage["content"] = [];
  for (const part of [...first.content, ...next.content]) {
    const previous = content.at(-1);
    if (part.type === "text" && previous?.type === "text")
      content[content.length - 1] = {
        ...previous,
        text: `${previous.text}\n\n${part.text}`,
      };
    else content.push(part);
  }
  return { role: "user", content };
}

function withAdjacentUserMessagesMerged(prompt: ModelPrompt): ModelPrompt {
  const merged: ModelMessage[] = [];
  for (const message of prompt) {
    const last = merged.at(-1);
    if (message.role === "user" && last?.role === "user")
      merged[merged.length - 1] = mergeUserMessages(last, message);
    else merged.push(message);
  }
  return merged;
}

const adjacentUserMessagesMiddleware: LanguageModelMiddleware = {
  transformParams({ params }) {
    return Promise.resolve({
      ...params,
      prompt: withAdjacentUserMessagesMerged(params.prompt),
    });
  },
};

// prettier-ignore
const liveWireObserver = (model: string): LanguageModelMiddleware => ({
  specificationVersion: "v4", transformParams({ params, type }) {
    if (type === "stream") console.log("LIVE_HELPER_WIRE " + JSON.stringify({ model, tools: params.tools?.length ?? 0, hash: createHash("sha256").update(JSON.stringify(params.tools ?? [])).digest("hex"), helperBlock: params.prompt.some(m => m.role === "system" && m.content.includes("You are a background helper of Iva;")) }));
    return Promise.resolve(params);
  },
});
/**
 * Текстовая модель выбранного провайдера (по умолчанию активный провайдер Ивы,
 * для хода коллеги — любой провайдер из MODEL_PROVIDER_NAMES).
 */
export function makeTextModel(options: {
  provider?: ModelProviderName;
  model?: string;
  sessionId?: string;
  chatModelSeesImages: ImageCapability;
  // Чей шаг ведёт модель: расход компактации eve уходит в usage.jsonl под этим ходом.
  usage?: UsageLabel;
  env?: NodeJS.ProcessEnv;
}) {
  const targetProvider = options.provider ?? providerName;
  const targetModel = options.model ?? providerConfig.textModel;
  const model = wrapLanguageModel({
    model: makeBareTextModel(
      targetModel,
      options.sessionId,
      options.usage,
      targetProvider,
      options.env,
    ),
    middleware: [
      repeatGuardMiddleware,
      attachImagesMiddleware(options.chatModelSeesImages),
      toolSchemaRetryMiddleware,
      ...(targetProvider === "claude" || targetProvider === "antigravity"
        ? []
        : [modelFirstChunkDeadlineMiddleware]),
      adjacentUserMessagesMiddleware,
      // Порядок свободен: кодирование идемпотентно, других читателей toolName в цепочке нет.
      toolNameWireMiddleware(MODEL_PROVIDERS[targetProvider].toolNameMax),
      compactionUsageMiddleware(options.usage, targetModel),
      // prettier-ignore
      ...(process.env.IVA_LIVE_WIRE === "1" ? [liveWireObserver(targetModel)] : []),
    ],
  });
  // Only the Codex route has a verified tool_choice=none wire contract.
  return Object.assign(model, {
    supportsToolChoiceNone: targetProvider === "codex",
  });
}

/** The same Go Responses factory serves text and an explicitly configured vision fallback. */
export function makeOpenCodeModel(
  model: string,
  protocol: OpenCodeProtocol,
  sessionId?: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const apiKey =
    env === process.env
      ? (PROVIDERS.opencode.apiKey ?? env.OPENCODE_API_KEY)
      : env.OPENCODE_API_KEY;
  if (!apiKey)
    throw new Error(
      "MODEL_PROVIDER=opencode requires OPENCODE_API_KEY — run: iva config",
    );
  const config = {
    baseURL: PROVIDERS.opencode.baseURL,
    apiKey,
    headers: providerRequestHeaders(sessionId, "opencode"),
    fetch: opencodeFetch,
  };
  return protocol === "responses"
    ? createOpenAI(config).responses(model)
    : createOpenAICompatible({
        ...config,
        name: "iva-opencode",
        includeUsage: true,
      })(model);
}

const ANTIGRAVITY_EFFORTS = new Set<AcpThinkingEffort>([
  "low",
  "medium",
  "high",
  "xhigh",
]);

function antigravityThinkingEffort(
  env: NodeJS.ProcessEnv,
): AcpThinkingEffort | undefined {
  const raw = (env.THINKING_EFFORT ?? "").trim().toLowerCase();
  if (raw === "max") return "xhigh";
  if (raw === "minimal") return "low";
  return ANTIGRAVITY_EFFORTS.has(raw as AcpThinkingEffort)
    ? (raw as AcpThinkingEffort)
    : undefined;
}

function antigravityPermissions(env: NodeJS.ProcessEnv): AcpPermissionProfile {
  const raw = (env.ANTIGRAVITY_PERMISSIONS ?? "autonomous")
    .trim()
    .toLowerCase();
  if (raw === "sandbox" || raw === "default") return raw;
  return "autonomous";
}

function foldConnectionPart(part: string): string {
  return part
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

const PLUGIN_PROXY_HEALTH_TIMEOUT_MS = 1_500;

async function isPluginProxyHealthy(port: number): Promise<boolean> {
  try {
    const answer = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(PLUGIN_PROXY_HEALTH_TIMEOUT_MS),
    });
    if (!answer.ok) return false;
    const body: unknown = await answer.json();
    return (
      typeof body === "object" && body !== null && "ok" in body && !!body.ok
    );
  } catch {
    return false;
  }
}

export async function resolveAntigravityMcpServers(
  env: NodeJS.ProcessEnv,
): Promise<AcpMcpServer[]> {
  const specs: AcpMcpServer[] = [];
  const pluginSpecs: AcpMcpServer[] = [];
  const excludedBrokerConnections: string[] = [];
  const root = process.cwd();
  const data = resolve(root, resolveDataDir(root, env.ASSISTANT_DATA_DIR));
  const rawVault = (env.ASSISTANT_VAULT_DIR ?? "").trim();
  const vault = resolve(root, rawVault || "vault");

  try {
    const state = await readPluginsState(data);
    for (const entry of state.plugins) {
      if (entry.name === "antigravity" || pluginMode(entry) !== "full")
        continue;
      const pRoot = pluginRoot(data, entry.name);
      if (!existsSync(pRoot)) continue;
      const report = await readPlugin(pRoot);
      const pData = pluginDataDir(data, entry.name);
      const fileEnv = readPluginEnv(entry.name, data);
      for (const [serverName, declared] of Object.entries(report.mcp)) {
        if (declared.type !== "stdio") continue;
        // When the permanent HTTP MCP proxy (`iva-mcp-<plugin>-<server>.service`) is
        // already alive on its assigned loopback port, route through Tool Broker instead
        // of spawning a second competing stdio process (issue #437). Direct stdio stays
        // the fallback when no proxy is running.
        const proxyPort = entry.mcp?.[serverName]?.port;
        if (proxyPort !== undefined && (await isPluginProxyHealthy(proxyPort))) {
          continue;
        }
        const command = declared.command.startsWith("./")
          ? join(pRoot, declared.command)
          : declared.command;
        const args = (declared.args ?? []).map((a) =>
          expandPluginPlaceholders(a, { root: pRoot, data: pData }),
        );
        const mergedEnv: Record<string, string> = {
          ...fileEnv,
          PLUGIN_ROOT: pRoot,
          PLUGIN_DATA: pData,
        };
        for (const [k, v] of Object.entries(declared.env ?? {})) {
          mergedEnv[k] = expandPluginPlaceholders(v, {
            root: pRoot,
            data: pData,
          });
        }
        pluginSpecs.push({
          name: `plugin-${entry.name}-${serverName}`,
          command,
          args,
          env: Object.entries(mergedEnv).map(([name, value]) => ({
            name,
            value,
          })),
        });
        // This stdio MCP plugin is exposed directly to ACP (fallback without live proxy);
        // tell the broker bridge to omit its generated HTTP-proxy twin (`mcp-<plugin>--<server>`).
        const pluginPart = foldConnectionPart(entry.name);
        const serverPart = foldConnectionPart(serverName);
        if (pluginPart && serverPart) {
          excludedBrokerConnections.push(`mcp-${pluginPart}--${serverPart}`);
        }
      }
    }
  } catch {
    // Ошибка чтения стороннего плагина не мешает основному ходу ACP.
  }

  const bridgeScript = join(
    root,
    "scripts",
    ["iva-acp-tools-mcp", "ts"].join("."),
  );
  if (existsSync(bridgeScript)) {
    const activeBroker = getActiveBrokerEnv();
    const bridgeEnv: Array<{ name: string; value: string }> = [
      { name: "IVA_ROOT", value: root },
      { name: "ASSISTANT_DATA_DIR", value: data },
      { name: "ASSISTANT_VAULT_DIR", value: vault },
    ];
    if (activeBroker !== undefined) {
      // Server-owned Tool Broker: short-lived per-turn capability token, zero auth secrets in agy env.
      bridgeEnv.push(
        { name: "IVA_BROKER_URL", value: activeBroker.brokerUrl },
        { name: "IVA_BROKER_TOKEN", value: activeBroker.brokerToken },
      );
      if (excludedBrokerConnections.length > 0) {
        bridgeEnv.push({
          name: "IVA_BROKER_EXCLUDE_CONNECTIONS",
          value: [...new Set(excludedBrokerConnections)].join(","),
        });
      }
    }
    specs.push({
      name: "iva-tools",
      command: process.execPath,
      args: [bridgeScript],
      env: bridgeEnv,
    });
  }

  specs.push(...pluginSpecs);
  return specs;
}

export function makeAntigravityModel(
  model: string,
  options: {
    sessionId?: string;
    env?: NodeJS.ProcessEnv;
    withTools?: boolean;
  } = {},
) {
  const env = options.env ?? process.env;
  const root = process.cwd();
  const rawVault = (env.ASSISTANT_VAULT_DIR ?? "").trim();
  const vault = resolve(root, rawVault || "vault");
  return makeAntigravityAcpModel(model, {
    sessionId: options.sessionId,
    dataDir: resolve(root, dataDir()),
    cwd: existsSync(vault) ? vault : root,
    thinkingEffort: antigravityThinkingEffort(env),
    permissions: antigravityPermissions(env),
    env,
    compactionEpoch: () => getActiveBrokerEnv()?.compactionEpoch,
    compactionThresholdTokens: compactionThreshold(providerConfig.contextWindow),
    onProgress: (label, phase) => {
      getActiveBrokerEnv()?.onProgress?.(label, phase);
    },
    mcpServers:
      options.withTools === false
        ? []
        : () => resolveAntigravityMcpServers(env),
  });
}

function makeBareTextModel(
  model: string,
  sessionId?: string,
  usage?: UsageLabel,
  targetProvider: ModelProviderName = providerName,
  env: NodeJS.ProcessEnv = process.env,
) {
  // Codex-подписка говорит на Responses API — отдельная модель-фабрика (@ai-sdk/openai).
  // Claude-подписка — тоже своя модель: рукописная LanguageModelV4 поверх Claude Code CLI
  // (stream-json), потому что API-адреса у неё нет вовсе.
  // Antigravity — официальный немодифицированный `agy acp` (ACP v1, ADR-0034).
  // Go выбирает провод явно; остальные API-ключи говорят chat/completions.
  if (targetProvider === "codex") return makeCodexModel(model, sessionId);
  if (targetProvider === "claude")
    return makeClaudeCliModel(model, {
      sessionId,
      turn: usage,
      attemptMiddleware: modelFirstChunkDeadlineMiddleware,
    });
  if (targetProvider === "antigravity")
    return makeAntigravityModel(model, { sessionId, env });
  if (targetProvider === "opencode")
    return makeOpenCodeModel(
      model,
      targetProvider === providerName
        ? providerConfig.opencodeProtocol!
        : resolveOpenCodeProtocol(env.OPENCODE_PROTOCOL),
      sessionId,
      env,
    );
  const endpoint = providerEndpoint(targetProvider, env);
  if (targetProvider === "custom" && !endpoint.baseURL)
    throw new Error(
      "MODEL_PROVIDER=custom requires CUSTOM_BASE_URL (OpenAI-compatible base, e.g. https://api.example.com/v1) — run: iva config",
    );
  return createOpenAICompatible({
    name: `iva-${targetProvider}`,
    baseURL: endpoint.baseURL,
    apiKey: endpoint.apiKey,
    // Без этого стрим OpenAI-совместимых провайдеров НЕ несёт usage (нет stream_options:
    // {include_usage:true}) → событие step.completed приходит без поля usage, и учёт токенов
    // (agent/hooks/usage.ts) пуст. Включаем, чтобы провайдер отдавал расход в финальном чанке.
    includeUsage: true,
  })(model);
}

// --- Рассуждение в истории хода: возвращаем там, где вендор его принимает ---------------------
// eve хранит вывод модели в истории и реплеит его на каждом следующем шаге и ходе. Правило одно
// на всех вендоров: replaysReasoning в MODEL_PROVIDERS (agent/lib/model-provider.ts) и протокол
// Go выбираются вместе в withReplayableReasoning. 15.10.2026: Go chat/completions (16 моделей),
// Ollama Cloud (оба DeepSeek) приняли второй запрос с reasoning_content и без.
// SDK openai-compatible сам возвращает полученное рассуждение этим полем; DeepSeek в thinking
// mode требует возврат после инструмента (#296). Codex сохраняет encrypted_content, как прежде.
// custom и OpenRouter возвращают по флагу владельца (CUSTOM_/OPENROUTER_REPLAY_REASONING=1,
// #411), без него чистят; Go Responses и Claude тоже чистят вывод
// и промпт, включая историю, записанную до смены вендора в той же сессии.
// Исходный дефект закрыт у всех: deepseek (openai-compatible) отдавал reasoning-часть без поля
// `text`, а ai@7 ModelMessage-схема требует у reasoning string `text` → AI_InvalidPromptError в
// standardizePrompt ещё до модели, и сессия отравлена навсегда (Iva молчит в треде до сброса).
// Промпт до middleware уже провалидирован, поэтому такая часть режется на выходе, а не на входе.
// Подтверждено репродукцией: reasoning с text:"" проходит, без text — FAIL.
const REASONING_PART_TYPES = new Set([
  "reasoning",
  "reasoning-start",
  "reasoning-delta",
  "reasoning-end",
  "reasoning-file",
]);

type StreamPart = { type: string; delta?: unknown };
type ContentPart = { type: string; text?: unknown };

/** Часть вывода, которой нельзя в историю: любое рассуждение у вендора без возврата, и
 *  рассуждение без строки у любого (оно отравило бы реплей). */
function unreplayableOutput(part: StreamPart | ContentPart, replays: boolean) {
  if (!REASONING_PART_TYPES.has(part.type)) return false;
  if (!replays) return true;
  if (part.type === "reasoning")
    return typeof (part as ContentPart).text !== "string";
  if (part.type === "reasoning-delta")
    return typeof (part as StreamPart).delta !== "string";
  return false;
}

// Принято: рассуждение прошлых ходов едет в запросы до свёртки, увеличивая входные токены; свёртка его вырезает.
export function reasoningReplayMiddleware(
  replays: boolean,
): LanguageModelMiddleware {
  return {
    transformParams({ params }) {
      if (replays) return Promise.resolve(params);
      return Promise.resolve({
        ...params,
        prompt: params.prompt.map((message) =>
          message.role === "assistant"
            ? {
                ...message,
                content: message.content.filter(
                  (part) => !REASONING_PART_TYPES.has(part.type),
                ),
              }
            : message,
        ),
      });
    },
    async wrapGenerate({ doGenerate }) {
      const result = await doGenerate();
      return {
        ...result,
        content: result.content.filter(
          (part) => !unreplayableOutput(part, replays),
        ),
      };
    },
    async wrapStream({ doStream }) {
      const { stream, ...rest } = await doStream();
      return {
        ...rest,
        stream: stream.pipeThrough(
          new TransformStream({
            transform(part, controller) {
              if (!unreplayableOutput(part, replays)) controller.enqueue(part);
            },
          }),
        ),
      };
    },
  };
}

/** Оборачивает текстовую модель правилом возврата рассуждения активного вендора. */
export function withReplayableReasoning(
  model: WrappableModel & { readonly supportsToolChoiceNone?: boolean },
  replays: boolean = providerReplaysReasoning(),
): WrappableModel {
  const wrapped = wrapLanguageModel({
    model,
    middleware: reasoningReplayMiddleware(replays),
  });
  return Object.assign(wrapped, {
    supportsToolChoiceNone: model.supportsToolChoiceNone,
  });
}
