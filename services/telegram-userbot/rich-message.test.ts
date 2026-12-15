import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

// Exercise the formatter even on installations without the optional Telethon environment.
void test("userbot keeps plain messages intact and marks unreadable blocks in place", () => {
  const result = execFileSync(
    process.env.IVA_USERBOT_TEST_PYTHON ?? "python3",
    [
      "-B",
      "-c",
      `
import json
from types import SimpleNamespace as Node
from serve import _with_rich_message

@_with_rich_message
def render(msg):
    return msg.message or "[empty]"

rich = Node(blocks=[Node(items=[Node(text="Первый"), Node(unknown="raw"), Node(text="Последний")])])
print(json.dumps([render(Node(message=text, rich_message=body)) for text, body in [
    ("", rich), (None, Node(blocks=[])), ("", None), ("Текст", rich),
]]))
`,
    ],
    { cwd: import.meta.dirname, encoding: "utf8" },
  );
  assert.deepEqual(JSON.parse(result), [
    "Первый\n[rich_message: неподдерживаемый блок]\nПоследний",
    "[rich_message: неподдерживаемый блок]",
    "[empty]",
    "Текст",
  ]);
});
