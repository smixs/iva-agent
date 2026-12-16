/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registration promises. */
// TLA+ conformance: specs/GwsLogin.tla (SingleLogin, ConfirmedChange, NoOldToken)
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// Resolve the menu's paths only after isolating HOME. Never invoke the installed CLI.
const home = mkdtempSync(join(tmpdir(), "iva-gws-menu-"));
const originalHome = process.env.HOME;
process.env.HOME = home;
after(() => {
  process.env.HOME = originalHome;
  rmSync(home, { recursive: true, force: true });
});
const dir = join(home, ".config/gws");
const client = join(dir, "client_secret.json");
const tokens = ["token_cache.json", "credentials.enc"].map((file) =>
  join(dir, file),
);
mkdirSync(dir, { recursive: true });
mkdirSync(join(home, ".local/bin"), { recursive: true });
writeFileSync(
  join(home, ".local/bin/gws"),
  `#!/usr/bin/env node
if (process.argv[2] === 'gmail') process.exit(0);
console.log('https://accounts.google.com/o/oauth2/auth?redirect_uri=http://localhost:44377/');
setTimeout(() => process.exit(0), 20000);
`,
  { mode: 0o700 },
);
const menu = (await import("./gws.ts")).default;
type State = Parameters<typeof menu.render>[0];
function screen() {
  const st: State = { chatId: 1, awaitText: null };
  let text = "";
  const ctx = {
    tr: (_en: string, ru: string) => ru,
    show: async () => {
      text = (await menu.render(st, ctx)).text;
    },
    flows: {
      screen: (_st: State, body: string) => {
        text = body;
        return Promise.resolve();
      },
    },
  };
  return {
    st,
    ctx,
    text: () => text,
    tap: async (label: string) => {
      const data = [
        ...text.matchAll(/data="iva_menu:gws:([^"]+)">([^<]+)/g),
      ].find((m) => m[2] === label)?.[1];
      assert.ok(data, `Missing ${label}: ${text}`);
      const [verb, ...args] = data.split(":");
      if (verb === "o") st.awaitText = null;
      await menu.on(verb, args, st, ctx);
    },
  };
}

test("Google setup explains Testing expiry and how to publish a Desktop app", async () => {
  const { ctx, text } = screen();
  await ctx.show();
  assert.match(text(), /Testing.*7 дней/);
  assert.match(text(), /Publish app.*In production/);
  assert.match(text(), /Desktop app/);
});

test("an initial upload cannot replace a client configured while the prompt was open", async (t) => {
  const { ctx, st, tap, text } = screen();
  await ctx.show();
  await tap("Прислать client JSON");
  writeFileSync(client, "configured elsewhere");
  t.after(() => rmSync(client, { force: true }));
  await menu.texts.gwsjson(
    JSON.stringify({ installed: { client_id: "new" } }),
    null,
    st,
    ctx,
  );
  assert.equal(readFileSync(client, "utf8"), "configured elsewhere");
  assert.match(text(), /Заменить client JSON/);
});

test("connected Google: replace only after confirmation and valid JSON, disconnect only after confirmation", async () => {
  const { ctx, st, text, tap } = screen();
  const other = join(dir, "other");
  for (const file of [client, ...tokens, other]) writeFileSync(file, "old");
  await ctx.show();
  assert.match(text(), /Подключён/);
  await tap("Заменить client JSON");
  assert.equal(Boolean(st.awaitText), false);
  await tap("Отмена");
  await tap("Заменить client JSON");
  await tap("Да, заменить");
  assert.deepEqual(
    [st.awaitText?.kind, st.awaitText?.secret, st.awaitText?.file],
    ["gwsjson", true, true],
  );
  await menu.texts.gwsjson("{}", null, st, ctx);
  for (const file of [client, ...tokens])
    assert.equal(readFileSync(file, "utf8"), "old");
  const replacement = JSON.stringify({
    installed: { client_id: "replacement" },
  });
  await menu.texts.gwsjson(replacement, null, st, ctx);
  assert.equal(readFileSync(client, "utf8"), replacement);
  assert.equal(statSync(client).mode & 0o777, 0o600);
  for (const file of tokens) {
    assert.equal(existsSync(file), false);
    writeFileSync(file, "new");
  }
  await ctx.show();
  await tap("Отключить");
  const stale = text().match(/data="iva_menu:gws:do:confirm:([^"]+)"/)?.[1];
  assert.ok(stale);
  await tap("Отмена");
  await menu.on("do", ["confirm", stale], st, ctx);
  assert.equal(readFileSync(client, "utf8"), replacement);
  for (const file of tokens) assert.equal(readFileSync(file, "utf8"), "new");
  await tap("Отключить");
  await tap("Да, отключить");
  for (const file of [client, ...tokens]) assert.equal(existsSync(file), false);
  assert.equal(readFileSync(other, "utf8"), "old");
  assert.match(text(), /Прислать client JSON/);
});

function running(pid: number) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

test("Connect after a bridge restart reaps the detached login; Cancel reaps its successor", async (t) => {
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
  const second = st.gwsAuth?.pid;
  assert.ok(second && running(second));
  pids.push(second);
  for (let i = 0; i < 50 && running(first); i++) await sleep(20);
  assert.equal(
    running(first),
    false,
    "the previous gws auth login is still alive",
  );
  st.awaitText = null;
  await ctx.show();
  for (let i = 0; i < 50 && running(second); i++) await sleep(20);
  assert.equal(running(second), false);
});
