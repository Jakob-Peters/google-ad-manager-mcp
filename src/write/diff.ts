/** Field-level diff over plain JSON objects (GAM REST resources). */

export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

/** Stable JSON: key order must not make two equal objects look different. */
export function stable(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
}

/**
 * GAM omits default values from responses (false, 0, "", []), so a field that
 * is absent and a field at its default are the same thing for comparison.
 */
function normalize(value: unknown): unknown {
  // int64 fields come back as strings: 2 sent is "2" read back
  if (typeof value === "number") value = String(value);
  // int64 fields travel as strings, so a zero amount is "0" going out and absent coming back
  if (value === false || value === 0 || value === "0" || value === "" || value === null) return undefined;
  if (Array.isArray(value) && value.length === 0) return undefined;
  return value;
}

export function equal(a: unknown, b: unknown): boolean {
  return stable(normalize(a)) === stable(normalize(b));
}

/** Every top-level field that differs, whatever it is (GAM's own side effects included). */
export function diffAll(before: Record<string, unknown>, after: Record<string, unknown>): FieldChange[] {
  return diff(before, after, [...new Set([...Object.keys(before), ...Object.keys(after)])].sort());
}

/**
 * Every field a new object has, including false, 0 and "": on a create nothing
 * existed before, so a field set to false (a political-ad flag) is a change the
 * user must see, not a default to hide.
 */
export function createdFields(after: Record<string, unknown>): FieldChange[] {
  return Object.keys(after).sort().filter((f) => after[f] !== undefined && after[f] !== null).map((f) => ({ field: f, before: undefined, after: after[f] }));
}

/** Money GAM sends without units when they are 0 ({currencyCode: "DKK"}) reads as "0 DKK", not as a missing price. */
const money = (v: unknown) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const m = v as { currencyCode?: unknown; units?: unknown; nanos?: unknown };
  if (typeof m.currencyCode !== "string" || Object.keys(m).some((k) => !["currencyCode", "units", "nanos"].includes(k))) return undefined;
  return `${Number(m.units ?? 0) + Number(m.nanos ?? 0) / 1e9} ${m.currencyCode}`;
};
const cell = (v: unknown) => (v === undefined || v === null ? "—" : (money(v) ?? JSON.stringify(v))).replace(/\|/g, "\\|");

/** A table of every change, for the user to see whole: planned ones and what GAM changed besides. */
export function changeReport(resourceName: string, changes: Array<FieldChange & { planned?: boolean }>): string {
  if (!changes.length) return `${resourceName}: no field changed.`;
  return [
    `${resourceName}`,
    "| Field | Before | After | Planned |",
    "|---|---|---|---|",
    ...changes.map((c) => `| ${c.field} | ${cell(c.before)} | ${cell(c.after)} | ${c.planned === false ? "no (set by GAM)" : "yes"} |`),
  ].join("\n");
}

export function diff(before: Record<string, unknown>, after: Record<string, unknown>, fields: string[]): FieldChange[] {
  return fields
    .filter((f) => !equal(before[f], after[f]))
    .map((f) => ({ field: f, before: before[f], after: after[f] }));
}

/**
 * Does `actual` hold everything in `planned`, with the same values? GAM fills
 * in defaults inside nested objects on write (empty sub-targeting, creative
 * counts), so a read-back is a superset of what was sent. Extra keys in
 * `actual` are fine; a different or missing planned value is not.
 */
/** An entry that only names itself: { uniqueName } or { name } and nothing else. */
function isEmptyEntry(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(([k, v]) => k === "uniqueName" || k === "name" || normalizeEmpty(v));
}
const normalizeEmpty = (v: unknown) => v === undefined || v === null || v === "" || v === false || (Array.isArray(v) && v.length === 0);

export function holds(planned: unknown, actual: unknown): boolean {
  if (planned === undefined || equal(planned, actual)) return true;
  if (Array.isArray(planned)) {
    if (!Array.isArray(actual)) return false;
    if (planned.length === actual.length && planned.every((p, i) => holds(p, actual[i]))) return true;
    // GAM may add entries that carry no value (an optional template variable
    // left unset comes back as {uniqueName}); every planned entry must still be
    // there, and anything extra must be empty
    const used = new Set<number>();
    for (const p of planned) {
      const i = actual.findIndex((a, j) => !used.has(j) && holds(p, a));
      if (i < 0) return false;
      used.add(i);
    }
    return actual.every((a, j) => used.has(j) || isEmptyEntry(a));
  }
  if (planned !== null && typeof planned === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
    return Object.entries(planned as Record<string, unknown>).every(([k, v]) => holds(v, (actual as Record<string, unknown>)[k]));
  }
  return false;
}
