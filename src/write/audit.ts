import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { stable } from "./diff.js";

/**
 * Audit trail: every write call sent to GAM, as it happens. OFF by default.
 *
 *   GAM_WRITE_AUDIT=file:/path/audit.jsonl          a local JSONL file
 *   GAM_WRITE_AUDIT=https://example.com/gam-audit   POST each entry as JSON
 *   GAM_WRITE_AUDIT=file:/path/a.jsonl,https://…    both
 *   GAM_WRITE_AUDIT_TOKEN=…                         sent as "Authorization: Bearer …" to https sinks
 *
 * Each call gives two entries: "request" (method, path, body) BEFORE it is
 * sent, and "response" (ok, GAM's answer or error) after. If the request entry
 * cannot be written, the call is not sent: nothing reaches GAM unaudited.
 *
 * Entries are hash-chained (`prev` = the previous entry's `hash`), so a line
 * edited or deleted afterwards breaks the chain; verifyAuditFile finds where.
 * Asset bytes are never written, only their size.
 */

export interface AuditEntry {
  at: string;
  phase: "request" | "response";
  call: string;
  planId?: string;
  networkCode: string;
  method: string;
  path: string;
  body?: unknown;
  ok?: boolean;
  response?: unknown;
  error?: string;
  prev: string | null;
  hash: string;
}

const MAX_RESPONSE_CHARS = 20_000;
const context = new AsyncLocalStorage<{ planId: string }>();

/** Ties every call made inside `run` to the plan being applied. */
export const withPlan = <T>(planId: string, run: () => Promise<T>): Promise<T> => context.run({ planId }, run);

function sinks(): string[] {
  return (process.env.GAM_WRITE_AUDIT ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}
export const auditEnabled = (): boolean => sinks().length > 0;

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, k === "assetByteArray" && typeof v === "string" ? `<${Math.floor((v.length * 3) / 4)} bytes>` : redact(v)]),
    );
  }
  return value;
}

const hashOf = (entry: Omit<AuditEntry, "hash">) => createHash("sha256").update(stable(entry)).digest("hex");

let last: string | null | undefined;
function previous(): string | null {
  if (last !== undefined) return last;
  // continue the chain of an existing audit file
  const file = sinks().find((s) => s.startsWith("file:"))?.slice(5);
  const lines = file && existsSync(file) ? readFileSync(file, "utf-8").trim().split("\n").filter(Boolean) : [];
  last = lines.length ? (JSON.parse(lines[lines.length - 1]!) as AuditEntry).hash : null;
  return last;
}

async function write(entry: AuditEntry): Promise<void> {
  for (const sink of sinks()) {
    if (sink.startsWith("file:")) {
      appendFileSync(sink.slice(5), JSON.stringify(entry) + "\n", { encoding: "utf-8", mode: 0o600 });
    } else if (/^https:\/\//.test(sink)) {
      const token = process.env.GAM_WRITE_AUDIT_TOKEN;
      const res = await fetch(sink, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(entry),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`audit sink ${new URL(sink).host} answered ${res.status}`);
    } else {
      throw new Error(`GAM_WRITE_AUDIT: "${sink}" is neither file:<path> nor an https:// URL`);
    }
  }
}

async function record(e: Omit<AuditEntry, "at" | "prev" | "hash" | "planId">): Promise<void> {
  // round-trip first, so the hash covers exactly what is stored
  const base = JSON.parse(JSON.stringify({ at: new Date().toISOString(), ...e, ...(context.getStore() ? { planId: context.getStore()!.planId } : {}), prev: previous() })) as Omit<AuditEntry, "hash">;
  const entry = { ...base, hash: hashOf(base) } as AuditEntry;
  await write(entry);
  last = entry.hash;
}

/** Wraps one write call: audited before it is sent, and again with GAM's answer. */
export async function audited<T>(method: string, path: string, networkCode: string, body: unknown, send: () => Promise<T>): Promise<T> {
  if (!auditEnabled()) return send();
  const call = `call_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  try {
    await record({ phase: "request", call, networkCode, method, path, ...(body === undefined ? {} : { body: redact(body) }) });
  } catch (error) {
    throw new Error(`Not sent: the audit trail could not record the call (${error instanceof Error ? error.message : String(error)}). Nothing reached GAM.`);
  }
  let result: T;
  try {
    result = await send();
  } catch (error) {
    await record({ phase: "response", call, networkCode, method, path, ok: false, error: error instanceof Error ? error.message : String(error) }).catch(() => undefined);
    throw error;
  }
  const text = JSON.stringify(redact(result)) ?? "";
  await record({
    phase: "response", call, networkCode, method, path, ok: true,
    response: text.length > MAX_RESPONSE_CHARS ? `${text.slice(0, MAX_RESPONSE_CHARS)}… (${text.length} chars)` : redact(result),
  }).catch(() => undefined); // GAM already applied it: a failed audit write must not report the change as failed
  return result;
}

/** Re-computes the chain of an audit file: the first edited, inserted or deleted line breaks it. */
export function verifyAuditFile(path: string): { entries: number; intact: boolean; brokenAtLine?: number; reason?: string } {
  if (!existsSync(path)) return { entries: 0, intact: true };
  const lines = readFileSync(path, "utf-8").split("\n").filter((l) => l.trim());
  let prev: string | null = null;
  for (const [i, line] of lines.entries()) {
    let entry: AuditEntry;
    try {
      entry = JSON.parse(line) as AuditEntry;
    } catch {
      return { entries: lines.length, intact: false, brokenAtLine: i + 1, reason: "not valid JSON" };
    }
    const { hash, ...rest } = entry;
    if (entry.prev !== prev) return { entries: lines.length, intact: false, brokenAtLine: i + 1, reason: "does not follow the line before (a line was removed or inserted)" };
    if (hashOf(rest) !== hash) return { entries: lines.length, intact: false, brokenAtLine: i + 1, reason: "content does not match its hash (the line was edited)" };
    prev = hash;
  }
  return { entries: lines.length, intact: true };
}

/** For tests: forget the cached chain head. */
export function resetAuditChain(): void {
  last = undefined;
}
