import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { z } from "zod";
import type { ToolDefinition } from "./types.ts";

export const WEB_FETCH_INPUT_SCHEMA = z.strictObject({
  format: z
    .enum(["markdown", "text", "html"])
    .describe(
      'The format to return the content in (text, markdown, or html). HTML responses are automatically converted to the requested format. Defaults to "markdown".',
    )
    .optional(),
  timeout: z
    .number()
    .describe("Optional timeout in seconds. Defaults to 30, max 120.")
    .optional(),
  url: z
    .string()
    .describe(
      "The fully-formed URL to fetch content from. Must start with https://.",
    ),
});

export const WEB_FETCH_OUTPUT_SCHEMA = z.strictObject({
  content: z.string(),
  contentType: z.string(),
  status: z.number(),
  truncated: z.boolean(),
  url: z.string(),
});

export type WebFetchToolInput = z.infer<typeof WEB_FETCH_INPUT_SCHEMA>;
export type WebFetchToolOutput = z.infer<typeof WEB_FETCH_OUTPUT_SCHEMA>;

const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 50_000;

// A site that answers on its bare name with a hop to `www.` (or to another path on itself)
// is still the site the caller named, so the hop is followed instead of handed back as an
// error. Every hop passes assertSafeUrl again; a hop to any other host is refused as before.
const MAX_SAME_SITE_HOPS = 3;
const bareHost = (url: URL): string => url.hostname.replace(/^www\./u, "");

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase().replace(/^\[|\]$/gu, "");
  if (lower === "::" || lower === "::1") return true;
  if (lower.startsWith("::ffff:")) {
    const v4 = lower.slice(7);
    if (isIP(v4) === 4) return isBlockedIpv4(v4);
  }
  if (/^(?:fc|fd|fe[89ab]|ff)/u.test(lower)) return true;
  return false;
}

function isBlockedIp(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isBlockedIpv4(address);
  if (family === 6) return isBlockedIpv6(address);
  return true;
}

async function assertSafeUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Only https:// URLs are allowed");
  }
  const host = parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error(`Blocked host: ${host}`);
  }
  if (isIP(host) !== 0) {
    if (isBlockedIp(host)) throw new Error(`Blocked IP address: ${host}`);
    return parsed;
  }
  const records = await lookup(host, { all: true });
  if (records.length === 0) throw new Error(`DNS lookup returned no addresses for ${host}`);
  for (const rec of records) {
    if (isBlockedIp(rec.address)) {
      throw new Error(`Blocked resolved IP address for ${host}`);
    }
  }
  return parsed;
}

function htmlToText(html: string, mode: "markdown" | "text"): string {
  let out = html
    .replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/giu, " ")
    .replace(/<!--[\s\S]*?-->/gu, " ");
  if (mode === "markdown") {
    out = out
      .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/giu, (_m, lvl: string, txt: string) =>
        `\n${"#".repeat(Number(lvl))} ${txt.replace(/<[^>]+>/gu, "").trim()}\n`,
      )
      .replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/giu, (_m, href: string, txt: string) => {
        const clean = txt.replace(/<[^>]+>/gu, "").trim();
        return clean ? `[${clean}](${href})` : href;
      })
      .replace(/<li[^>]*>/giu, "\n- ")
      .replace(/<(?:p|div|section|article|br|tr)[^>]*>/giu, "\n");
  } else {
    out = out.replace(/<(?:p|div|section|article|br|tr|li|h[1-6])[^>]*>/giu, "\n");
  }
  return out
    .replace(/<[^>]+>/gu, " ")
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;/giu, "'")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

async function readCappedText(response: Response): Promise<{ text: string; truncated: boolean }> {
  const lenHeader = response.headers.get("content-length");
  if (lenHeader !== null) {
    const parsed = Number(lenHeader);
    if (Number.isFinite(parsed) && parsed > MAX_BODY_BYTES) {
      throw new Error("Response exceeds 5 MB limit");
    }
  }
  const reader = response.body?.getReader();
  if (!reader) return { text: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("Response exceeds 5 MB limit");
    }
    chunks.push(value);
  }
  const merged = Buffer.concat(chunks);
  return { text: merged.toString("utf8"), truncated: false };
}

export async function executeWebFetch(
  input: WebFetchToolInput,
  options: { readonly abortSignal?: AbortSignal } = {},
): Promise<WebFetchToolOutput> {
  const timeoutSec = Math.min(120, Math.max(1, input.timeout ?? 30));
  const format = input.format ?? "markdown";
  const timeoutSignal = AbortSignal.timeout(timeoutSec * 1000);
  const signal = options.abortSignal
    ? AbortSignal.any([options.abortSignal, timeoutSignal])
    : timeoutSignal;

  let currentUrl = await assertSafeUrl(input.url);
  let response: Response;
  for (let hops = 0; ; hops++) {
    response = await fetch(currentUrl.toString(), {
      method: "GET",
      redirect: "manual",
      signal,
      headers: {
        "user-agent": "Iva/1.0 (+https://github.com/smixs/iva-agent)",
        accept: "text/markdown, text/html, text/plain, application/json;q=0.9, */*;q=0.5",
      },
    });
    const location =
      response.status >= 300 && response.status < 400
        ? response.headers.get("location")
        : null;
    if (!location) break;
    const target = new URL(location, currentUrl);
    if (
      hops >= MAX_SAME_SITE_HOPS ||
      target.protocol !== "https:" ||
      bareHost(target) !== bareHost(currentUrl)
    ) {
      throw new Error(`URL redirected to ${target.toString()}`);
    }
    await response.body?.cancel();
    currentUrl = await assertSafeUrl(target.toString());
  }
  if (!response.ok) {
    throw new Error(`Request failed with status code: ${response.status}`);
  }

  const contentType = response.headers.get("content-type") ?? "text/plain";
  const body = await readCappedText(response);
  let content = body.text;
  let truncated = body.truncated;
  if (format !== "html" && /text\/html|application\/xhtml/iu.test(contentType)) {
    content = htmlToText(content, format);
  }
  if (content.length > MAX_OUTPUT_CHARS) {
    content = content.slice(0, MAX_OUTPUT_CHARS);
    truncated = true;
  }
  return {
    url: currentUrl.toString(),
    status: response.status,
    contentType,
    content,
    truncated,
  };
}

export const webFetch: ToolDefinition<unknown, WebFetchToolOutput> = {
  __eveKind: "tool",
  description:
    "Fetch a webpage via https:// and return markdown, text, or html (read-only, timeout 30s max 120s, cap 5 MB).",
  inputSchema: WEB_FETCH_INPUT_SCHEMA,
  outputSchema: WEB_FETCH_OUTPUT_SCHEMA,
  async execute(input, ctx) {
    return executeWebFetch(input as WebFetchToolInput, { abortSignal: ctx.abortSignal });
  },
};

export default webFetch;
