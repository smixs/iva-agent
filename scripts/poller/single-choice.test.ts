import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  SINGLE_CHOICE_PREFIX,
  singleChoiceEdit,
  singleChoiceText,
} from "./single-choice.ts";

const wire = (text: string) => SINGLE_CHOICE_PREFIX + text;
const row = (values: string[]) => ({
  type: "buttons",
  buttons: values.map((value) => ({ text: value, callback_data: wire(value) })),
});

void test("single-choice payload length is counted in UTF-8 bytes including the prefix", () => {
  const text = "я".repeat(26) + "x";
  assert.equal(Buffer.byteLength(wire(text)), 64);
  assert.equal(singleChoiceText(wire(text)), text);
  assert.equal(singleChoiceText(wire(text + "я")), null);
  assert.equal(singleChoiceText(wire(" \t")), null);
  assert.equal(singleChoiceText(text), null);
});

void test("single-choice text is not rewritten or trimmed", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 80, unit: "grapheme" }), (text) => {
      const valid = text.trim() !== "" && Buffer.byteLength(wire(text)) <= 64;
      assert.equal(singleChoiceText(wire(text)), valid ? text : null);
    }),
  );
});

void test("single choice requires one unambiguous row of opted-in callbacks", () => {
  assert.equal(singleChoiceEdit([row(["a"]), row(["b"])], wire("a")), null);
  assert.equal(singleChoiceEdit([row(["a", "b", "b"])], wire("a")), null);
  const mixed = row(["a"]);
  mixed.buttons.push({ text: "Back", callback_data: "Go back" });
  assert.equal(singleChoiceEdit([mixed], wire("a")), null);
});

void test("the single-choice edit preserves surrounding blocks and replaces only the row", () => {
  const names = fc.uniqueArray(fc.stringMatching(/^[a-z]{1,12}$/), {
    minLength: 1,
    maxLength: 8,
  });
  fc.assert(
    fc.property(names, fc.nat(), (choices, n) => {
      const winning = n % choices.length;
      const context = { type: "paragraph", text: "Pick one" };
      const buttons = row(choices);
      const original = [context, buttons];
      assert.deepEqual(singleChoiceEdit(original, wire(choices[winning])), {
        label: choices[winning],
        blocks: [
          context,
          {
            type: "paragraph",
            text: choices
              .map((name, i) => (i === winning ? `✅ ${name}` : name))
              .join(" · "),
          },
        ],
      });
      assert.deepEqual(original, [context, row(choices)]);
    }),
  );
});
