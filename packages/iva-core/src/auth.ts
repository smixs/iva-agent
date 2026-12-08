import type { AuthFn, AuthPrincipal } from "./types.ts";

export type { AuthFn, AuthPrincipal };

export class UnauthenticatedError extends Error {
  readonly status = 401;
  constructor(message = "Unauthorized") {
    super(message);
    this.name = "UnauthenticatedError";
  }
}

export function extractBearerToken(
  authorizationHeader: string | null | undefined,
): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(.+)$/iu.exec(authorizationHeader.trim());
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : null;
}

function isLoopbackHost(host: string): boolean {
  const clean = host.trim().toLowerCase().replace(/^\[|\]$/gu, "");
  const hostname = clean.includes(":") && !clean.startsWith("::")
    ? clean.slice(0, clean.lastIndexOf(":"))
    : clean;
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname.startsWith("127.")
  );
}

export function localDev(): AuthFn<Request> {
  return (request: Request) => {
    if (process.env.EVE_DEV !== "1") return null;
    try {
      const host = request.headers.get("host") ?? new URL(request.url).host;
      if (!isLoopbackHost(host)) return null;
    } catch {
      return null;
    }
    return {
      authenticator: "local-dev",
      principalId: "local-dev",
      principalType: "developer",
      attributes: {},
    };
  };
}

export function placeholderAuth(): AuthFn<Request> {
  return () => null;
}

export function vercelOidc(): AuthFn<Request> {
  return () => null;
}

export async function routeAuth(
  request: Request,
  strategies: readonly AuthFn<Request>[] | AuthFn<Request>,
): Promise<AuthPrincipal | Response> {
  const list: readonly AuthFn<Request>[] = Array.isArray(strategies)
    ? strategies
    : [strategies as AuthFn<Request>];
  for (const strategy of list) {
    try {
      const principal = await strategy(request);
      if (principal !== null) return principal;
    } catch (error) {
      if (error instanceof UnauthenticatedError) {
        return new Response("unauthorized", { status: 401 });
      }
      return new Response("unauthorized", { status: 401 });
    }
  }
  return new Response("unauthorized", { status: 401 });
}
