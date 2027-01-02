/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registration promises. */
import test from "node:test";
import assert from "node:assert/strict";
import { celebrate } from "./confetti.ts";

test("a refused effect sends the same message without it, a group never asks for it", async () => {
  const sent: Record<string, unknown>[] = [];
  const send = (_method: string, params: Record<string, unknown>) => {
    sent.push(params);
    return Promise.resolve({ ok: !params.message_effect_id });
  };
  assert.equal(await celebrate(send, 42, "Ура", { a: 1 }), true);
  assert.deepEqual(
    sent.map((body) => [body.text, body.a, body.message_effect_id]),
    [
      ["Ура", 1, "5046509860389126442"],
      ["Ура", 1, undefined],
    ],
  );
  sent.length = 0;
  assert.equal(await celebrate(send, -1001, "Ура"), true);
  assert.equal(sent.length, 1);
  assert.equal(await celebrate(() => Promise.resolve(null), 42, "Ура"), false);
});
