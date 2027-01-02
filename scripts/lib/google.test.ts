/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registration promises. */
// Запросы проверки почты и дней рождения поверх `gwscli`: формы ответов сняты с живого аккаунта
// 02.01.2027, содержимое вымышлено.
import test from "node:test";
import assert from "node:assert/strict";
import { gwscliReader, isNewsletter, type GoogleRun } from "./google.ts";
import { mailSource, MAIL_QUERY } from "../proactive/precheck.ts";
import { readBirthdays } from "../proactive/birthdays.ts";

const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value) });
const raw = (head: string, body = "text") =>
  ok({
    id: "x",
    raw: Buffer.from(`${head}\r\n\r\n${body}`).toString("base64url"),
  });
const flag = (args: readonly string[], name: string) =>
  args[args.indexOf(name) + 1];

test("mail: unread inbox letters become items, a newsletter is dropped, an attachment is not a refusal", async () => {
  const letter = (id: string, extra: object = {}) => ({
    id,
    sender: `${id}@example.com`,
    subject: `Тема ${id}`,
    labelIds: ["INBOX", "UNREAD", "CATEGORY_PERSONAL"],
    ...extra,
  });
  const calls: string[] = [];
  const run: GoogleRun = (args) => {
    calls.push(args.slice(0, 2).join(" "));
    if (args[1] === "search_threads") {
      const updates = flag(args, "--query") !== MAIL_QUERY;
      assert.equal(flag(args, "--pageSize"), updates ? "10" : "20");
      return Promise.resolve(
        ok(
          updates
            ? { threads: [{ id: "t3", messages: [letter("check-in")] }] }
            : {
                threads: [
                  {
                    id: "t1",
                    messages: [
                      letter("read", { labelIds: ["INBOX"] }),
                      letter("anna", {
                        addressDisplayNames: [
                          {
                            emailAddress: "anna@example.com",
                            displayName: "Анна Петрова",
                          },
                        ],
                      }),
                    ],
                  },
                  { id: "t2", messages: [letter("shop"), letter("files")] },
                ],
              },
        ),
      );
    }
    const id = flag(args, "--messageId");
    assert.equal(flag(args, "--messageFormat"), "RAW");
    if (id === "files")
      return Promise.resolve({
        code: 1,
        stdout: "",
        stderr: "RAW format is not supported for messages with attachments",
      });
    return Promise.resolve(
      raw(id === "shop" ? "From: a\r\nList-Unsubscribe:\r\n <x>" : "From: a"),
    );
  };
  const logs: string[] = [];
  const result = await mailSource(gwscliReader(run), (line) =>
    logs.push(line),
  ).check();
  assert.deepEqual(result, {
    items: [
      {
        key: "mail:anna",
        unread: 1,
        from: { email: "anna@example.com", name: "Анна Петрова" },
      },
      {
        key: "mail:files",
        unread: 1,
        from: { email: "files@example.com", name: undefined },
      },
      {
        key: "mail:check-in",
        unread: 1,
        from: { email: "check-in@example.com", name: undefined },
        subject: "Тема check-in",
      },
    ],
    error: null,
  });
  assert.deepEqual(logs, ["proactive: mail shop dropped: List-Unsubscribe"]);
  assert.equal(calls.filter((c) => c === "gmail get_message").length, 4);
});

test("mail: signed out is not connected, any other refusal is a source error", async () => {
  const answer = (code: number) =>
    mailSource(
      gwscliReader(() => Promise.resolve({ code, stdout: "", stderr: "x" })),
    ).check();
  assert.deepEqual(await answer(2), { items: [], error: null });
  assert.match((await answer(1)).error ?? "", /exited 1/u);
  const empty = mailSource(gwscliReader(() => Promise.resolve(ok({}))));
  assert.deepEqual(await empty.check(), { items: [], error: null });
});

test("a newsletter is told by its header, not by the text of the letter", () => {
  const encode = (text: string) => Buffer.from(text).toString("base64url");
  assert.equal(isNewsletter(encode("A: b\nlist-unsubscribe: <x>\n\nhi")), true);
  assert.equal(isNewsletter(encode("A: b\n\nList-Unsubscribe: <x>")), false);
  assert.equal(isNewsletter(""), false);
});

test("birthdays: local window, contacts only, a key that stays the same every year", async () => {
  const seen: (readonly string[])[] = [];
  const event = (summary: string, date: string, id: string) => ({
    id: `${id}_2027`,
    recurringEventId: id,
    eventType: "BIRTHDAY",
    status: "confirmed",
    summary,
    start: { date },
  });
  const run: GoogleRun = (args) => {
    seen.push(args);
    return Promise.resolve(
      args.includes("--pageToken")
        ? ok({ events: [event("День рождения: Ольга", "2027-01-05", "olga")] })
        : ok({
            events: [
              event("Alex's birthday", "2027-01-02", "alex"),
              event("Happy birthday!", "2027-01-03", "self"),
              event("Alex's anniversary", "2027-01-04", "wedding"),
            ],
            nextPageToken: "next",
          }),
    );
  };
  const result = await readBirthdays(
    Date.parse("2027-01-02T01:00:00Z"),
    "Asia/Tashkent",
    gwscliReader(run),
  );
  assert.equal(flag(seen[0], "--startTime"), "2027-01-02T00:00:00");
  assert.equal(flag(seen[0], "--endTime"), "2027-01-10T00:00:00");
  assert.equal(flag(seen[1], "--pageToken"), "next");
  assert.deepEqual(
    result.items.map(({ key, name, daysUntil }) => [key, name, daysUntil]),
    [
      ["birthday:contact:people%2Falex:2027-01-02:0", "Alex", 0],
      ["birthday:contact:people%2Folga:2027-01-05:3", "Ольга", 3],
    ],
  );
  const none = await readBirthdays(
    Date.parse("2027-01-02T01:00:00Z"),
    "Asia/Tashkent",
    gwscliReader(() => Promise.resolve(ok({ summary: "Календарь" }))),
  );
  assert.deepEqual(none, { status: "ready", items: [] });
});
