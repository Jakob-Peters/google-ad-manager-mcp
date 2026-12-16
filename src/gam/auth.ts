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

/** One token per set of scopes. */
const tokenCache = new Map<string, TokenCache>();

async function createJwtClient(scopes: string[]): Promise<JWT> {
  const { serviceAccountEmail, privateKey } = getCredentials();
  const jwtClient = new JWT({ email: serviceAccountEmail, key: privateKey, scopes });
  await jwtClient.authorize();
  return jwtClient;
}

/** Refresh this long before the token's REAL expiry. */
const TOKEN_SAFETY_MS = 5 * 60 * 1000;

/**
 * The cache is keyed to the token's OWN expiry, not to when it was fetched:
 * google-auth-library hands back the SAME token while it still has life left,
 * so "now + 55 min" on every fetch keeps serving a token after it has died (401s).
 */
async function cachedToken(scopes: string[], failure: string): Promise<string> {
  const key = scopes.join(" ");
  const cached = tokenCache.get(key);
  const now = Date.now();
  if (cached && cached.expiry > now) return cached.token;
  const jwtClient = cached?.jwtClient ?? (await createJwtClient(scopes));
  let tokenResponse = await jwtClient.getAccessToken();

  // If the library handed back a token that is already at or past our safety
  // margin, it will not refresh on its own — force it.
  if (!((jwtClient.credentials.expiry_date ?? 0) > now + TOKEN_SAFETY_MS)) {
    log.debug("auth", "cached token is inside its safety margin — forcing a refresh");
    jwtClient.credentials.access_token = null;
    jwtClient.credentials.expiry_date = null;
    tokenResponse = await jwtClient.getAccessToken();
  }
  if (!tokenResponse.token) throw new Error(failure);

  const realExpiry = jwtClient.credentials.expiry_date;
  // fall back to a CONSERVATIVE window if the library reports no expiry —
  // erring short costs one extra mint, erring long costs 401s
  const expiry = realExpiry ? realExpiry - TOKEN_SAFETY_MS : now + 30 * 60 * 1000;
  tokenCache.set(key, { token: tokenResponse.token, expiry, jwtClient });
  log.debug("auth", `access token cached for ${Math.round((expiry - now) / 60000)} min`);
  return tokenResponse.token;
}

export const getAccessToken = () => cachedToken(SCOPES, "Failed to obtain Google Ad Manager access token");

/** Test seam. */
export function clearTokenCache(): void {
  tokenCache.clear();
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
    const token = await cachedToken(STORAGE_SCOPES, "Failed to obtain a Cloud Storage access token for the GAM export download");
    const res = await fetch(exportApiUrl(url), { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      return { error: `download failed: HTTP ${res.status} ${res.statusText}` };
    }
    return { body: await res.text() };
  } catch (error) {
    return { error: `download failed: ${error instanceof Error ? error.message : "unknown error"}` };
  }
}
