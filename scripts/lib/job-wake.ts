// Пробуждение агента после запуска расписания (T20 п.2). Вызывается ребёнком
// scripts/jobs/wake.ts: читает строку факта, собирает текст хода, запускает ход агента и
// возвращает владельцу только непустой ответ. Провал агент чинит сам и владельцу о нём не
// пишет (ADR-0040, W1899): непустой ответ — только просьба о шаге владельца. Исход хода (ответил / ответил пустым /
// провалился) приписывается строке запуска — по нему дневной сторож понимает, что агент
// не отвечает.
//
// Никаких политик повторов здесь нет: провал хода — факт, а не повод будить снова.
import {
  recordWake,
  readFacts,
  type JobFact,
  type JobWake,
} from "#lib/job-facts.ts";
import { failureLine, openJobFailures } from "#lib/open-failures.ts";
import type { TurnOutcome } from "./reminder-turn.ts";

export type Translate = (english: string, russian: string) => string;

export type WakeTurnResult = {
  readonly status: "completed" | "failed" | "waiting";
  readonly outcome: TurnOutcome;
};

export interface JobWakeDeps {
  readonly factsFile: string;
  readonly tr: Translate;
  readonly runTurn: (prompt: string) => Promise<WakeTurnResult>;
  readonly send: (text: string) => Promise<boolean>;
  /** Отметка «сбой передан агенту» (W1897): Brief по этой строке второй раз не будит. */
  readonly markHanded?: (line: string) => unknown;
  /** Test seam for the durable wake record; production uses recordWake. */
  readonly recordWake?: typeof recordWake;
  /** Тихий ли час владельца: ответ хода тогда не шлётся, провал агент снова получит из утреннего Brief. */
  readonly quiet?: (now: number) => boolean;
  readonly now?: () => number;
  readonly log?: (...args: unknown[]) => void;
}

/** Текст хода: что случилось, что делать на ok и что на провале, плюс хвост журнала. */
export function jobWakePrompt(fact: JobFact, tr: Translate): string {
  const outcome = fact.ok ? tr("ok", "ок") : tr("failed", "провал");
  const reason = fact.error ?? tr("no reason recorded", "причина не записана");
  const instruction = fact.ok
    ? tr(
        "Nothing is broken: do nothing and end with <!-- iva:none --> on the first line and one short outcome after it, without thinking.",
        "Всё в порядке: ничего не делай и закончи строкой <!-- iva:none --> и одним коротким итогом после неё, без размышлений.",
      )
    : tr(
        "This is an error for you, not news for the owner (ADR-0040): the owner gets nothing about it from the system and nothing about the failure from you. Find the cause (the log tail below, more with your tools if needed) and fix it yourself within your authority: rerun the job, fix its configuration or script, then `iva jobs ack " +
          fact.name +
          "` when nothing is left to rerun. Before repeating a write that may already have happened, check its result first; delete no owner data and spend no money on your own. Then answer <!-- iva:none --> on the first line and one short outcome for the journal after it. Only if the owner has to act (a login, a payment, a decision) answer with exactly that request in plain words — no error text, no unit names, no «Fix» button.",
        "Это ошибка для тебя, а не новость для владельца (ADR-0040): система ему ничего не писала, и ты о сбое не пишешь. Разбери причину (хвост журнала ниже, при нужде — своими инструментами) и почини сама в пределах полномочий: перезапусти задание, поправь его настройку или скрипт, потом `iva jobs ack " +
          fact.name +
          "`, когда перезапускать больше нечего. Перед повтором записи, которая могла уже случиться, сначала проверь её результат; данные владельца не удаляй и деньги сама не трать. Потом ответь строкой <!-- iva:none --> и одним коротким итогом для журнала после неё. Только если нужен шаг владельца (вход, оплата, решение), ответь ровно этой просьбой простыми словами — без текста ошибки, имён юнитов и кнопки «Починить».",
      );
  const head = `${tr("Scheduled job", "Расписание")} ${fact.name} ${tr("finished", "завершилось")}: ${outcome}, ${reason} (exit=${fact.exitCode ?? "n/a"}).`;
  const tail = fact.tail
    ? `\n${tr("Log tail", "Хвост журнала")}:\n${fact.tail}`
    : "";
  return `${head}\n${instruction}${tail}`;
}

/** Исход пробуждения для вызывающего: статус строки или «отложен до утреннего Brief». */
export type WakeOutcome = JobWake["status"] | "deferred";

/** Контекст одного пробуждения: куда писать исход и как говорить в журнал. */
type WakeRun = {
  readonly name: string;
  readonly startedAt: number;
  readonly deps: JobWakeDeps;
  readonly now: () => number;
  readonly log: (...args: unknown[]) => void;
};

/** Ответ хода или причина его провала. */
type AgentAnswer = { readonly message: string } | { readonly failure: string };

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function agentAnswer(
  fact: JobFact,
  deps: JobWakeDeps,
): Promise<AgentAnswer> {
  try {
    const turn = await deps.runTurn(jobWakePrompt(fact, deps.tr));
    // Провал — только `failed`. `waiting` — нормальный конец хода: eve не шлёт
    // `session.completed`, после хода сессия остаётся ждать следующего сообщения
    // (прод c1 13.09: каждое пробуждение падало как «turn waiting»).
    // Причина провала хода (в том числе упор в лимит токенов сессии eve) остаётся в строке
    // факта: по ней сторож объясняет владельцу, почему агент не ответил.
    if (turn.outcome.kind === "failed")
      return { failure: `turn failed: ${turn.outcome.reason}` };
    if (turn.outcome.kind === "none") return { message: "" };
    return { message: turn.outcome.text.trim() };
  } catch (error) {
    return { failure: reasonOf(error) };
  }
}

/** Исход «пусто»; не записался — ход для сторожа не состоялся (T30 №10). */
async function settleEmpty(
  run: WakeRun,
  line: string,
): Promise<JobWake["status"]> {
  const recorded = await recordOutcome(run.deps, run.name, run.startedAt, {
    at: run.now(),
    status: "empty",
    error: null,
  });
  run.log(line);
  return recorded ? "empty" : "failed";
}

async function sendAnswer(
  send: JobWakeDeps["send"],
  message: string,
): Promise<string | null> {
  try {
    return (await send(message)) ? null : "telegram send was refused";
  } catch (error) {
    return reasonOf(error);
  }
}

async function deliverAnswer(
  run: WakeRun,
  message: string,
): Promise<JobWake["status"]> {
  const sendError = await sendAnswer(run.deps.send, message);
  // Ответ, который не доехал, — провал хода, а не состоявшийся ответ: владелец не получил
  // ничего, и страховка обязана считать такой ход не бывшим (слепая приёмка T20 по v6).
  const recorded = await recordOutcome(run.deps, run.name, run.startedAt, {
    at: run.now(),
    status: sendError === null ? "answered" : "failed",
    error: sendError,
  });
  run.log(
    sendError
      ? `wake: ${run.name} answered, but the owner did not get it: ${sendError}`
      : `wake: ${run.name} answered the owner`,
  );
  // Несданный исход = ход не состоялся для сторожа (T30 №10).
  if (!recorded) return "failed";
  return sendError === null ? "answered" : "failed";
}

/** Ход по провалу запуска: ответ уходит владельцу, провал и пустота — в строку факта. */
async function wakeOnFailure(
  run: WakeRun,
  fact: JobFact,
): Promise<WakeOutcome> {
  // Ход идёт и в тихие часы: только он показывает сторожу, жив ли агент. Упал — исход failed,
  // и сторож jobs-watchdog скажет владельцу утром, как раньше.
  const answer = await agentAnswer(fact, run.deps);
  if ("failure" in answer) {
    await recordOutcome(run.deps, run.name, run.startedAt, {
      at: run.now(),
      status: "failed",
      error: answer.failure,
    });
    run.log(`wake: ${run.name} turn failed: ${answer.failure}`);
    return "failed";
  }
  // Тихие часы: ответ (просьбу о шаге владельца) ночью не шлём; провал открыт, и утренний Brief
  // снова отдаст его агенту (ADR-0040), владельцу обзор о нём не пишет. На диске —
  // `empty` и признак deferred: ход был, агент жив (сторож), а 0.4.11 строку читает.
  if (run.deps.quiet?.(run.now()) === true) {
    const recorded = await recordOutcome(run.deps, run.name, run.startedAt, {
      at: run.now(),
      status: "empty",
      error: null,
      deferred: true,
    });
    run.log(
      `wake: ${run.name} failed in the quiet hours, deferred to the morning brief`,
    );
    return recorded ? "deferred" : "failed";
  }
  // Ход прошёл и провал видел: строку Brief'а этот сбой второй раз агенту не отдаёт.
  for (const failure of openJobFailures([fact]))
    run.deps.markHanded?.(failureLine(failure));
  if (answer.message.length === 0)
    return settleEmpty(run, `wake: ${run.name} answered with an empty message`);
  return deliverAnswer(run, answer.message);
}

/**
 * Один ход по факту. Возвращает исход хода; строка факта всегда получает его (кроме
 * случая, когда строки уже нет, — тогда пробуждение не к чему приписать).
 */
export async function runJobWake(
  name: string,
  startedAt: number,
  deps: JobWakeDeps,
): Promise<WakeOutcome> {
  const run: WakeRun = {
    name,
    startedAt,
    deps,
    now: deps.now ?? Date.now,
    log:
      deps.log ??
      ((...args: unknown[]) => console.log(new Date().toISOString(), ...args)),
  };
  const facts = await readFacts(deps.factsFile);
  const fact = facts.find(
    (row) => row.name === name && row.startedAt === startedAt,
  );
  if (!fact) {
    run.log(`wake: ${name}@${startedAt} is not in the facts table`);
    return "failed";
  }
  if (fact.ok)
    return settleEmpty(run, `wake: ${name} succeeded; no agent turn needed`);
  return wakeOnFailure(run, fact);
}

/** Persists a wake outcome and makes failed persistence visible to the caller. */
async function recordOutcome(
  deps: JobWakeDeps,
  name: string,
  startedAt: number,
  wake: JobWake,
): Promise<boolean> {
  try {
    await (deps.recordWake ?? recordWake)(
      deps.factsFile,
      name,
      startedAt,
      wake,
    );
    return true;
  } catch (error) {
    // Запись исхода не сдалась: для сторожа хода не было, поэтому вызывающий обязан
    // вернуть failed, а не выдать отправку за состоявшийся ход (T30 №10).
    const log = deps.log ?? console.error;
    log(
      `wake: could not record the outcome of ${name}@${startedAt}:`,
      error instanceof Error ? error.message : error,
    );
    return false;
  }
}
