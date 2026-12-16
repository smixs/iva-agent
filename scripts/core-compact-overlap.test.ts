/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
// TLA+ conformance: docs/state-machines/compact/CompactNow.tla (SingleCompactionPerSession, EveryOlderMessageSummarized, PriorCheckpointWhole)
// I-20 / SingleCompactionPerSession: реальный путь POST /eve/v1/session/:id/compact
// (compactSessionNow) не может идти одновременно с фоновой свёрткой той же сессии.
// Модель: specs/AcpCompactionRotation.tla; finding cfg — compact-overlap.
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startIvaServer } from "eve/core/server";

const BEARER = "compact-overlap-test";
const big = (tag: string, len = 3_300): string =>
  `${tag} ${"x".repeat(Math.max(1, len - tag.length))}`;
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const SERVER_AGENT = `const ctrl = globalThis.__ivaCompactOverlapCtrl;
const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const model = {
  specificationVersion: "v3",
  provider: "test",
  modelId: "compact-overlap",
  supportedUrls: {},
  async doGenerate() {
    ctrl.compactionStarts += 1;
    ctrl.activeCompactions += 1;
    ctrl.maxActiveCompactions = Math.max(ctrl.maxActiveCompactions, ctrl.activeCompactions);
    const text = await new Promise((resolve) => {
      ctrl.pendingReleases.push(() => {
        ctrl.activeCompactions -= 1;
        resolve("COMPACT-OVERLAP-SUMMARY");
      });
    });
    return {
      content: [{ type: "text", text }],
      finishReason: { unified: "stop", raw: "stop" },
      usage,
      warnings: [],
    };
  },
  doStream() {
    const stream = new ReadableStream({
      start(c) {
        c.enqueue({ type: "text-start", id: "t1" });
        c.enqueue({ type: "text-delta", id: "t1", delta: "ok" });
        c.enqueue({ type: "text-end", id: "t1" });
        c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
        c.close();
      },
    });
    return Promise.resolve({ stream });
  },
};
export default {
  limits: { maxStepsPerTurn: 3 },
  model: {
    __eveKind: "dynamic",
    events: {
      "step.started": () => ({
        model,
        modelContextWindowTokens: 10_000,
        modelCompactionThresholdPercent: 80,
      }),
    },
  },
};
`;

const SERVER_CHANNEL = `import { eveChannel } from "eve/channels/eve";
export default eveChannel({
  auth: (req) => req.headers.get("authorization") === "Bearer ${BEARER}"
    ? { authenticator: "compact-overlap-test", attributes: {} }
    : null,
});
`;

interface CompactControl {
  compactionStarts: number;
  activeCompactions: number;
  maxActiveCompactions: number;
  pendingReleases: Array<() => void>;
}

function releaseOne(ctrl: CompactControl): void {
  ctrl.pendingReleases.shift()?.();
}

function releaseAll(ctrl: CompactControl): void {
  while (ctrl.pendingReleases.length > 0) releaseOne(ctrl);
}

async function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(15);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function startFixture() {
  const appDir = mkdtempSync(join(tmpdir(), "iva-compact-overlap-"));
  mkdirSync(join(appDir, "agent", "channels"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules"), join(appDir, "node_modules"));
  writeFileSync(join(appDir, "agent", "agent.ts"), SERVER_AGENT);
  writeFileSync(join(appDir, "agent", "channels", "eve.ts"), SERVER_CHANNEL);

  const ctrl: CompactControl = {
    compactionStarts: 0,
    activeCompactions: 0,
    maxActiveCompactions: 0,
    pendingReleases: [],
  };
  const g = globalThis as Record<string, unknown>;
  g.__ivaCompactOverlapCtrl = ctrl;
  const prevData = process.env.ASSISTANT_DATA_DIR;
  const prevProbe = process.env.IVA_HEALTH_PROBE;
  process.env.ASSISTANT_DATA_DIR = join(appDir, "data");
  process.env.IVA_HEALTH_PROBE = "1";
  const srv = await startIvaServer({ rootDir: appDir, host: "127.0.0.1", port: 0 });

  return {
    appDir,
    ctrl,
    srv,
    base: `http://127.0.0.1:${String(srv.port)}`,
    close: async () => {
      await srv.close();
      delete g.__ivaCompactOverlapCtrl;
      if (prevData === undefined) delete process.env.ASSISTANT_DATA_DIR;
      else process.env.ASSISTANT_DATA_DIR = prevData;
      if (prevProbe === undefined) delete process.env.IVA_HEALTH_PROBE;
      else process.env.IVA_HEALTH_PROBE = prevProbe;
      rmSync(appDir, { recursive: true, force: true });
    },
  };
}

test("SingleCompactionPerSession: /compact ждёт фоновую свёртку compactSessionNow", async () => {
  const fx = await startFixture();
  let compactPromise: Promise<{ status?: string }> | undefined;
  try {
    const record = fx.srv.sessions.create({ channelKind: "http" });
    for (let i = 0; i < 8; i++) {
      record.messages.push({
        role: i % 2 === 0 ? "user" : "assistant",
        content: big(`H${String(i)}`),
      });
    }
    fx.srv.sessions.save(record);

    const authHeaders = {
      authorization: `Bearer ${BEARER}`,
      "content-type": "application/json",
    };
    const sendRes = await fetch(
      `${fx.base}/eve/v1/session/${encodeURIComponent(record.id)}/send`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ message: big("U-now", 800) }),
      },
    );
    assert.equal(sendRes.status, 200);

    await waitFor(
      () => fx.ctrl.compactionStarts === 1,
      "background compaction to enter the summarizer",
    );
    assert.equal(fx.ctrl.activeCompactions, 1, "background compaction is in flight");

    compactPromise = (async () => {
      const res = await fetch(
        `${fx.base}/eve/v1/session/${encodeURIComponent(record.id)}/compact`,
        { method: "POST", headers: authHeaders, body: "{}" },
      );
      assert.equal(res.status, 200);
      return (await res.json()) as { status?: string };
    })();

    // Дай очереди сессии дойти до compactSessionNow. До починки здесь уже стартует
    // вторая свёртка; по модели ручная операция обязана ждать фоновую.
    await sleep(250);
    assert.equal(
      fx.ctrl.compactionStarts,
      1,
      "SingleCompactionPerSession: manual /compact started a second compaction while background was in flight",
    );
    assert.equal(fx.ctrl.maxActiveCompactions, 1, "compactions overlap");

    releaseOne(fx.ctrl);
    const compactResult = await compactPromise;
    assert.equal(compactResult.status, "compacted");
    assert.equal(
      fx.ctrl.compactionStarts,
      1,
      "manual /compact applies the settled background checkpoint without a redundant second summarizer pass",
    );
    assert.equal(fx.ctrl.maxActiveCompactions, 1);
    assert.ok(
      JSON.stringify(record.messages).includes("COMPACT-OVERLAP-SUMMARY"),
      "background checkpoint summary is applied to session history",
    );
  } finally {
    releaseAll(fx.ctrl);
    if (compactPromise) await compactPromise.catch(() => undefined);
    await fx.close();
  }
});
