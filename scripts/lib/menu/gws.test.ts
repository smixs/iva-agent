/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registration promises. */
// TLA+ conformance: specs/GwsLogin.tla (SingleLogin, ConfirmedChange, NoOldToken)
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// Resolve the menu's paths only after isolating HOME. Never invoke the installed CLI.
const home = mkdtempSync(join(tmpdir(), "iva-gws-menu-"));
const saved = { HOME: process.env.HOME, XDG: process.env.XDG_CONFIG_HOME };
process.env.HOME = home;
delete process.env.XDG_CONFIG_HOME;
process.env.ASSISTANT_DATA_DIR = join(home, "data");
after(() => {
  process.env.HOME = saved.HOME;
  if (saved.XDG !== undefined) process.env.XDG_CONFIG_HOME = saved.XDG;
  rmSync(home, { recursive: true, force: true });
});
const { GWSCLI_DIR } = await import("./gws-auth.ts");
const oldDir = join(home, ".config/gws");
const client = join(GWSCLI_DIR, "client_credentials.json");
const token = join(GWSCLI_DIR, "token.json");
const calls = join(home, "calls");
process.env.FAKE_DIR = GWSCLI_DIR;
process.env.FAKE_CALLS = calls;

// Google's CLI as far as Iva sees it: setup reads the file and a «Y», login prints the link late,
// listens on a loopback port, takes `code` once and writes the token, a read needs the token.
mkdirSync(join(home, ".local/bin"), { recursive: true });
writeFileSync(
  join(home, ".local/bin/gwscli"),
  `#!${process.execPath}
const fs = require("node:fs"), http = require("node:http"), { join } = require("node:path");
const args = process.argv.slice(2), dir = process.env.FAKE_DIR, token = join(dir, "token.json");
fs.appendFileSync(process.env.FAKE_CALLS, args.join(" ").replace(/=.*/, "") + "\\n");
const [group, command] = args;
if (group === "auth" && command === "setup") {
  if (fs.readFileSync(0, "utf8").trim() !== "Y") process.exit(1);
  const raw = fs.readFileSync(args[2].split("=")[1], "utf8");
  fs.rmSync(token, { force: true });
  fs.writeFileSync(join(dir, "client_credentials.json"), raw);
} else if (group === "auth" && command === "login") {
  const server = http.createServer((request, response) => {
    const code = new URL(request.url, "http://x").searchParams.get("code");
    response.statusCode = code === "good" ? 200 : 400;
    response.end();
    if (code !== "good") return;
    fs.writeFileSync(token, "token");
    setTimeout(() => process.exit(0), 50);
  });
  server.listen(0, "127.0.0.1", () => {
    const back = encodeURIComponent("http://127.0.0.1:" + server.address().port + "/");
    console.log("https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=" + back + "&scope=" + encodeURIComponent("https://www.googleapis.com/auth/drive.file"));
  });
  setTimeout(() => process.exit(1), 20000);
} else if (group === "auth") {
  fs.rmSync(token, { force: true });
  if (command === "reset") fs.rmSync(join(dir, "client_credentials.json"), { force: true });
} else if (group !== "logging") {
  if ((process.env.FAKE_BROKEN || "").split(",").includes(group) || !fs.existsSync(token)) {
    console.error("insufficient scope");
    process.exit(1);
  }
  console.log("{}");
}
`,
  { mode: 0o700 },
);
const menu = (await import("./gws.ts")).default;
type State = Parameters<typeof menu.render>[0];
type Sent = { method: string; params: Record<string, unknown> };

beforeEach(() => {
  rmSync(GWSCLI_DIR, { recursive: true, force: true });
  rmSync(oldDir, { recursive: true, force: true });
  mkdirSync(GWSCLI_DIR, { recursive: true });
  writeFileSync(calls, "");
  delete process.env.FAKE_BROKEN;
});

const key = (id = "new") =>
  JSON.stringify({ installed: { client_id: id, client_secret: "secret" } });
const connect = () => {
  writeFileSync(client, key("current"));
  writeFileSync(token, "current");
};
const old = () => {
  mkdirSync(oldDir, { recursive: true });
  writeFileSync(join(oldDir, "credentials.enc"), "old");
};

function screen() {
  const st: State = { chatId: 1, awaitText: null };
  const shown: string[] = [];
  const sent: Sent[] = [];
  const ctx = {
    tr: (_en: string, ru: string) => ru,
    tg: (method: string, params: Record<string, unknown>) => {
      sent.push({ method, params });
      return Promise.resolve({ ok: true });
    },
    show: async () => {
      shown.push((await menu.render(st, ctx)).text);
    },
    flows: {
      screen: (_st: State, body: string) => {
        shown.push(body);
        return Promise.resolve();
      },
    },
  };
  const text = () => shown.at(-1) ?? "";
  return {
    st,
    ctx,
    sent,
    shown,
    text,
    waiting: () => st.awaitText?.kind,
    tap: async (label: string) => {
      const data = [
        ...text().matchAll(/data="iva_menu:gws:([^"]+)"[^>]*>([^<]+)/g),
      ].find((m) => m[2] === label)?.[1];
      assert.ok(data, `Missing ${label}: ${text()}`);
      const [verb, ...args] = data.split(":");
      if (verb === "o") {
        st.awaitText = null;
        return ctx.show();
      }
      await menu.on(verb, args, st, ctx);
      await st.gwsWork;
    },
    file: async (raw: string) => {
      await menu.texts.gwsjson(raw, null, st, ctx);
      await st.gwsWork;
    },
    address: async (raw: string) => {
      await menu.texts.gwsauthcode(raw, null, st, ctx);
      await st.gwsWork;
    },
    /** The sign-in link of step 2, as the owner's browser gets it. */
    link: () => {
      const url = /url="(https:\/\/accounts\.google\.com\/[^"]+)"/.exec(
        text(),
      )?.[1];
      assert.ok(url, text());
      return new URL(url.replaceAll("&amp;", "&"));
    },
  };
}
const returned = (link: URL, code: string) =>
  `${link.searchParams.get("redirect_uri")}?state=x&code=${code}&scope=y`;

test("two steps switch the former connection: key, sign-in, checked services, confetti", async () => {
  old();
  const s = screen();
  await s.ctx.show();
  assert.match(s.text(), /С 1 февраля Google/);
  await s.tap("Переключить");
  assert.match(s.text(), /Шаг 1 из 2/);
  assert.match(s.text(), /auth\/overview\/personal/);
  assert.deepEqual(s.st.awaitText, {
    kind: "gwsjson",
    secret: true,
    file: true,
  });

  await s.file(key());
  assert.match(s.text(), /Шаг 2 из 2/);
  assert.equal(s.st.awaitText?.kind, "gwsauthcode");
  assert.equal(s.st.awaitText?.secret, true);
  const scopes = s.link().searchParams.get("scope")?.split(" ");
  assert.ok(scopes?.includes("https://www.googleapis.com/auth/drive"));
  assert.ok(scopes?.includes("https://mail.google.com/"));
  // The uploaded copy is gone, and nothing on screen carries the secret.
  assert.deepEqual(
    readdirSync(GWSCLI_DIR).filter((name) => name.startsWith(".iva-client")),
    [],
  );
  assert.ok(s.shown.every((text) => !text.includes("secret")));

  await s.address(returned(s.link(), "good"));
  assert.match(s.text(), /✅ Google подключён/);
  assert.equal(s.sent.length, 1);
  const { method, params } = s.sent[0];
  assert.equal(method, "sendMessage");
  assert.equal(params.message_effect_id, "5046509860389126442");
  assert.match(String(params.text), /Ура, всё получилось/);
  assert.match(String(params.text), /новой официальной системе Google/);
  // Plugins that still call `gws` keep their sign-in.
  assert.equal(readFileSync(join(oldDir, "credentials.enc"), "utf8"), "old");
  const made = readFileSync(calls, "utf8");
  assert.match(made, /^logging off$/mu);
  for (const read of [
    "gmail list_labels",
    "calendar list_calendars",
    "drive list_recent_files",
    "tasks list_task_lists",
  ])
    assert.ok(made.includes(read), read);
});

test("a wrong file or address keeps waiting and names what is needed", async () => {
  const s = screen();
  await menu.on("do", ["start"], s.st, s.ctx);
  for (const raw of [
    "не json {",
    "null",
    "{}",
    JSON.stringify({ web: { client_id: "a", client_secret: "b" } }),
    JSON.stringify({ installed: { client_id: "a" } }),
  ]) {
    await s.file(raw);
    assert.match(s.text(), /Это не ключ Google/);
    assert.equal(s.st.awaitText?.kind, "gwsjson");
  }
  assert.equal(existsSync(client), false);
  await s.file(key());
  await s.address("https://accounts.google.com/signin");
  assert.match(s.text(), /Нужен адрес последней страницы целиком/);
  assert.equal(s.st.awaitText?.kind, "gwsauthcode");
});

test("an expired link is replaced by a fresh one without another tap", async () => {
  const s = screen();
  await menu.on("do", ["start"], s.st, s.ctx);
  await s.file(key());
  const first = s.link();
  await s.address(returned(first, "used"));
  assert.ok(s.shown.some((text) => /Та ссылка уже устарела/.test(text)));
  assert.match(s.text(), /Шаг 2 из 2/);
  assert.notEqual(s.link().href, first.href);
  await s.address(returned(s.link(), "good"));
  assert.match(s.text(), /✅ Google подключён/);
});

test("an empty box on the consent page: names what is closed, offers the sign-in, no confetti", async () => {
  process.env.FAKE_BROKEN = "drive,tasks";
  const s = screen();
  await menu.on("do", ["start"], s.st, s.ctx);
  await s.file(key());
  await s.address(returned(s.link(), "good"));
  assert.match(s.text(), /Подключила: почта, календарь\./);
  assert.match(s.text(), /Не открылось: Диск, задачи\./);
  assert.match(s.text(), /Войти ещё раз/);
  assert.doesNotMatch(s.text(), /insufficient/);
  assert.equal(s.sent.length, 0);
});

test("no service answers: the new sign-in is dropped and the former connection stays", async () => {
  old();
  process.env.FAKE_BROKEN = "gmail,calendar,drive,tasks";
  const s = screen();
  await menu.on("do", ["start"], s.st, s.ctx);
  await s.file(key());
  await s.address(returned(s.link(), "good"));
  assert.equal(existsSync(token), false);
  assert.equal(existsSync(client), true);
  assert.equal(s.sent.length, 0);
  assert.doesNotMatch(s.text(), /insufficient/);
  assert.match(s.text(), /Войти ещё раз/);
  await s.ctx.show();
  assert.match(s.text(), /Переключить/);
});

test("an unconfirmed upload cannot end a connection made while the prompt was open", async () => {
  const s = screen();
  await menu.on("do", ["start"], s.st, s.ctx);
  connect();
  await s.file(key());
  assert.equal(readFileSync(client, "utf8"), key("current"));
  assert.equal(readFileSync(token, "utf8"), "current");
  assert.match(s.text(), /Подключён через официальную систему/);
});

test("connected Google: replace only after confirmation and a valid key, disconnect only after confirmation", async () => {
  connect();
  old();
  const s = screen();
  await s.ctx.show();
  assert.match(s.text(), /✅ Подключён/);
  await menu.on("do", ["start"], s.st, s.ctx);
  assert.match(
    s.text(),
    /✅ Подключён/,
    "an old offer tapped after the switch",
  );
  await s.tap("Заменить ключ");
  assert.equal(s.st.awaitText, null);
  await s.tap("Отмена");
  await s.tap("Заменить ключ");
  await s.tap("Да, заменить");
  assert.equal(s.waiting(), "gwsjson");
  await s.file("{}");
  assert.equal(readFileSync(token, "utf8"), "current");
  await s.file(key("replacement"));
  assert.equal(readFileSync(client, "utf8"), key("replacement"));
  assert.equal(existsSync(token), false, "the former sign-in must not survive");

  connect();
  await s.ctx.show();
  await s.tap("Отключить");
  const stale = /data="iva_menu:gws:do:confirm:([^"]+)"/.exec(s.text())?.[1];
  assert.ok(stale);
  await s.tap("Отмена");
  await menu.on("do", ["confirm", stale], s.st, s.ctx);
  assert.equal(existsSync(token), true);
  await s.tap("Отключить");
  await s.tap("Да, отключить");
  for (const file of [client, token, join(oldDir, "credentials.enc")])
    assert.equal(existsSync(file), false, file);
  assert.match(s.text(), /Начать/);
});

test("«Check» reads every service and names the silent one", async () => {
  connect();
  const s = screen();
  await s.ctx.show();
  await s.tap("Проверить");
  assert.match(s.text(), /Всё работает: почта, календарь, Диск, задачи/);
  process.env.FAKE_BROKEN = "calendar";
  await menu.on("do", ["check"], s.st, s.ctx);
  await s.st.gwsWork;
  assert.match(s.text(), /Не отвечает: календарь/);
});

test("a group chat never gets the prompt for the key", async () => {
  const s = screen();
  s.st.chatId = -100;
  await menu.on("do", ["start"], s.st, s.ctx);
  assert.equal(s.st.awaitText, null);
  assert.match(s.text(), /Открой личный чат/);
});

test("the button in Iva's own message opens step 1 below it after a bridge restart", async () => {
  const s = screen();
  const started: Record<string, unknown>[] = [];
  const ctx = {
    ...s.ctx,
    flows: {
      ...s.ctx.flows,
      start: (
        _chat: number,
        _user: string,
        _flow: string,
        extra: Record<string, unknown>,
      ) => {
        started.push(extra);
        return s.st;
      },
    },
  };
  const event = { chatId: 1, userId: "2", messageId: 77 };
  assert.equal(await menu.recover("do", ["start"], event, ctx), true);
  // The chat was slow and the owner tapped twice: one step 1, not two.
  assert.equal(await menu.recover("do", ["start"], event, ctx), true);
  assert.deepEqual(started, [{ screen: "gws", page: 0 }]);
  assert.match(s.text(), /Шаг 1 из 2/);
  for (const step of ["disconnect", "replace", "confirm"])
    assert.equal(await menu.recover("do", [step], event, ctx), undefined);
});

function running(pid: number) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

test("Connect after a bridge restart reaps the detached login; Cancel reaps its successor", async (t) => {
  writeFileSync(client, key());
  const { ctx, st } = screen();
  const moduleUrl = new URL("./gws-auth.ts", import.meta.url).href;
  const first = Number(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import { startAuth } from ${JSON.stringify(moduleUrl)};
    console.log((await startAuth()).pid);
  `,
      ],
      {
        encoding: "utf8",
        timeout: 10000,
        env: { ...process.env, TMPDIR: home },
      },
    ),
  );
  assert.ok(first > 1 && running(first));
  const pids = [first];
  t.after(() => {
    for (const pid of pids) if (running(pid)) process.kill(pid);
  });
  await menu.on("do", ["connect"], st, ctx);
  await st.gwsWork;
  const second = st.gwsAuth?.pid;
  assert.ok(second && running(second));
  pids.push(second);
  for (let i = 0; i < 50 && running(first); i++) await sleep(20);
  assert.equal(running(first), false, "the previous login is still alive");
  st.awaitText = null;
  await ctx.show();
  for (let i = 0; i < 50 && running(second); i++) await sleep(20);
  assert.equal(running(second), false);
});

test("Cancel while the link is being prepared leaves no prompt and no process", async () => {
  writeFileSync(client, key());
  const { ctx, st, text } = screen();
  await menu.on("do", ["connect"], st, ctx);
  const work = st.gwsWork;
  await ctx.show();
  await work;
  assert.equal(st.awaitText, null);
  assert.equal(st.gwsAuth ?? null, null);
  assert.match(text(), /Остался один шаг/);
  assert.equal(existsSync(join(GWSCLI_DIR, ".iva-login.pid")), false);
});
