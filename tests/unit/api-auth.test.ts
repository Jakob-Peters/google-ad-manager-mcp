import type { IncomingMessage } from "node:http";
import { SignJWT } from "jose";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";

const SECRET = "test-secret-test-secret-test-secret";
let authenticate: typeof import("../../api/lib/oauth-auth.js").authenticate;
beforeAll(async () => {
  process.env.GAM_JWT_AUDIENCE = "gam";
  process.env.GAM_JWT_ISSUER = "https://issuer.example";
  ({ authenticate } = await import("../../api/lib/oauth-auth.js"));
});
beforeEach(() => {
  delete process.env.MCP_BEARER_TOKEN;
  delete process.env.JWT_SECRET;
});
const req = (authorization?: string) => ({ headers: { authorization } }) as IncomingMessage;
const jwt = (audience: string, issuer = "https://issuer.example", exp = "1h", secret = SECRET) =>
  new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setAudience(audience).setIssuer(issuer).setExpirationTime(exp).sign(new TextEncoder().encode(secret));

it("refuses everything when no auth is configured", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await authenticate(req("Bearer anything"))).toMatchObject({ ok: false, status: 500 });
});

it("shared token: only the exact token passes", async () => {
  process.env.MCP_BEARER_TOKEN = "right";
  expect(await authenticate(req("Bearer right"))).toEqual({ ok: true });
  for (const h of [undefined, "Bearer wrong", "Bearer ", "Basic right"]) expect(await authenticate(req(h))).toMatchObject({ ok: false, status: 401 });
});

it("JWT: wrong audience, issuer, key, algorithm or an expired token is refused", async () => {
  process.env.JWT_SECRET = SECRET;
  expect(await authenticate(req(`Bearer ${await jwt("gam")}`))).toEqual({ ok: true });
  const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from('{"aud":"gam","iss":"https://issuer.example"}').toString("base64url")}.`;
  for (const t of [await jwt("other"), await jwt("gam", "https://evil.example"), await jwt("gam", undefined, "-1h"), await jwt("gam", undefined, "1h", `${SECRET}x`), none])
    expect(await authenticate(req(`Bearer ${t}`))).toMatchObject({ ok: false, status: 401, error: "invalid_token" });
});
