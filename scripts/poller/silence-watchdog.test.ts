import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dataDir = mkdtempSync(join(tmpdir(), "iva-silence-watchdog-"));
process.env.ASSISTANT_DATA_DIR = dataDir;
process.env.TELEGRAM_BOT_TOKEN ??= "test:token";
process.on("exit", () => rmSync(dataDir, { recursive: true, force: true }));

const queue = await import("./queue.ts");

void test("15 seconds without one outbound message are a traced incident and an alert", async () => {
  const now = 10_000_000;
  const patches: Record<string, unknown>[] = [];
  const alerts: string[] = [];
  const status = {
    status: "running" as const,
    generation: 3,
    updatedAt: now - 1_000,
    ingressId: "in-silent",
    ingressAt: now - 15_001,
  };
  const reaped = await queue.reapStaleRuns({
    listStatusesImpl: () => [{ chatKey: "42:", status }],
    setStatusIfImpl: (_key, _expected, patch) => {
      patches.push(patch);
      return { ...status, ...patch } as never;
    },
    resetImpl: () => Promise.resolve(),
    sendImpl: () => Promise.resolve(),
    now: () => now,
    inFlight: new Map(),
    staleMs: 60_000,
    trImpl: (_en, ru) => ru,
    logImpl: () => {},
    silenceAlertImpl: (_key, text) => {
      alerts.push(text);
      return Promise.resolve(true);
    },
  });

  assert.equal(reaped, 0);
  assert.equal(patches.length, 1);
  assert.equal(patches[0]?.silenceIncidentAt, now);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0] ?? "", /15 с/);

  const day = new Date().toISOString().slice(0, 10);
  const traceFile = join(dataDir, "trace", `${day}.jsonl`);
  const line = readFileSync(traceFile, "utf8");
  assert.match(line, /"kind":"incident"/);
  assert.match(line, /"name":"telegram_silence"/);
  assert.match(line, /"chatKey":"42:"/);
});

void test("an accepted message with first output is not an incident", async () => {
  const now = 11_000_000;
  const patches: Record<string, unknown>[] = [];
  const status = {
    status: "running" as const,
    generation: 3,
    updatedAt: now - 1_000,
    ingressId: "in-answered",
    ingressAt: now - 20_000,
    firstOutputAt: now - 19_000,
  };
  await queue.reapStaleRuns({
    listStatusesImpl: () => [{ chatKey: "42:", status }],
    setStatusIfImpl: (_key, _expected, patch) => {
      patches.push(patch);
      return { ...status, ...patch } as never;
    },
    resetImpl: () => Promise.resolve(),
    sendImpl: () => Promise.resolve(),
    now: () => now,
    inFlight: new Map(),
    staleMs: 60_000,
    trImpl: (_en, ru) => ru,
    logImpl: () => {},
    silenceAlertImpl: () => Promise.resolve(true),
  });
  assert.deepEqual(patches, []);
});
