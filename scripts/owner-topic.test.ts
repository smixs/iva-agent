import assert from "node:assert/strict";
import test from "node:test";
import { ownerTopic } from "../packages/notification-chat/index.ts";
const env = {
  TELEGRAM_ALLOWED_USER_IDS: "42, 43",
  TELEGRAM_BRIEF_THREAD_ID: "11",
  TELEGRAM_WATCH_THREAD_ID: "12",
  TELEGRAM_SYSTEM_THREAD_ID: "13",
};
void test("topic routing requires an explicit topic and the owner DM", () => {
  assert.equal(ownerTopic("42", "brief", env), "11");
  assert.equal(ownerTopic("42", "watch", env), "12");
  assert.equal(ownerTopic("42", "system", env), "13");
  for (const chat of ["43", "-42", ""])
    assert.equal(ownerTopic(chat, "brief", env), undefined);
  assert.equal(
    ownerTopic("42", "brief", { ...env, TELEGRAM_BRIEF_THREAD_ID: "" }),
    undefined,
  );
  for (const id of ["0", "-1", "0x10", "1:2", "1.5", "2147483648"])
    assert.throws(
      () => ownerTopic("42", "brief", { ...env, TELEGRAM_BRIEF_THREAD_ID: id }),
      /Invalid Telegram/,
    );
});
