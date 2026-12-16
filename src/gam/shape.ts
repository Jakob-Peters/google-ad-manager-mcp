/**
 * Output shaping shared by every tool:
 * - Money converted EXACTLY ONCE — REST {units,nanos} and SOAP micros → {amount, currency}
 * - GAM SOAP DateTime structs → unambiguous 'YYYY-MM-DDTHH:mm:ss <tz>' strings
 * - Pagination envelopes with honest totals + truncation flags
 */

export interface Money {
  amount: number;
  currency: string;
}

/** REST Money: { currencyCode, units?: string|number, nanos?: number } */
export function moneyFromRest(value: unknown): Money | undefined {
  if (!value || typeof value !== "object") return undefined;
  const v = value as { currencyCode?: string; units?: string | number; nanos?: number };
  if (v.currencyCode === undefined && v.units === undefined && v.nanos === undefined) return undefined;
  const units = typeof v.units === "string" ? Number(v.units) : (v.units ?? 0);
  const nanos = v.nanos ?? 0;
  return {
    amount: roundMoney(units + nanos / 1e9),
    currency: v.currencyCode ?? "",
  };
}

/** SOAP Money: { currencyCode, microAmount } — micros = 1/1,000,000. */
export function moneyFromMicros(currencyCode: string | undefined, microAmount: string | number | undefined): Money | undefined {
  if (microAmount === undefined || microAmount === null) return undefined;
  const micros = typeof microAmount === "string" ? Number(microAmount) : microAmount;
  if (!Number.isFinite(micros)) return undefined;
  return { amount: roundMoney(micros / 1e6), currency: currencyCode ?? "" };
}

/** Round to 6 decimals — kills float noise without losing micro precision
 *  (eCPMs and per-impression rates legitimately carry sub-cent amounts). */
function roundMoney(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** SOAP DateTime struct: { date: {year,month,day}, hour, minute, second, timeZoneId } */
export interface SoapDateTime {
  date?: { year?: number | string; month?: number | string; day?: number | string };
  hour?: number | string;
  minute?: number | string;
  second?: number | string;
  timeZoneId?: string;
}

export function isoFromSoapDateTime(dt: SoapDateTime | undefined): string | undefined {
  const d = dt?.date;
  if (!d || d.year === undefined) return undefined;
  const pad = (v: number | string | undefined, len = 2) => String(v ?? 0).padStart(len, "0");
  const datePart = `${pad(d.year, 4)}-${pad(d.month)}-${pad(d.day)}`;
  if (dt.hour === undefined) return datePart;
  const timePart = `${pad(dt.hour)}:${pad(dt.minute)}:${pad(dt.second)}`;
  return dt.timeZoneId ? `${datePart}T${timePart} ${dt.timeZoneId}` : `${datePart}T${timePart}`;
}

/** Standard list envelope every list tool returns. */
export interface Page<T> {
  items: T[];
  total?: number;
  offset?: number;
  nextOffset?: number;
  truncated: boolean;
  note?: string;
}

export function page<T>(
  items: T[],
  opts: { total?: number; offset?: number; limit: number; note?: string; hasMore?: boolean },
): Page<T> {
  const offset = opts.offset ?? 0;
  const truncated = items.length > opts.limit;
  const sliced = truncated ? items.slice(0, opts.limit) : items;
  // hasMore: callers that page upstream (REST pageToken) pass exhaustion state
  // explicitly — items.length == limit alone cannot prove completeness.
  const more =
    // an explicit false wins over total: on the last page_token page, offset is 0 and the count alone looks short
    truncated || (opts.hasMore ?? (opts.total !== undefined && offset + sliced.length < opts.total));
  return {
    items: sliced,
    total: opts.total,
    // only tools that take an offset return one: a page_token list must not offer a cursor it refuses
    ...(opts.offset !== undefined ? { offset, nextOffset: more ? offset + sliced.length : undefined } : {}),
    truncated: more,
    ...(opts.note ? { note: opts.note } : {}),
  };
}

/** int64-as-string → number (safe for count/goal magnitudes ≤ 2^53; NOT for ids — keep ids as strings). */
export function toNum(v: string | undefined): number | undefined {
  return v === undefined ? undefined : Number(v);
}

/** Compact JSON for tool responses — no pretty-printing (token discipline). */
export function toolJson(value: unknown): string {
  return JSON.stringify(value);
}

export interface Capped<T> {
  items: T[];
  truncated: boolean;
  /** Present only when truncated — the caveat to pass on verbatim. */
  note?: string;
}

/**
 * Cap a list and SAY SO. The single place a non-paged array gets shortened.
 *
 * A bare `.slice(0, n)` next to a prose count ("12 line items flagged") is how
 * a payload comes to claim 12 and ship 10: the reader reports the array and is
 * wrong, with nothing in-band to catch it. `page()` already encodes this for
 * paged lists — this is the same invariant for the ones that aren't paged.
 * Raw `.slice(0,` is banned in src/tools; see tests/unit/no-silent-caps.test.ts.
 */
export function capped<T>(rows: T[], limit: number, label: string): Capped<T> {
  if (rows.length <= limit) return { items: rows, truncated: false };
  return {
    items: rows.slice(0, limit),
    truncated: true,
    note: `showing ${limit} of ${rows.length} ${label} — the count is the full figure, the list is capped`,
  };
}

export interface DeliveredStats {
  impressionsDelivered?: string;
  clicksDelivered?: string;
  viewableImpressionsDelivered?: string;
}

/** Explains an omitted viewableImpressions — attach once per response, not per row. */
export const VIEWABLE_UNAVAILABLE_NOTE =
  "viewableImpressions omitted on some rows: GAM populates that counter only where viewability is the " +
  "delivery currency (VCPM goals, Ad Exchange) and leaves it 0 otherwise — an absent field means NOT MEASURED " +
  "here, not 0% viewable. For viewability on those line items run gam_run_report with the ACTIVE_VIEW_* metrics.";

/**
 * The delivered counters for a line item, rendered one way everywhere.
 *
 * `viewableImpressions` is emitted only when it carries information. Live
 * proof that a hard 0 is wrong: a VCPM item returns ~49,000 viewable
 * of ~82,000 impressions, and an AdX line item returns billions —
 * while a CPM reservation on the same network returns 0 with 3.2M impressions
 * delivered. Emitting that 0 makes an agent report 0% viewability; omitting it
 * makes the agent go and ask a report, which is where the answer lives.
 */
export function deliveredBlock(
  stats: DeliveredStats | undefined,
  goalUnitType?: string,
): { block: Record<string, number | undefined>; viewableOmitted: boolean } {
  const viewable = toNum(stats?.viewableImpressionsDelivered);
  // a 0 is real when viewability IS the goal — it means nothing viewable yet
  const informative = (viewable ?? 0) > 0 || goalUnitType === "VIEWABLE_IMPRESSIONS";
  return {
    block: {
      impressions: toNum(stats?.impressionsDelivered),
      clicks: toNum(stats?.clicksDelivered),
      ...(informative ? { viewableImpressions: viewable } : {}),
    },
    viewableOmitted: !informative,
  };
}

export interface RenderedPath {
  /** Human-readable, " > "-joined. Never parse this — use pathSegments. */
  path: string;
  /** The same labels as an array, so a join across tools cannot depend on string formatting. */
  pathSegments: string[];
  /** True when ancestors above the cap were dropped. */
  pathTruncated?: boolean;
}

const PATH_SEPARATOR = " > ";
const PATH_MAX_DEPTH = 10;

/**
 * The ONE renderer for hierarchy paths.
 *
 * There were four, and they disagreed on the same ad unit: the tree included
 * the network root and the detail tool did not, while suggested-ad-units
 * labelled segments by adUnitCode instead of displayName and so rooted its
 * paths on the network code. Any join on path across tools failed silently.
 *
 * The canon is GAM's OWN convention — the one `AdUnit.parentPath` uses:
 * ancestors below the network's effective root ad unit, labelled by display
 * name, falling back to code then id. The root is dropped because it is the
 * same for every unit in the network and so carries no information.
 */
export function renderPath(
  segments: Array<{ displayName?: string; adUnitCode?: string; id?: string } | string | undefined>,
): RenderedPath {
  const labels = segments
    .map((s) => (typeof s === "string" ? s : (s?.displayName || s?.adUnitCode || s?.id)))
    .filter((s): s is string => Boolean(s));
  const truncated = labels.length > PATH_MAX_DEPTH;
  const kept = truncated ? labels.slice(-PATH_MAX_DEPTH) : labels;
  return {
    path: (truncated ? `…${PATH_SEPARATOR}` : "") + kept.join(PATH_SEPARATOR),
    pathSegments: kept,
    ...(truncated ? { pathTruncated: true } : {}),
  };
}

/**
 * Calendar dates for GAM's 7-day delivery series, newest LAST.
 *
 * Verified against a dated report: a line item
 * returned [120000,124000,118000,122000,112000,108000,71000] and the report
 * gave 2026-08-19 → 2026-08-25 for exactly those figures. So the series ends
 * YESTERDAY in network time and contains NO partial current day — a fact worth
 * pinning, because the final value is often much lower than the one before it
 * (71,000 vs 108,000 here) and an undated series invites reading that as a
 * partial today. It is not: it is a real, complete day, and dropping it would
 * discard a genuine delivery change.
 */
export function deliverySeriesDates(now: Date, timeZoneId: string | undefined, count: number): string[] {
  // step CALENDAR days from today's local date — subtracting multiples of 24h from "now"
  // lands on the wrong day across a DST change (23h/25h days)
  const [y, m, d] = formatDateInZone(now, timeZoneId).split("-").map(Number);
  const dates: string[] = [];
  for (let back = count; back >= 1; back -= 1) {
    dates.push(new Date(Date.UTC(y!, m! - 1, d! - back)).toISOString().slice(0, 10));
  }
  return dates;
}

/** YYYY-MM-DD for a date as seen in the given IANA zone (network time, not UTC). */
export function formatDateInZone(date: Date, timeZoneId: string | undefined): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZoneId || "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
    return parts; // en-CA formats as YYYY-MM-DD
  } catch {
    return date.toISOString().slice(0, 10);
  }
}
