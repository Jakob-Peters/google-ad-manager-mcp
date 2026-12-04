/**
 * AIP-160 filter builder for REST list endpoints.
 *
 * Verified grammar (developers.google.com/ad-manager/api/beta/filters):
 * - comparisons: = != < > <= >= and ":" (has)
 * - "*" wildcards inside string equality are the LIKE equivalent
 * - keywords AND/OR/NOT are case-sensitive; **OR binds TIGHTER than AND**
 *   (a AND b OR c  ⇒  a AND (b OR c)) — so this builder ALWAYS parenthesizes
 *   groups it emits; no reliance on precedence.
 * - no bind variables — values are inlined; strings double-quoted with escaping.
 */

export type FilterOp = "=" | "!=" | "<" | ">" | "<=" | ">=" | ":";

export type FilterValue = string | number | boolean;

export interface Condition {
  field: string;
  op: FilterOp;
  value: FilterValue;
}

const FIELD_RE = /^[A-Za-z][A-Za-z0-9_.]*$/;

function assertField(field: string): void {
  if (!FIELD_RE.test(field)) {
    throw new Error(`Invalid filter field name: ${JSON.stringify(field)}`);
  }
}

function formatValue(value: FilterValue): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite number in filter");
    return String(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  // String: double-quote, escape backslashes and quotes. "*" wildcards pass through.
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function cond(field: string, op: FilterOp, value: FilterValue): string {
  assertField(field);
  // No post-processing: a cleanup regex here once corrupted values containing
  // consecutive spaces (collapsed inside the quoted string) — values pass through verbatim.
  return `${field} ${op} ${formatValue(value)}`;
}

/** field = "*substring*" — the documented LIKE equivalent. */
export function contains(field: string, needle: string): string {
  if (needle.includes("*")) return cond(field, "=", needle);
  return cond(field, "=", `*${needle}*`);
}

/** All conditions must hold. Emits explicit parentheses. */
export function and(...parts: Array<string | undefined>): string {
  const real = parts.filter((p): p is string => Boolean(p && p.trim()));
  if (real.length === 0) return "";
  if (real.length === 1) return real[0] as string;
  return real.map((p) => `(${p})`).join(" AND ");
}

/** Any condition may hold. Emits explicit parentheses. */
export function or(...parts: Array<string | undefined>): string {
  const real = parts.filter((p): p is string => Boolean(p && p.trim()));
  if (real.length === 0) return "";
  if (real.length === 1) return real[0] as string;
  return real.map((p) => `(${p})`).join(" OR ");
}

export function not(part: string): string {
  return part.trim() ? `NOT (${part})` : "";
}

/** field = A OR field = B OR ... (the AIP-160 stand-in for IN). */
export function inList(field: string, values: FilterValue[]): string {
  return or(...values.map((v) => cond(field, "=", v)));
}
