// Чтение Google кодом Ивы: проверка почты и дни рождения (precheck.ts, birthdays.ts).
//
// С 01.02.2027 правила Google требуют, чтобы ИИ-агент ходил через `gwscli`. Код читает почту и
// календарь тремя запросами `gws`; здесь они переводятся в команды `gwscli`, а ответ — в прежнюю
// форму, поэтому разбор и правила отбора остались одни на оба подключения. Владелец ещё не
// переключился — работает прежний `gws`.
import { execFile } from "node:child_process";
import {
  childEnv,
  googleConnected,
  gwsBin,
  gwscliBin,
} from "./menu/gws-auth.ts";

/** Исход команды: код выхода (2 — не авторизован), нет бинаря или срок вышел; и вывод. */
export type GoogleRun = (
  args: readonly string[],
  timeoutMs: number,
) => Promise<{
  code: number | "missing" | "timeout";
  stdout: string;
  stderr?: string;
}>;

type Json = Record<string, unknown>;

export function exitCode(
  error: (Error & { code?: unknown; killed?: boolean }) | null,
) {
  if (error === null) return 0;
  if (error.code === "ENOENT") return "missing";
  if (error.killed === true) return "timeout";
  return typeof error.code === "number" ? error.code : 1;
}

const runCli =
  (bin: () => string): GoogleRun =>
  (args, timeoutMs) =>
    new Promise((resolve) => {
      // Сырое письмо с картинками внутри больше прежних 4 МБ: предел письма Gmail — 50 МБ.
      const options = {
        timeout: timeoutMs,
        env: childEnv(),
        maxBuffer: 80 << 20,
      };
      const child = execFile(bin(), [...args], options, (error, out, err) =>
        resolve({
          code: exitCode(error),
          stdout: String(out),
          stderr: String(err),
        }),
      );
      child.stdin?.end();
    });

const runGws = runCli(gwsBin);

/** У `gwscli` на любой отказ код 1; «входа нет» узнаётся по тексту и становится прежним кодом 2. */
export const runGwscli: GoogleRun = async (args, timeoutMs) => {
  const answer = await runCli(gwscliBin)(args, timeoutMs);
  return answer.code === 1 &&
    /no valid cached token/iu.test(answer.stderr ?? "")
    ? { ...answer, code: 2 }
    : answer;
};

const object = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
const list = (value: unknown): Json[] =>
  Array.isArray(value) ? value.map(object) : [];
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** JSON-объект ответа; другой ответ — null, и вызывающий отдаёт его как есть. */
function answerOf(stdout: string): Json | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Json)
      : null;
  } catch {
    return null;
  }
}

const reply = (value: Json) => ({ code: 0, stdout: JSON.stringify(value) });
const hasLabel = (letter: Json, label: string) =>
  !Array.isArray(letter.labelIds) || letter.labelIds.includes(label);

/** `Имя <адрес>` из полей письма. */
function fromOf(letter: Json): string {
  const sender = text(letter.sender);
  const name = list(letter.addressDisplayNames).find(
    (entry) => entry.emailAddress === sender,
  )?.displayName;
  return text(name) === "" || sender === ""
    ? sender
    : `${text(name)} <${sender}>`;
}

/** Есть ли в сыром письме (base64url) заголовок рассылки; свёрнутые строки заголовка не мешают. */
export function isNewsletter(raw: string): boolean {
  const head = Buffer.from(raw, "base64url").toString("latin1");
  const end = head.search(/\r?\n\r?\n/u);
  return /^list-unsubscribe:/imu.test(end < 0 ? head : head.slice(0, end));
}

/** Собственный день рождения и годовщины: прежний ответ отличал их полем, этот — только словами. */
const NOT_A_CONTACT_BIRTHDAY =
  /^(?:happy birthday|с дн[её]м рождения)|anniversary|годовщин/iu;

/** Запросы `gws` поверх `gwscli`. Письма списка помнятся до запроса их заголовков. */
export function gwscliReader(run: GoogleRun = runGwscli): GoogleRun {
  const letters = new Map<string, Json>();

  const mailList = async (params: Json, timeoutMs: number) => {
    const answer = await run(
      [
        "gmail",
        "search_threads",
        "--query",
        text(params.q),
        "--pageSize",
        String(params.maxResults),
      ],
      timeoutMs,
    );
    const page = answer.code === 0 ? answerOf(answer.stdout) : null;
    if (page === null) return answer;
    // Ветка отдаёт все свои письма, а запрос был о непрочитанных входящих.
    const found = list(page.threads)
      .flatMap((thread) => list(thread.messages))
      .filter(
        (letter) => hasLabel(letter, "UNREAD") && hasLabel(letter, "INBOX"),
      );
    for (const letter of found) letters.set(text(letter.id), letter);
    return reply({
      messages: found.map((letter) => ({ id: letter.id })),
      nextPageToken: page.nextPageToken,
    });
  };

  const mailHeaders = async (id: string, timeoutMs: number) => {
    const letter = letters.get(id) ?? {};
    const headers = [
      { name: "From", value: fromOf(letter) },
      { name: "Subject", value: text(letter.subject) },
    ];
    const answer = await run(
      ["gmail", "get_message", "--messageId", id, "--messageFormat", "RAW"],
      timeoutMs,
    );
    const page = answer.code === 0 ? answerOf(answer.stdout) : null;
    // Письмо с вложением сырым не отдают. Рассылки вложений не носят, а живое письмо терять нельзя.
    const withAttachment =
      answer.code === 1 &&
      /RAW format is not supported/iu.test(`${answer.stdout}${answer.stderr}`);
    if (page === null && !withAttachment) return answer;
    if (page !== null && isNewsletter(text(page.raw)))
      headers.push({ name: "List-Unsubscribe", value: "yes" });
    return reply({ id, payload: { headers } });
  };

  const birthdays = async (params: Json, timeoutMs: number) => {
    const timeZone = text(params.timeZone);
    // `gwscli` ждёт местное время без смещения.
    const local = (iso: unknown) =>
      new Date(text(iso))
        .toLocaleString("sv-SE", { timeZone })
        .replace(" ", "T");
    const answer = await run(
      [
        "calendar",
        "list_events",
        "--startTime",
        local(params.timeMin),
        "--endTime",
        local(params.timeMax),
        "--timeZone",
        timeZone,
        "--eventType",
        "BIRTHDAY",
        "--orderBy",
        "startTime",
        ...(params.pageToken ? ["--pageToken", text(params.pageToken)] : []),
      ],
      timeoutMs,
    );
    const page = answer.code === 0 ? answerOf(answer.stdout) : null;
    if (page === null) return answer;
    return reply({
      kind: "calendar#events",
      items: list(page.events)
        .filter(
          (event) => !NOT_A_CONTACT_BIRTHDAY.test(text(event.summary).trim()),
        )
        .map((event) => ({
          ...event,
          eventType: "birthday",
          // Контакта в ответе нет; ежегодное событие у каждого контакта своё и не меняется.
          birthdayProperties: {
            type: "birthday",
            contact: `people/${text(event.recurringEventId) || text(event.id)}`,
          },
        })),
      nextPageToken: page.nextPageToken,
    });
  };

  return (args, timeoutMs) => {
    const params = answerOf(args[args.indexOf("--params") + 1] ?? "") ?? {};
    if (args[0] === "calendar") return birthdays(params, timeoutMs);
    return "id" in params
      ? mailHeaders(text(params.id), timeoutMs)
      : mailList(params, timeoutMs);
  };
}

const reader = gwscliReader();

/** Запрос кода Ивы к Google через то подключение, которое есть сейчас. */
export const runGoogle: GoogleRun = (args, timeoutMs) =>
  (googleConnected() ? reader : runGws)(args, timeoutMs);

/** Сервисы, которыми Ива пользуется сама: по одному самому лёгкому чтению на каждый. */
const CHECKS = [
  { en: "mail", ru: "почта", args: ["gmail", "list_labels"] },
  { en: "calendar", ru: "календарь", args: ["calendar", "list_calendars"] },
  {
    en: "Drive",
    ru: "Диск",
    args: ["drive", "list_recent_files", "--pageSize", "1"],
  },
  { en: "tasks", ru: "задачи", args: ["tasks", "list_task_lists"] },
] as const;

export type GoogleCheck = {
  readonly ok: ReadonlyArray<{ en: string; ru: string }>;
  readonly failed: ReadonlyArray<{ en: string; ru: string; reason: string }>;
};

/** Настоящее чтение каждого сервиса: вход мог пройти, а галочка на странице Google — нет. */
export async function checkGoogle(
  run: GoogleRun = runGwscli,
): Promise<GoogleCheck> {
  const answers = await Promise.all(
    CHECKS.map(async ({ en, ru, args }) => {
      const { code, stdout, stderr } = await run(args, 45_000);
      const reason = `${en}: exit ${code} ${stderr || stdout}`
        .trim()
        .slice(0, 300);
      return { en, ru, good: code === 0, reason };
    }),
  );
  return {
    ok: answers.filter((a) => a.good).map(({ en, ru }) => ({ en, ru })),
    failed: answers
      .filter((a) => !a.good)
      .map(({ en, ru, reason }) => ({ en, ru, reason })),
  };
}
