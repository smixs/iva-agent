import test from "node:test";
import assert from "node:assert/strict";

import {
  CANONICAL_REASONING_EFFORTS,
  COMPATIBLE_REASONING_EFFORTS,
  FALLBACK_REASONING_EFFORTS,
} from "../../packages/reasoning-levels/index.ts";

void test("the conservative fallback and compatible subset stay inside the vocabulary", () => {
  for (const effort of COMPATIBLE_REASONING_EFFORTS)
    assert.ok(CANONICAL_REASONING_EFFORTS.includes(effort), effort);
  for (const effort of FALLBACK_REASONING_EFFORTS)
    assert.ok(
      (COMPATIBLE_REASONING_EFFORTS as readonly string[]).includes(effort),
      effort,
    );
});
