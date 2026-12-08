/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns registration. */
import "./fixtures/no-host-anthropic.ts";
import "./lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  eventCases,
  eventProbe,
} from "./fixtures/helper-events-r3.test-fixture.ts";
process.env.MODEL_PROVIDER = "ollama";
process.env.OLLAMA_MODEL = "chat-fixture";
const base = JSON.parse(
  await readFile(
    new URL("./fixtures/helper-w3-base.json", import.meta.url),
    "utf8",
  ),
) as {
  base: string;
  archive: string;
  cases: Record<string, Record<string, unknown>>;
  wires: Record<string, unknown>;
};
assert.equal(base.base, "91dd9bb6");
assert.equal(base.archive, "0.51.1-iva.2");
const enabledWire = JSON.parse(
  await readFile(
    new URL("./fixtures/helper-enabled-wire.json", import.meta.url),
    "utf8",
  ),
) as { tools: unknown[]; ruPrefix: unknown[] };
const projection = (v: unknown): unknown =>
  JSON.parse(
    JSON.stringify(v, (key: string, value: unknown) =>
      ["eve.harness.modelCalls", "providerModelId"].includes(key)
        ? undefined
        : value,
    ),
  ) as { tools: unknown[]; ruPrefix: unknown[] };
// Since da29215e eve prepares compaction in the background and never blocks
// the step on it, so the 91dd9bb6 golden `compaction.completed` now lands right
// after `step.started` instead of right before it. Only that pair moves.
// `compaction.requested` is emitted before the compaction model resolves, so it
// names the session model reference (the one `step.started` reports).
type Payload = { type?: unknown; data?: Record<string, unknown> };
const detachedCompaction = <T>(events: T[], type: (e: T) => unknown): T[] => {
  const at = events.findIndex((e) => type(e) === "compaction.completed");
  if (at < 0 || type(events[at + 1]) !== "step.started") return events;
  const out = [...events];
  [out[at], out[at + 1]] = [out[at + 1], out[at]];
  return out;
};
const detachedPayloads = (payloads: Payload[]): Payload[] => {
  const step = payloads.find((p) => p.type === "step.started");
  return detachedCompaction(payloads, (p) => p.type).map((p) =>
    p.type === "compaction.requested" && step?.data?.modelId !== undefined
      ? { ...p, data: { ...p.data, modelId: step.data.modelId } }
      : p,
  );
};
for (const mode of ["conversation", "task"] as const)
  for (const scenario of eventCases)
    test(`91dd9bb6 complete events/history/state/manifest/prefix ${mode}/${scenario}`, async (t) => {
      const expected = base.cases[`${mode}/${scenario}`];
      const { clock, wireKey, ...golden } = expected;
      const rest =
        scenario === "compaction"
          ? {
              ...golden,
              initial: detachedCompaction(golden.initial as string[], (e) => e),
              payloads: detachedPayloads(golden.payloads as Payload[]),
            }
          : golden;
      t.mock.timers.enable({ apis: ["Date"], now: Number(clock) });
      assert.equal(typeof wireKey, "string");
      assert.deepEqual(
        projection(await eventProbe(mode, scenario, true)),
        projection({
          ...rest,
          tools: rest.tools as number[],
          wire: {
            tools: [
              ...enabledWire.tools,
              ...(
                base.wires[wireKey as string] as { tools: { name: string }[] }
              ).tools.filter((t) => t.name === "final_output"),
            ],
            prefix: enabledWire.ruPrefix,
          },
        }),
      );
    });
