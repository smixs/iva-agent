// Падение хода чата. У terminal-сбоя eve присылает и turn.failed, и session.failed —
// оба несут одну и ту же беду, а разбирать её агент должен один раз. Заявка берётся по
// сессии и ходу и живёт TTL; не записанная строка пробуждения освобождает заявку.
//
// Закон ADR-0040 (W1896/W1897): ошибку получает агент, а не пользователь. Упавший ход
// будит агента новым ходом в чате владельца (agent/lib/agent-wake.ts) — причина, где,
// вопрос владельца. Пользователь системного текста сбоя не получает. Когда Ива сама не может
// работать (W1900), владельцу — только просьба о действии или обещание без текста ошибки:
// протухший вход — «нужно снова войти в …» (Alert входа, ADR-0007, model-auth-alert.ts),
// исчерпанный лимит модели — «вернусь, когда восстановится лимит».
//
// Это служебная реплика канала, а не текст модели, но не мимо гейта: срок сброса лимита и
// путь до поля схемы взяты из ответа провайдера. Отправку модуль поэтому просит брендованную
// (NoticeSend): гейт стоит на вызове Bot API, а не тут (правило в outbox.ts). Реплика с
// кнопкой «Повторить» канал везёт швом Outbox: кнопка живёт только в rich-сообщении.
import {
  failureEvidence,
  humanizeProviderError,
  modelLimitWaitMs,
} from "./error-humanizer.ts";
import { notificationChat } from "../../packages/notification-chat/index.ts";
import { modelAuthFailure } from "./model-auth.ts";
import {
  dispatchModelAuth,
  type AuthObservation,
} from "./model-auth-dispatch.ts";
import { tr } from "./i18n.ts";
import type { NoticeSend } from "./outbox.ts";
import { wakeAgent, type AgentWakeInput } from "./agent-wake.ts";
import { dataDir } from "./data-dir.ts";
import {
  alertResolved,
  readAlertState,
  recordAlert,
  updateAlertState,
} from "../../packages/alert-state/index.ts";

export type TelegramFailureData = {
  message: string;
  chatId?: string | number | undefined;
  details?: unknown;
  /** Последнее принятое сообщение владельца (turn-question.ts): цитата при обрыве. */
  question?: string | undefined;
  /** В том сообщении было вложение: просим прислать его ещё раз вместо кнопки. */
  media?: boolean | undefined;
  /** Групповой чат: цитата не показывается. */
  group?: boolean | undefined;
};

type FailureNotice = { turnId: string | null; notifiedAt: number };

const FAILURE_NOTIFICATION_TTL_MS = 60_000;
const failureNotifications = new Map<string, FailureNotice>();

function pruneFailureNotifications(now: number): void {
  for (const [sessionId, notice] of failureNotifications) {
    if (now - notice.notifiedAt >= FAILURE_NOTIFICATION_TTL_MS) {
      failureNotifications.delete(sessionId);
    }
  }
}

function claimFailureNotification(
  sessionId: string,
  turnId: string | null,
  now: number,
): number | null {
  pruneFailureNotifications(now);
  const previous = failureNotifications.get(sessionId);
  if (
    previous !== undefined &&
    now - previous.notifiedAt < FAILURE_NOTIFICATION_TTL_MS &&
    (previous.turnId === null || turnId === null || turnId === previous.turnId)
  ) {
    return null;
  }
  failureNotifications.set(sessionId, { turnId, notifiedAt: now });
  return now;
}

function releaseFailureNotification(sessionId: string, claim: number): void {
  if (failureNotifications.get(sessionId)?.notifiedAt === claim) {
    failureNotifications.delete(sessionId);
  }
}

// Error id в чат не идёт: владельцу он ничего не говорит. Он остаётся в журнале сервиса
// (eve пишет его в строке сбоя) и в Trace (agent/hooks/trace.ts выносит его из details).
export function telegramFailureMessage(
  data: TelegramFailureData,
  provider: string | undefined = process.env.MODEL_PROVIDER,
): string {
  const text = humanizeProviderError({
    message: data.message,
    details: data.details,
    question: data.question,
    media: data.media,
    group: data.group,
    provider,
  });
  return tr(text.en, text.ru);
}

function failedStep(
  question: string,
  group: boolean,
  media: boolean,
): string | null {
  const attachment = media ? " (it had an attachment)" : "";
  if (question === "" && !media) return null;
  if (group) return `answering a message in that group${attachment}`;
  if (question === "") return "answering a message with an attachment";
  return `answering the message: «${question.slice(0, 400)}»${attachment}`;
}

/** Строка пробуждения по упавшему ходу: где, причина, вопрос владельца. */
export function turnFailureWake(
  sessionId: string,
  turnId: string | null,
  data: TelegramFailureData,
  now: number = Date.now(),
): AgentWakeInput {
  // Лимит провайдера: будить после сброса, иначе ход пробуждения упадёт на том же лимите.
  const wait = modelLimitWaitMs(data);
  const chat = String(data.chatId ?? "unknown");
  const question = (data.question ?? "").replace(/\s+/gu, " ").trim();
  return {
    key: `turn:${chat}`,
    source: "turn",
    where: `${data.group === true ? "Group chat" : "Chat"} ${chat}, session ${sessionId}${turnId ? `, turn ${turnId}` : ""}`,
    reason: failureEvidence(data) || "the turn failed without a message",
    // Текст из группы в чат владельца не переносим: агент знает только, что это было сообщение группы.
    step: failedStep(question, data.group === true, data.media === true),
    done: null,
    notBefore: wait === null ? null : now + wait,
  };
}

// Лимит модели: Ива сама не ответит до сброса. Владельцу — короткое обещание без текста ошибки
// (W1900, 19.12.2026: «вернусь, когда восстановится лимит»), одно на чат до сброса; сам ответ
// придёт ходом пробуждения после сброса (turnFailureWake, notBefore). Срок обещания лежит в
// состоянии дросселя Alert в data/ (packages/alert-state, ключ `limit-promise:<чат>`, суть —
// время сброса), поэтому рестарт службы до сброса не даёт второго обещания.
const LIMIT_PROMISE = "limit-promise:";

export function modelLimitText(): string {
  return tr(
    "I'll be back when the model limit resets.",
    "Вернусь, когда восстановится лимит модели.",
  );
}

/** Только для тестов: забыть обещания о лимите. */
export function resetLimitPromises(dir: string = dataDir()): void {
  updateAlertState(dir, (state) => {
    let changed = false;
    for (const key of Object.keys(state))
      if (key.startsWith(LIMIT_PROMISE)) {
        delete state[key];
        changed = true;
      }
    return changed;
  });
}

/** Обещание до сброса уже дано: запись есть, сброс ещё впереди и часы не ушли назад. */
function limitPromised(dir: string, chat: string, now: number): boolean {
  const record = readAlertState(dir)[`${LIMIT_PROMISE}${chat}`];
  if (record === undefined) return false;
  const until = Number(record.essence);
  return Number.isFinite(until) && until > now && record.lastSentAt <= now;
}

function promiseAfterLimit(
  data: TelegramFailureData,
  send: NoticeSend,
  now: number,
  dir: string,
): void {
  const wait = modelLimitWaitMs(data);
  const chat = String(data.chatId ?? "");
  if (wait === null || chat === "") return;
  if (limitPromised(dir, chat, now)) return;
  const key = `${LIMIT_PROMISE}${chat}`;
  // Запись — до отправки: второй сбой того же лимита не шлёт второе обещание, пока первое в пути.
  // Не записалось — обещание всё равно уходит: лишнее обещание дешевле молчания.
  recordAlert(dir, key, String(now + wait), now);
  send(modelLimitText()).catch((error: unknown) => {
    alertResolved(dir, key);
    console.error(`[telegram] обещание о лимите не ушло: ${String(error)}`);
  });
}

// Разбирает сбой ровно один раз на ход: turn.failed и следующий за ним session.failed того
// же сбоя несут один ход (либо null), а второй упавший ход той же сессии будит агента снова.
// Сбой пробуждения глотаем: он не повод рушить обработчик события.
export function notifyTelegramFailure(
  sessionId: string,
  turnId: string | null,
  data: TelegramFailureData,
  send: NoticeSend,
  {
    now = Date.now(),
    authDispatch = dispatchModelAuth,
    wake = wakeAgent,
    dir = dataDir(),
  }: {
    now?: number;
    dir?: string;
    authDispatch?: (observation: AuthObservation) => Promise<void>;
    wake?: (input: AgentWakeInput) => string | null;
  } = {},
): Promise<void> {
  const provider = modelAuthFailure(data);
  if (turnId === "") {
    console.error(
      `[telegram] turn.failed без turnId, сессия ${sessionId}: уведомление считаю по сессии`,
    );
  }
  const claim = claimFailureNotification(
    sessionId,
    turnId === "" ? null : turnId,
    now,
  );
  if (claim === null) return Promise.resolve();
  const reply = async () => {
    try {
      await send(telegramFailureMessage(data));
    } catch (error) {
      releaseFailureNotification(sessionId, claim);
      throw error;
    }
  };
  if (provider) {
    const owner = notificationChat({
      ...process.env,
      TELEGRAM_DIGEST_CHAT_ID: "",
    });
    void authDispatch({
      provider,
      at: now,
      failed: true,
      answers: true,
      reply,
      ownerReply:
        !data.group && owner !== "" && String(data.chatId ?? "") === owner,
    });
    return Promise.resolve();
  }
  try {
    if (wake(turnFailureWake(sessionId, turnId, data, now)) === null)
      throw new Error("wake row not written");
    promiseAfterLimit(data, send, now, dir);
  } catch (error) {
    releaseFailureNotification(sessionId, claim);
    console.error(
      `[telegram] не смог разбудить агента по сбою хода: ${String(error)}`,
    );
  }
  return Promise.resolve();
}
