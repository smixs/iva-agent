/* eslint-disable @typescript-eslint/no-floating-promises, @typescript-eslint/require-await -- Node's test runner owns registrations. */
// Дневной сторож (T20 п.4): одно сообщение в сутки, когда провалы есть, а агент молчит.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { jobFactsFile, recordFact, type JobFact } from "#lib/job-facts.ts";
import {
  WATCHDOG_SEND_INTERVAL_MS,
  readWatchdogState,
  runJobWatchdog,
  watchdogDecision,
  watchdogFailureReport,
  watchdogMessage,
  watchdogStateFile,
} from "./job-watchdog.ts";
import { openJobFailures } from "#lib/open-failures.ts";
import { tempDir } from "../fixtures/temp-dir.ts";

const NOW = Date.UTC(2026, 8, 13, 12, 0, 0);
const HOUR = 60 * 60 * 1000;
const tr = (_en: string, ru: string) => ru;

function fact(overrides: Partial<JobFact> = {}): JobFact {
  return {
    name: "memory-night",
    startedAt: NOW - 2 * HOUR,
    finishedAt: NOW - 2 * HOUR + 1000,
    ok: false,
    error: "exited 1",
    exitCode: 1,
    tail: "",
    acked: false,
    wake: null,
    ...overrides,
  };
}

function dir(): string {
  return tempDir("t20-watchdog-");
}

// W1900: агент не проснулся — сам он не может, поэтому владельцу только просьба о шаге, без
// имени задания, времени, причины и хвоста; всё это — агенту строкой пробуждения.
test("ночной провал: владельцу только шаг на ru/en, что упало — агенту", () => {
  const failed = fact({
    tail: "weekly 2026-W42 не собран: AI_APICallError: The inference service is overloaded",
  });
  for (const [translate, expected] of [
    [
      tr,
      "Нужна твоя помощь: открой /menu → Система → Обслуживание → Доктор и напиши мне «проверь расписания».",
    ],
    [
      (en: string) => en,
      "I need your help: open /menu → System → Maintenance → Doctor, then send me «check the schedules».",
    ],
  ] as const) {
    const message = watchdogDecision({
      facts: [failed],
      now: NOW,
      lastSentAt: null,
      tr: translate,
    });
    assert.equal(message, expected);
  }
  const report = watchdogFailureReport(openJobFailures([failed]), [failed]);
  assert.match(report, /memory-night — 2026-09-13 10:00:01 UTC/u);
  assert.match(report, /AI_APICallError: The inference service is overloaded/u);
});

test("удачный повтор ночи закрывает провал без пробуждения и отправки сторожа", async () => {
  const dataDir = dir();
  await recordFact(jobFactsFile(dataDir), fact(), NOW);
  await recordFact(
    jobFactsFile(dataDir),
    fact({
      startedAt: NOW - HOUR,
      finishedAt: NOW - HOUR + 1000,
      ok: true,
      error: null,
      exitCode: 0,
    }),
    NOW,
  );
  assert.equal(
    await runJobWatchdog({
      dataDir,
      tr,
      now: () => NOW,
      log: () => {},
      send: () => {
        throw new Error("successful retry must suppress watchdog");
      },
    }),
    null,
  );
  assert.equal(readWatchdogState(watchdogStateFile(dataDir)), null);
});

test("сырой хвост и причина не доходят до владельца ни в одном виде", () => {
  for (const tail of [
    "HTTP 429: too many requests",
    "HTTP 503: unavailable",
    "Invalid API key",
    "memory-night deadline",
    "RAW_PROVIDER_PAYLOAD",
  ]) {
    const message = watchdogDecision({
      facts: [fact({ tail })],
      now: NOW,
      lastSentAt: null,
      tr,
    });
    assert.equal(message, watchdogMessage(tr), tail);
    assert.ok(!message?.includes(tail));
  }
});

test("провал есть, ходов нет — расписание, время, причина и действие", () => {
  const message = watchdogDecision({
    facts: [fact()],
    now: NOW,
    lastSentAt: null,
    tr,
  });
  assert.match(message ?? "", /Обслуживание → Доктор|Maintenance → Doctor/u);
});

test("состоявшийся ход агента (в том числе пустой) отменяет страховку", () => {
  for (const status of ["answered", "empty"] as const) {
    assert.equal(
      watchdogDecision({
        facts: [fact({ wake: { at: NOW - HOUR, status, error: null } })],
        now: NOW,
        lastSentAt: null,
        tr,
      }),
      null,
      status,
    );
  }
  assert.match(
    watchdogDecision({
      facts: [
        fact({
          wake: { at: NOW - HOUR, status: "failed", error: "turn stuck" },
        }),
      ],
      now: NOW,
      lastSentAt: null,
      tr,
    }) ?? "",
    /проверь расписания/u,
    "провал пробуждения назван точно",
  );
});

test("ход до провала не гасит провал: страховка уходит", () => {
  // Проверка T20 (раунд 3): агент отвечал 23 часа назад, а провал случился час назад и его
  // пробуждение упало. Раньше старый ход гасил свежий провал, а на следующем суточном тике
  // провал уже выпадал из окна — сообщение не уходило никогда.
  const message = watchdogDecision({
    facts: [
      fact({
        name: "memory-night",
        startedAt: NOW - 23 * HOUR,
        finishedAt: NOW - 23 * HOUR + 1000,
        ok: true,
        error: null,
        exitCode: 0,
        wake: { at: NOW - 23 * HOUR + 2000, status: "answered", error: null },
      }),
      fact({
        name: "jobs-watchdog",
        startedAt: NOW - HOUR,
        finishedAt: NOW - HOUR + 1000,
        wake: null,
      }),
    ],
    now: NOW,
    lastSentAt: null,
    tr,
  });
  assert.match(message ?? "", /Обслуживание → Доктор|Maintenance → Doctor/u);
});

test("без провалов и после отправки сообщения не шлём", () => {
  assert.equal(
    watchdogDecision({
      facts: [fact({ ok: true, error: null })],
      now: NOW,
      lastSentAt: null,
      tr,
    }),
    null,
  );
  assert.equal(
    watchdogDecision({
      facts: [fact()],
      now: NOW,
      lastSentAt: NOW - HOUR,
      tr,
    }),
    null,
    "не чаще одного в сутки",
  );
  assert.match(
    watchdogDecision({
      facts: [fact()],
      now: NOW,
      lastSentAt: NOW - WATCHDOG_SEND_INTERVAL_MS - HOUR,
      tr,
    }) ?? "",
    /Обслуживание → Доктор|Maintenance → Doctor/u,
    "сутки прошли — можно снова",
  );
});

test("запуск сторожа: отправка один раз, состояние пишется после успеха", async () => {
  const dataDir = dir();
  await recordFact(jobFactsFile(dataDir), fact(), NOW);
  const sent: string[] = [];
  const first = await runJobWatchdog({
    dataDir,
    tr,
    send: (text) => {
      sent.push(text);
      return Promise.resolve(true);
    },
    now: () => NOW,
    log: () => {},
  });
  assert.match(first ?? "", /Обслуживание → Доктор|Maintenance → Doctor/u);
  assert.equal(sent.length, 1);
  assert.equal(readWatchdogState(watchdogStateFile(dataDir))?.lastSentAt, NOW);

  const second = await runJobWatchdog({
    dataDir,
    tr,
    send: () => {
      throw new Error("must not send twice");
    },
    now: () => NOW + HOUR,
    log: () => {},
  });
  assert.equal(second, null);
});

test("неудачная отправка — отказ наружу, метка не ставится", async () => {
  // Проверка v6 (HIGH-3): раньше отказ транспорта возвращался как обычный текст, точка
  // входа финишировала нулём, и запуск сторожа записывался успешным.
  const dataDir = dir();
  await recordFact(jobFactsFile(dataDir), fact(), NOW);
  await assert.rejects(
    () =>
      runJobWatchdog({
        dataDir,
        tr,
        send: () => Promise.resolve(false),
        now: () => NOW,
        log: () => {},
      }),
    /not sent|не отправлено/iu,
  );
  assert.equal(readWatchdogState(watchdogStateFile(dataDir)), null);
});

test("недоехавший ответ агента не считается состоявшимся ходом", () => {
  // Проверка v6 (HIGH-2): ответ есть, но владелец его не получил — страховка обязана уйти.
  assert.match(
    watchdogDecision({
      facts: [
        fact({
          wake: {
            at: NOW - 1000,
            status: "answered",
            error: "telegram send was refused",
          },
        }),
      ],
      now: NOW,
      lastSentAt: null,
      tr,
    }) ?? "",
    /проверь расписания/u,
  );
});

test("метка из будущего (откат часов) не глушит страховку", () => {
  // Проверка v6 (MEDIUM-2): отрицательный возраст метки проходил проверку окна.
  assert.match(
    watchdogDecision({
      facts: [fact()],
      now: NOW,
      lastSentAt: NOW + 365 * 24 * HOUR,
      tr,
    }) ?? "",
    /Обслуживание → Доктор|Maintenance → Doctor/u,
  );
});

test("нечитаемая таблица: сторож говорит о ней, и тоже раз в сутки", async () => {
  // Слепая приёмка T20 (F2): при чужом корне таблицы агент проснуться не может, и сторож
  // раньше падал до всякого решения — страховка умирала ровно в своём состоянии.
  const dataDir = dir();
  writeFileSync(jobFactsFile(dataDir), JSON.stringify({ "memory-night": {} }));
  const sent: string[] = [];
  const first = await runJobWatchdog({
    dataDir,
    tr,
    send: (text) => {
      sent.push(text);
      return Promise.resolve(true);
    },
    now: () => NOW,
    log: () => {},
  });
  assert.match(first ?? "", /проверь историю расписаний/u);
  assert.match(first ?? "", /Обслуживание → Доктор|Maintenance → Doctor/u);
  assert.equal(sent.length, 1);

  const second = await runJobWatchdog({
    dataDir,
    tr,
    send: () => {
      throw new Error("must not send twice");
    },
    now: () => NOW + HOUR,
    log: () => {},
  });
  assert.equal(second, null);
});

test("после отказа транспорта при битом состоянии следующий запуск отправляет", async () => {
  const dataDir = dir();
  await recordFact(jobFactsFile(dataDir), fact(), NOW);
  const stateFile = watchdogStateFile(dataDir);
  writeFileSync(stateFile, "{ not json");
  const deps = { dataDir, tr, log: () => {} };
  await assert.rejects(
    runJobWatchdog({
      ...deps,
      send: () => Promise.resolve(false),
      now: () => NOW,
    }),
    /watchdog: message not sent/u,
  );

  const nextRun = NOW + HOUR;
  const message = await runJobWatchdog({
    ...deps,
    send: () => Promise.resolve(true),
    now: () => nextRun,
  });
  assert.match(message ?? "", /Обслуживание → Доктор|Maintenance → Doctor/u);
  assert.equal(readWatchdogState(stateFile)?.lastSentAt, nextRun);
});

test("после восстановления сторож ставит метку после успеха и молчит сутки", async () => {
  const dataDir = dir();
  await recordFact(jobFactsFile(dataDir), fact(), NOW);
  const stateFile = watchdogStateFile(dataDir);
  writeFileSync(stateFile, "{ not json");
  const sent: string[] = [];
  const deps = {
    dataDir,
    tr,
    send: (text: string) => {
      assert.equal(readWatchdogState(stateFile)?.lastSentAt, null);
      sent.push(text);
      return Promise.resolve(true);
    },
    log: () => {},
  };
  const message = await runJobWatchdog({
    ...deps,
    now: () => NOW,
  });
  assert.match(message ?? "", /Обслуживание → Доктор|Maintenance → Doctor/u);
  assert.equal(readWatchdogState(stateFile)?.lastSentAt, NOW);

  const nextRun = NOW + WATCHDOG_SEND_INTERVAL_MS - 1;
  await recordFact(
    jobFactsFile(dataDir),
    fact({ startedAt: nextRun - 1000, finishedAt: nextRun }),
    nextRun,
  );
  assert.equal(
    await runJobWatchdog({
      ...deps,
      now: () => nextRun,
    }),
    null,
  );
  assert.deepEqual(sent, [message]);
});

test("битое состояние сторожа — явная ошибка, нет файла — null", () => {
  const file = join(dir(), "jobs-watchdog.json");
  assert.equal(readWatchdogState(file), null);
  writeFileSync(file, "{");
  assert.throws(() => readWatchdogState(file), /damaged/u);
  writeFileSync(file, JSON.stringify({ lastSentAt: "вчера" }));
  assert.throws(() => readWatchdogState(file), /not a watchdog state/u);
});

test("точка входа watchdog.ts шлёт владельцу кодом через тот же сторож", () => {
  const entry = readFileSync(
    fileURLToPath(new URL("../jobs/watchdog.ts", import.meta.url)),
    "utf8",
  );
  assert.match(entry, /runJobWatchdog\(/u);
  assert.match(entry, /sendTelegramHtml\(/u);
});

// T30 №6: существующее, но нечитаемое состояние — не «никогда не отправляли».
test("T30 №6: нечитаемое состояние дросселя не рождает второе сообщение", async () => {
  const root = dir();
  await recordFact(jobFactsFile(root), fact(), NOW);
  mkdirSync(join(root, "jobs-watchdog.json"), { recursive: true });
  const sent: string[] = [];
  const send = async (text: string) => {
    sent.push(text);
    return true;
  };
  const first = await runJobWatchdog({
    dataDir: root,
    tr: (en: string) => en,
    send,
    now: () => NOW,
    log: () => {},
  });
  const second = await runJobWatchdog({
    dataDir: root,
    tr: (en: string) => en,
    send,
    now: () => NOW + 60 * 60 * 1000,
    log: () => {},
  });
  assert.equal(first, null, "первый прогон отправил при нечитаемом состоянии");
  assert.equal(second, null);
  assert.deepEqual(sent, [], "сообщение ушло при нечитаемом состоянии");
});

test("сторож молчит о провале снятого расписания", () => {
  for (const name of [
    "memory-daily",
    "memory-weekly",
    "memory-monthly",
    "memory-yearly",
  ])
    assert.equal(
      watchdogDecision({
        facts: [fact({ name })],
        now: NOW,
        lastSentAt: null,
        tr,
      }),
      null,
      name,
    );
});
