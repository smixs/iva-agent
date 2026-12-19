import "../../scripts/fixtures/no-host-anthropic.ts";
import { modelAuthText, modelAuthProvider } from "./model-auth.ts";
/* eslint-disable @typescript-eslint/no-floating-promises -- Node's test runner owns registrations. */
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import {
  failureEvidence,
  humanizeProviderError,
  isBreakNotice,
  modelLimitWaitMs,
  isRetryTap,
  isInterruptedTap,
} from "./error-humanizer.ts";

const REAL_LIMIT_ERROR =
  "AI_RetryError: Failed after 3 attempts. Last error: AI_APICallError: 5-hour usage limit reached. Resets in 3hr 59min. To continue using this model now, enable usage from your available balance: https://opencode.ai/workspace/wrk_.../go";
const REAL_UPSTREAM_ERROR =
  "AI_APICallError: Error from provider (Console Go): Upstream request failed";

test("humanizes the production usage-limit error and preserves its reset interval", () => {
  assert.deepEqual(humanizeProviderError({ message: REAL_LIMIT_ERROR }), {
    en: "Provider limit exhausted - resets in 3hr 59min; wait or switch models: /model",
    ru: "Лимит провайдера исчерпан - сброс через 3hr 59min; подожди или смени модель: /model",
  });
});

test("humanizes the production upstream failure", () => {
  assert.deepEqual(humanizeProviderError({ message: REAL_UPSTREAM_ERROR }), {
    en: "The provider has a failure on its side. Write again in a couple of minutes.",
    ru: "У провайдера сбой. Напиши ещё раз через пару минут.",
  });
});

test("recognizes limits from prose, structured statusCode details and reset text", () => {
  assert.equal(
    humanizeProviderError({
      message: "Request rejected",
      details: {
        statusCode: 429,
        upstreamMessage: "Rate limit. Resets in 12 min",
      },
    }).ru,
    "Лимит провайдера исчерпан - сброс через 12 min; подожди или смени модель: /model",
  );
  assert.equal(
    humanizeProviderError({ message: "rate_limit_exceeded" }).en,
    "Provider limit exhausted - wait or switch models: /model",
  );
});

test("#441: an error array explains the missing tool call signature without echoing the response", () => {
  const body = [
    {
      error: {
        message:
          "Function call is missing a thought_signature in functionCall parts: private_tool",
      },
    },
  ];
  for (const details of [body, JSON.stringify(body)]) {
    const text = humanizeProviderError({ message: "Bad Request", details });
    assert.match(text.ru, /нет подписи вызова инструмента/u);
    assert.match(text.en, /tool call signature is missing/u);
    assert.doesNotMatch(text.ru + text.en, /private_tool/u);
  }
});

test("#411: a model demanding its reasoning back names the flag that replays it", () => {
  const message =
    "The `reasoning_content` in the thinking mode must be passed back to the API. (request_id: 446b8581)";
  for (const [provider, flag] of [
    ["custom", "CUSTOM_REPLAY_REASONING=1"],
    ["openrouter", "OPENROUTER_REPLAY_REASONING=1"],
  ] as const) {
    const text = humanizeProviderError({ message, provider });
    assert.ok(text.en.includes(flag), text.en);
    assert.ok(text.ru.includes(flag), text.ru);
    assert.match(text.en + text.ru, /iva restart/u);
    assert.doesNotMatch(text.en + text.ru, /446b8581/u);
  }
  const elsewhere = humanizeProviderError({ message, provider: "ollama" });
  assert.doesNotMatch(elsewhere.en + elsewhere.ru, /REPLAY_REASONING/u);
  assert.match(elsewhere.en, /\/new/u);
  assert.deepEqual(
    humanizeProviderError({
      message: "Bad Request",
      provider: "custom",
      details: [{ error: { message } }],
    }),
    humanizeProviderError({ message, provider: "custom" }),
  );
});

test("array errors use the same hints as a single API error, ignoring unrelated fields", () => {
  for (const message of ["Invalid API key", "Too many tokens", "Rate limit"]) {
    const input = { message: "Bad Request", provider: "custom" };
    assert.deepEqual(
      humanizeProviderError({
        ...input,
        details: [null, { stack: "Error:429" }, { error: { message } }],
      }),
      humanizeProviderError({
        ...input,
        details: { apiErrorMessage: message },
      }),
    );
  }
});

test("recognizes exhausted balance or plan", () => {
  for (const input of [
    { message: "insufficient credits" },
    { message: "Account billing is inactive" },
    { message: "Request failed", details: { statusCode: 402 } },
  ]) {
    assert.deepEqual(humanizeProviderError(input), {
      en: "Provider balance/plan exhausted - top up or switch models: /model",
      ru: "Баланс/тариф провайдера исчерпан - пополни или смени модель: /model",
    });
  }
});

test("refused credentials say who refused and where to fix it, without repeats", () => {
  for (const input of [
    { message: "Invalid API key" },
    { message: "Unauthorized" },
    {
      message: "Request rejected",
      details: '{"statusCode":403,"apiErrorMessage":"invalid key"}',
    },
    {
      message: "api.anthropic.com did not finish the response (HTTP 401)",
      details: { attempts: 1 },
    },
  ]) {
    assert.deepEqual(humanizeProviderError({ ...input, provider: "claude" }), {
      en: modelAuthText("claude", "en", { answers: true }),
      ru: modelAuthText("claude", "ru", { answers: true }),
    });
  }
  assert.equal(
    humanizeProviderError({ message: "Unauthorized" }).ru,
    modelAuthText(modelAuthProvider(), "ru", {
      answers: true,
    }),
  );
});

// Ночь c1 07.10.2026 дословно: eve повторила шаг три раза, связь так и не вернулась.
const C1_BREAK =
  "api.anthropic.com did not finish the response (the stream broke off before message_stop): API Error: Connection to the API was lost (StreamTruncated)";

test("a broken connection after all attempts names the provider and the repeats", () => {
  assert.deepEqual(
    humanizeProviderError({
      message: C1_BREAK,
      details: { attempts: 3, errorId: "e-1" },
      provider: "claude",
    }),
    {
      en: "The connection to Anthropic broke off. I tried again 2 times, it did not work. Write again.",
      ru: "Связь с Anthropic оборвалась, повторила 2 раза, не получилось. Напиши ещё раз.",
    },
  );
  for (const message of [
    "Request timeout",
    "read ECONNRESET",
    "connect ETIMEDOUT",
    "TypeError: fetch failed",
    "The response stream was aborted",
    "terminated",
  ]) {
    assert.equal(
      humanizeProviderError({ message, provider: "codex" }).ru,
      "Связь с OpenAI оборвалась. Напиши ещё раз.",
    );
  }
});

test("a stream broken in the middle of the answer offers one Try again button", () => {
  const text = humanizeProviderError({
    message: C1_BREAK,
    details: { attempts: 1, answerStarted: true, errorId: "e-2" },
    provider: "claude",
  });
  assert.equal(
    text.ru,
    'Связь с Anthropic оборвалась на середине ответа на твоё сообщение. Повторить?\n\n<tg-button-row><tg-button type="callback_data" data="Повторить">Повторить</tg-button></tg-button-row>',
  );
  assert.match(
    text.en,
    /in the middle of the answer to your message\. Try again\?/u,
  );
  assert.match(text.en, /data="Try again">Try again</u);
});

test("provider-side failures and no network at all say what to do", () => {
  for (const input of [
    { message: "The service is overloaded" },
    { message: "Internal Server Error" },
    { message: "Provider returned a 5xx response" },
    { message: "Request failed", details: { upstreamStatusCode: 503 } },
  ]) {
    assert.equal(
      humanizeProviderError({
        ...input,
        details: input.details,
        provider: "ollama",
      }).ru,
      "У Ollama сбой. Напиши ещё раз через пару минут.",
    );
  }
  assert.equal(
    humanizeProviderError({
      message: "getaddrinfo ENOTFOUND api.openai.com",
      details: { attempts: 3 },
      provider: "codex",
    }).ru,
    "Не могу достучаться до OpenAI: у сервера нет связи с ним, повторила 2 раза, не получилось. Проверь интернет на сервере и напиши ещё раз.",
  );
});

test("Russian count agrees with the number of repeats", () => {
  const ru = (attempts: number) =>
    humanizeProviderError({ message: "terminated", details: { attempts } }).ru;
  assert.match(ru(2), /повторила 1 раз,/u);
  assert.match(ru(3), /повторила 2 раза,/u);
  assert.match(ru(6), /повторила 5 раз,/u);
  assert.match(ru(13), /повторила 12 раз,/u);
  assert.match(ru(23), /повторила 22 раза,/u);
  for (const attempts of [0, 1, -1, 1.5, Number.NaN])
    assert.equal(
      ru(attempts),
      "Связь с провайдером оборвалась. Напиши ещё раз.",
    );
});

test("context overflow names the way out", () => {
  for (const message of [
    "context length exceeded",
    "too many tokens in prompt",
    "maximum context window reached",
  ]) {
    assert.deepEqual(humanizeProviderError({ message }), {
      en: "The conversation got too long for the model. /new starts over.",
      ru: "Разговор стал слишком длинным для модели. /new начнёт заново.",
    });
  }
});

test("an unknown failure is told in words, the provider text stays out of the chat", () => {
  fc.assert(
    fc.property(fc.string({ minLength: 8 }), (raw) => {
      const message = `Q${raw}\nsecond line`;
      const text = humanizeProviderError({
        message,
        details: { errorId: "e-77", diagnostic: raw },
      });
      for (const said of [text.en, text.ru]) {
        assert.equal(said.includes("e-77"), false);
        assert.equal(said.includes("second line"), false);
      }
    }),
  );
  assert.deepEqual(
    humanizeProviderError({
      message:
        "AI_RetryError: Failed after 2 attempts. Last error: Provider returned a strange response",
      provider: "openrouter",
    }),
    {
      en: "I could not answer: OpenRouter returned something I could not read. Write again; if it repeats, /new starts over.",
      ru: "Не получилось ответить: OpenRouter вернул ответ, который я не разобрала. Напиши ещё раз; если повторится, /new начнёт заново.",
    },
  );
  // Без имени провайдера слово стоит посреди фразы со строчной, в начале — с заглавной.
  assert.equal(
    humanizeProviderError({ message: "strange" }).ru,
    "Не получилось ответить: провайдер вернул ответ, который я не разобрала. Напиши ещё раз; если повторится, /new начнёт заново.",
  );
});

test("a tool schema the provider rejects names the plugin switch, not the schema", () => {
  // Дословно из пакета t0uchY 13.09.2026: OpenAI отверг весь запрос из-за одного инструмента.
  const text = humanizeProviderError({
    message:
      "AI_APICallError: Invalid JSON schema: regex lookaround is not supported. Found at $.properties.attendees.items.pattern.",
    details: { statusCode: 400, upstreamType: "invalid_request_error" },
  });
  assert.match(text.ru, /attendees\.items\.pattern/u);
  assert.match(text.ru, /data\/custom\/agent\/tools/u);
  assert.match(text.en, /iva plugin disable/u);
});

// Если оборвался первый запрос хода, вопроса владельца в истории нет: сообщение цитирует его
// само, и нажатие «Повторить» приносит модели текст сообщения вместе с вопросом (мост, w6).
test("a mid-answer break quotes the owner's question, cut to 120 characters", () => {
  const short = humanizeProviderError({
    message: "terminated",
    details: { answerStarted: true },
    provider: "claude",
    question: "Какая погода\nв Ташкенте?",
  });
  assert.match(
    short.ru,
    /^Связь с Anthropic оборвалась на середине ответа на «Какая погода в Ташкенте\?»\. Повторить\?/u,
  );
  assert.match(
    short.en,
    /in the middle of the answer to «Какая погода в Ташкенте\?»\. Try again\?/u,
  );
  const long = humanizeProviderError({
    message: "terminated",
    details: { answerStarted: true },
    question: "а".repeat(200),
  });
  assert.match(long.ru, new RegExp(`«${"а".repeat(119)}…»`, "u"));
});

test("the quote cannot open a tag or markup in the rich message", () => {
  fc.assert(
    fc.property(fc.string({ minLength: 1, maxLength: 300 }), (question) => {
      const text = humanizeProviderError({
        message: "terminated",
        details: { answerStarted: true },
        question,
      }).ru;
      assert.equal((text.match(/<tg-button[\s>]/gu) ?? []).length, 1);
      assert.equal((text.match(/<\/tg-button>/gu) ?? []).length, 1);
      assert.equal((text.match(/</gu) ?? []).length, 4);
      const quote = /на «([\s\S]*)»\. Повторить/u.exec(text)?.[1] ?? "";
      assert.doesNotMatch(quote.replace(/\\./gu, ""), /[\\*_#|`[\]()~$&]/u);
      assert.doesNotMatch(quote, /\n/u);
    }),
  );
});

// Рецензия 07.10.2026: текст выбирался по номерам строк стека в details (`:429:` давал
// «лимит», `:502:` — «сбой у провайдера»). Распознаётся только сообщение, коды статуса и
// тексты ответа API.
test("stack line numbers and ids in details never pick the text", () => {
  for (const line of [429, 402, 401, 403, 502]) {
    const text = humanizeProviderError({
      message: "Something odd happened",
      details: {
        errorId: `e-${line}`,
        stack: `Error: x\n    at run (file:///srv/iva/tool-loop.js:${line}:17)`,
        responseBodySnippet: `{"line":${line}}`,
      },
      provider: "claude",
    });
    assert.match(text.ru, /^Не получилось ответить: Anthropic вернул/u);
  }
  assert.match(
    humanizeProviderError({
      message: "Request rejected",
      details: { statusCode: 429 },
    }).ru,
    /^Лимит провайдера исчерпан/u,
  );
  assert.match(
    humanizeProviderError({
      message: "Request rejected",
      details: { apiErrorMessage: "overloaded_error" },
      provider: "claude",
    }).ru,
    /^У Anthropic сбой/u,
  );
});

test("a silent model gets its own text, not a provider failure", () => {
  for (const message of [
    "Model produced no output for 90s",
    "Claude CLI produced nothing for 180s",
  ]) {
    const text = humanizeProviderError({
      message,
      details: {
        code: "MODEL_FIRST_CHUNK_TIMEOUT",
        stack: "at x (tool-loop.js:502:9)",
        attempts: 3,
      },
      provider: "claude",
    });
    assert.equal(
      text.ru,
      "Anthropic долго не отвечает, повторила 2 раза, не получилось. Напиши ещё раз через пару минут или смени модель: /model. Если в этом разговоре так уже было, /new начнёт заново: длинный разговор мог стать модели не по силам.",
    );
    assert.equal(
      text.en,
      "Anthropic takes too long to answer. I tried again 2 times, it did not work. Write again in a couple of minutes or switch models: /model. If this already happened in this conversation, /new starts over: a long conversation may have become too much for the model.",
    );
  }
});

// #284: OpenCode Go в длинной сессии молчит 90 с из хода в ход, помогает только /new.
// Ошибка дословно из provider.ts (MODEL_FIRST_CHUNK_TIMEOUT), повторов не было.
test("a first-chunk timeout without repeats names /new for a long conversation", () => {
  for (const details of [
    { code: "MODEL_FIRST_CHUNK_TIMEOUT", attempts: 1 },
    { code: "MODEL_FIRST_CHUNK_TIMEOUT" },
    '{"code":"MODEL_FIRST_CHUNK_TIMEOUT"}',
  ]) {
    assert.deepEqual(
      humanizeProviderError({
        message: "Model produced no output for 90s",
        details,
        provider: "opencode",
      }),
      {
        en: "OpenCode takes too long to answer. Write again in a couple of minutes or switch models: /model. If this already happened in this conversation, /new starts over: a long conversation may have become too much for the model.",
        ru: "OpenCode долго не отвечает. Напиши ещё раз через пару минут или смени модель: /model. Если в этом разговоре так уже было, /new начнёт заново: длинный разговор мог стать модели не по силам.",
      },
    );
  }
});

// Подсказка про /new — только текст: кнопки «Повторить» нет, мост не примет это сообщение
// за обрыв посреди ответа и не подставит вопрос (scripts/poller/control.ts, turn-question.ts).
test("every silent-model notice ends with the /new hint and never looks like a break", () => {
  const RU_HINT =
    " Если в этом разговоре так уже было, /new начнёт заново: длинный разговор мог стать модели не по силам.";
  const EN_HINT =
    " If this already happened in this conversation, /new starts over: a long conversation may have become too much for the model.";
  fc.assert(
    fc.property(
      fc.constantFrom(
        "Model produced no output for 90s",
        "Claude CLI produced nothing for 180s",
        "AI_RetryError: Failed after 3 attempts. Last error: Model produced no output for 90s",
      ),
      fc.option(
        fc.oneof(
          fc.constantFrom(
            "claude",
            "codex",
            "ollama",
            "opencode",
            "openrouter",
          ),
          fc.string(),
        ),
        { nil: undefined },
      ),
      fc.oneof(fc.integer(), fc.double(), fc.string(), fc.constant(undefined)),
      fc.string({ maxLength: 300 }),
      fc.boolean(),
      (message, provider, attempts, question, group) => {
        const text = humanizeProviderError({
          message,
          details: { code: "MODEL_FIRST_CHUNK_TIMEOUT", attempts },
          provider,
          question,
          group,
        });
        assert.ok(text.ru.endsWith(RU_HINT), text.ru);
        assert.ok(text.en.endsWith(EN_HINT), text.en);
        for (const said of [text.ru, text.en]) {
          assert.equal(isBreakNotice(said), false);
          assert.equal(isRetryTap(said), false);
          assert.doesNotMatch(said, /tg-button/u);
          assert.equal(said.split("/new").length, 2);
        }
      },
    ),
  );
});

test("a provider wait over a minute says to come back in a couple of minutes", () => {
  const text = humanizeProviderError({
    message: "Service unavailable",
    details: { statusCode: 503, providerWaitMs: 600_000, attempts: 1 },
    provider: "codex",
  });
  assert.equal(
    text.ru,
    "OpenAI просит подождать дольше минуты. Попробуй через пару минут.",
  );
});

test("a group gets no quote; an attachment asks to send it again instead of a button", () => {
  const base = {
    message: "terminated",
    details: { answerStarted: true },
    provider: "claude",
  };
  const group = humanizeProviderError({
    ...base,
    question: "секрет группы",
    group: true,
  });
  assert.equal(
    group.ru.split("\n")[0],
    "Связь с Anthropic оборвалась на середине ответа на твоё сообщение. Повторить?",
  );
  assert.doesNotMatch(group.ru, /секрет/u);
  assert.match(group.ru, /<tg-button /u);
  const voice = humanizeProviderError({ ...base, media: true });
  assert.equal(
    voice.ru,
    "Связь с Anthropic оборвалась на середине ответа на твоё сообщение с вложением. Пришли его ещё раз.",
  );
  const photo = humanizeProviderError({
    ...base,
    question: "что на фото?",
    media: true,
  });
  assert.equal(
    photo.ru,
    "Связь с Anthropic оборвалась на середине ответа на «что на фото?». Пришли сообщение с вложением ещё раз.",
  );
  assert.doesNotMatch(photo.en + voice.en, /tg-button/u);
});

test("the quote escapes every rich markup character", () => {
  const text = humanizeProviderError({
    message: "terminated",
    details: { answerStarted: true },
    question: "a`b[c](d)~e$f&lt;g",
  }).ru;
  assert.match(text, /«a\\`b\\\[c\\\]\\\(d\\\)\\~e\\\$f\\&lt;g»/u);
});

// Обрыв посреди ответа eve теперь повторяет сама; кнопка — исход после трёх попыток, и
// сообщение говорит, что повторы уже были.
test("after three mid-answer breaks the notice says how many times Iva tried", () => {
  const text = humanizeProviderError({
    message: "terminated",
    details: { answerStarted: true, attempts: 3 },
    provider: "claude",
    question: "Какая погода?",
  });
  assert.equal(
    text.ru.split("\n")[0],
    "Связь с Anthropic оборвалась на середине ответа на «Какая погода?», повторила 2 раза, не получилось. Повторить?",
  );
  assert.equal(
    text.en.split("\n")[0],
    "The connection to Anthropic broke off in the middle of the answer to «Какая погода?». I tried again 2 times, it did not work. Try again?",
  );
});

// MODEL_PROVIDER с именем метода Object доставал метод вместо имени, и сообщение о сбое
// падало на capital(): владелец не узнавал о сбое вовсе.
test("a provider named like an Object method is told as «провайдер», the notice does not throw", () => {
  for (const provider of [
    "valueOf",
    "__proto__",
    "constructor",
    "toString",
    "hasOwnProperty",
  ]) {
    assert.deepEqual(
      humanizeProviderError({ message: "Unauthorized", provider }),
      {
        en: modelAuthText("custom", "en", { answers: true }),
        ru: modelAuthText("custom", "ru", { answers: true }),
      },
    );
  }
});

test("interrupted-button data accepts only the localized label and bounded token (seed 211021)", () => {
  fc.assert(
    fc.property(
      fc.uuid(),
      fc.constantFrom("Try again", "Повторить"),
      (token, label) => {
        const data = `${label}:${token}`;
        assert.equal(isInterruptedTap(data), true);
        assert.equal(isRetryTap(data), true);
        assert.ok(Buffer.byteLength(data) <= 64);
        assert.equal(isInterruptedTap(`${data}x`), false);
        assert.equal(isInterruptedTap(`other:${token}`), false);
      },
    ),
    { seed: 211021, numRuns: 100 },
  );
});

test("REPAIR1: the reply keeps strong auth evidence ahead of incidental status and limit prose", () => {
  assert.deepEqual(
    humanizeProviderError({
      message:
        "ClaudeCliError: Failed to authenticate: OAuth session expired; 429 requests tried",
      details: { statusCode: 503 },
      provider: "claude",
    }),
    {
      en: modelAuthText("claude", "en", { answers: true }),
      ru: modelAuthText("claude", "ru", { answers: true }),
    },
  );
});

// ADR-0040: по лимиту провайдера агента будят после сброса, иначе пробуждение сгорит на
// том же лимите. Срок берётся из «Resets in …», без срока — 15 минут, не лимит — null.
test("modelLimitWaitMs waits for the provider reset plus a minute, capped at a day", () => {
  const minute = 60_000;
  assert.equal(
    modelLimitWaitMs({ message: REAL_LIMIT_ERROR }),
    (3 * 60 + 59 + 1) * minute,
  );
  assert.equal(
    modelLimitWaitMs({
      message: "Request rejected",
      details: {
        statusCode: 429,
        upstreamMessage: "Weekly usage limit reached. Resets in 2d 4h.",
      },
    }),
    24 * 60 * minute,
  );
  assert.equal(
    modelLimitWaitMs({
      message: "Request rejected",
      details: JSON.stringify({ statusCode: 429 }),
    }),
    15 * minute,
  );
  assert.equal(
    modelLimitWaitMs({ message: "rate limit exceeded, resets in 30s" }),
    30_000 + minute,
  );
  assert.equal(modelLimitWaitMs({ message: "Upstream request failed" }), null);
  assert.equal(
    modelLimitWaitMs({ message: "terminated", details: null }),
    null,
  );
});

test("failureEvidence joins the message with what the provider said, one line", () => {
  assert.equal(
    failureEvidence({
      message: "Request rejected",
      details: {
        errorId: "err-1",
        statusCode: 429,
        upstreamMessage: "5-hour usage limit reached.",
      },
    }),
    "Request rejected; status 429; 5-hour usage limit reached.",
  );
  assert.equal(failureEvidence({ message: "" }), "");
});
