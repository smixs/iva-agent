// Экран «Google» меню (/menu → 🔗): подключение официального `gwscli` в два шага.
//
// Шаг 1 — владелец создаёт ключ на одной странице Google и присылает файл. Шаг 2 — входит по
// ссылке и присылает адрес страницы, на которой остановился браузер. Остальное делает код:
// ключ, ссылка, обмен кода, проверка сервисов. Тот же путь ведёт с прежнего `gws`: он работает,
// пока новый вход не проверен, и его файлы остаются плагинам.
//
// Файл ключа и адрес с кодом — секреты: сообщения удаляет движок (secret:true), содержимое не
// печатаем и не логируем. Ссылка готовится до полуминуты, а getUpdates-цикл моста один, поэтому
// всё долгое идёт фоном (`st.gwsWork`), а продолжение сверяет, что его ещё ждут (`st.gwsRun`).
import { randomUUID } from "node:crypto";
import {
  handScreenFailure,
  wakeOnScreenFailure,
} from "#lib/agent-wake-store.ts";
import {
  dropGoogle,
  extractCallbackQuery,
  googleConnected,
  hasGoogleClient,
  onOldGoogle,
  relayCode,
  saveGoogleClient,
  signedIn,
  startAuth,
  stopAuth,
} from "./gws-auth.ts";
import { checkGoogle, type GoogleCheck } from "../google.ts";
import { celebrate } from "../confetti.ts";
import { button, menuBackLine, urlButton } from "../telegram-buttons.ts";
import type { AwaitText } from "../tg-flow.ts";

const SID = "gws";
const PARENT = "gcon";

/** Одна страница Google: проект, все API, ключ для ИИ-агента; срока в 7 дней у него нет. */
const KEY_PAGE =
  "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true";

type GwsAuth = { pid: number; port: number };
type MenuState = {
  chatId: number;
  awaitText: AwaitText | null;
  msgId?: number | null;
  gwsAuth?: GwsAuth | null;
  gwsConfirm?: { action: "replace" | "disconnect"; id: string } | null;
  gwsRun?: string | null;
  gwsWork?: Promise<void>;
};
type MenuContext = {
  tr: (english: string, russian: string) => string;
  tg?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  show: (state: MenuState, screen: string) => Promise<void>;
  flows: {
    screen: (state: MenuState, text: string) => Promise<void>;
    get?: (chatId: number, userId: string) => unknown;
    touch?: (state: MenuState) => void;
    start?: (
      chatId: number,
      userId: string,
      flow: string,
      extra: Record<string, unknown>,
    ) => MenuState;
  };
  deps?: {
    /** Картинка шага с текстом и кнопками; нет файла или отказ — null, шаг уйдёт текстом. */
    sendStep?: (
      chatId: number,
      image: string,
      markdown: string,
    ) => Promise<number | null>;
  };
};

/** Когда чат в последний раз нажал эту кнопку в сообщении Ивы. */
const opened = new Map<string, number>();
const DOUBLE_TAP_MS = 10_000;

const isPrivate = (st: MenuState) => Number(st.chatId) > 0;
const tap = (step: string) => `iva_menu:${SID}:do:${step}`;
const cancelLine = (ctx: MenuContext) =>
  button(ctx.tr("Cancel", "Отмена"), `iva_menu:${SID}:o`, "danger");
const againLine = (ctx: MenuContext) =>
  button(ctx.tr("Sign in again", "Войти ещё раз"), tap("connect"), "success");
const startLine = (ctx: MenuContext, label?: string) =>
  button(label ?? ctx.tr("Start", "Начать"), tap("start"), "success");
const names = (items: GoogleCheck["ok"], ctx: MenuContext) =>
  items.map((item) => ctx.tr(item.en, item.ru)).join(", ");

function homeScreen(ctx: MenuContext): string[] {
  const T = ctx.tr;
  if (googleConnected())
    return [
      T(
        "✅ Connected through Google's official system: mail, calendar, Drive, Docs, Sheets, Slides, tasks and contacts.",
        "✅ Подключён через официальную систему Google: почта, календарь, Диск, Документы, Таблицы, Презентации, задачи и контакты.",
      ),
      button(T("Check", "Проверить"), tap("check")),
      button(T("Sign in again", "Войти ещё раз"), tap("connect")),
      button(T("Replace the key", "Заменить ключ"), tap("replace")),
      button(T("Disconnect", "Отключить"), tap("disconnect"), "danger"),
    ];
  if (onOldGoogle())
    return [
      T(
        "Google is moving AI agents to its new official connection on February 1. Switching takes two steps and a couple of minutes. The current connection keeps working until the new one is checked.",
        "С 1 февраля Google переводит ИИ-агентов на новое официальное подключение. Переключиться - два шага, пара минут. Пока новое не проверено, работает прежнее.",
      ),
      startLine(ctx, T("Switch", "Переключить")),
      ...(hasGoogleClient() ? [againLine(ctx)] : []),
      button(T("Disconnect", "Отключить"), tap("disconnect"), "danger"),
    ];
  if (hasGoogleClient())
    return [
      T(
        "The key is saved. One step left: sign in to Google.",
        "Ключ сохранён. Остался один шаг: войти в Google.",
      ),
      button(T("Sign in", "Войти"), tap("connect"), "success"),
      button(T("Replace the key", "Заменить ключ"), tap("replace")),
      button(T("Disconnect", "Отключить"), tap("disconnect"), "danger"),
    ];
  return [
    T(
      "I'll work with your mail, calendar, Drive and tasks. Connecting takes two steps and a couple of minutes, easiest on a computer. After that I send mail and change your calendar and files without asking each time.",
      "Буду работать с твоей почтой, календарём, Диском и задачами. Подключить - два шага, пара минут, удобнее с компьютера. Дальше письма, календарь и файлы - без подтверждений на каждый раз.",
    ),
    startLine(ctx),
  ];
}

/** Шаг с картинкой: текст и кнопки под ней. Картинка не ушла — тот же текст экраном. */
async function showStep(
  st: MenuState,
  ctx: MenuContext,
  image: string,
  text: string,
) {
  const sent = await ctx.deps?.sendStep?.(st.chatId, image, text);
  if (sent) st.msgId = sent;
  else await ctx.flows.screen(st, text);
  ctx.flows.touch?.(st);
}

function askForKey(st: MenuState, ctx: MenuContext, confirmed = false) {
  const T = ctx.tr;
  st.awaitText = {
    kind: "gwsjson",
    secret: true,
    file: true,
    ...(confirmed ? { data: { confirmed } } : {}),
  };
  return showStep(
    st,
    ctx,
    "step-1.png",
    [
      `**${T("Step 1 of 2", "Шаг 1 из 2")}**`,
      T(
        "1. Open the page and sign in to your Google.\n2. Tick I agree.\n3. Press Continue.\n4. Press Download JSON and send me the file. I'll delete the message at once.",
        "1. Открой страницу и войди в свой Google.\n2. Поставь галочку I agree.\n3. Нажми Continue («Продолжить»).\n4. Нажми Download JSON («Скачать JSON») и пришли мне этот файл. Сообщение сразу удалю.",
      ),
      urlButton(T("Open the Google page", "Открыть страницу Google"), KEY_PAGE),
      cancelLine(ctx),
    ].join("\n\n"),
  );
}

async function askForAddress(st: MenuState, ctx: MenuContext, url: string) {
  const T = ctx.tr;
  st.awaitText = { kind: "gwsauthcode", secret: true };
  ctx.flows.touch?.(st);
  await ctx.flows.screen(
    st,
    [
      `**${T("Step 2 of 2", "Шаг 2 из 2")}**`,
      T(
        "1. Press the button below and pick the same Google account.\n2. Press Select all at the top of the list, then Continue at the bottom.\n3. The last page won't open, and that's fine. Copy its whole address from the address bar and send it to me.",
        "1. Нажми кнопку ниже и выбери тот же аккаунт Google.\n2. Нажми Select all («Выбрать все») вверху списка, потом Continue («Продолжить») внизу.\n3. Последняя страница не откроется, так и должно быть. Скопируй её адрес целиком из адресной строки и пришли мне.",
      ),
      T(
        "The button works for five minutes. Once you're in, I send mail and change your calendar and files without asking each time.",
        "Кнопка работает пять минут. После входа отправляю письма, меняю календарь и файлы без подтверждений на каждый раз.",
      ),
      urlButton(T("Sign in to Google", "Войти в Google"), url),
      cancelLine(ctx),
    ].join("\n\n"),
  );
}

/** Сбой на сервере разбирает агент (ADR-0040); владельцу — обещание и кнопка. */
function handOver(st: MenuState, ctx: MenuContext, what: string, step: string) {
  st.awaitText = null;
  st.gwsAuth = null;
  return ctx.flows.screen(
    st,
    [
      handScreenFailure("menu: Google sign-in", what, ctx.tr, { step }),
      againLine(ctx),
      menuBackLine(ctx, PARENT),
    ].join("\n\n"),
  );
}

/** Долгая работа мимо цикла моста. `current()` ложно, когда владелец ушёл или начал заново. */
function inBackground(
  st: MenuState,
  ctx: MenuContext,
  work: (current: () => boolean) => Promise<unknown>,
) {
  const run = randomUUID();
  st.gwsRun = run;
  const userId = (st as { userId?: string }).userId ?? "";
  const current = () =>
    st.gwsRun === run &&
    (!ctx.flows.get || ctx.flows.get(st.chatId, userId) === st);
  st.gwsWork = work(current).then(
    () => undefined,
    async (error: unknown) => {
      if (current())
        await handOver(st, ctx, String(error), "connecting Google").catch(
          () => undefined,
        );
    },
  );
}

async function openSignIn(
  st: MenuState,
  ctx: MenuContext,
  current: () => boolean,
) {
  const challenge = await startAuth();
  if (!current()) {
    if (challenge) stopAuth(challenge.pid);
    return;
  }
  if (!challenge)
    return handOver(
      st,
      ctx,
      "gwscli auth login printed no sign-in link",
      "starting the Google sign-in",
    );
  st.gwsAuth = { pid: challenge.pid, port: challenge.port };
  await askForAddress(st, ctx, challenge.url);
}

async function finish(st: MenuState, ctx: MenuContext, switched: boolean) {
  const T = ctx.tr;
  const { ok, failed } = await checkGoogle();
  if (ok.length === 0) {
    // Ни один сервис не ответил: вход снимаем, и прежнее подключение остаётся рабочим.
    await dropGoogle({ client: false });
    return handOver(
      st,
      ctx,
      failed.map((item) => item.reason).join("; "),
      "reading mail, calendar, Drive and tasks after the sign-in",
    );
  }
  if (failed.length > 0) {
    wakeOnScreenFailure(
      "menu: Google sign-in",
      failed.map((item) => item.reason).join("; "),
      { step: "reading every Google service after the sign-in" },
    );
    return ctx.flows.screen(
      st,
      [
        T(
          `Connected: ${names(ok, ctx)}. Still closed: ${names(failed, ctx)}. Most likely a box stayed empty on the Google page: sign in again and press Select all.`,
          `Подключила: ${names(ok, ctx)}. Не открылось: ${names(failed, ctx)}. Скорее всего, на странице Google осталась пустая галочка: войди ещё раз и нажми Select all.`,
        ),
        againLine(ctx),
        menuBackLine(ctx, PARENT),
      ].join("\n\n"),
    );
  }
  await ctx.flows.screen(
    st,
    `${T("✅ Google is connected.", "✅ Google подключён.")}\n\n${menuBackLine(ctx, PARENT)}`,
  );
  if (ctx.tg)
    await celebrate(
      ctx.tg,
      st.chatId,
      [
        `**${T("🎉 Hooray, it all worked!", "🎉 Ура, всё получилось!")}**`,
        switched
          ? T(
              "We now work through Google's new official system. I've checked mail, calendar, Drive and tasks.",
              "Теперь мы работаем на новой официальной системе Google. Почту, календарь, Диск и задачи проверила.",
            )
          : T(
              "Google is connected through its official system. I've checked mail, calendar, Drive and tasks.",
              "Google подключён через его официальную систему. Почту, календарь, Диск и задачи проверила.",
            ),
        T(
          "I won't ask for confirmations. Just tell me what to do.",
          "Подтверждений спрашивать не буду. Просто говори, что сделать.",
        ),
      ].join("\n\n"),
    );
}

const preparing = (ctx: MenuContext) =>
  ctx.tr(
    "⏳ Preparing the sign-in link. Takes up to half a minute.",
    "⏳ Готовлю ссылку для входа. Это до полуминуты.",
  );

const STARTERS = new Set(["start", "connect", "check"]);

const screen = {
  parent: PARENT,

  render(st: MenuState, ctx: MenuContext) {
    // Возврат на экран (отмена, «Назад») посреди входа: ответ принять уже некому — гасим процесс.
    st.gwsConfirm = null;
    st.gwsRun = null;
    if (st.gwsAuth && st.awaitText?.kind !== "gwsauthcode") {
      stopAuth(st.gwsAuth.pid);
      st.gwsAuth = null;
    }
    const text = [
      `# ${ctx.tr("🔗 Google", "🔗 Google")}`,
      ...homeScreen(ctx),
      menuBackLine(ctx, PARENT),
    ].join("\n\n");
    return Promise.resolve({ text });
  },

  /** Кнопка из сообщения Ивы (предложение переключиться, ответ агента) или после рестарта моста. */
  async recover(
    verb: string,
    args: string[],
    event: { chatId: number; userId: string; messageId: number },
    ctx: MenuContext,
  ) {
    if (verb !== "do" || !STARTERS.has(args[0]) || !ctx.flows.start)
      return undefined;
    // Чат ответил не сразу, и кнопку нажали дважды: второе нажатие не шлёт шаг ещё раз.
    const tapped = `${event.chatId}:${args[0]}`;
    if (Date.now() - (opened.get(tapped) ?? 0) < DOUBLE_TAP_MS) return true;
    opened.set(tapped, Date.now());
    // Своё сообщение: предложение остаётся в чате как было, шаги идут ниже.
    const st = ctx.flows.start(event.chatId, event.userId, "menu", {
      screen: SID,
      page: 0,
    });
    await screen.on(verb, args, st, ctx);
    return true;
  },

  async on(verb: string, args: string[], st: MenuState, ctx: MenuContext) {
    if (verb !== "do") return ctx.show(st, SID);
    const T = ctx.tr;
    const step = args[0];
    const pending = st.gwsConfirm;
    st.gwsConfirm = null;
    st.awaitText = null;
    st.gwsRun = null;
    if (!isPrivate(st))
      return ctx.flows.screen(
        st,
        `${T(
          "The Google key is a secret. Open a private chat with me and continue there.",
          "Ключ Google - секрет. Открой личный чат со мной и продолжи там.",
        )}\n\n${menuBackLine(ctx, PARENT)}`,
      );
    // Старое предложение переключиться нажали уже после перехода.
    if (step === "start" && googleConnected()) return ctx.show(st, SID);
    if (step === "start") return askForKey(st, ctx);
    if (step === "replace" || step === "disconnect") {
      const id = randomUUID();
      st.gwsConfirm = { action: step, id };
      return ctx.flows.screen(
        st,
        [
          step === "disconnect"
            ? T(
                "Disconnect Google? I'll delete the key and the sign-in from this server.",
                "Отключить Google? Удалю ключ и вход с этого сервера.",
              )
            : T(
                "Replace the Google key? Once you send the new file, the current sign-in ends and you sign in again.",
                "Заменить ключ Google? Когда пришлёшь новый файл, текущий вход закончится и надо будет войти заново.",
              ),
          button(
            step === "disconnect"
              ? T("Yes, disconnect", "Да, отключить")
              : T("Yes, replace", "Да, заменить"),
            tap(`confirm:${id}`),
            "danger",
          ),
          cancelLine(ctx),
        ].join("\n\n"),
      );
    }
    if (step === "confirm") {
      if (!pending || pending.id !== args[1]) return ctx.show(st, SID);
      if (pending.action === "replace") return askForKey(st, ctx, true);
      st.gwsAuth = null;
      await dropGoogle({ client: true });
      return ctx.show(st, SID);
    }
    if (step === "connect") {
      if (!hasGoogleClient()) return askForKey(st, ctx);
      st.gwsAuth = null;
      await ctx.flows.screen(st, preparing(ctx));
      return inBackground(st, ctx, (current) => openSignIn(st, ctx, current));
    }
    if (step === "check" && googleConnected()) {
      await ctx.flows.screen(st, T("⏳ Checking…", "⏳ Проверяю…"));
      return inBackground(st, ctx, async (current) => {
        const { ok, failed } = await checkGoogle();
        if (!current()) return;
        await ctx.flows.screen(
          st,
          [
            failed.length === 0
              ? T(
                  `✅ All working: ${names(ok, ctx)}.`,
                  `✅ Всё работает: ${names(ok, ctx)}.`,
                )
              : T(
                  `Not answering: ${names(failed, ctx)}. Sign in again and press Select all.`,
                  `Не отвечает: ${names(failed, ctx)}. Войди ещё раз и нажми Select all.`,
                ),
            ...(failed.length === 0 ? [] : [againLine(ctx)]),
            menuBackLine(ctx, PARENT),
          ].join("\n\n"),
        );
      });
    }
    return ctx.show(st, SID);
  },

  texts: {
    // Файл ключа. Сообщение уже удалено движком; содержимое не логируем и не печатаем.
    async gwsjson(
      text: unknown,
      _msg: unknown,
      st: MenuState,
      ctx: MenuContext,
    ) {
      const T = ctx.tr;
      const raw = String(text).trim();
      let client: { client_id?: unknown; client_secret?: unknown } | undefined;
      try {
        client = (JSON.parse(raw) as { installed?: typeof client } | null)
          ?.installed;
      } catch {
        client = undefined;
      }
      if (
        typeof client?.client_id !== "string" ||
        !client.client_id ||
        typeof client.client_secret !== "string"
      )
        return ctx.flows.screen(
          st,
          [
            T(
              "That's not the Google key. I need the file the page gives you after Download JSON; its name starts with client_secret.",
              "Это не ключ Google. Нужен файл, который страница отдаёт по кнопке Download JSON, его имя начинается с client_secret.",
            ),
            urlButton(
              T("Open the Google page", "Открыть страницу Google"),
              KEY_PAGE,
            ),
            cancelLine(ctx),
          ].join("\n\n"),
        );
      const confirmed = st.awaitText?.data?.confirmed === true;
      st.awaitText = null;
      st.gwsAuth = null;
      // Google подключили в другом окне, пока это ждало файл: без подтверждения не заменяем.
      if (googleConnected() && !confirmed) return ctx.show(st, SID);
      await ctx.flows.screen(
        st,
        `${T("✅ Got the key.", "✅ Ключ получила.")}\n\n${preparing(ctx)}`,
      );
      inBackground(st, ctx, async (current) => {
        if (!(await saveGoogleClient(raw)))
          throw new Error("gwscli auth setup refused the client file");
        if (current()) await openSignIn(st, ctx, current);
      });
    },

    // Адрес страницы после согласия: в нём одноразовый код. Проигрываем запрос на слушателе
    // gwscli на этом сервере, он меняет код на вход. Адрес не логируем и в чат не печатаем.
    async gwsauthcode(
      text: string,
      _msg: unknown,
      st: MenuState,
      ctx: MenuContext,
    ) {
      const T = ctx.tr;
      const query = extractCallbackQuery(text);
      if (!query)
        return ctx.flows.screen(
          st,
          `${T(
            "I need the whole address of the last page. It starts with http://127.0.0.1 and has code= inside.",
            "Нужен адрес последней страницы целиком. Он начинается с http://127.0.0.1, внутри есть code=.",
          )}\n\n${cancelLine(ctx)}`,
        );
      const auth = st.gwsAuth;
      st.awaitText = null;
      st.gwsAuth = null;
      await ctx.flows.screen(
        st,
        T(
          "⏳ Checking mail, calendar, Drive and tasks…",
          "⏳ Проверяю почту, календарь, Диск и задачи…",
        ),
      );
      const switched = onOldGoogle();
      inBackground(st, ctx, async (current) => {
        const relay = auth ? await relayCode(auth.port, query) : null;
        if (relay?.ok && auth && (await signedIn(auth.pid)))
          return current() ? finish(st, ctx, switched) : undefined;
        if (auth) stopAuth(auth.pid);
        if (!current()) return;
        // Ссылка прожила своё или код уже использован: сразу новая, без лишнего нажатия.
        await ctx.flows.screen(
          st,
          `${T("That link has expired.", "Та ссылка уже устарела.")}\n\n${preparing(ctx)}`,
        );
        await openSignIn(st, ctx, current);
      });
    },
  },
};

export default screen;
