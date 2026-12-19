// Экран «Google» (gws) меню (/menu → 🔗). Подключение Google Workspace CLI `gws`.
// Источник правды по шагам/кодам — agent/skills/google-workspace.md (коды выхода gws:
// 0 ок · 1 ошибка API · 2 НЕ авторизован · 3 неверные аргументы; проверка подключения —
// `gws gmail +triage`). Проба execFile ограничена 1.5с и кэшируется на 60с (единственный
// getUpdates-цикл моста нельзя блокировать дольше).
//
// client_secret.json — секрет: принимаем текстом только в личке (сообщение удаляет движок,
// secret:true), содержимое НЕ печатаем/не логируем; пишем файл 0600.
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { writeFileAtomic } from "#lib/fs-atomic.ts";
import {
  handScreenFailure,
  screenHandedText,
  wakeOnScreenFailure,
} from "#lib/agent-wake-store.ts";
import {
  startAuth,
  stopAuth,
  GWS_DIR,
  relayCode,
  extractCallbackQuery,
  gwsBin,
  childEnv,
  AUTH_SERVICES,
} from "./gws-auth.ts";
import { button, menuBackLine } from "../telegram-buttons.ts";
import type { AwaitText } from "../tg-flow.ts";

const SID = "gws";
const PARENT = "gcon";
const SECRET_PATH = join(GWS_DIR, "client_secret.json");
const TOKEN_PATHS = ["token_cache.json", "credentials.enc"].map((file) =>
  join(GWS_DIR, file),
);
const hasConnectionFiles = () =>
  existsSync(SECRET_PATH) || TOKEN_PATHS.some((file) => existsSync(file));
const CACHE_TTL_MS = 60_000;
const SCOPES = AUTH_SERVICES.split(",").join(", ");
type AuthStatus = "missing" | "unauth" | "ok";
type GwsAuth = { pid: number; port: number };
type MenuState = {
  chatId: number;
  awaitText: AwaitText | null;
  gwsAuth?: GwsAuth | null;
  gwsConfirm?: { action: "replace" | "disconnect"; id: string } | null;
};
type MenuContext = {
  tr: (english: string, russian: string) => string;
  show: (state: MenuState, screen: string) => Promise<void>;
  flows: {
    screen: (state: MenuState, text: string) => Promise<void>;
  };
};
type ClientSecret = {
  installed?: { client_id?: unknown };
  web?: { client_id?: unknown };
};
let cache: { at: number; status: AuthStatus | null } = { at: 0, status: null };

const isPrivate = (st: MenuState) => Number(st.chatId) > 0;
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const cancelLine = (ctx: MenuContext) =>
  button(ctx.tr("Cancel", "Отмена"), `iva_menu:${SID}:o`, "danger");
const connectLine = (ctx: MenuContext) =>
  button(
    ctx.tr("Connect", "Подключить"),
    `iva_menu:${SID}:do:connect`,
    "success",
  );
const checkLine = (ctx: MenuContext) =>
  button(ctx.tr("Check again", "Проверить"), `iva_menu:${SID}:do:check`);

// Проба авторизации. Возвращает "missing" (нет бинаря gws), "unauth" (код 2) или "ok".
// Неавторизованный gws выходит с кодом 2 сразу (без сети); авторизованный `+triage` может
// не уложиться в 1.5с — таймаут трактуем как «похоже, подключено» (код != 2).
function probeAuth(): Promise<AuthStatus> {
  return new Promise((resolve: (status: AuthStatus) => void) => {
    execFile(
      gwsBin(),
      ["gmail", "+triage"],
      { timeout: 1500, encoding: "utf8", env: childEnv() },
      (err) => {
        if (err && err.code === "ENOENT") return resolve("missing");
        const code = typeof err?.code === "number" ? err.code : err ? 1 : 0;
        resolve(code === 2 ? "unauth" : "ok");
      },
    );
  });
}

async function authStatus() {
  if (cache.status && Date.now() - cache.at < CACHE_TTL_MS) return cache.status;
  const status = await probeAuth();
  cache = { at: Date.now(), status };
  return status;
}

const invalidate = () => (cache = { at: 0, status: null });

async function resetClient(
  st: MenuState,
  ctx: MenuContext,
  replacement?: string,
) {
  st.gwsAuth = null;
  invalidate();
  try {
    stopAuth();
    for (const file of TOKEN_PATHS) await rm(file, { force: true });
    if (replacement)
      await writeFileAtomic(SECRET_PATH, replacement, { mode: 0o600 });
    else await rm(SECRET_PATH, { force: true });
    return true;
  } catch (error) {
    wakeOnScreenFailure("menu: Google Workspace", error, {
      step: "removing the gws tokens or writing client_secret.json",
    });
    await ctx.flows.screen(
      st,
      `${screenHandedText(ctx.tr)}\n\n${cancelLine(ctx)}`,
    );
    return false;
  }
}

function instructions(ctx: MenuContext) {
  const T = ctx.tr;
  const text = [
    `# ${T("🔗 Google Workspace", "🔗 Google Workspace")}`,
    T(
      "No OAuth client yet. In a browser on your computer:",
      "OAuth-клиента ещё нет. В браузере на компьютере:",
    ),
    T(
      "1) At console.cloud.google.com, create or select a project.\n2) Google Auth Platform → Audience → External. In Testing, add yourself to Test users. Access expires after 7 days. To avoid weekly sign-ins, choose Publish app → In production.\n3) Create an OAuth client of type Desktop app and download the JSON.",
      "1) На console.cloud.google.com создай или выбери проект.\n2) Google Auth Platform → Audience → External. В режиме Testing добавь себя в Test users. Доступ истечёт через 7 дней. Чтобы не входить каждую неделю, нажми Publish app и проверь статус In production.\n3) Создай OAuth-клиент типа Desktop app и скачай JSON.",
    ),
    T(
      "Tap «Send client JSON» before sending the file in a private chat.",
      "Нажми «Прислать client JSON», затем отправь файл в личном чате.",
    ),
    button(
      T("Send client JSON", "Прислать client JSON"),
      `iva_menu:${SID}:do:secret`,
    ),
    menuBackLine(ctx, PARENT),
  ].join("\n\n");
  return { text };
}

export default {
  parent: PARENT,

  async render(st: MenuState, ctx: MenuContext) {
    const T = ctx.tr;
    // Возврат на экран (отмена, «Назад») с незавершённой авторизацией: awaitText уже снят
    // движком, код принять некому — приберём процесс и лог, а не оставим их висеть.
    st.gwsConfirm = null;
    if (st.gwsAuth && st.awaitText?.kind !== "gwsauthcode") {
      stopAuth(st.gwsAuth.pid);
      st.gwsAuth = null;
    }
    if (!existsSync(SECRET_PATH)) return instructions(ctx);

    const status = await authStatus();
    const head = `# ${T("🔗 Google Workspace", "🔗 Google Workspace")}`;

    const lines = [head];
    if (status === "missing") {
      // Нет программы gws на сервере — это дело Ивы, не владельца: причина — агенту (W1897),
      // экран без текста сбоя; повторные открытия держит дроссель экрана.
      lines.push(
        handScreenFailure(
          "menu: Google Workspace",
          `the gws CLI is not on this server (looked for ${gwsBin()})`,
          T,
          { step: "probing gws for the Google screen" },
        ),
      );
    } else if (status === "unauth") {
      lines.push(
        T(
          "The Google client file is in place. One step left: tap «Connect» and sign in.",
          "Файл клиента Google на месте. Остался один шаг: нажми «Подключить» и войди.",
        ),
        connectLine(ctx),
      );
    } else {
      // A working token may predate some scopes. Reconnect requests all of them.
      lines.push(
        T(`✅ Connected: ${SCOPES}.`, `✅ Подключён: ${SCOPES}.`),
        button(T("Reconnect", "Переподключить"), `iva_menu:${SID}:do:connect`),
      );
    }
    const text = [
      ...lines,
      checkLine(ctx),
      button(
        T("Replace client JSON", "Заменить client JSON"),
        `iva_menu:${SID}:do:replace`,
      ),
      button(
        T("Disconnect", "Отключить"),
        `iva_menu:${SID}:do:disconnect`,
        "danger",
      ),
      menuBackLine(ctx, PARENT),
    ].join("\n\n");
    return { text };
  },

  async on(verb: string, args: string[], st: MenuState, ctx: MenuContext) {
    if (verb !== "do") return ctx.show(st, SID);
    const T = ctx.tr;
    const step = args[0];
    const pending = st.gwsConfirm;
    st.gwsConfirm = null;
    st.awaitText = null;
    if (
      step === "replace" ||
      step === "disconnect" ||
      (step === "secret" && hasConnectionFiles())
    ) {
      const disconnect = step === "disconnect";
      const id = randomUUID();
      st.gwsConfirm = { action: disconnect ? "disconnect" : "replace", id };
      return ctx.flows.screen(
        st,
        [
          disconnect
            ? T(
                "Disconnect Google? I'll delete the client JSON and saved tokens on this server. This won't revoke access in Google.",
                "Отключить Google? Удалю client JSON и токены с этого сервера. Доступ в самом Google останется.",
              )
            : T(
                "Replace the Google client? Once you send valid JSON, I'll clear the saved tokens. You'll need to sign in again.",
                "Заменить клиент Google? Когда пришлёшь корректный JSON, удалю старые токены. Понадобится войти заново.",
              ),
          button(
            disconnect
              ? T("Yes, disconnect", "Да, отключить")
              : T("Yes, replace", "Да, заменить"),
            `iva_menu:${SID}:do:confirm:${id}`,
            "danger",
          ),
          cancelLine(ctx),
        ].join("\n\n"),
      );
    }
    if (step === "confirm") {
      if (!pending || pending.id !== args[1]) return ctx.show(st, SID);
      if (pending.action === "disconnect") {
        if (await resetClient(st, ctx)) return ctx.show(st, SID);
        return;
      }
    }
    if (step === "secret" || step === "confirm") {
      if (!isPrivate(st)) {
        st.awaitText = null;
        return ctx.flows.screen(
          st,
          `${ctx.tr(
            "The Google client file is a secret — open a private chat and send it there.",
            "Файл клиента Google — секрет. Открой личный чат и пришли его там.",
          )}\n\n${menuBackLine(ctx, PARENT)}`,
        );
      }
      st.awaitText = {
        kind: "gwsjson",
        secret: true,
        data: { initial: step === "secret" },
        file: true,
      };
      return ctx.flows.screen(
        st,
        [
          `# ${ctx.tr("🔑 Google client secret", "🔑 Google client secret")}`,
          ctx.tr(
            "Send the Google client file you downloaded in Google Cloud — either paste its contents as text, or attach the file itself. I'll delete the message right away and store it securely.",
            "Пришли файл клиента Google, который скачал в Google Cloud: вставь его содержимое текстом ИЛИ прикрепи сам файл. Сообщение сразу удалю, файл сохраню безопасно.",
          ),
          cancelLine(ctx),
        ].join("\n\n"),
      );
    }

    if (step === "connect") {
      st.gwsAuth = null;
      const challenge = await startAuth();
      if (!challenge) {
        st.awaitText = null;
        // Вход gws не запустился — причина на сервере, её разбирает агент (W1897/W1900).
        return ctx.flows.screen(
          st,
          [
            `# ${T("🔗 Google Workspace", "🔗 Google Workspace")}`,
            handScreenFailure(
              "menu: Google Workspace sign-in",
              `gws auth login did not start (${gwsBin()})`,
              T,
              { step: "starting the gws sign-in for «Connect»" },
            ),
            menuBackLine(ctx, PARENT),
          ].join("\n\n"),
        );
      }
      st.gwsAuth = { pid: challenge.pid, port: challenge.port };
      // secret:true — движок удалит сообщение с одноразовым code из чата после приёма.
      st.awaitText = { kind: "gwsauthcode", secret: true };
      const text = [
        `# ${T("🔗 Connecting Google", "🔗 Подключение Google")}`,
        T(
          "1) Open this link, pick your account and approve access:",
          "1) Открой ссылку, выбери аккаунт и подтверди доступ:",
        ),
        challenge.url,
        T(
          "2) Your browser will jump to a http://localhost:… page that WON'T load — that's expected. Copy the WHOLE URL from the address bar and paste it back here.",
          "2) Браузер перекинет на страницу http://localhost:… — она НЕ загрузится, это нормально. Скопируй ВЕСЬ URL из адресной строки и пришли сюда.",
        ),
        cancelLine(ctx),
      ].join("\n\n");
      return ctx.flows.screen(st, text);
    }

    if (step === "check") {
      invalidate();
      // Re-rendering the same status yields an identical message → Telegram "not modified" → the
      // tap looks like it did nothing. Flash a transient "checking…" first so the re-render always
      // differs and the result is visibly refreshed.
      await ctx.flows.screen(st, ctx.tr("⏳ Checking…", "⏳ Проверяю…"));
      return ctx.show(st, SID);
    }
    return ctx.show(st, SID);
  },

  texts: {
    // Приём client_secret.json текстом. Сообщение уже удалено движком (secret:true).
    // Содержимое НЕ логируем/не печатаем в чат ни при каком исходе; файл пишем 0600.
    async gwsjson(
      text: unknown,
      _msg: unknown,
      st: MenuState,
      ctx: MenuContext,
    ) {
      const raw = String(text).trim();
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return ctx.flows.screen(
          st,
          `${ctx.tr(
            "Send the whole contents of the Google client file as text, or cancel.",
            "Пришли всё содержимое файла клиента Google текстом или отмени.",
          )}\n\n${cancelLine(ctx)}`,
        );
      }
      // Форма client_secret.json: корневой ключ installed (Desktop app) или web, с client_id.
      const candidate = parsed as ClientSecret | null | undefined;
      const node = candidate?.installed || candidate?.web;
      if (!node || typeof node.client_id !== "string" || !node.client_id) {
        return ctx.flows.screen(
          st,
          `${ctx.tr(
            "That is not a Google client file: I need the OAuth client of type Desktop app from Google Cloud. Send it again or cancel.",
            "Это не файл клиента Google: нужен OAuth-клиент типа Desktop app из Google Cloud. Пришли его ещё раз или отмени.",
          )}\n\n${cancelLine(ctx)}`,
        );
      }
      const initial = st.awaitText?.data?.initial;
      st.awaitText = null;
      // A second setup may have finished while the user was downloading the file.
      if (initial && hasConnectionFiles()) return ctx.show(st, SID);
      if (!(await resetClient(st, ctx, raw))) return;
      return ctx.flows.screen(
        st,
        [
          ctx.tr(
            "Saved. Now tap «Connect» to log in.",
            "Сохранил. Теперь нажми «Подключить» для входа.",
          ),
          connectLine(ctx),
          menuBackLine(ctx, PARENT),
        ].join("\n\n"),
      );
    },

    // Приём redirect-URL из браузера после согласия Google. Достаём callback-запрос (в нём code)
    // и локально проигрываем его на loopback-слушателе gws на сервере → gws завершает обмен и
    // сохраняет токен. code одноразовый — сам URL/код не логируем и в чат не печатаем.
    async gwsauthcode(
      text: string,
      _msg: unknown,
      st: MenuState,
      ctx: MenuContext,
    ) {
      const T = ctx.tr;
      const auth = st.gwsAuth;
      if (!auth?.port) {
        st.awaitText = null;
        return ctx.flows.screen(
          st,
          [
            T(
              "That login session expired. Tap «Connect» to start over.",
              "Сессия входа истекла. Нажми «Подключить», чтобы начать заново.",
            ),
            connectLine(ctx),
            menuBackLine(ctx, PARENT),
          ].join("\n\n"),
        );
      }
      const query = extractCallbackQuery(text);
      if (!query) {
        return ctx.flows.screen(
          st,
          `${T(
            "Paste the whole redirect URL from the address bar, or cancel.",
            "Пришли ВЕСЬ redirect-URL из адресной строки или отмени.",
          )}\n\n${cancelLine(ctx)}`,
        );
      }
      st.awaitText = null;
      st.gwsAuth = null;
      // The pasted message is gone (secret) and relay+probe takes a couple of seconds — a brief
      // working indicator makes the process feel under control before the final status lands.
      await ctx.flows.screen(st, T("⏳ Working…", "⏳ Работаю…"));
      const relay = await relayCode(auth.port, query);
      // На успехе gws ещё меняет код на токен. Маркер и лог снимет обработчик exit.
      if (!relay.ok) {
        stopAuth(auth.pid);
        return ctx.flows.screen(
          st,
          [
            T(
              "The login window has closed. Tap «Connect» and sign in again.",
              "Окно входа закрылось. Нажми «Подключить» и войди ещё раз.",
            ),
            connectLine(ctx),
            menuBackLine(ctx, PARENT),
          ].join("\n\n"),
        );
      }
      await sleep(2500); // let gws exchange the code and write the token before we re-probe
      invalidate();
      // A final status is mandatory — always edit the menu message to an explicit outcome, so the
      // user never has to guess whether the login finished. (The op is short; no working spinner.)
      if ((await authStatus()) === "ok") {
        return ctx.flows.screen(
          st,
          `${T(
            `✅ Google account connected. Scopes: ${SCOPES}.`,
            `✅ Google-аккаунт подключён. Права: ${SCOPES}.`,
          )}\n\n${menuBackLine(ctx, PARENT)}`,
        );
      }
      return ctx.flows.screen(
        st,
        [
          T(
            "The Google account is not connected yet. Tap «Connect» and sign in again.",
            "Google-аккаунт пока не подключён. Нажми «Подключить» и войди ещё раз.",
          ),
          connectLine(ctx),
          menuBackLine(ctx, PARENT),
        ].join("\n\n"),
      );
    },
  },
};
