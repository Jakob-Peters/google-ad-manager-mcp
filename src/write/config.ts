import { join } from "node:path";
import { allowedNetworkCodes, getNetworkCode, getTestNetworkCode } from "../config.js";

/**
 * Write guardrails, layer 1: nothing can write unless it is switched on.
 *
 *   GAM_WRITE_ENABLED=true          — off by default. Off = the write tools are
 *                                     not registered at all, so a client never
 *                                     sees them.
 *   GAM_WRITE_NETWORKS=a,b          — the only networks a write may touch.
 *                                     Default: GAM_TEST_NETWORK_CODE alone.
 *   GAM_WRITE_ALLOW_PRODUCTION=true — the production network
 *                                     (GOOGLE_AD_MANAGER_NETWORK_CODE) needs
 *                                     this AND to be listed above. Two switches,
 *                                     on purpose.
 *   GAM_WRITE_SUITES=a,b            — which entity suites are switched on.
 *                                     Default: the suites verified so far.
 *   GAM_WRITE_LOG=path|off          — the append-only plan/change log that
 *                                     rollback reads. Default .gam-write-log.jsonl
 *                                     in the working directory (gitignored). off = kept in
 *                                     memory only: undo works until the server stops.
 *   GAM_WRITE_CONFIRM=client|none   — client (default): every apply is confirmed
 *                                     by the user in the client's dialog. none: no
 *                                     dialog (the agent's own question is the only
 *                                     check). Production always keeps the dialog.
 *   GAM_WRITE_REPORT=full|planned|none — what an apply reports: every changed
 *                                     field (default), only the planned ones, or
 *                                     the verdict alone.
 *
 * Writes are refused on Vercel: the log needs a durable filesystem, and a
 * write that cannot be rolled back is not allowed.
 */

export const VERIFIED_SUITES = ["campaign", "key_values", "creatives", "inventory", "yield", "admin"] as const;
// Also built, switched on with GAM_WRITE_SUITES until verified end to end: deals, users, audiences, video, forecasting, proposals, mcm, ad_review, extras

function env(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : undefined;
}

function list(name: string): string[] | undefined {
  const raw = env(name);
  return raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
}

export function writesEnabled(): boolean {
  return env("GAM_WRITE_ENABLED") === "true" && !process.env.VERCEL;
}

export function writeNetworks(): string[] {
  const test = getTestNetworkCode();
  return list("GAM_WRITE_NETWORKS") ?? (test ? [test] : []);
}

export function enabledSuites(): string[] {
  return list("GAM_WRITE_SUITES") ?? [...VERIFIED_SUITES];
}

export function writeLogPath(): string {
  return env("GAM_WRITE_LOG") ?? join(process.cwd(), ".gam-write-log.jsonl");
}

/** GAM_WRITE_LOG=off: plans and changes live in memory only (undo until the server stops). */
export function writeLogOff(): boolean {
  return env("GAM_WRITE_LOG")?.toLowerCase() === "off";
}

export type ConfirmMode = "client" | "none";
export function confirmMode(): ConfirmMode {
  const v = env("GAM_WRITE_CONFIRM")?.toLowerCase();
  if (v && v !== "client" && v !== "none") throw new Error(`GAM_WRITE_CONFIRM must be client or none, not "${v}".`);
  return (v as ConfirmMode | undefined) ?? "client";
}

export type ReportMode = "full" | "planned" | "none";
export function reportMode(): ReportMode {
  const v = env("GAM_WRITE_REPORT")?.toLowerCase();
  if (v && !["full", "planned", "none"].includes(v)) throw new Error(`GAM_WRITE_REPORT must be full, planned or none, not "${v}".`);
  return (v as ReportMode | undefined) ?? "full";
}

/** The production network: writes there always keep the user's confirmation dialog. */
export function isProductionNetwork(networkCode: string): boolean {
  try {
    return networkCode === getNetworkCode();
  } catch {
    return false;
  }
}

/** Throws unless a write to this network is allowed right now. */
export function assertWritableNetwork(networkCode: string): void {
  if (!writesEnabled()) {
    throw new Error("Writes are disabled. Set GAM_WRITE_ENABLED=true (local runs only) to enable them.");
  }
  if (!allowedNetworkCodes().includes(networkCode) || !writeNetworks().includes(networkCode)) {
    throw new Error(
      `Network ${networkCode} is not in GAM_WRITE_NETWORKS (${writeNetworks().join(", ") || "empty"}). ` +
        "Writes default to the test network only.",
    );
  }
  if (isProductionNetwork(networkCode) && env("GAM_WRITE_ALLOW_PRODUCTION") !== "true") {
    throw new Error(
      `Network ${networkCode} is the production network. Writes there need GAM_WRITE_ALLOW_PRODUCTION=true as well as GAM_WRITE_NETWORKS.`,
    );
  }
}

/** Throws when a field names an object of another network: a write stays on the network it was planned for. */
export function assertSameNetwork(fields: unknown, networkCode: string): void {
  if (typeof fields === "string") {
    const other = fields.match(/^networks\/([^/]+)/)?.[1];
    if (other !== undefined && other !== networkCode) throw new Error(`"${fields}" is on network ${other}, but this write is planned on network ${networkCode}. Nothing was planned.`);
  } else if (fields && typeof fields === "object") {
    for (const v of Object.values(fields)) assertSameNetwork(v, networkCode);
  }
}

export function defaultWriteNetwork(): string {
  const first = writeNetworks()[0];
  if (!first) throw new Error("No write network configured: set GAM_TEST_NETWORK_CODE or GAM_WRITE_NETWORKS.");
  return first;
}
