/* eslint-disable @typescript-eslint/no-floating-promises -- node:test owns registrations. */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAgentWakes } from "#lib/agent-wake-store.ts";
import { restartHanded } from "./restart-handed.ts";

const ru = (_english: string, russian: string) => russian;
const en = (english: string) => english;

test("a failed restart wakes the agent and the screen promises to finish it, without a failure", (t) => {
  const data = mkdtempSync(join(tmpdir(), "iva-restart-handed-"));
  const previous = process.env.ASSISTANT_DATA_DIR;
  process.env.ASSISTANT_DATA_DIR = data;
  t.after(() => {
    if (previous === undefined) delete process.env.ASSISTANT_DATA_DIR;
    else process.env.ASSISTANT_DATA_DIR = previous;
    rmSync(data, { recursive: true, force: true });
  });

  assert.equal(
    restartHanded(ru, "menu: voice"),
    "Сохранила. Перезапуск доведу сама — отвечу в чате.",
  );
  assert.equal(
    restartHanded(en, "menu: voice"),
    "Saved. I'll finish the restart myself and answer in the chat.",
  );
  // Причина — агенту строкой пробуждения с ключом экрана (ADR-0040, W1900). Второй сбой того же
  // экрана, пока первая строка ждёт агента, новой строки не пишет (0.5.25).
  const rows = listAgentWakes(data);
  assert.equal(rows.length, 1);
  for (const row of rows) {
    assert.equal(row.key, "screen:menu: voice");
    assert.match(row.reason, /did not succeed/u);
    assert.match(row.step ?? "", /the setting is saved/u);
  }
});
