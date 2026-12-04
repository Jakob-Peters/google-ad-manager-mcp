import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = "sa@test.iam.gserviceaccount.com";
process.env.GOOGLE_PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----\\ntest\\n-----END PRIVATE KEY-----\\n";
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

/**
 * Regression: an hour of clean traffic, then every call
 * 401 UNAUTHENTICATED mid-session, while the same credentials kept working
 * locally.
 *
 * A Google access token lives 60 minutes. The cache stamped "valid for 55 min"
 * from the moment WE fetched, and google-auth-library returns the SAME token
 * while it still has life left. So at t=50 the stamp lapsed, the library
 * handed back the same token, and the stamp was RE-SET to t=105 — 45 minutes
 * of serving a token that died at t=60.
 *
 * It could only bite a long-lived process, which is exactly why local runs
 * (a fresh process per invocation, never reaching t=50) never reproduced it.
 * The cache must be keyed to the token's OWN expiry_date.
 */

const credentials: { access_token: string | null; expiry_date: number | null } = {
  access_token: null,
  expiry_date: null,
};
let mintCount = 0;

vi.mock("google-auth-library", () => ({
  JWT: class {
    credentials = credentials;
    async authorize(): Promise<void> {}
    async getAccessToken(): Promise<{ token: string }> {
      // the real library: hand back the existing token while it has life left,
      // and only mint a new one once it has been cleared or expired
      if (this.credentials.access_token && (this.credentials.expiry_date ?? 0) > Date.now()) {
        return { token: this.credentials.access_token };
      }
      mintCount += 1;
      this.credentials.access_token = `token-${mintCount}`;
      this.credentials.expiry_date = Date.now() + 60 * 60 * 1000; // 60 minutes
      return { token: this.credentials.access_token };
    }
  },
}));

const { getAccessToken, clearTokenCache } = await import("../../src/gam/auth.js");

describe("access-token cache is keyed to the token's real expiry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-26T10:00:00Z"));
    credentials.access_token = null;
    credentials.expiry_date = null;
    mintCount = 0;
    clearTokenCache();
  });
  afterEach(() => vi.useRealTimers());

  it("reuses a live token instead of minting on every call", async () => {
    expect(await getAccessToken()).toBe("token-1");
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(await getAccessToken()).toBe("token-1");
    expect(mintCount).toBe(1);
  });

  it("NEVER serves a token past its real expiry — the 401 incident", async () => {
    const first = await getAccessToken(); // minted 10:00, dies 11:00

    // 10:56 — inside the safety margin. The old code re-stamped the cache here
    // and then served this token until 11:51.
    vi.advanceTimersByTime(56 * 60 * 1000);
    const refreshed = await getAccessToken();
    expect(refreshed).not.toBe(first); // a NEW token, not a re-stamped dead one

    // 11:05 — past the original token's death. Whatever is served must be live.
    vi.advanceTimersByTime(9 * 60 * 1000);
    const later = await getAccessToken();
    expect(later).toBe(refreshed);
    expect(credentials.expiry_date!).toBeGreaterThan(Date.now());
  });

  it("keeps serving live tokens across a multi-hour process", async () => {
    // the lambda-lifetime case the old cache could not survive
    const seen = new Set<string>();
    for (let minute = 0; minute <= 180; minute += 5) {
      const token = await getAccessToken();
      seen.add(token);
      expect(credentials.expiry_date!).toBeGreaterThan(Date.now());
      vi.advanceTimersByTime(5 * 60 * 1000);
    }
    expect(seen.size).toBeGreaterThan(1); // it did refresh
    expect(mintCount).toBeLessThan(10); // ...without minting on every call
  });
});
