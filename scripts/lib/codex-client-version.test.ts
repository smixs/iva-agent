import assert from "node:assert/strict";
/* eslint-disable @typescript-eslint/no-floating-promises, @typescript-eslint/require-await */
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  compareCodexClientVersions,
  FALLBACK_CODEX_CLIENT_VERSION,
  resolveCodexClientVersion,
} from "./codex-client-version.ts";

async function tempDataDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "iva-codex-client-version-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("client versions compare numerically, not as strings", () => {
  assert.ok(compareCodexClientVersions("0.174.0", "0.173.9") > 0);
  assert.ok(compareCodexClientVersions("0.174.0", "0.174.0") === 0);
  assert.ok(compareCodexClientVersions("0.173.9", "0.174.0") < 0);
});

test("registry version is cached for a day and never goes below the floor", async (t) => {
  const dir = await tempDataDir(t);
  let calls = 0;
  const fetchFn = async () => {
    calls += 1;
    return Response.json({ version: "0.175.0" });
  };
  const now = Date.parse("2026-12-05T06:00:00.000Z");

  const first = await resolveCodexClientVersion({
    dataDir: dir,
    fetchFn,
    now,
  });
  assert.equal(first, "0.175.0");
  assert.equal(calls, 1);

  const cached = JSON.parse(
    readFileSync(join(dir, "codex-client-version.json"), "utf8"),
  ) as { version?: unknown; fetchedAt?: unknown };
  assert.equal(cached.version, "0.175.0");
  assert.equal(cached.fetchedAt, "2026-12-05T06:00:00.000Z");

  const second = await resolveCodexClientVersion({
    dataDir: dir,
    fetchFn: async () => {
      throw new Error("must not be called");
    },
    now: now + 60_000,
  });
  assert.equal(second, "0.175.0");
});

test("a stale cache is refreshed, and registry failure falls back to it", async (t) => {
  const dir = await tempDataDir(t);
  const now = Date.parse("2026-12-05T06:00:00.000Z");
  await resolveCodexClientVersion({
    dataDir: dir,
    fetchFn: async () => Response.json({ version: "0.175.0" }),
    now,
  });

  const refreshed = await resolveCodexClientVersion({
    dataDir: dir,
    fetchFn: async () => Response.json({ version: "0.176.0" }),
    now: now + 25 * 60 * 60 * 1000,
  });
  assert.equal(refreshed, "0.176.0");

  const offline = await resolveCodexClientVersion({
    dataDir: dir,
    fetchFn: async () => {
      throw new Error("offline");
    },
    now: now + 50 * 60 * 60 * 1000,
  });
  assert.equal(offline, "0.176.0");
});

test("malformed registry answers use the floor without throwing", async (t) => {
  const dir = await tempDataDir(t);
  for (const body of [{ version: "0.176.0-alpha.1" }, {}, null]) {
    const version = await resolveCodexClientVersion({
      dataDir: dir,
      fetchFn: async () => Response.json(body),
    });
    assert.equal(version, FALLBACK_CODEX_CLIENT_VERSION);
  }
});
