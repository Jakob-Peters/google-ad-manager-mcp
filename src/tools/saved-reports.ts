import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
import { runSavedReport } from "../gam/rest/reports.js";
import { page } from "../gam/shape.js";
import { describeDefinition } from "../gam/rest/report-filter.js";
import { defineTool } from "./registry.js";

/**
 * B2 gam_saved_reports — the saved-report catalog + runner. UI reports shared
 * to the service account (network-level share) appear here and RUN with their
 * own stored definition — including non-HISTORICAL types like AD_SPEED.
 */

interface RestReport {
  name?: string;
  reportId?: string;
  displayName?: string;
  visibility?: string;
  updateTime?: string;
  scheduleOptions?: { schedule?: unknown; deliveryCondition?: string };
  reportDefinition?: {
    reportType?: string;
    dimensions?: string[];
    metrics?: string[];
    dateRange?: { relative?: string; fixed?: unknown };
  };
}

export const savedReportsTool = defineTool({
  name: "gam_saved_reports",
  description:
    "MODE: read-only compute. UI: **Reporting → Interactive reports** (saved/shared). WITHOUT report_id: list the saved reports visible to this integration — UI reports " +
    "shared at network level plus API-created ones (visibility filter: VISIBLE = UI-visible saved reports, " +
    "HIDDEN = API-only). WITH report_id: RUN that saved report using its OWN stored definition (dimensions, " +
    "metrics, date range, report type — AD_SPEED and other non-HISTORICAL types included) and return rows + " +
    "computed totals, money in currency units. " +
    "WHEN TO USE: running the team's curated UI report templates; discovering what saved reports exist. " +
    "For ad-hoc dimension/metric combinations use gam_run_report.",
  inputSchema: {
    report_id: z.string().regex(/^\d+$/).optional().describe("RUN this saved report: the numeric report id (from the list, or the number in the report's UI URL)."),
    search: z.string().optional().describe("List mode: substring match on report name."),
    visibility: z.enum(["VISIBLE", "HIDDEN", "ALL"]).optional().describe("List mode: default VISIBLE (UI-shared reports)."),
    max_rows: z.number().int().min(1).max(10_000).optional().describe("Run mode: rows to RETURN (default 200). The whole report is read and totalled regardless."),
    timeout_seconds: z.number().int().min(10).max(600).optional().describe("Run mode: poll timeout (default 180s)."),
    flagged_only: z
      .boolean()
      .optional()
      .describe("Run mode: return only rows where one of the report's saved flags fired (FLAGS_TRIGGERED non-empty)."),
    limit: z.number().int().min(1).max(500).optional().describe("List mode: default 50."),
    page_token: z.string().optional().describe("Continuation token from the previous page's next_page_token."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);

    if (args.report_id) {
      let scanned = 0;
      const table = await runSavedReport({
        reportId: args.report_id as string,
        networkCode,
        ...(args.flagged_only
          ? {
              select: (rows, columns) => {
                scanned = rows.length;
                const i = columns.indexOf("FLAGS_TRIGGERED");
                return i === -1 ? rows : rows.filter((row) => Boolean(row[i]));
              },
            }
          : {}),
        maxRows: args.max_rows as number | undefined,
        timeoutMs: args.timeout_seconds ? (args.timeout_seconds as number) * 1000 : undefined,
      });
      if (args.flagged_only) {
        const flagIndex = table.columns.indexOf("FLAGS_TRIGGERED");
        if (flagIndex === -1) {
          return {
            networkCode,
            reportId: args.report_id,
            ...table,
            note: "flagged_only was requested but this saved report defines no flags — every row is returned unchanged",
          };
        }
        return {
          networkCode,
          reportId: args.report_id,
          ...table,
          flaggedOnly: true,
          rowsScanned: scanned,
          // the same scope caveat `having` carries: filtering the FETCHED rows
          // cannot see rows that were never fetched
          ...(table.totalRowCount !== undefined && table.totalRowCount > scanned
            ? {
                flaggedScanIncomplete: true,
                note:
                  `PARTIAL: only ${scanned} of ${table.totalRowCount} rows were read, so a flagged row beyond ` +
                  `that was never examined. Narrow the saved report for a complete alert sweep.`,
              }
            : {}),
        };
      }
      return { networkCode, reportId: args.report_id, ...table };
    }

    const limit = (args.limit as number | undefined) ?? 50;
    const visibility = (args.visibility as string | undefined) ?? "VISIBLE";
    const filter = and(
      (args.search as string | undefined) ? contains("displayName", args.search as string) : undefined,
      visibility !== "ALL" ? cond("visibility", "=", visibility) : undefined,
    );
    const { items, totalSize, exhausted, nextPageToken } = await restListAll<RestReport>(
      `networks/${networkCode}/reports`,
      networkCode,
      "reports",
      { filter: filter || undefined, maxItems: limit, pageToken: args.page_token as string | undefined },
    );
    const rows = items.map((r) => ({
      id: r.reportId ?? idFromResourceName(r.name),
      name: r.displayName,
      visibility: r.visibility,
      reportType: r.reportDefinition?.reportType,
      dimensions: r.reportDefinition?.dimensions ?? [],
      metrics: r.reportDefinition?.metrics ?? [],
      dateRange: r.reportDefinition?.dateRange?.relative ?? (r.reportDefinition?.dateRange?.fixed ? "FIXED" : undefined),
      // GAM returns the scheduleOptions WRAPPER on every report, so
      // Boolean(scheduleOptions) was true for all 41 reports on the network,
      // scheduled or not. The signal is a schedule inside it, and a delivery
      // condition that is not NEVER.
      scheduled: Boolean(r.scheduleOptions?.schedule) && r.scheduleOptions?.deliveryCondition !== "NEVER",
      // the stored FILTERS, FLAGS and sorts decoded — a saved report's scope is
      // the thing that decides whether its numbers answer your question, and
      // reporting only a COUNT of filters ("applies 1 stored filter") tells the
      // reader their rows are scoped without saying to what
      ...describeDefinition(r.reportDefinition),
      updateTime: r.updateTime,
    }));
    return {
      networkCode,
      ...page(rows, { limit, total: totalSize, hasMore: !exhausted }),
      ...(nextPageToken ? { next_page_token: nextPageToken } : {}),
    };
  },
});
