import { timingSafeEqual } from "node:crypto";
import { jwtVerify, type JWTPayload } from "jose";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Bearer auth for the remote endpoint (RFC 6750 + RFC 9728). Two modes:
 *
 *  - MCP_BEARER_TOKEN: one shared secret, compared in constant time.
 *  - JWT_SECRET: HS256 tokens minted by your own OAuth authorization server
 *    (advertise it with OAUTH_AUTHORIZATION_SERVER). GAM_JWT_ISSUER and
 *    GAM_JWT_AUDIENCE are checked when set.
 *
 * With neither set, every request is refused: GAM data is never served anonymously.
 */

const ISSUER = process.env.GAM_JWT_ISSUER || undefined;
const AUDIENCE = process.env.GAM_JWT_AUDIENCE || undefined;

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface AuthResult {
  ok: boolean;
  userId?: string;
  email?: string;
  status?: number;
  error?: string;
  errorDescription?: string;
}

interface GamJwtPayload extends JWTPayload {
  sub: string;
  email?: string;
}

function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header) return undefined;
  const [scheme, token] = header.split(" ");
  return scheme?.toLowerCase() === "bearer" && token ? token : undefined;
}

export async function authenticate(req: IncomingMessage): Promise<AuthResult> {
  const shared = process.env.MCP_BEARER_TOKEN;
  const secret = process.env.JWT_SECRET;
  if (!shared && !secret) {
    // fail CLOSED: an unconfigured server must never serve GAM data anonymously
    console.error("[auth] neither MCP_BEARER_TOKEN nor JWT_SECRET is set — refusing all requests");
    return { ok: false, status: 500, error: "server_error", errorDescription: "Auth is not configured on this deployment." };
  }

  const token = bearer(req);
  if (!token) {
    return { ok: false, status: 401, error: "invalid_request", errorDescription: "Missing bearer token." };
  }

  if (shared && sameSecret(token, shared)) return { ok: true };
  if (!secret) return { ok: false, status: 401, error: "invalid_token", errorDescription: "Invalid bearer token." };

  try {
    const { payload } = await jwtVerify<GamJwtPayload>(token, new TextEncoder().encode(secret), {
      issuer: ISSUER,
      audience: AUDIENCE,
    });
    return { ok: true, userId: payload.sub, email: payload.email };
  } catch (error) {
    const message = error instanceof Error ? error.message : "verification failed";
    return { ok: false, status: 401, error: "invalid_token", errorDescription: message };
  }
}

/**
 * RFC 6750 challenge. `resource_metadata` points the client at THIS endpoint's
 * RFC 9728 document so it can discover where to authorize.
 */
export function sendAuthChallenge(res: ServerResponse, auth: AuthResult, host: string, resourcePath: string): void {
  const metadataUrl = `https://${host}/.well-known/oauth-protected-resource${resourcePath === "/mcp" ? "" : resourcePath}`;
  const status = auth.status ?? 401;
  if (status === 401) {
    res.setHeader(
      "WWW-Authenticate",
      `Bearer realm="google-ad-manager-mcp", error="${auth.error ?? "invalid_token"}", ` +
        `error_description="${(auth.errorDescription ?? "").replace(/"/g, "'")}", ` +
        `resource_metadata="${metadataUrl}"`,
    );
  }
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      error: auth.error ?? "invalid_token",
      error_description: auth.errorDescription,
      resource_metadata: metadataUrl,
    }),
  );
}

/** Host the request actually arrived on (works on preview URLs too). */
export function canonicalHost(req: IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-host"];
  const host = (Array.isArray(forwarded) ? forwarded[0] : forwarded) || req.headers.host || "localhost";
  return host;
}
