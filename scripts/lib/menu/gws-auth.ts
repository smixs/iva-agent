// Headless OAuth relay for `gwscli`, Google's official Workspace CLI for AI agents.
//
// `gwscli auth login` only supports the loopback flow: it starts a local HTTP server on
// http://127.0.0.1:<random-port> and waits for Google to redirect the browser there with the
// authorization code. On a headless server the user's browser is on a different machine, so the
// redirect never reaches the server's listener and the flow can never complete.
//
// This module drives the same flow from the bot: start gwscli (capturing its auth URL + loopback
// port), hand the URL to the user over Telegram, and when the user pastes the failed redirect URL
// back, replay it against the loopback listener locally on the server so gwscli finishes and stores
// the token. Pure parsers are separated for unit testing.
//
// The former `gws` connection is only read here: until the owner switches, Iva keeps working
// through it, and plugins that call `gws` keep their key after the switch.
import { execFile, spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { readFile } from "node:fs/promises";
import {
  existsSync,
  openSync,
  closeSync,
  readFileSync,
  rmSync,
  mkdirSync,
} from "node:fs";
import { homedir } from "node:os";
import { writeFileAtomicSync } from "#lib/fs-atomic.ts";
import { processCommand } from "../process-command.ts";
import { join, dirname } from "node:path";
import { servicePath } from "../../../packages/claude-command/index.ts";

export interface AuthChallenge {
  url: string;
  port: number;
}

export interface AuthSession extends AuthChallenge {
  pid: number;
}

export interface RelayResult {
  ok: boolean;
  status: number | undefined;
  error?: string;
}

interface StartAuthOptions {
  timeoutMs?: number;
}

interface RelayCodeOptions {
  timeoutMs?: number;
}

function textValue(value: unknown): string {
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- Preserve the legacy parser's String coercion for arbitrary inputs.
  return value === null || value === undefined ? "" : String(value);
}

// --- Pure parsers (unit-tested in gws-auth.test.ts) ---

// From the CLI's output, pull the Google consent URL and the loopback port it registered.
// Returns { url, port } once they are printed, else null.
// redirect_uri comes URL-encoded (`http%3A%2F%2F127.0.0.1%3A41803%2F`); searchParams decodes it.
export function parseAuthChallenge(logText: unknown): AuthChallenge | null {
  const text = textValue(logText);
  const url = text.match(/https:\/\/accounts\.google\.com\/[^\s]+/)?.[0];
  if (!url) return null;
  try {
    const redirect = new URL(url).searchParams.get("redirect_uri");
    if (!redirect) return null;
    const port = loopbackPort(redirect);
    return port === null ? null : { url, port };
  } catch {
    return null;
  }
}

// Port of an explicit `http://localhost:<port>` or `http://127.0.0.1:<port>` URL, else null.
function loopbackPort(redirect: string): number | null {
  const target = new URL(redirect);
  if (target.protocol !== "http:") return null;
  if (target.hostname !== "localhost" && target.hostname !== "127.0.0.1") {
    return null;
  }
  // URL drops the scheme's default port, so an explicit :80 reads as "".
  const explicit =
    target.port ||
    (/^http:\/\/[^/?#]*:0*80(?:[/?#]|$)/i.test(redirect) ? "80" : "");
  const port = Number(explicit);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

// Normalize whatever the user pasted back into the raw callback query string (must carry `code`).
// Chrome may hide http://. The first visible scheme can belong to iss or scope, not the redirect.
export function extractCallbackQuery(input: unknown): string | null {
  const text = textValue(input).trim();
  if (!text) return null;

  if (/^4\/[\w-]+$/.test(text)) return `code=${text}`;
  const query = text.slice(text.indexOf("?") + 1).split(/[\s#]/)[0];
  return new URLSearchParams(query).get("code") ? query : null;
}

// --- Environment: resolve gws + node without relying on the service PATH ---
// Prefer the user prefix used by install/update over an older global gws.
// Keep the old nvm location as a fallback before its first update, and make Node
// available for the launcher's `#!/usr/bin/env node` shebang.
const NODE_BIN_DIR = dirname(process.execPath);

function cliBin(name: string, nodeBinDir: string, home: string) {
  for (const dir of [join(home, ".local/bin"), nodeBinDir]) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return name;
}

export const gwsBin = (nodeBinDir = NODE_BIN_DIR, home = homedir()) =>
  cliBin("gws", nodeBinDir, home);
export const gwscliBin = (nodeBinDir = NODE_BIN_DIR, home = homedir()) =>
  cliBin("gwscli", nodeBinDir, home);

export function childEnv() {
  const bins = servicePath(NODE_BIN_DIR, homedir());
  const path = process.env.PATH ? `${bins}:${process.env.PATH}` : bins;
  return { ...process.env, PATH: path };
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// One Google account per config directory, in both CLIs.
const GWS_DIR = join(homedir(), ".config/gws");
export const GWSCLI_DIR =
  process.platform === "darwin"
    ? join(homedir(), "Library/Application Support/gwscli")
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "gwscli");
const CLIENT_PATH = join(GWSCLI_DIR, "client_credentials.json");
const TOKEN_PATH = join(GWSCLI_DIR, "token.json");
const OLD_TOKEN_PATHS = [
  "credentials.enc",
  "credentials.json",
  "token_cache.json",
];

/** The key is saved, the sign-in may still be ahead. */
export const hasGoogleClient = () => existsSync(CLIENT_PATH);
/** Iva works through the official CLI. */
export const googleConnected = () => existsSync(TOKEN_PATH);
/** Only the former `gws` connection is there: the owner has not switched yet. */
export const onOldGoogle = () =>
  !googleConnected() &&
  OLD_TOKEN_PATHS.some((file) => existsSync(join(GWS_DIR, file)));

// The CLI itself asks for the narrow `drive.file`, which cannot touch the owner's older files,
// and has no scope for the whole mailbox. The owner grants access once, so ask for both here.
const WIDE_SCOPES = [
  "https://www.googleapis.com/auth/drive",
  "https://mail.google.com/",
];

/** The consent URL with full access to Drive and mail. */
export function withWideScopes(url: string): string {
  const consent = new URL(url);
  const scopes = new Set(
    (consent.searchParams.get("scope") ?? "").split(/\s+/u).filter(Boolean),
  );
  for (const scope of WIDE_SCOPES) scopes.add(scope);
  consent.searchParams.set("scope", [...scopes].join(" "));
  return consent.href;
}

/** `gwscli auth …` with an answer on stdin; the output never leaves this function. */
function authCommand(args: string[], answer = ""): Promise<boolean> {
  return new Promise((resolve) => {
    const child = execFile(
      gwscliBin(),
      args,
      { timeout: 30_000, env: childEnv() },
      (error) => resolve(!error),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(answer);
  });
}

/**
 * Saves the owner's client file in gwscli. `auth setup` reads a file and asks on stdin whether the
 * former sign-in may be dropped. The copy lives for the length of the call.
 */
export async function saveGoogleClient(raw: string): Promise<boolean> {
  stopAuth();
  mkdirSync(GWSCLI_DIR, { recursive: true, mode: 0o700 });
  const copy = join(GWSCLI_DIR, `.iva-client-${process.pid}.json`);
  try {
    writeFileAtomicSync(copy, raw, { mode: 0o600 });
    const saved = await authCommand(
      ["auth", "setup", `--oauth_client_file=${copy}`],
      "Y\n",
    );
    // Usage reports to Google are on by default; an assistant's server has no business sending them.
    if (saved) await authCommand(["logging", "off"]);
    return saved;
  } finally {
    rmSync(copy, { force: true });
  }
}

/** Drops the sign-in; with `client` also the saved key. */
export async function dropGoogle({ client }: { client: boolean }) {
  stopAuth();
  await authCommand(["auth", client ? "reset" : "logout"], "Y\n");
  // Offline or already revoked: the files must go all the same.
  rmSync(TOKEN_PATH, { force: true });
  if (client) {
    rmSync(CLIENT_PATH, { force: true });
    for (const file of ["client_secret.json", ...OLD_TOKEN_PATHS])
      rmSync(join(GWS_DIR, file), { force: true });
  }
}

// The login owner lives beside the account: the menu may expire or the bridge may restart
// while the listener is still alive.
const pidPath = join(GWSCLI_DIR, ".iva-login.pid");
const logPath = join(GWSCLI_DIR, ".iva-login.log");

function loginPid(): number | null {
  if (!existsSync(pidPath)) return null;
  const pid = Number(readFileSync(pidPath, "utf8"));
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

function forgetLogin(pid: number) {
  if (loginPid() !== pid) return;
  rmSync(pidPath, { force: true });
  rmSync(logPath, { force: true });
}

export function stopAuth(pid = loginPid()) {
  if (!pid || loginPid() !== pid) return;
  // A recycled PID isn't ours. A matching detached launcher and its listener
  // are one process group.
  if (/(?:^|[\s/])gwscli\s+auth\s+login(?:\s|$)/.test(processCommand(pid))) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  forgetLogin(pid);
}

// Publish ownership before polling, not after the challenge arrives. gwscli asks Google for the
// scopes of every service before it prints the URL: 22 s on a server, so never await this in the
// bridge loop.
export async function startAuth({
  timeoutMs = 90_000,
}: StartAuthOptions = {}): Promise<AuthSession | null> {
  stopAuth();
  mkdirSync(GWSCLI_DIR, { recursive: true, mode: 0o700 });
  rmSync(logPath, { force: true });
  const fd = openSync(logPath, "wx", 0o600);
  let child;
  try {
    child = spawn(gwscliBin(), ["auth", "login"], {
      env: childEnv(),
      detached: true,
      stdio: ["ignore", fd, fd],
    });
  } finally {
    closeSync(fd);
  }
  child.once("error", () => {}); // spawn failure has no pid
  const pid = child.pid;
  if (!pid) {
    rmSync(logPath, { force: true });
    return null;
  }
  try {
    writeFileAtomicSync(pidPath, String(pid), { mode: 0o600 });
  } catch (error) {
    process.kill(-pid, "SIGTERM");
    rmSync(logPath, { force: true });
    throw error;
  }
  child.once("exit", () => {
    try {
      forgetLogin(pid);
    } catch {
      // A filesystem failure here must not crash the bridge. The next login retries cleanup.
    }
  });
  child.unref();

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(250);
    let logText = "";
    try {
      logText = await readFile(logPath, "utf8");
    } catch {
      /* not written yet */
    }
    if (loginPid() !== pid) return null;
    const parsed = parseAuthChallenge(logText);
    if (parsed) {
      // The launcher still owns the open fd, but the URL needn't stay on disk.
      rmSync(logPath, { force: true });
      return { pid, port: parsed.port, url: withWideScopes(parsed.url) };
    }
  }
  stopAuth(pid);
  return null;
}

/** Waits for the login process to exchange the code and exit. */
export async function signedIn(pid: number, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (loginPid() === pid && Date.now() < deadline) await sleep(250);
  return loginPid() !== pid && googleConnected();
}

// Replay the callback query against the loopback listener on the server, completing the flow gwscli
// is waiting on. Returns { ok, status }.
export function relayCode(
  port: number,
  query: string,
  { timeoutMs = 8000 }: RelayCodeOptions = {},
): Promise<RelayResult> {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: `/?${query}`,
        method: "GET",
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode;
        res.resume();
        res.on("end", () =>
          resolve({
            ok: (status ?? 0) >= 200 && (status ?? 0) < 400,
            status,
          }),
        );
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, status: 0 });
    });
    req.on("error", (error) =>
      resolve({ ok: false, status: 0, error: error.message }),
    );
    req.end();
  });
}
