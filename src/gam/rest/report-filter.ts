import { loadVocabulary, unknownNameMessage } from "../report-vocabulary.js";

/**
 * V3-Phase6 — report filters.
 *
 * The largest functional gap in the catalogue was that ad-hoc reports could
 * not be filtered, which made line-item-grain reporting impractical: a week of
 * delivery detail is ~7,000 rows and the only lever was the date range.
 *
 * It was never an API limitation. GAM's ReportDefinition has carried a full
 * boolean filter tree all along — we simply never exposed it:
 *
 *   Filter      = { fieldFilter | andFilter | orFilter | notFilter }
 *   FieldFilter = { field: {dimension|metric}, operation, values[] }
 *
 * Two entry points, because dimensions and metrics filter differently:
 *   `where`  filters on DIMENSION values  — SERVER-side, GAM applies it
 *   `having` filters on METRIC values     — CLIENT-side, see below
 *
 * LIVE-VERIFIED 2026-08-26: GAM ACCEPTS a metric fieldFilter in
 * ReportDefinition.filters and then IGNORES it. Four shapes were tried
 * (metricValueType PRIMARY / omitted, intValue / doubleValue, with and without
 * timePeriodIndex) and every one returned the unfiltered result (thousands of rows) for a
 * report that should have returned a handful. Sending it anyway would produce
 * exactly the failure this whole remediation is about: plausible rows, no
 * error, a caller who believes the filter applied. So `having` is applied
 * client-side to the rows actually fetched, and the response says so — with
 * the scope caveat that matters, since filtering after a row cap can hide
 * matching rows that were never fetched.
 *
 * Nothing is interpolated. Field names are validated against the pinned
 * schema, values are typed into ReportValue, and the operation comes from a
 * closed set — the same rule the PQL and AIP-160 builders follow.
 */

/** GAM's FieldFilter.operation enum, verbatim. */
export const DIMENSION_OPERATIONS = [
  "IN",
  "NOT_IN",
  "CONTAINS",
  "NOT_CONTAINS",
  "MATCHES",
  "NOT_MATCHES",
] as const;

export const METRIC_OPERATIONS = [
  "LESS_THAN",
  "LESS_THAN_EQUALS",
  "GREATER_THAN",
  "GREATER_THAN_EQUALS",
  "BETWEEN",
  "IN",
  "NOT_IN",
] as const;

export type DimensionOperation = (typeof DIMENSION_OPERATIONS)[number];
export type MetricOperation = (typeof METRIC_OPERATIONS)[number];

export interface WhereClause {
  dimension: string;
  operation?: DimensionOperation;
  values: Array<string | number>;
}

export interface HavingClause {
  metric: string;
  operation?: MetricOperation;
  values: number[];
}

/** A ReportValue for a JS scalar. ints stay STRINGS — int64 must not round. */
function reportValue(v: string | number): Record<string, unknown> {
  if (typeof v === "number") {
    return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  }
  // a digit-string is an id (LINE_ITEM_ID, ORDER_ID…) and must stay integral
  return /^-?\d+$/.test(v) ? { intValue: v } : { stringValue: v };
}

function assertNames(kind: "dimensions" | "metrics", names: string[], scope?: string): void {
  const vocab = loadVocabulary(kind);
  const byName = new Set(vocab.map((e) => e.name));
  const missing = names.filter((n) => !byName.has(n));
  if (missing.length === 0) return;
  const singular = kind === "dimensions" ? "Dimension" : "Metric";
  // suggest only names valid in this report type, per Phase 3
  const pool = (scope ? vocab.filter((e) => e.reportTypes?.includes(scope)) : vocab).map((e) => e.name);
  throw new Error(missing.map((n) => unknownNameMessage(singular, n, pool, scope)).join(" "));
}

/**
 * Build ReportDefinition.filters from `where` + `having`.
 *
 * Clauses combine with AND, which is the useful default: each one narrows.
 * `matchAny` wraps them in a single orFilter instead. This is deliberately not
 * a general expression language — an agent composing nested boolean trees from
 * a natural-language question gets it wrong far more often than it gets extra
 * value, and a wrong filter returns plausible rows rather than an error.
 */
export function buildReportFilters(opts: {
  where?: WhereClause[];
  having?: HavingClause[];
  matchAny?: boolean;
  reportType?: string;
}): { filters: Array<Record<string, unknown>>; describedAs: string[] } {
  const where = opts.where ?? [];
  const having = opts.having ?? [];
  if (where.length === 0 && having.length === 0) return { filters: [], describedAs: [] };

  assertNames("dimensions", where.map((w) => w.dimension), opts.reportType);
  assertNames("metrics", having.map((h) => h.metric), opts.reportType);

  const described: string[] = [];
  const havingDescribed: string[] = [];
  const fieldFilters: Array<Record<string, unknown>> = [];

  for (const clause of where) {
    if (clause.values.length === 0) {
      throw new Error(`where clause on ${clause.dimension} has no values — a filter with nothing to match is never what was meant`);
    }
    const operation = clause.operation ?? "IN";
    if (!DIMENSION_OPERATIONS.includes(operation)) {
      throw new Error(
        `operation "${operation}" is not valid for a dimension filter. Valid: ${DIMENSION_OPERATIONS.join(", ")}. ` +
          `Numeric comparisons belong in \`having\` (metrics), not \`where\` (dimensions).`,
      );
    }
    if ((operation === "CONTAINS" || operation === "NOT_CONTAINS" || operation === "MATCHES" || operation === "NOT_MATCHES") && clause.values.length > 1) {
      throw new Error(`${operation} on ${clause.dimension} takes a single value, got ${clause.values.length}`);
    }
    fieldFilters.push({
      fieldFilter: {
        field: { dimension: clause.dimension },
        operation,
        values: clause.values.map(reportValue),
      },
    });
    described.push(`${clause.dimension} ${operation} [${clause.values.join(", ")}]`);
  }

  // `having` is NOT sent to GAM — it ignores metric filters (see the note
  // above). It is validated here so a bad operation still fails fast, then
  // applied client-side by the caller.
  for (const clause of having) {
    const operation = clause.operation ?? "GREATER_THAN";
    if (!METRIC_OPERATIONS.includes(operation)) {
      throw new Error(
        `operation "${operation}" is not valid for a metric filter. Valid: ${METRIC_OPERATIONS.join(", ")}. ` +
          `Substring and regex matching belong in \`where\` (dimensions), not \`having\` (metrics).`,
      );
    }
    if (clause.values.length === 0) throw new Error(`having clause on ${clause.metric} has no values`);
    if (operation === "BETWEEN" && clause.values.length !== 2) {
      throw new Error(`BETWEEN on ${clause.metric} needs exactly two values (low, high), got ${clause.values.length}`);
    }
    if (["LESS_THAN", "LESS_THAN_EQUALS", "GREATER_THAN", "GREATER_THAN_EQUALS"].includes(operation) && clause.values.length !== 1) {
      throw new Error(`${operation} on ${clause.metric} takes a single value, got ${clause.values.length}`);
    }
    havingDescribed.push(`${clause.metric} ${operation} [${clause.values.join(", ")}] (applied client-side)`);
  }

  // match_any ORs the `where` clauses only; `having` is applied client-side
  // with every() on whatever rows come back, so it always ANDs on top
  if (opts.matchAny && fieldFilters.length > 1) {
    return {
      filters: [{ orFilter: { filters: fieldFilters } }],
      describedAs: [`(${described.join(" OR ")})`, ...havingDescribed],
    };
  }
  // a top-level list of filters is ANDed by GAM
  return { filters: fieldFilters, describedAs: [...described, ...havingDescribed] };
}

/** Does one metric value satisfy a having clause? */
function satisfies(value: number, operation: MetricOperation, values: number[]): boolean {
  switch (operation) {
    case "LESS_THAN":
      return value < values[0]!;
    case "LESS_THAN_EQUALS":
      return value <= values[0]!;
    case "GREATER_THAN":
      return value > values[0]!;
    case "GREATER_THAN_EQUALS":
      return value >= values[0]!;
    case "BETWEEN":
      return value >= values[0]! && value <= values[1]!;
    case "IN":
      return values.includes(value);
    case "NOT_IN":
      return !values.includes(value);
    default:
      return true;
  }
}

export interface HavingResult {
  rows: unknown[][];
  scanned: number;
  matched: number;
  /** Present when the scan could not have seen every matching row. */
  partial?: string;
}

/**
 * Apply `having` to the rows we actually got.
 *
 * The scope caveat is the whole point. GAM returned `totalRowCount` rows and we
 * fetched at most `maxRows` of them; filtering the fetched subset can hide
 * matching rows that were never fetched. Reporting "3 rows over 100k
 * impressions" when only the first 200 of thousands of rows were scanned is the
 * silent under-scoping this remediation exists to remove — so when the scan was
 * incomplete, say so in the same breath as the answer.
 */
export function applyHaving(
  rows: unknown[][],
  columns: string[],
  having: HavingClause[],
  opts: { totalRowCount?: number },
): HavingResult {
  if (having.length === 0) return { rows, scanned: rows.length, matched: rows.length };

  const indexOf = new Map(columns.map((c, i) => [c, i]));
  const unknown = having.filter((h) => !indexOf.has(h.metric));
  if (unknown.length > 0) {
    throw new Error(
      `cannot filter on ${unknown.map((h) => h.metric).join(", ")}: not among this report's columns ` +
        `(${columns.join(", ")}). Add the metric to \`metrics\` to filter on it.`,
    );
  }

  const kept = rows.filter((row) =>
    having.every((clause) => {
      const raw = row[indexOf.get(clause.metric)!];
      const value = typeof raw === "number" ? raw : Number(raw);
      if (!Number.isFinite(value)) return false;
      return satisfies(value, clause.operation ?? "GREATER_THAN", clause.values);
    }),
  );

  const incomplete = opts.totalRowCount !== undefined && opts.totalRowCount > rows.length;
  return {
    rows: kept,
    scanned: rows.length,
    matched: kept.length,
    ...(incomplete
      ? {
          partial:
            `PARTIAL: GAM ignores metric filters, so \`having\` was applied to the ${rows.length} rows read out of ` +
            `${opts.totalRowCount} total. Rows beyond that were never scanned and MAY ALSO MATCH — this is not the ` +
            `complete set. Narrow with \`where\` (which GAM does apply server-side) or a shorter date range before relying on it.`,
        }
      : {}),
  };
}

/* ────────────────────────────────────────────────────────────────────────────
 * Reading a stored definition back.
 *
 * Running a saved report used to say only "this saved report applies 1 stored
 * filter(s)" — the caller learned that the rows were scoped, but not to WHAT.
 * That is the verdict-without-evidence shape again: a number you cannot check.
 * The whole definition is available on the report resource, so decode it.
 * ──────────────────────────────────────────────────────────────────────────── */

/** A ReportValue back to something printable. */
function readValue(v: Record<string, unknown> | undefined): string {
  if (!v) return "?";
  if (v.stringValue !== undefined) return `"${String(v.stringValue)}"`;
  if (v.intValue !== undefined) return String(v.intValue);
  if (v.doubleValue !== undefined) return String(v.doubleValue);
  if (v.boolValue !== undefined) return String(v.boolValue);
  const list =
    (v.stringListValue as { values?: unknown[] } | undefined) ??
    (v.intListValue as { values?: unknown[] } | undefined) ??
    (v.doubleListValue as { values?: unknown[] } | undefined);
  if (list?.values) return `[${list.values.join(", ")}]`;
  return JSON.stringify(v);
}

interface RawFilter {
  fieldFilter?: {
    field?: { dimension?: string; metric?: string };
    operation?: string;
    values?: Array<Record<string, unknown>>;
    metricValueType?: string;
  };
  andFilter?: { filters?: RawFilter[] };
  orFilter?: { filters?: RawFilter[] };
  notFilter?: RawFilter;
}

/**
 * One filter node as a readable condition. Recurses through and/or/not, which
 * the UI composes freely — a flat rendering would misstate the logic.
 */
export function describeFilter(filter: RawFilter | undefined): string {
  if (!filter) return "";
  if (filter.fieldFilter) {
    const f = filter.fieldFilter;
    const field = f.field?.dimension ?? f.field?.metric ?? "?";
    const values = (f.values ?? []).map(readValue).join(", ");
    // PRIMARY is the metric's own value; anything else compares against the
    // comparison period or a percent-of-total, which changes the meaning
    const qualifier = f.metricValueType && f.metricValueType !== "PRIMARY" ? ` (${f.metricValueType})` : "";
    return `${field}${qualifier} ${f.operation ?? "IN"} ${values.includes(",") ? `[${values}]` : values}`;
  }
  if (filter.andFilter) {
    const parts = (filter.andFilter.filters ?? []).map(describeFilter).filter(Boolean);
    return parts.length === 1 ? parts[0]! : `(${parts.join(" AND ")})`;
  }
  if (filter.orFilter) {
    const parts = (filter.orFilter.filters ?? []).map(describeFilter).filter(Boolean);
    return parts.length === 1 ? parts[0]! : `(${parts.join(" OR ")})`;
  }
  if (filter.notFilter) return `NOT ${describeFilter(filter.notFilter)}`;
  return "";
}

interface RawDefinition {
  reportType?: string;
  dimensions?: string[];
  metrics?: string[];
  filters?: RawFilter[];
  flags?: Array<{ name?: string; filters?: RawFilter[] }>;
  sorts?: Array<{
    field?: { dimension?: string; metric?: string };
    descending?: boolean;
    metricValueType?: string;
  }>;
  dateRange?: unknown;
  comparisonDateRange?: unknown;
  currencyCode?: string;
  timeZone?: string;
  timeZoneSource?: string;
  timePeriodColumn?: string;
  customDimensionKeyIds?: string[];
  lineItemCustomFieldIds?: string[];
  orderCustomFieldIds?: string[];
  creativeCustomFieldIds?: string[];
  cmsMetadataDimensionKeyIds?: string[];
  ekvDimensionKeyIds?: string[];
}

/**
 * The stored definition in terms a reader can act on: what it filters to, what
 * its flags mean, how it sorts, and which keys back its templated dimensions.
 */
export function describeDefinition(definition: RawDefinition | undefined): Record<string, unknown> {
  if (!definition) return {};
  const filters = (definition.filters ?? []).map(describeFilter).filter(Boolean);
  const flags = (definition.flags ?? []).map((flag) => ({
    // RED/YELLOW/GREEN/BLUE/PURPLE/GREY are the UI's row highlight colours
    name: flag.name,
    when: (flag.filters ?? []).map(describeFilter).filter(Boolean),
  }));
  const sorts = (definition.sorts ?? []).map((sort) => {
    const field = sort.field?.dimension ?? sort.field?.metric ?? "?";
    const qualifier = sort.metricValueType && sort.metricValueType !== "PRIMARY" ? ` (${sort.metricValueType})` : "";
    return `${field}${qualifier} ${sort.descending ? "DESC" : "ASC"}`;
  });

  const keyIds: Record<string, string[]> = {};
  for (const field of [
    "customDimensionKeyIds",
    "lineItemCustomFieldIds",
    "orderCustomFieldIds",
    "creativeCustomFieldIds",
    "cmsMetadataDimensionKeyIds",
    "ekvDimensionKeyIds",
  ] as const) {
    const ids = definition[field];
    if (ids && ids.length > 0) keyIds[field] = ids;
  }

  return {
    ...(filters.length > 0 ? { filters } : {}),
    ...(flags.length > 0 ? { flags } : {}),
    ...(sorts.length > 0 ? { sorts } : {}),
    ...(definition.comparisonDateRange ? { comparisonDateRange: definition.comparisonDateRange } : {}),
    ...(definition.currencyCode ? { currencyCode: definition.currencyCode } : {}),
    ...(definition.timeZone ? { timeZone: definition.timeZone } : {}),
    ...(definition.timeZoneSource ? { timeZoneSource: definition.timeZoneSource } : {}),
    ...(definition.timePeriodColumn ? { timePeriodColumn: definition.timePeriodColumn } : {}),
    ...(Object.keys(keyIds).length > 0 ? { keyIds } : {}),
  };
}
