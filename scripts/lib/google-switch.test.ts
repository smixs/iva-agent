/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registration promises. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "iva-google-switch-"));
const saved = { HOME: process.env.HOME, XDG: process.env.XDG_CONFIG_HOME };
process.env.HOME = home;
delete process.env.XDG_CONFIG_HOME;
after(() => {
  process.env.HOME = saved.HOME;
  if (saved.XDG !== undefined) process.env.XDG_CONFIG_HOME = saved.XDG;
  rmSync(home, { recursive: true, force: true });
});
const { GWSCLI_DIR } = await import("./menu/gws-auth.ts");
const { offerGoogleSwitch } = await import("./google-switch.ts");

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2027-01-05T05:00:00Z");

test("the former connection gets the offer once a week until February 1, and never after the switch", async () => {
  const storage = join(home, "data");
  mkdirSync(storage);
  const texts: string[] = [];
  const offer = (now: number) =>
    offerGoogleSwitch(
      storage,
      "ru",
      (text) => {
        texts.push(text);
        return Promise.resolve();
      },
      now,
    );
  assert.equal(await offer(NOW), false, "Google was never connected");
  mkdirSync(join(home, ".config/gws"), { recursive: true });
  writeFileSync(join(home, ".config/gws/credentials.enc"), "old");
  assert.equal(await offer(NOW), false, "the new CLI is not on the server yet");
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  writeFileSync(join(home, ".local/bin/gwscli"), "");

  await assert.rejects(
    offerGoogleSwitch(
      storage,
      "ru",
      () => Promise.reject(new Error("Telegram 502")),
      NOW,
    ),
  );
  assert.equal(await offer(NOW), true, "an undelivered offer is repeated");
  assert.match(texts[0], /data="iva_menu:gws:do:start"[^>]*>Переключить</);
  assert.equal(await offer(NOW + DAY), false);
  assert.equal(await offer(NOW + 7 * DAY - 60_000), true);
  assert.equal(await offer(Date.parse("2027-02-01T05:00:00Z")), false);
  mkdirSync(GWSCLI_DIR, { recursive: true });
  writeFileSync(join(GWSCLI_DIR, "token.json"), "new");
  assert.equal(await offer(NOW + 14 * DAY), false);
  assert.equal(texts.length, 2);
});
