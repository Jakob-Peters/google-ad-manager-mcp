import { log } from "../log.js";
import { idFromResourceName } from "./rest/client.js";
import { runReport } from "./rest/reports.js";
import { deliverySeriesDates, formatDateInZone } from "./shape.js";

/**
 * GAM leaves the 7-day series (stats.deliveryData) out for some line items,
 * lifetime-goal STANDARD ones among them, which are the ones people pace.
 * A report has the same numbers, so fetch them there: one report for all of
 * them, written back into stats.deliveryData so every reader works unchanged.
 */
export interface SeriesItem {
  name?: string;
  status?: string;
  archived?: boolean;
  startTime?: string;
  endTime?: string;
  endTimeUnlimited?: boolean;
  goal?: { unitType?: string };
  stats?: { deliveryData?: string[] };
  /** set here: the series came from a report, not from the line item */
  seriesFromReport?: boolean;
}

const METRIC: Record<string, string> = { CLICKS: "CLICKS", VIEWABLE_IMPRESSIONS: "ACTIVE_VIEW_VIEWABLE_IMPRESSIONS" };
const HAS_RUN = new Set(["DELIVERING", "DELIVERY_EXTENDED", "READY", "PAUSED", "PAUSED_INVENTORY_RELEASED", "COMPLETED"]);

export async function fillDeliverySeries(networkCode: string, items: SeriesItem[], timeZoneId: string | undefined, now: Date): Promise<void> {
  const days = deliverySeriesDates(now, timeZoneId, 7);
  const localStart = (li: SeriesItem) => (li.startTime ? formatDateInZone(new Date(li.startTime), timeZoneId) : days[0]!);
  const missing = items.filter(
    (li) =>
      !li.stats?.deliveryData?.length &&
      !li.archived &&
      HAS_RUN.has(li.status ?? "") &&
      localStart(li) <= days[6]! &&
      (li.endTimeUnlimited || !li.endTime || formatDateInZone(new Date(li.endTime), timeZoneId) >= days[0]!),
  );
  if (missing.length === 0) return;
  const metricOf = (li: SeriesItem) => METRIC[li.goal?.unitType ?? ""] ?? "IMPRESSIONS";
  const metrics = [...new Set(missing.map(metricOf))];
  try {
    const ids = missing.map((li) => idFromResourceName(li.name)!);
    const table = await runReport({
      networkCode,
      dimensions: ["LINE_ITEM_ID", "DATE"],
      metrics,
      dateRange: { start: days[0]!, end: days[6]! },
      displayLabel: "delivery-series",
      filters: [{ fieldFilter: { field: { dimension: "LINE_ITEM_ID" }, operation: "IN", values: ids.map((intValue) => ({ intValue })) } }],
      maxRows: 10_000,
      timeoutMs: 90_000,
    });
    const seen = new Map(table.rows.map((r) => [`${r[0]}|${String(r[1]).replaceAll("-", "")}`, r]));
    for (const [i, li] of missing.entries()) {
      const column = 2 + metrics.indexOf(metricOf(li));
      // a day with no row is a day with no delivery; days before the start are left out
      const series = days.filter((d) => d >= localStart(li)).map((d) => String(seen.get(`${ids[i]}|${d.replaceAll("-", "")}`)?.[column] ?? 0));
      li.stats = { ...li.stats, deliveryData: series };
      li.seriesFromReport = true;
    }
  } catch (error) {
    // the verdict must survive a failed report: the caller says the series is unknown
    log.warn("pacing", "delivery series report failed", { error: error instanceof Error ? error.message : String(error) });
  }
}
