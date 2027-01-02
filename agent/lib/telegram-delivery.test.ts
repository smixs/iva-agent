import assert from "node:assert/strict";
import test from "node:test";
import { outcomeFromFinalText } from "eve/client";
import { confettiOnce, parseTelegramDelivery, parseTelegramQuiet } from "./telegram-delivery.ts";

void test("a reply without a marker uses ordinary delivery", () => {
  assert.deepEqual(parseTelegramDelivery("Готово"), {
    text: "Готово",
    silent: false,
    confetti: false,
  });
});

void test("prefixed iva:none keeps only the internal note in the turn outcome", () => {
  const message = `Проверяю данные.\nСверяю результаты.${"\n".repeat(9)}<!-- iva:none -->\nИзменений нет.`;
  assert.deepEqual(outcomeFromFinalText(message), { kind: "none", note: "Изменений нет." });
  assert.deepEqual(parseTelegramQuiet(message), { quiet: true, note: "Изменений нет." });
  assert.equal(parseTelegramDelivery(message).text, "");
});

void test("prefixed iva:silent delivers only the reply without sound", () => {
  for (const prefix of ["Текст\n", "Текст\r\n  ", "Текст"]) {
    const message = `${prefix}<!-- iva:silent -->\r\nГотово`;
    assert.deepEqual(parseTelegramDelivery(message), {
      text: "Готово",
      silent: true,
      confetti: false,
    });
    const outcome = outcomeFromFinalText(message);
    assert.equal(outcome.kind, "text");
    assert.deepEqual(parseTelegramDelivery(outcome.text), {
      text: "Готово",
      silent: true,
      confetti: false,
    });
  }
  assert.deepEqual(parseTelegramDelivery("Текст\n<!-- iva:silent -->"), {
    text: "",
    silent: true,
    confetti: false,
  });
});

void test("a required chat reply strips a leading none but never sends a prefixed note", () => {
  const chat = { requireChatReply: true };
  assert.equal(parseTelegramDelivery("<!-- iva:none -->\nОтвет", chat).text, "Ответ");
  assert.equal(parseTelegramDelivery("Текст\n<!-- iva:none -->\nДля журнала", chat).text, "");
});

void test("iva:none takes precedence over silent delivery", () => {
  const message = "<!-- iva:silent -->\nТекст\n<!-- iva:none -->\nДля журнала";
  assert.equal(parseTelegramDelivery(message).text, "");
  assert.deepEqual(outcomeFromFinalText(message), { kind: "none", note: "Для журнала" });
});

void test("the quiet marker is removed from the first line", () => {
  for (const lineBreak of ["\n", "\r\n"]) {
    assert.deepEqual(
      parseTelegramDelivery(`<!-- iva:silent -->${lineBreak}Готово`),
      {
        text: "Готово",
        silent: true,
        confetti: false,
      },
    );
  }
});

void test("the confetti marker never reaches the chat and keeps the other choices", () => {
  for (const message of [
    "<!-- iva:confetti -->\nУра",
    "<!-- iva:confetti -->\r\n\r\nУра",
    "Ура<!-- iva:confetti -->",
  ])
    assert.deepEqual(parseTelegramDelivery(message), {
      text: "Ура",
      silent: false,
      confetti: true,
    });
  assert.deepEqual(parseTelegramDelivery("<!-- iva:confetti -->\n<!-- iva:silent -->\nУра"), {
    text: "Ура",
    silent: true,
    confetti: true,
  });
  assert.equal(parseTelegramDelivery("<!-- iva:confetti -->\n<!-- iva:none -->\nпусто").text, "");
});

void test("confetti goes with the first message of a private chat only", () => {
  const first = confettiOnce(true, 42);
  assert.deepEqual(first(), { message_effect_id: "5046509860389126442" });
  assert.deepEqual(first(), {});
  assert.deepEqual(confettiOnce(true, -1001)(), {});
  assert.deepEqual(confettiOnce(false, 42)(), {});
});
