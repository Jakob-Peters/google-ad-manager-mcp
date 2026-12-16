import { restGet, restPost } from "./client.js";
import { recordReportJob } from "../queue.js";
import { GamError, translateError } from "../errors.js";
import { log } from "../../log.js";
import { loadVocabulary, nearestNames } from "../report-vocabulary.js";
import { describeDefinition } from "./report-filter.js";
import { cond } from "./filter.js";

/**
 * Interactive Reports engine (REST): create → run (LRO) → poll → fetchRows.
 * Schema-verified against discovery rev 20260820:
 *   POST networks/{nc}/reports · POST {report}:run · GET operations/reports/runs/{id}
 *   GET {report}/results/{id}:fetchRows
 * Row = {dimensionValues: ReportValue[], metricValueGroups: [{primaryValues: ReportValue[]}]}
 * ReportValue = {intValue(string)|doubleValue|stringValue|boolValue|…lists}
 *
 * Value conventions applied here (validated against the GAM UI at the M1 gate):
 * - revenue/eCPM-like metrics arrive as int64 micros → converted ÷1e6 exactly once
 * - rate metrics (CTR, FILL_RATE, *_RATE) pass through as GAM returns them
 * API limit: max 10 dimensions per report (validated before any call).
 */

export interface ReportDateRange {
  /** Relative enum (e.g. YESTERDAY, LAST_30_DAYS) — see gam_report_metadata kind=date_ranges. */
  relative?: string;
  /** Fixed range, inclusive. */
  start?: string; // YYYY-MM-DD
  end?: string; // YYYY-MM-DD
}

export interface ReportSort {
  field: string;
  descending?: boolean;
}

/** Client-side row filter (having, flagged_only): sees every row read, before the maxRows cut. */
export type RowSelector = (rows: ReportTable["rows"], columns: string[], totalRowCount?: number) => ReportTable["rows"];

/** Rows read per report, whatever max_rows is: totals and client-side filters must cover the report, not a page of it. */
export const SCAN_ROWS = 100_000;

export interface RunReportSpec {
  networkCode: string;
  dimensions: string[];
  metrics: string[];
  dateRange: ReportDateRange;
  displayName?: string;
  /** Stable label for the derived scratch name — must NOT vary per run. */
  displayLabel?: string;
  /** ReportDefinition.filters, already built (see report-filter.ts). */
  filters?: Array<Record<string, unknown>>;
  /** Key ids backing templated dimensions (CUSTOM_DIMENSION_*, *_CUSTOM_FIELD_*, …). */
  keyIds?: Record<string, string[]>;
  currencyCode?: string;
  /** Applied BY GAM (live-verified), so a top-N is right whatever the report's size. */
  sort?: ReportSort[];
  /** Rows RETURNED. The whole report is read either way, see SCAN_ROWS. */
  maxRows?: number;
  select?: RowSelector;
  /** Poll timeout in ms (default 180s — reports can take minutes). */
  timeoutMs?: number;
  expandedCompatibility?: boolean;
  /**
   * Report type. HISTORICAL is the default and covers delivery/revenue.
   * AD_SPEED exposes the page/creative latency metric families; REACH,
   * FUTURE_SELL_THROUGH etc. have their own compatible dimension/metric sets.
   */
  reportType?: string;
}

export interface ReportTable {
  columns: string[];
  flagNames?: string[];
  flaggedRowCount?: number;
  flagNote?: string;
  rows: Array<Array<string | number | boolean | null>>;
  totalRowCount?: number;
  truncated: boolean;
  dateRanges?: unknown;
  reportName?: string;
  valueNotes: string[];
  /** Client-computed totals over the fetched rows (sums + derivable weighted rates). */
  totals?: Record<string, number | string>;
}

const MAX_DIMENSIONS = 10;
// Classification comes from GAM's OWN declared data format in the pinned catalog
// ("Data format: `MONEY`"). Name regexes got 6 money metrics wrong (4
// REVENUE_VERIFICATION_* revenues left in micros, AD_EXCHANGE_LIFT and a mediation
// eCPM divided by 1e6) and summed non-additive metrics (UNIQUE_VISITORS,
// *_PER_*, REACH_IMPRESSIONS). The regexes remain only as the fallback for a
// name the catalog does not know (deprecated aliases GAM normalises).
// METRICS ONLY — dimension ids like KEY_VALUES_ID must never be converted.
const MONEY_TOKEN = /(^|_)(REVENUE|ECPM|CPM|CPC|CPD|COST|SPEND|EARNINGS|PAYMENT|LIFT)(_|$)/;
const NOT_MONEY = /REVENUE_VERIFICATION|PERCENT/;
let metricFormats: Map<string, string | undefined> | undefined;
function metricFormat(name: string): string | undefined {
  metricFormats ??= new Map(loadVocabulary("metrics").map((e) => [e.name, e.dataFormat]));
  return metricFormats.get(name);
}

export function isMoneyMetric(name: string): boolean {
  const format = metricFormat(name);
  if (format) return format === "MONEY";
  return MONEY_TOKEN.test(name) && !NOT_MONEY.test(name);
}

/** Rates/averages/shares/uniques must never be naively summed. */
const NON_SUMMABLE = /RATE|CTR|PERCENT|AVERAGE|ECPM|CPM|SHARE|RATIO|DISTRIBUTION|VIEWABLE_TIME|UNIQUE|_PER_|REACH|FREQUENCY|INDEX|ROAS/;
export function isSummable(name: string): boolean {
  if (NON_SUMMABLE.test(name)) return false;
  const format = metricFormat(name);
  // only counts and money add up across rows; DOUBLE/PERCENT are ratios, times or indices
  return format === undefined || format === "INTEGER" || format === "MONEY";
}

/**
 * Totals over the fetched rows: sums for summable metrics, plus weighted
 * derivations where the components are present (GAM's own TOTAL row semantics):
 *   AVERAGE_ECPM = REVENUE / IMPRESSIONS × 1000
 *   CTR = CLICKS / IMPRESSIONS
 *   FILL_RATE = Σ(FILL_RATE × AD_REQUESTS) / Σ AD_REQUESTS
 * Anything else non-summable is reported as "not derivable client-side".
 */
export function computeTotals(metrics: string[], dimCount: number, rows: ReportTable["rows"]): Record<string, number | string> {
  const sums = new Map<string, number>();
  const weighted = new Map<string, number>(); // Σ(rate × weight) for FILL_RATE-style
  const requestsIndex = metrics.indexOf("AD_REQUESTS");
  for (const row of rows) {
    for (const [i, metric] of metrics.entries()) {
      const value = row[dimCount + i];
      if (typeof value !== "number") continue;
      if (isSummable(metric)) {
        sums.set(metric, (sums.get(metric) ?? 0) + value);
      } else if (metric === "FILL_RATE") {
        const w = requestsIndex >= 0 ? row[dimCount + requestsIndex] : undefined;
        if (typeof w === "number") weighted.set(metric, (weighted.get(metric) ?? 0) + value * w);
      }
    }
  }
  const totals: Record<string, number | string> = {};
  for (const [metric, sum] of sums) totals[metric] = Math.round(sum * 1e6) / 1e6;
  for (const metric of metrics) {
    if (metric in totals) continue;
    const impressions = sums.get("IMPRESSIONS");
    if (metric === "AVERAGE_ECPM" && impressions && sums.has("REVENUE")) {
      totals[metric] = Math.round(((sums.get("REVENUE")! / impressions) * 1000) * 100) / 100;
    } else if (metric === "CTR" && impressions && sums.has("CLICKS")) {
      totals[metric] = Math.round((sums.get("CLICKS")! / impressions) * 1e6) / 1e6;
    } else if (metric === "FILL_RATE" && weighted.has(metric) && sums.get("AD_REQUESTS")) {
      totals[metric] = Math.round((weighted.get(metric)! / sums.get("AD_REQUESTS")!) * 1e4) / 1e4;
    } else if (
      metric === "ACTIVE_VIEW_VIEWABLE_IMPRESSIONS_RATE" &&
      sums.get("ACTIVE_VIEW_MEASURABLE_IMPRESSIONS") &&
      sums.has("ACTIVE_VIEW_VIEWABLE_IMPRESSIONS")
    ) {
      totals[metric] =
        Math.round((sums.get("ACTIVE_VIEW_VIEWABLE_IMPRESSIONS")! / sums.get("ACTIVE_VIEW_MEASURABLE_IMPRESSIONS")!) * 1e4) / 1e4;
    } else if (!isSummable(metric)) {
      totals[metric] = "not derivable client-side (needs component metrics)";
    }
  }
  return totals;
}

interface ReportValue {
  intValue?: string;
  doubleValue?: number;
  stringValue?: string;
  boolValue?: boolean;
  bytesValue?: string;
  // hierarchy dims (*_ALL_LEVEL, code levels) return lists — live-verified 2026-08-24
  intListValue?: { values?: string[] };
  stringListValue?: { values?: string[] };
  doubleListValue?: { values?: number[] };
}

/** " » " matches the UI CSV rendering of hierarchy lists. */
const LIST_SEPARATOR = " » ";

function isoDateStruct(value: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) throw new Error(`Invalid date "${value}" — expected YYYY-MM-DD`);
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function decodeValue(
  value: ReportValue | undefined,
  column: string,
  isMetric: boolean,
  moneyNoted: Set<string>,
): string | number | boolean | null {
  if (!value) return null;
  if (value.intValue !== undefined) {
    const n = Number(value.intValue);
    // an int64 id beyond 2^53 would round silently — keep it as the digit string GAM sent
    if (!isMetric && !Number.isSafeInteger(n)) return value.intValue;
    if (!isMetric) {
      // GAM sends DATE and WEEK (its first day) as 20261123, MONTH_YEAR as months since January 1900
      const ymd = /^(\d{4})(\d{2})(\d{2})$/.exec(value.intValue);
      if (ymd && (column === "DATE" || column === "WEEK")) return `${ymd[1]}-${ymd[2]}-${ymd[3]}`;
      if (column === "MONTH_YEAR") return `${1900 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`;
    }
    if (isMetric && isMoneyMetric(column)) {
      moneyNoted.add(column);
      return Math.round((n / 1e6) * 1e6) / 1e6; // micros → currency units, 6dp float-noise kill
    }
    return n;
  }
  if (value.doubleValue !== undefined) return value.doubleValue;
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.boolValue !== undefined) return value.boolValue;
  // list values join like the UI CSV; int lists stay digit-strings (ids — no precision risk)
  if (value.stringListValue?.values) return value.stringListValue.values.join(LIST_SEPARATOR);
  if (value.intListValue?.values) return value.intListValue.values.join(LIST_SEPARATOR);
  if (value.doubleListValue?.values) return value.doubleListValue.values.join(LIST_SEPARATOR);
  return null;
}

async function pollRunOperation(operationName: string, networkCode: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  let delay = 5000;
  for (;;) {
    const op = (await restGet(operationName, networkCode)) as {
      done?: boolean;
      error?: { message?: string; status?: string };
      response?: Record<string, unknown>;
    };
    if (op.done) {
      if (op.error) throw new GamError(translateError(`report run failed: ${op.error.status ?? ""} ${op.error.message ?? ""}`));
      return op.response ?? {};
    }
    if (Date.now() - startedAt > timeoutMs) {
      throw new GamError(
        translateError(`report run timed out after ${Math.round(timeoutMs / 1000)}s (operation ${operationName} still running)`),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(Math.round(delay * 1.5), 15_000);
  }
}

/** Steps 2–4 of the pipeline: run an EXISTING report resource → poll → fetch + decode. */
async function runAndFetch(options: {
  reportResourceName: string;
  dimensions: string[];
  metrics: string[];
  networkCode: string;
  maxRows: number;
  timeoutMs: number;
  budget: ReturnType<typeof recordReportJob>;
  /** dims used in the report's stored filters — fetchRows OMITS them from rows (live-verified) */
  filterDimensions?: string[];
  /** Flag names from the stored definition, IN ORDER — flagValues is positional against this. */
  flagNames?: string[];
  select?: RowSelector;
  sorted?: boolean;
}): Promise<ReportTable> {
  const { reportResourceName, metrics, networkCode, maxRows, budget } = options;
  let dimensions = options.dimensions;
  let dimAlignmentNote: string | undefined;
  let flaggedRowCount = 0;

  // 2) run → LRO
  const run = (await restPost(`${reportResourceName}:run`, networkCode)) as { name?: string };
  if (!run.name) throw new GamError(translateError("report run returned no operation name"));

  // 3) poll
  const response = await pollRunOperation(run.name, networkCode, options.timeoutMs);
  const resultName = (response.reportResult ?? response.name ?? response.result) as string | undefined;
  if (!resultName) {
    throw new GamError(translateError(`report run finished but no reportResult name in operation response: ${JSON.stringify(response).slice(0, 200)}`));
  }

  // 4) fetchRows (paged)
  const rows: ReportTable["rows"] = [];
  const moneyNoted = new Set<string>();
  let pageToken: string | undefined;
  let totalRowCount: number | undefined;
  let dateRanges: unknown;

  while (rows.length < SCAN_ROWS) {
    const params: Record<string, string> = {};
    if (pageToken) params.pageToken = pageToken;
    params.pageSize = "10000";
    const page = (await restGet(`${resultName}:fetchRows`, networkCode, { params })) as {
      rows?: Array<{
        dimensionValues?: ReportValue[];
        metricValueGroups?: Array<{ primaryValues?: ReportValue[]; flagValues?: boolean[] }>;
      }>;
      totalRowCount?: number;
      nextPageToken?: string;
      dateRanges?: unknown;
    };
    if (page.totalRowCount !== undefined) totalRowCount = page.totalRowCount;
    if (page.dateRanges !== undefined) dateRanges = page.dateRanges;
    for (const row of page.rows ?? []) {
      const dimValues = row.dimensionValues ?? [];
      if (rows.length === 0 && dimValues.length !== dimensions.length) {
        const resolved = realignDimensions(dimensions, dimValues.length, options.filterDimensions ?? []);
        dimensions = resolved.dimensions;
        dimAlignmentNote = resolved.note;
      }
      const dims = dimValues.map((v, i) => decodeValue(v, dimensions[i] ?? "", false, moneyNoted));
      const group = row.metricValueGroups?.[0];
      const mets = (group?.primaryValues ?? []).map((v, i) => decodeValue(v, metrics[i] ?? "", true, moneyNoted));
      // GAM EVALUATES the report's flags per row and returns the booleans —
      // positional against the definition's flags. We were discarding the one
      // field that turns an alert report into an actual alert.
      const flagNames = options.flagNames ?? [];
      const cell =
        flagNames.length > 0
          ? [(group?.flagValues ?? []).map((fired, i) => (fired ? flagNames[i] : undefined)).filter(Boolean).join(", ")]
          : [];
      if (cell.length > 0 && cell[0]) flaggedRowCount += 1;
      rows.push([...dims, ...mets, ...cell]);
      if (rows.length >= SCAN_ROWS) break;
    }
    pageToken = page.nextPageToken;
    if (!pageToken) break;
  }
  // the flag column is appended to BOTH columns and every row, so the widths
  // stay in step with the realignment logic above
  const flagNames = options.flagNames ?? [];
  const columns = [...dimensions, ...metrics, ...(flagNames.length > 0 ? ["FLAGS_TRIGGERED"] : [])];

  const valueNotes: string[] = [];
  if (dimAlignmentNote) valueNotes.push(dimAlignmentNote);
  if (moneyNoted.size > 0) {
    valueNotes.push(`money metrics converted from micros to currency units: ${[...moneyNoted].join(", ")}`);
  }
  const hasEmptyDimRows = rows.some((r) => dimensions.some((_, i) => r[i] === "" || r[i] === null));
  if (hasEmptyDimRows) {
    valueNotes.push(
      "rows with empty dimension values are GAM's unattributed bucket (e.g. traffic with no line item) — they are ordinary rows, NOT totals",
    );
  }
  const totalsComplete = totalRowCount !== undefined ? rows.length >= totalRowCount : !pageToken;
  if (!totalsComplete) {
    valueNotes.push(
      `totals cover the first ${rows.length} rows only${totalRowCount !== undefined ? ` (the report has ${totalRowCount})` : ""} — narrow with where or a shorter date range for full totals`,
    );
  }
  const selected = options.select ? options.select(rows, columns, totalRowCount) : rows;
  const shown = selected.length > maxRows ? selected.filter((_, i) => i < maxRows) : selected;
  if (shown.length < selected.length) {
    valueNotes.push(
      `showing ${shown.length} of ${selected.length} rows, in ${options.sorted ? "the requested sort order" : "GAM's own order, NOT ranked: pass sort for a top list"}; totals cover all ${rows.length} rows read`,
    );
  }
  if (budget.warn) {
    valueNotes.push(`report-job budget warning: ${budget.jobsInLastHour} jobs in the last hour (GAM caps ~250/hr/user shared with the UI) — throttle report calls`);
  }

  return {
    columns,
    ...(flagNames.length > 0
      ? {
          flagNames,
          flaggedRowCount,
          flagNote:
            `FLAGS_TRIGGERED holds the flag(s) GAM raised for that row — these are the report's own alert rules ` +
            `(${flagNames.join(", ")}), evaluated server-side. An empty cell means no rule fired. ` +
            `${flaggedRowCount} of the ${rows.length} row(s) read tripped at least one.`,
        }
      : {}),
    rows: shown,
    totalRowCount,
    truncated: shown.length < selected.length || !totalsComplete,
    dateRanges,
    reportName: reportResourceName,
    valueNotes,
    totals: computeTotals(metrics, dimensions.length, rows),
  };
}


/**
 * D13 — stop leaking a new report definition per run.
 *
 * The v1 API has NO delete method for reports (verified against the pinned
 * discovery doc: create/get/list/patch/run/cancel/fetchRows only), so a
 * per-run definition accumulates forever — 21 of them after two days of
 * testing. They are HIDDEN and never appear in the default gam_saved_reports
 * listing, so this is hygiene rather than a correctness problem, but growth
 * is unbounded.
 *
 * Reuse is keyed on a HASH OF THE DEFINITION ITSELF rather than pooling and
 * PATCHing. Pooling would race: two concurrent lambdas could each patch the
 * same scratch report between the other's patch and run, and the second would
 * silently receive the first's report. Hash-keyed reuse never mutates a
 * definition another run might be using — an identical definition is simply
 * run again — so it is safe under any concurrency, and it caps growth at the
 * number of DISTINCT report shapes rather than the number of runs.
 */
/**
 * Stable, RECURSIVE canonical form.
 *
 * This was `JSON.stringify(definition, Object.keys(definition).sort())` — and
 * an ARRAY replacer is a property ALLOWLIST that JSON.stringify applies at
 * every depth. Only the top-level key names were listed, so every nested
 * object serialised as `{}`: `dateRange:{relative:"YESTERDAY"}` and
 * `{relative:"LAST_7_DAYS"}` produced the SAME hash, and so did two different
 * `filters` trees. Identical hash means the same scratch definition is reused,
 * so a report silently returned a different window — or another filter's rows.
 * A caching key must include everything that changes the answer.
 */
function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",")}}`;
}

export function definitionHash(definition: unknown): string {
  const canonical = canonicalize(definition);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < canonical.length; i += 1) {
    const c = canonical.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
  }
  return (h1.toString(36) + h2.toString(36)).slice(0, 12);
}

const SCRATCH_PREFIX = "google-ad-manager-mcp/scratch/";
/** hash → report resource name, per process. */
const scratchCache = new Map<string, string>();

/** Test seam. In production the cache is wanted: it saves a lookup per identical run. */
export function clearScratchCache(): void {
  scratchCache.clear();
}

async function findOrCreateScratchReport(
  networkCode: string,
  displayName: string,
  reportDefinition: Record<string, unknown>,
): Promise<{ name: string; reused: boolean }> {
  // keyed per NETWORK: the same definition on the test network and production hashes identically,
  // and a shared key returned the other network's report (and rows) silently
  const cacheKey = `${networkCode}|${displayName}`;
  const cached = scratchCache.get(cacheKey);
  if (cached) return { name: cached, reused: true };

  try {
    const existing = (await restGet(`networks/${networkCode}/reports`, networkCode, {
      filter: cond("displayName", "=", displayName),
      pageSize: 2,
    })) as { reports?: Array<{ name?: string }> };
    const hit = existing.reports?.find((r) => r.name);
    if (hit?.name) {
      scratchCache.set(cacheKey, hit.name);
      return { name: hit.name, reused: true };
    }
  } catch (error) {
    // a lookup failure must never cost the caller their report
    log.debug("reports", "scratch lookup failed, creating a fresh definition", {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const created = (await restPost(`networks/${networkCode}/reports`, networkCode, {
    displayName,
    reportDefinition,
  })) as { name?: string };
  if (!created.name) throw new GamError(translateError("report create returned no resource name"));
  scratchCache.set(cacheKey, created.name);
  return { name: created.name, reused: false };
}


/**
 * GAM omits some declared dimensions from returned rows and does NOT say which
 * — fetchRows carries no column headers, only values. Guessing produces
 * silently mislabelled numbers, which is the worst outcome available here.
 *
 * So we only claim an alignment when a STATED rule reproduces the observed
 * count, and we name the rule that applied. Two rules are known, both
 * live-verified:
 *   1. a dimension used in the report's stored FILTERS is omitted (it is
 *      constant across the result, so GAM drops it)
 *   2. an *_ID dimension is omitted when its *_NAME sibling is also selected
 *      (a report declaring 6 dimensions returned 4, dropping
 *      ADVERTISER_ID and ORDER_ID)
 *
 * When no rule fits, the columns are relabelled positionally rather than
 * asserting names we cannot stand behind.
 */
export function realignDimensions(
  declared: string[],
  returnedCount: number,
  filterDimensions: string[],
): { dimensions: string[]; note: string } {
  const idWithNameSibling = (d: string) => {
    const base = d.replace(/_ID$/, "");
    return d.endsWith("_ID") && declared.some((o) => o !== d && o.startsWith(base) && /_NAME(_|$)/.test(o));
  };

  const candidates: Array<{ keep: string[]; why: string }> = [
    {
      keep: declared.filter((d) => !filterDimensions.includes(d)),
      why: "dimension(s) used in the report's stored filters are omitted from rows by the API",
    },
    {
      keep: declared.filter((d) => !idWithNameSibling(d)),
      why: "*_ID dimension(s) are omitted by the API when their *_NAME counterpart is also selected",
    },
    {
      keep: declared.filter((d) => !filterDimensions.includes(d) && !idWithNameSibling(d)),
      why: "filter dimension(s) AND *_ID dimension(s) with a *_NAME counterpart are both omitted by the API",
    },
  ];

  for (const candidate of candidates) {
    if (candidate.keep.length === returnedCount && candidate.keep.length !== declared.length) {
      const dropped = declared.filter((d) => !candidate.keep.includes(d));
      return { dimensions: candidate.keep, note: `${candidate.why}: ${dropped.join(", ")}` };
    }
  }

  // No rule explains it. Do NOT label values with names we cannot verify.
  return {
    dimensions: Array.from({ length: returnedCount }, (_, i) => `DIMENSION_${i + 1}_UNIDENTIFIED`),
    note:
      `the API returned ${returnedCount} dimension values for ${declared.length} declared dimensions ` +
      `(${declared.join(", ")}) and does not report which it dropped. Columns are labelled positionally rather ` +
      `than guessed — do NOT assume the declared order. Re-run with fewer dimensions to identify them.`,
  };
}

async function runReportOnce(spec: RunReportSpec): Promise<ReportTable> {
  const { networkCode } = spec;
  const reportDefinition: Record<string, unknown> = {
    dimensions: spec.dimensions,
    metrics: spec.metrics,
    reportType: spec.reportType ?? "HISTORICAL",
    dateRange: spec.dateRange.relative
      ? { relative: spec.dateRange.relative }
      : {
          fixed: {
            startDate: isoDateStruct(spec.dateRange.start ?? ""),
            endDate: isoDateStruct(spec.dateRange.end ?? ""),
          },
        },
    ...(spec.currencyCode ? { currencyCode: spec.currencyCode } : {}),
    ...(spec.expandedCompatibility ? { expandedCompatibility: true } : {}),
    // filters are part of the DEFINITION, so they participate in the reuse
    // hash: a filtered report is a different report and gets its own definition
    ...(spec.filters && spec.filters.length > 0 ? { filters: spec.filters } : {}),
    // templated dimensions read their key from these arrays BY INDEX
    ...Object.fromEntries(Object.entries(spec.keyIds ?? {}).filter(([, v]) => v.length > 0)),
    ...(spec.sort?.length
      ? { sorts: spec.sort.map((s) => ({ field: spec.metrics.includes(s.field) ? { metric: s.field } : { dimension: s.field }, descending: s.descending ?? true })) }
      : {}),
  };

  // 1) find-or-create (visibility defaults to HIDDEN — API-only, invisible in
  // the UI). The name is derived from the DEFINITION, so an identical report
  // reuses its existing definition instead of leaving another one behind.
  const displayName =
    spec.displayName ??
    `${SCRATCH_PREFIX}${spec.displayLabel ?? spec.reportType ?? "HISTORICAL"}/${definitionHash(reportDefinition)}`;
  const report = await findOrCreateScratchReport(networkCode, displayName, reportDefinition);
  const budget = recordReportJob();

  return runAndFetch({
    reportResourceName: report.name,
    dimensions: spec.dimensions,
    metrics: spec.metrics,
    networkCode,
    maxRows: spec.maxRows ?? 200,
    timeoutMs: spec.timeoutMs ?? 180_000,
    budget,
    select: spec.select,
    sorted: Boolean(spec.sort?.length),
  });
}

/**
 * Run an EXISTING (saved/shared) report by resource name using its OWN stored
 * definition — dimensions/metrics/reportType/date range come from the report,
 * so AD_SPEED and other non-HISTORICAL types work as saved in the UI.
 */
export async function runSavedReport(options: {
  reportId: string;
  networkCode: string;
  select?: RowSelector;
  maxRows?: number;
  timeoutMs?: number;
}): Promise<ReportTable & { reportType?: string; displayName?: string; definition?: Record<string, unknown> }> {
  const resourceName = `networks/${options.networkCode}/reports/${options.reportId}`;
  const report = (await restGet(resourceName, options.networkCode)) as {
    displayName?: string;
    reportDefinition?: {
      dimensions?: string[];
      metrics?: string[];
      reportType?: string;
      filters?: Array<{ fieldFilter?: { field?: { dimension?: string; metric?: string } } }>;
      flags?: Array<{ name?: string }>;
      sorts?: Array<{ field?: { dimension?: string; metric?: string }; descending?: boolean }>;
    };
  };
  const dimensions = report.reportDefinition?.dimensions ?? [];
  const metrics = report.reportDefinition?.metrics ?? [];
  if (dimensions.length === 0 && metrics.length === 0) {
    throw new GamError(translateError(`saved report ${options.reportId} has no readable definition — is it shared with the service account?`));
  }
  const filters = report.reportDefinition?.filters ?? [];
  const filterDimensions = filters
    .map((f) => f.fieldFilter?.field?.dimension)
    .filter((d): d is string => Boolean(d));
  const budget = recordReportJob();
  const table = await runAndFetch({
    reportResourceName: resourceName,
    dimensions,
    metrics,
    networkCode: options.networkCode,
    maxRows: options.maxRows ?? 200,
    timeoutMs: options.timeoutMs ?? 180_000,
    budget,
    select: options.select,
    sorted: Boolean(report.reportDefinition?.sorts?.length),
    filterDimensions,
    flagNames: (report.reportDefinition?.flags ?? [])
      .map((f: { name?: string }, i: number) => f.name ?? `FLAG_${i + 1}`)
      .filter(Boolean),
  });
  const described = describeDefinition(report.reportDefinition);
  if (filters.length > 0) {
    // Naming the filters beats counting them: "1 stored filter" tells the
    // reader their rows are scoped without saying to WHAT, which is the one
    // fact that decides whether these numbers answer the question asked.
    table.valueNotes.push(
      `this saved report applies ${filters.length} stored filter(s) — rows cover the filtered scope, not the whole ` +
        `network. Scope: ${(described.filters as string[] | undefined)?.join(" AND ") ?? "see definition"}`,
    );
  }
  return {
    ...table,
    reportType: report.reportDefinition?.reportType,
    displayName: report.displayName,
    // the stored definition in readable terms: filters, flags, sorts, key ids
    definition: described,
  };
}

/** Run a report with dimension/metric-incompatibility self-healing. */

/**
 * GAM rejects an incompatible dimension/metric combination with a bare
 * "400 INVALID_ARGUMENT An error has occurred." — no field, no reason, nothing
 * to act on. Observed live: KEY_VALUES_NAME + AD_SERVER_REVENUE fails this way
 * while KEY_VALUES_NAME + IMPRESSIONS and AD_UNIT_NAME + AD_SERVER_REVENUE both
 * work, so the pair is at fault and neither name is wrong on its own.
 * expandedCompatibility does not rescue it.
 *
 * Creating a report DEFINITION is a cheap POST that runs nothing and consumes
 * no report-job budget, so we can bisect: try each metric on its own against
 * the same dimensions and name the offender. A failed create leaves nothing
 * behind.
 */
const OPAQUE_REJECTION = /An error has occurred/i;
const MAX_BISECT_METRICS = 8;

async function explainIncompatibility(spec: RunReportSpec, original: unknown): Promise<unknown> {
  if (spec.metrics.length < 2 || spec.metrics.length > MAX_BISECT_METRICS) return original;

  const good: string[] = [];
  const bad: string[] = [];
  for (const metric of spec.metrics) {
    try {
      // find-or-create: a bare POST left a duplicate probe report behind on every repeat
      await findOrCreateScratchReport(spec.networkCode, `${SCRATCH_PREFIX}probe/${definitionHash({ d: spec.dimensions, m: metric })}`, {
        dimensions: spec.dimensions,
        metrics: [metric],
        reportType: spec.reportType ?? "HISTORICAL",
        dateRange: spec.dateRange.relative
          ? { relative: spec.dateRange.relative }
          : { fixed: { startDate: isoDateStruct(spec.dateRange.start ?? ""), endDate: isoDateStruct(spec.dateRange.end ?? "") } },
      });
      good.push(metric);
    } catch {
      bad.push(metric);
    }
  }
  if (bad.length === 0 || bad.length === spec.metrics.length) return original;

  return new Error(
    `This dimension/metric combination is not supported by GAM, which rejects it with only ` +
      `"An error has occurred". Narrowed by testing each metric against the same dimensions: ` +
      `${bad.join(", ")} cannot be used with ${spec.dimensions.join(" + ")}; ` +
      `${good.join(", ")} can. Drop the incompatible metric(s), or check gam_report_metadata ` +
      `(kind=metrics, report_type=${spec.reportType ?? "HISTORICAL"}) for an alternative.`,
  );
}

export async function runReport(spec: RunReportSpec): Promise<ReportTable & { selfHealed?: string }> {
  if (spec.dimensions.length === 0) throw new Error("At least one dimension is required");
  if (spec.metrics.length === 0) throw new Error("At least one metric is required");
  if (spec.dimensions.length > MAX_DIMENSIONS) {
    throw new Error(`Reports accept at most ${MAX_DIMENSIONS} dimensions (got ${spec.dimensions.length})`);
  }
  if (!spec.dateRange.relative && !(spec.dateRange.start && spec.dateRange.end)) {
    throw new Error("dateRange needs either a relative enum or both start and end dates");
  }

  try {
    return await runReportOnce(spec);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!spec.expandedCompatibility && /INCOMPATIB|not compatible/i.test(message)) {
      log.warn("reports", "dimension/metric incompatibility — retrying with expandedCompatibility");
      const healed = await runReportOnce({ ...spec, expandedCompatibility: true });
      return { ...healed, selfHealed: "retried with expandedCompatibility after an incompatibility rejection" };
    }
    // GAM's opaque rejection: say WHICH metric is at fault rather than passing
    // "An error has occurred" to the caller
    if (OPAQUE_REJECTION.test(message)) {
      throw await explainIncompatibility(spec, error);
    }
    // GAM names the offending field for a bad enum but suggests nothing. We
    // already have a suggester — a caller porting an old UI report definition
    // (TOTAL_LINE_ITEM_LEVEL_ALL_REVENUE → AD_SERVER_REVENUE) should not need
    // a second call to find that out.
    const badEnum = /Invalid value at '[^']*\.(metrics|dimensions)\[\d+\]'[^"]*"([A-Z0-9_]+)"/.exec(message);
    if (badEnum) {
      const kind = badEnum[1] === "metrics" ? "metrics" : "dimensions";
      const pool = loadVocabulary(kind)
        .filter((e) => !spec.reportType || !e.reportTypes || e.reportTypes.includes(spec.reportType))
        .map((e) => e.name);
      const near = nearestNames(badEnum[2]!, pool, 5);
      if (near.length > 0) {
        throw new Error(
          `${message} — "${badEnum[2]}" is not a valid ${kind === "metrics" ? "metric" : "dimension"} for ` +
            `${spec.reportType ?? "HISTORICAL"}. Did you mean ${near.map((n) => `"${n}"`).join(", ")}?`,
        );
      }
    }
    throw error;
  }
}
