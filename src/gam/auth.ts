import { JWT } from "google-auth-library";
import { getCredentials } from "../config.js";
import { log } from "../log.js";

/**
 * Service-account JWT auth:
 * one token serves both SOAP (Authorization: Bearer header) and REST.
 * Scopes: current docs list auth/admanager; auth/dfp is the legacy SOAP scope
 * that still works — requesting both is harmless.
 */
const SCOPES = [
  "https://www.googleapis.com/auth/dfp",
  "https://www.googleapis.com/auth/admanager",
];

interface TokenCache {
  token: string;
  expiry: number;
  jwtClient: JWT;
}

let tokenCache: TokenCache | undefined;

async function createJwtClient(): Promise<JWT> {
  const { serviceAccountEmail, privateKey } = getCredentials();
  const jwtClient = new JWT({ email: serviceAccountEmail, key: privateKey, scopes: SCOPES });
  await jwtClient.authorize();
  return jwtClient;
}

/** Refresh this long before the token's REAL expiry. */
const TOKEN_SAFETY_MS = 5 * 60 * 1000;

/**
 * A Google access token lives 60 minutes, and the cache must be keyed to the
 * token's OWN expiry — not to when we happened to fetch it.
 *
 * The previous version cached for "now + 55 min" on every fetch, which is
 * wrong in a way that only bites a long-lived process. google-auth-library
 * hands back the SAME token while it still has life left (verified: identical
 * token, unchanged expiry_date), so the sequence ran:
 *
 *   t=0   mint a token that dies at t=60; cache stamped "valid to t=55"
 *   t=50  our stamp is within its 5-min buffer, so we call getAccessToken()
 *         again — the library returns the SAME token, and we RE-STAMP the
 *         cache to t=105
 *   t=60  the real token dies
 *   t=60..105  we keep serving a dead token → 401 UNAUTHENTICATED
 *
 * This happened in a real deployment: an hour of clean
 * traffic, then every call 401ing mid-session, while the same credentials kept
 * working locally — because a local run is a fresh process that never reaches
 * t=50. Trusting `credentials.expiry_date` removes the guess.
 */
export async function getAccessToken(): Promise<string> {
  const now = Date.now();
  if (tokenCache && tokenCache.expiry > now) {
    return tokenCache.token;
  }
  const jwtClient = tokenCache?.jwtClient ?? (await createJwtClient());
  let tokenResponse = await jwtClient.getAccessToken();

  // If the library handed back a token that is already at or past our safety
  // margin, it will not refresh on its own — force it.
  if (!expiresAfterMargin(jwtClient.credentials.expiry_date, now)) {
    log.debug("auth", "cached token is inside its safety margin — forcing a refresh");
    jwtClient.credentials.access_token = null;
    jwtClient.credentials.expiry_date = null;
    tokenResponse = await jwtClient.getAccessToken();
  }

  if (!tokenResponse.token) {
    throw new Error("Failed to obtain Google Ad Manager access token");
  }

  const realExpiry = jwtClient.credentials.expiry_date;
  // fall back to a CONSERVATIVE window if the library reports no expiry —
  // erring short costs one extra mint, erring long costs 401s
  const expiry = realExpiry ? realExpiry - TOKEN_SAFETY_MS : now + 30 * 60 * 1000;
  tokenCache = { token: tokenResponse.token, expiry, jwtClient };
  log.debug("auth", `access token cached for ${Math.round((expiry - now) / 60000)} min`);
  return tokenResponse.token;
}

/** Does this token still have more than the safety margin left? */
function expiresAfterMargin(expiryDate: number | null | undefined, now: number): boolean {
  return typeof expiryDate === "number" && expiryDate > now + TOKEN_SAFETY_MS;
}

/** Test seam. */
export function clearTokenCache(): void {
  tokenCache = undefined;
}

/**
 * Cloud Storage read scope, used ONLY to download GAM's own exported files
 * (ads.txt diagnostics). Deliberately a SEPARATE token from the GAM one: the
 * ad-manager token is sent on every API call and has no business carrying
 * storage rights, and the download happens on one rarely-used tool.
 *
 * Live-verified 2026-08-26: the GAM export URL returns 403 AccessDenied under
 * the admanager scope and 200 under this one. GAM hands out a
 * storage.cloud.google.com link — that is the interactive BROWSER host and it
 * redirects to a sign-in page; storage.googleapis.com is the API host for the
 * same object and accepts a bearer token. See downloadGamExport().
 */
const STORAGE_SCOPES = ["https://www.googleapis.com/auth/devstorage.read_only"];

let storageTokenCache: TokenCache | undefined;

async function getStorageAccessToken(): Promise<string> {
  const now = Date.now();
  if (storageTokenCache && storageTokenCache.expiry > now) {
    return storageTokenCache.token;
  }
  const client =
    storageTokenCache?.jwtClient ??
    (() => {
      const { serviceAccountEmail, privateKey } = getCredentials();
      return new JWT({ email: serviceAccountEmail, key: privateKey, scopes: STORAGE_SCOPES });
    })();
  let tokenResponse = await client.getAccessToken();
  // same expiry-keying fix as getAccessToken — this cache copied the bug
  if (!expiresAfterMargin(client.credentials.expiry_date, now)) {
    client.credentials.access_token = null;
    client.credentials.expiry_date = null;
    tokenResponse = await client.getAccessToken();
  }
  if (!tokenResponse.token) throw new Error("Failed to obtain a Cloud Storage access token for the GAM export download");
  const storageExpiry = client.credentials.expiry_date
    ? client.credentials.expiry_date - TOKEN_SAFETY_MS
    : now + 30 * 60 * 1000;
  storageTokenCache = { token: tokenResponse.token, expiry: storageExpiry, jwtClient: client };
  log.debug("auth", "obtained fresh storage access token");
  return tokenResponse.token;
}

/** Host rewrite: browser endpoint → API endpoint for the same object. */
export function exportApiUrl(url: string): string {
  return url.replace("https://storage.cloud.google.com/", "https://storage.googleapis.com/");
}

/**
 * Fetch a GAM-exported file as text. Returns undefined (never throws) so a
 * download failure degrades the tool to the URL it always returned, rather
 * than removing an answer it used to give.
 */
export async function downloadGamExport(url: string): Promise<{ body: string } | { error: string }> {
  try {
    const token = await getStorageAccessToken();
    const res = await fetch(exportApiUrl(url), { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      return { error: `download failed: HTTP ${res.status} ${res.statusText}` };
    }
    return { body: await res.text() };
  } catch (error) {
    return { error: `download failed: ${error instanceof Error ? error.message : "unknown error"}` };
  }
}

/** Test seam. */
export function clearStorageTokenCache(): void {
  storageTokenCache = undefined;
}
