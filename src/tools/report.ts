import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { runReport, type ReportDateRange } from "../gam/rest/reports.js";
import { applyHaving, buildReportFilters, DIMENSION_OPERATIONS, METRIC_OPERATIONS } from "../gam/rest/report-filter.js";
import { templatedFamily, resolveMetricAliases } from "../gam/report-vocabulary.js";
import { defineTool } from "./registry.js";

/**
 * B1 gam_run_report — the generic Interactive Reports engine + the three
 * built-in test presets. Presets are
 * parameter templates: everything stays overridable; saved UI reports are the
 * long-term template catalog (B2, M2).
 */

const PRESETS: Record<string, { description: string; dimensions: string[]; metrics: string[]; reportType?: string }> = {
  ad_unit_totals: {
    description: "Ad unit × totals: total impressions + total (CPM/CPC/CPD) revenue per ad unit for the date range",
    dimensions: ["AD_UNIT_ID", "AD_UNIT_NAME"],
    metrics: ["IMPRESSIONS", "REVENUE"],
  },
  delivery_detail: {
    // column-for-column match with the UI's standard delivery report
    description: "Advertiser × order × line item × date (with ids): impressions, revenue, eCPM, clicks, CTR, viewability rate",
    dimensions: ["ADVERTISER_NAME", "ORDER_NAME", "LINE_ITEM_NAME", "DATE", "ADVERTISER_ID", "ORDER_ID", "LINE_ITEM_ID"],
    metrics: ["IMPRESSIONS", "REVENUE", "AVERAGE_ECPM", "CLICKS", "CTR", "ACTIVE_VIEW_VIEWABLE_IMPRESSIONS_RATE", "ACTIVE_VIEW_VIEWABLE_IMPRESSIONS", "ACTIVE_VIEW_MEASURABLE_IMPRESSIONS"],
  },
  ad_speed: {
    // AD_SPEED report type — modelled on a saved "AdSpeed" UI report
    // which is proven to run. Latency is reported as bucket PERCENTAGES.
    description:
      "AD SPEED: date × ad unit (levels 2-3) with tag-load→first-ad-request and DOM-load→tag-load latency buckets",
    reportType: "AD_SPEED",
    dimensions: ["DATE", "AD_UNIT_CODE_LEVEL_2", "AD_UNIT_CODE_LEVEL_3"],
    metrics: [
      "TAG_LOAD_TO_FIRST_AD_REQUEST_0_500_PERCENT",
      "TAG_LOAD_TO_FIRST_AD_REQUEST_500_1000_PERCENT",
      "TAG_LOAD_TO_FIRST_AD_REQUEST_1000_2000_PERCENT",
      "TAG_LOAD_TO_FIRST_AD_REQUEST_2000_4000_PERCENT",
      "TAG_LOAD_TO_FIRST_AD_REQUEST_4000_8000_PERCENT",
      "TAG_LOAD_TO_FIRST_AD_REQUEST_GT_8000_PERCENT",
      "DOM_LOAD_TO_TAG_LOAD_TIME_0_500_PERCENT",
      "DOM_LOAD_TO_TAG_LOAD_TIME_500_1000_PERCENT",
      "DOM_LOAD_TO_TAG_LOAD_TIME_1000_2000_PERCENT",
      "DOM_LOAD_TO_TAG_LOAD_TIME_2000_4000_PERCENT",
      "DOM_LOAD_TO_TAG_LOAD_TIME_4000_8000_PERCENT",
      "DOM_LOAD_TO_TAG_LOAD_TIME_GT_8000_PERCENT",
    ],
  },
  ad_unit_fill_rate: {
    // *_ALL_LEVEL dims = full hierarchy path — bare AD_UNIT_NAME collapses identically
    // named units across publishers (a fraction of the real row count in testing)
    description: "Ad unit (full hierarchy path) × date: fill rate + ad requests",
    dimensions: ["DATE", "AD_UNIT_NAME_ALL_LEVEL", "AD_UNIT_ID_ALL_LEVEL"],
    metrics: ["FILL_RATE", "AD_REQUESTS"],
  },
};

/** ReportDefinition field → the tool parameter that fills it. */
const PARAM_FOR_FIELD: Record<string, string> = {
  customDimensionKeyIds: "custom_dimension_key_ids",
  lineItemCustomFieldIds: "line_item_custom_field_ids",
  orderCustomFieldIds: "order_custom_field_ids",
  creativeCustomFieldIds: "creative_custom_field_ids",
  cmsMetadataDimensionKeyIds: "cms_metadata_key_ids",
  ekvDimensionKeyIds: "ekv_dimension_key_ids",
};

export const runReportTool = defineTool({
  name: "gam_run_report",
  description:
    "MODE: read-only compute. UI: **Reporting → Interactive reports**. (creates a HIDDEN, API-only report definition, reused across identical runs; invisible in the UI, no entity changes.) " +
    "Run a Google Ad Manager Interactive Report and return the rows. Either pick a `preset` " +
    `(${Object.entries(PRESETS)
      .map(([k, v]) => `'${k}' = ${v.description}`)
      .join("; ")}) ` +
    "or supply explicit `dimensions` + `metrics` — exact enum names from gam_report_metadata (max 10 dimensions). " +
    "Date range: `date_range_relative` (enum from gam_report_metadata kind=date_ranges, e.g. YESTERDAY, LAST_30_DAYS) " +
    "OR `start_date`+`end_date`. Money metrics are returned in currency units (converted from micros exactly once; " +
    "see valueNotes). Self-heals dimension/metric incompatibility by retrying with expanded compatibility. " +
    "Reports run asynchronously — expect seconds to a couple of minutes. " +
    "KEY-VALUES / CUSTOM FIELDS: dimensions like CUSTOM_DIMENSION_<N>_VALUE need their key id passed in the " +
    "matching array — custom_dimension_key_ids, line_item_custom_field_ids, order_custom_field_ids, " +
    "creative_custom_field_ids, cms_metadata_key_ids, ekv_dimension_key_ids — at index N. " +
    "gam_report_metadata names which array and slot each dimension reads; gam_targeting_keys gives the id. " +
    "FILTERS: `where` narrows by DIMENSION value and is applied BY GAM, server-side — use it to make a report small " +
    "(e.g. where=[{dimension:\"ORDER_ID\",values:[\"1234567890\"]}] took thousands of rows to 2). " +
    "`having` narrows by METRIC value and is applied here, because GAM accepts metric filters and then ignores them; " +
    "the response reports havingScannedRows/havingMatchedRows and flags havingIncomplete for a report over 100,000 rows. Clauses AND together; match_any=true ORs the `where` clauses only, and `having` is still applied (AND) to the rows that result. " +
    "SIZE: the whole report is read (up to 100,000 rows, in as many pages as it takes) and `totals` cover all of it; " +
    "max_rows only limits the rows RETURNED. For a top list pass `sort` (applied by GAM) with a small max_rows: " +
    "without it rows come in GAM's own order, which is not a ranking. " +
    "WHEN TO USE: any 'how did X perform' question against the ad server. Filter rather than pulling thousands of " +
    "rows and aggregating client-side.",
  inputSchema: {
    preset: z.enum(["ad_unit_totals", "delivery_detail", "ad_unit_fill_rate", "ad_speed"]).optional().describe("Named preset (overridable by dimensions/metrics)."),
    report_type: z
      .enum(["HISTORICAL", "AD_SPEED", "REACH", "FUTURE_SELL_THROUGH", "REVENUE_VERIFICATION", "PARTNER_FINANCE", "REAL_TIME_VIDEO", "YOUTUBE_CONSOLIDATED", "ADS_TRAFFIC_NAVIGATOR", "OFF_PROPERTY_CAMPAIGNS", "ON_PLATFORM_MULTICALL", "PRIVACY_AND_MESSAGING"])
      .optional()
      .describe("Report type. Default HISTORICAL (delivery/revenue). AD_SPEED = page/creative latency. Each type has its OWN compatible dimensions and metrics — a HISTORICAL metric in an AD_SPEED report is rejected."),
    dimensions: z.array(z.string()).max(10).optional().describe("Exact Dimension enum names (gam_report_metadata)."),
    metrics: z.array(z.string()).optional().describe("Exact Metric enum names (gam_report_metadata). GAM UI-style TOTAL_ names (TOTAL_IMPRESSIONS, TOTAL_REVENUE, TOTAL_AD_REQUESTS…) are accepted and mapped to the API names, which have no prefix; the mapping is reported in valueNotes."),
    date_range_relative: z.string().optional().describe("Relative date range enum, e.g. YESTERDAY, LAST_7_DAYS, LAST_MONTH (gam_report_metadata kind=date_ranges). PREVIOUS_PERIOD and SAME_PERIOD_PREVIOUS_YEAR are comparison-only and not valid here."),
    start_date: z.string().optional().describe("Fixed range start, YYYY-MM-DD (with end_date)."),
    end_date: z.string().optional().describe("Fixed range end, YYYY-MM-DD, inclusive."),
    where: z
      .array(
        z.strictObject({
          dimension: z.string().describe("Exact Dimension enum name."),
          operation: z.enum(DIMENSION_OPERATIONS).optional().describe("Default IN."),
          values: z.array(z.union([z.string(), z.number()])).min(1).describe("Values to match. CONTAINS/MATCHES take exactly one."),
        }),
      )
      .max(10)
      .optional()
      .describe("Dimension filters — which rows exist. ANDed unless match_any."),
    having: z
      .array(
        z.strictObject({
          metric: z.string().describe("Exact Metric enum name."),
          operation: z.enum(METRIC_OPERATIONS).optional().describe("Default GREATER_THAN. BETWEEN takes two values (low, high)."),
          values: z.array(z.number()).min(1).describe("Threshold(s). Money in currency units, rates as fractions (0.5 = 50%)."),
        }),
      )
      .max(10)
      .optional()
      .describe("Metric filters — which rows are interesting. Always ANDed with each other and with the `where` result, also when match_any is set."),
    sort: z
      .array(
        z.strictObject({
          field: z.string().describe("A dimension or metric that is in this report."),
          descending: z.boolean().optional().describe("Default true (largest first)."),
        }),
      )
      .max(5)
      .optional()
      .describe("Sort order, applied by GAM before max_rows cuts. Use it for every top-N question, e.g. [{field:\"REVENUE\"}]."),
    match_any: z.boolean().optional().describe("OR the `where` clauses instead of ANDing them (default false). Does not affect `having`."),
    custom_dimension_key_ids: z
      .array(z.string().regex(/^\d+$/))
      .max(10)
      .optional()
      .describe(
        "KEY-VALUE REPORTING: custom targeting key ids backing CUSTOM_DIMENSION_<N>_VALUE / _VALUE_ID. Index N of " +
          "this array is the key that dimension reads. Keys must have reportableType CUSTOM_DIMENSION " +
          "(gam_targeting_keys). For ordinary key-value reporting the KEY_VALUES_NAME dimension needs no ids.",
      ),
    line_item_custom_field_ids: z.array(z.string().regex(/^\d+$/)).max(15).optional().describe("Ids backing LINE_ITEM_CUSTOM_FIELD_<N>_* dimensions, by index."),
    order_custom_field_ids: z.array(z.string().regex(/^\d+$/)).max(15).optional().describe("Ids backing ORDER_CUSTOM_FIELD_<N>_* dimensions, by index."),
    creative_custom_field_ids: z.array(z.string().regex(/^\d+$/)).max(15).optional().describe("Ids backing CREATIVE_CUSTOM_FIELD_<N>_* dimensions, by index."),
    cms_metadata_key_ids: z.array(z.string().regex(/^\d+$/)).max(10).optional().describe("Ids backing CMS_METADATA_DIMENSION_<N>_* dimensions, by index."),
    ekv_dimension_key_ids: z.array(z.string().regex(/^\d+$/)).max(10).optional().describe("Ids backing EKV_DIMENSION_<N>_* dimensions, by index."),
    currency_code: z.string().optional().describe("Override the report currency (default: network currency)."),
    max_rows: z.number().int().min(1).max(10_000).optional().describe("Rows to RETURN (default 200). Totals, having and totalRowCount cover the whole report regardless."),
    timeout_seconds: z.number().int().min(10).max(600).optional().describe("Poll timeout (default 180s)."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);

    const preset = args.preset as keyof typeof PRESETS | undefined;
    const dimensions = (args.dimensions as string[] | undefined) ?? (preset ? PRESETS[preset]!.dimensions : undefined);
    const requestedMetrics = (args.metrics as string[] | undefined) ?? (preset ? PRESETS[preset]!.metrics : undefined);
    if (!dimensions || !requestedMetrics) {
      throw new Error("Provide a preset, or explicit dimensions AND metrics (names from gam_report_metadata).");
    }
    // accept the GAM UI's TOTAL_* names (TOTAL_IMPRESSIONS → IMPRESSIONS)
    const metricAliases = resolveMetricAliases(requestedMetrics);
    const metrics = metricAliases.names;
    const havingIn = (args.having as Array<{ metric: string }> | undefined) ?? [];
    const havingAliases = resolveMetricAliases(havingIn.map((h) => h.metric));
    const havingResolved = havingIn.map((h, i) => ({ ...h, metric: havingAliases.names[i]! }));
    const aliasNotes = [...new Set([...metricAliases.notes, ...havingAliases.notes])];

    const dateRange: ReportDateRange = (args.date_range_relative as string | undefined)
      ? { relative: (args.date_range_relative as string).toUpperCase() }
      : { start: args.start_date as string | undefined, end: args.end_date as string | undefined };

    const reportType =
      (args.report_type as string | undefined) ?? (preset ? PRESETS[preset]!.reportType : undefined) ?? "HISTORICAL";

    const keyIds: Record<string, string[]> = {
      customDimensionKeyIds: (args.custom_dimension_key_ids as string[] | undefined) ?? [],
      lineItemCustomFieldIds: (args.line_item_custom_field_ids as string[] | undefined) ?? [],
      orderCustomFieldIds: (args.order_custom_field_ids as string[] | undefined) ?? [],
      creativeCustomFieldIds: (args.creative_custom_field_ids as string[] | undefined) ?? [],
      cmsMetadataDimensionKeyIds: (args.cms_metadata_key_ids as string[] | undefined) ?? [],
      ekvDimensionKeyIds: (args.ekv_dimension_key_ids as string[] | undefined) ?? [],
    };
    // A templated dimension without its key id fails at GAM with
    // "400 INVALID_ARGUMENT An error has occurred." — which names neither the
    // dimension nor the missing field. Catch it here and say exactly what to add.
    for (const dimension of dimensions) {
      const templated = templatedFamily(dimension);
      if (!templated) continue;
      const supplied = keyIds[templated.field] ?? [];
      if (supplied.length > templated.slot) continue;
      const param = PARAM_FOR_FIELD[templated.field]!;
      throw new Error(
        `${dimension} reads index ${templated.slot} of ${templated.field}, but ${param} ` +
          (supplied.length === 0 ? "was not provided" : `has only ${supplied.length} id(s)`) +
          `. Pass ${param} with your key id at index ${templated.slot}` +
          (templated.field === "customDimensionKeyIds"
            ? " — find it with gam_targeting_keys, where the key's reportableType must be CUSTOM_DIMENSION"
            : "") +
          ". GAM's own error for this is \"400 An error has occurred\", which is why this is checked here.",
      );
    }

    const { filters, describedAs } = buildReportFilters({
      where: args.where as never,
      having: havingResolved as never,
      matchAny: args.match_any as boolean | undefined,
      reportType,
    });

    const sortIn = (args.sort as Array<{ field: string; descending?: boolean }> | undefined) ?? [];
    const sort = sortIn.map((s) => ({ ...s, field: dimensions.includes(s.field) ? s.field : resolveMetricAliases([s.field]).names[0]! }));
    for (const s of sort) {
      if (!dimensions.includes(s.field) && !metrics.includes(s.field)) {
        throw new Error(`cannot sort on ${s.field}: it is not in this report (${[...dimensions, ...metrics].join(", ")}). Add it, or sort on one of those.`);
      }
    }
    const having = havingResolved as never[];
    // GAM ignores metric filters, so `having` runs here, over every row read
    let havingResult: ReturnType<typeof applyHaving> | undefined;

    const table = await runReport({
      networkCode,
      dimensions,
      metrics,
      dateRange,
      reportType,
      // NO timestamp: a unique name per run is exactly what left a new report
      // definition behind every time. The engine derives a stable name from
      // the definition hash so identical reports reuse one definition.
      displayLabel: preset ?? "custom",
      filters,
      keyIds,
      currencyCode: args.currency_code as string | undefined,
      sort,
      maxRows: (args.max_rows as number | undefined) ?? 200,
      ...(having.length > 0
        ? {
            select: (rows, columns, totalRowCount) => {
              havingResult = applyHaving(rows, columns, having as never, { totalRowCount });
              return havingResult.rows as typeof rows;
            },
          }
        : {}),
      timeoutMs: ((args.timeout_seconds as number | undefined) ?? 180) * 1000,
    });

    // D: AVERAGE_ECPM is computed over a BROADER revenue base than the
    // ad-server revenue metrics. Sitting adjacent in one row they invite
    // division, and they disagreed by ~17% on real rows — a caller checking by
    // hand concludes something is broken, or picks whichever number suits.
    const NARROW_REVENUE = ["AD_SERVER_REVENUE", "AD_SERVER_CPM_AND_CPC_REVENUE", "REVENUE_WITHOUT_CPD"];
    const ecpmCaveat =
      metrics.includes("AVERAGE_ECPM") && metrics.some((m) => NARROW_REVENUE.includes(m))
        ? "AVERAGE_ECPM is computed over TOTAL revenue (including dynamic allocation); " +
          `${metrics.filter((m) => NARROW_REVENUE.includes(m)).join(", ")} covers a narrower base. ` +
          "They will NOT reconcile by dividing revenue by impressions — the two columns answer different questions."
        : undefined;

    return {
      networkCode,
      ...(preset ? { preset } : {}),
      // echo the filter back in words: a filter silently mis-built returns
      // plausible rows rather than an error, so the caller must be able to see
      // what was actually applied
      ...(describedAs.length > 0
        ? { filtersApplied: describedAs, filterLogic: args.match_any ? "ANY of the where clauses (OR), then ALL having clauses (AND)" : "ALL (AND)" }
        : {}),
      ...(sort.length > 0 ? { sortedBy: sort.map((s) => `${s.field} ${s.descending === false ? "ASC" : "DESC"}`) } : {}),
      ...table,
      ...(havingResult
        ? {
            havingScannedRows: havingResult.scanned,
            havingMatchedRows: havingResult.matched,
            ...(havingResult.partial ? { havingIncomplete: true } : {}),
          }
        : {}),
      // ONE assignment — two spreads of valueNotes silently dropped the eCPM caveat when HAVING was partial
      ...(() => {
        const notes = [
          ...aliasNotes,
          ...(table.valueNotes ?? []),
          ...(ecpmCaveat ? [ecpmCaveat] : []),
          ...(havingResult?.partial ? [havingResult.partial] : []),
        ];
        return notes.length ? { valueNotes: notes } : {};
      })(),
    };
  },
});
