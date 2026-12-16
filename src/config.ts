import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Central configuration. All env access goes through here.
 * Version pins live in exactly one place (this file + catalog/pin.json for the
 * REST discovery revision, written by scripts/pin-discovery.ts).
 */

export const GAM_SOAP_API_VERSION = process.env.GAM_API_VERSION?.trim() || "v202608";
export const GAM_SOAP_ENDPOINT_BASE = "https://ads.google.com/apis/ads/publisher";
export const GAM_SOAP_NAMESPACE = `https://www.google.com/apis/ads/publisher/${GAM_SOAP_API_VERSION}`;
export const GAM_REST_BASE = "https://admanager.googleapis.com/v1";
export const APPLICATION_NAME = "google-ad-manager-mcp";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Minimal .env loader — no dependency, loaded once at import time.
 *  Values already present in process.env win (shell/.mcp.json overrides file). */
function loadDotEnv(): void {
  const envPath = join(REPO_ROOT, ".env");
  if (!existsSync(envPath)) return;
  const text = readFileSync(envPath, "utf-8");
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (process.env[key] !== undefined) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}
loadDotEnv();

function optionalEnv(name: string): string | undefined {
  // Values sometimes arrive wrapped in quotes — strip them.
  return process.env[name]?.replace(/^["']|["']$/g, "").trim() || undefined;
}

export interface GamCredentials {
  serviceAccountEmail: string;
  privateKey: string;
}

/** Throws with an actionable message when credentials are absent —
 *  the server must still boot and list tools without them (lazy init). */
export function getCredentials(): GamCredentials {
  const serviceAccountEmail = optionalEnv("GOOGLE_SERVICE_ACCOUNT_EMAIL");
  const privateKeyRaw = optionalEnv("GOOGLE_PRIVATE_KEY");
  if (!serviceAccountEmail || !privateKeyRaw) {
    throw new Error(
      "GAM credentials not configured. Set GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_PRIVATE_KEY " +
        "in .env (see .env.example).",
    );
  }
  return {
    serviceAccountEmail,
    privateKey: privateKeyRaw.replace(/\\n/g, "\n"),
  };
}

export function hasCredentials(): boolean {
  return Boolean(optionalEnv("GOOGLE_SERVICE_ACCOUNT_EMAIL") && optionalEnv("GOOGLE_PRIVATE_KEY"));
}

export function getNetworkCode(): string {
  const code = optionalEnv("GOOGLE_AD_MANAGER_NETWORK_CODE");
  if (!code) {
    throw new Error(
      "GOOGLE_AD_MANAGER_NETWORK_CODE not configured. Set it in .env (see .env.example).",
    );
  }
  return code;
}

export function getTestNetworkCode(): string | undefined {
  return optionalEnv("GAM_TEST_NETWORK_CODE");
}

/** Networks tools may address: production + (when set) the test network. */
export function allowedNetworkCodes(): string[] {
  const codes = [getNetworkCode()];
  const test = getTestNetworkCode();
  if (test) codes.push(test);
  return codes;
}

export function assertAllowedNetwork(networkCode: string): void {
  if (!allowedNetworkCodes().includes(networkCode)) {
    throw new Error(
      `Network code ${networkCode} is not in the allowlist (${allowedNetworkCodes().join(", ")}). ` +
        "Tools only address the configured production network and, when set, GAM_TEST_NETWORK_CODE.",
    );
  }
}

/** The network a tool call addresses: `network_code` or the configured one, always checked against the allowlist. */
export function resolveNetwork(args: Record<string, unknown>): string {
  const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
  assertAllowedNetwork(networkCode);
  return networkCode;
}

function numericEnv(name: string, fallback: number): number {
  const raw = optionalEnv(name);
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** GAM 360: 8 req/s network ceiling shared by ALL API apps — default well below it. */
export const GAM_RPS = numericEnv("GAM_RPS", 4);
/** Forecast quota is separate; Google guidance ≈2/s. */
export const GAM_FORECAST_RPS = numericEnv("GAM_FORECAST_RPS", 2);
/** Test networks are not 360 → 2 req/s. */
export const GAM_TEST_NETWORK_RPS = numericEnv("GAM_TEST_NETWORK_RPS", 2);
/** Report-job budget guard (~250/hr/user shared UI+API). Warn threshold. */
export const REPORT_JOBS_PER_HOUR_BUDGET = numericEnv("GAM_REPORT_JOBS_BUDGET", 100);

export interface DiscoveryPin {
  revision: string;
  pinnedAt: string;
  dimensionCount: number;
  metricCount: number;
}

/** The pinned REST discovery revision (written by scripts/pin-discovery.ts). */
export function getDiscoveryPin(): DiscoveryPin | undefined {
  const pinPath = join(REPO_ROOT, "catalog", "pin.json");
  if (!existsSync(pinPath)) return undefined;
  try {
    return JSON.parse(readFileSync(pinPath, "utf-8")) as DiscoveryPin;
  } catch {
    return undefined;
  }
}

export const CATALOG_DIR = join(REPO_ROOT, "catalog");
