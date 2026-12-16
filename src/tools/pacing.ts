import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restGet, restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond } from "../gam/rest/filter.js";
import { creativeFlagMeaning } from "../gam/flags.js";
import { deliverySeriesDates, toNum } from "../gam/shape.js";
import { networkMeta } from "../gam/network-meta.js";
import { fillDeliverySeries, type SeriesItem } from "../gam/delivery-series.js";
import { goalBlock, type GoalBlock } from "../gam/line-item-settings.js";
import { defineTool } from "./registry.js";

/**
 * C4 gam_check_pacing — pacing verdicts from LIVE line-item stats + GAM's own
 * deliveryIndicator (expected vs actual delivery %). No report job needed.
 *
 * Verdict source of truth: GAM's deliveryIndicator when present (it handles
 * every goal type correctly, incl. DAILY/CPD). Own elapsed-time math is the
 * fallback for LIFETIME goals when the indicator is absent.
 */

/** @gam-schema LineItem */
interface RestLineItemPacing {
  name?: string;
  displayName?: string;
  order?: string;
  orderDisplayName?: string;
  lineItemType?: string;
  status?: string;
  costType?: string;
  startTime?: string;
  endTime?: string;
  endTimeUnlimited?: boolean;
  goal?: { goalType?: string; unitType?: string; units?: string };
  stats?: {
    impressionsDelivered?: string;
    clicksDelivered?: string;
    viewableImpressionsDelivered?: string;
    videoCompletionsDelivered?: string;
    deliveryData?: string[];
  };
  deliveryIndicator?: { expectedDeliveryPercentage?: number; actualDeliveryPercentage?: number };
  missingCreatives?: boolean;
}

export type PacingVerdict =
  | "AHEAD"
  | "ON_PACE"
  | "BEHIND"
  | "AT_RISK"
  | "COMPLETED"
  /** finished its flight below goal — a COMPLETED item is not necessarily a successful one. */
  | "UNDER_DELIVERED"
  | "NOT_DELIVERING"
  | "NO_GOAL";

export interface PacingRow {
  id?: string;
  name?: string;
  orderId?: string;
  orderName?: string;
  type?: string;
  status?: string;
  costType?: string;
  goal?: GoalBlock;
  delivered?: number;
  expectedPct?: number;
  actualPct?: number;
  /** actual/expected — 1.0 = perfectly on pace. */
  pacingRatio?: number;
  /** delivered as a percentage of the goal. Only computed for absolute LIFETIME goals. */
  goalAttainmentPct?: number;
  /** goal units still owed when the flight ended short. */
  shortfall?: number;
  verdict: PacingVerdict;
  pacingSource?: "gam_delivery_indicator" | "elapsed_time_math";
  daysRemaining?: number;
  /** Goal units needed per remaining day to finish on goal. Lifetime goals in flight only. */
  neededPerDay?: number;
  /** Average of dailyDelivery: compare with neededPerDay to see whether it catches up. */
  recentPerDay?: number;
  /** Newest LAST. Ends YESTERDAY in network time — never contains a partial today. */
  dailyDelivery?: Array<{ date: string; units: number }>;
  /** States that every dated entry is a COMPLETE day, so a drop is a real change. */
  dailyDeliveryNote?: string;
  missingCreatives?: boolean;
  /** false → GAM sets missingCreatives on this line item type as a matter of course; it is not evidence of a defect. */
  missingCreativesInformative?: boolean;
  note?: string;
}

/** Below this, a finished flight is reported as UNDER_DELIVERED rather than merely COMPLETED. */
const COMPLETED_ATTAINMENT_OK_PCT = 99;

/**
 * Goal units are only comparable to a delivered counter when the goal is an
 * ABSOLUTE LIFETIME count. GAM also uses `goal.units` for percentage-of-
 * inventory goals (sponsorships) and for per-day targets (DAILY), where
 * comparing it to a lifetime counter is meaningless.
 */
const ABSOLUTE_GOAL_UNITS = new Set([
  "IMPRESSIONS",
  "CLICKS",
  "VIEWABLE_IMPRESSIONS",
  // IN_TARGET_IMPRESSIONS is deliberately absent: no LineItemStats counter measures it, and
  // comparing raw impressions to an in-target goal overstates attainment
  "COMPLETED_VIEWS",
]);

function goalAttainment(
  li: RestLineItemPacing,
  delivered: number | undefined,
  goalUnits: number | undefined,
  hasGoal: boolean,
): { pct: number; shortfall: number } | undefined {
  if (!hasGoal || delivered === undefined || goalUnits === undefined || goalUnits <= 0) return undefined;
  if (li.goal?.goalType !== "LIFETIME") return undefined;
  if (!ABSOLUTE_GOAL_UNITS.has(li.goal?.unitType ?? "")) return undefined;
  // sponsorship goals are a share of available inventory, not a unit count
  if (li.lineItemType === "SPONSORSHIP") return undefined;
  return {
    pct: Math.round((delivered / goalUnits) * 1000) / 10,
    shortfall: Math.max(0, goalUnits - delivered),
  };
}

const RATIO_AHEAD = 1.05;
const RATIO_ON_PACE = 0.95;
const RATIO_AT_RISK = 0.8;

function verdictFromRatio(ratio: number): PacingVerdict {
  if (ratio >= RATIO_AHEAD) return "AHEAD";
  if (ratio >= RATIO_ON_PACE) return "ON_PACE";
  if (ratio >= RATIO_AT_RISK) return "BEHIND";
  return "AT_RISK";
}

export function computePacing(li: RestLineItemPacing & Pick<SeriesItem, "seriesFromReport">, now: Date, timeZoneId?: string): PacingRow {
  const goalUnits = toNum(li.goal?.units);
  const hasGoal = Boolean(li.goal && li.goal.goalType !== "NONE" && goalUnits !== undefined && goalUnits > 0);
  // The delivered counter MUST match the goal's unit, or attainment is nonsense:
  // a VIEWABLE_IMPRESSIONS goal measured against raw impressions reads ~165%
  // on a line item that actually landed at 98% (live: 49,100
  // viewable of a 50,000 goal, 82,000 raw impressions).
  const delivered =
    li.goal?.unitType === "CLICKS"
      ? toNum(li.stats?.clicksDelivered)
      : li.goal?.unitType === "VIEWABLE_IMPRESSIONS"
        ? toNum(li.stats?.viewableImpressionsDelivered)
        : li.goal?.unitType === "COMPLETED_VIEWS"
          ? toNum(li.stats?.videoCompletionsDelivered) // CPCV: a view goal measured in impressions reads ~2x attained
          : toNum(li.stats?.impressionsDelivered);

  const endMs = li.endTime && !li.endTimeUnlimited && !li.endTime.startsWith("9999-") ? Date.parse(li.endTime) : undefined;
  const daysRemaining = endMs !== undefined ? Math.max(0, Math.round(((endMs - now.getTime()) / 86_400_000) * 10) / 10) : undefined;

  const base: PacingRow = {
    id: idFromResourceName(li.name),
    name: li.displayName,
    orderId: idFromResourceName(li.order),
    orderName: li.orderDisplayName,
    type: li.lineItemType,
    status: li.status,
    costType: li.costType,
    goal: hasGoal ? goalBlock(li.goal, li.lineItemType) : undefined,
    delivered,
    daysRemaining,
    ...(() => {
      const series = (li.stats?.deliveryData ?? []).map(Number);
      const absolute = goalAttainment(li, delivered, goalUnits, hasGoal);
      const live = li.status === "DELIVERING" || li.status === "DELIVERY_EXTENDED" || li.status === "READY";
      return {
        ...(absolute && live && daysRemaining ? { neededPerDay: Math.ceil(absolute.shortfall / Math.max(1, daysRemaining)) } : {}),
        ...(series.length ? { recentPerDay: Math.round(series.reduce((a, b) => a + b, 0) / series.length) } : {}),
      };
    })(),
    dailyDelivery: (() => {
      const units = (li.stats?.deliveryData ?? []).map(Number);
      if (units.length === 0) return undefined;
      const dates = deliverySeriesDates(now, timeZoneId, units.length);
      return units.map((u, i) => ({ date: dates[i]!, units: u }));
    })(),
    // The obvious reading of a low final value is "today is incomplete". It is
    // not: the series ends yesterday. Verified 2026-08-26 by reconciling a line
    // item's array against a dated report — every figure matched,
    // including the low last day. Left unsaid, a real delivery drop gets
    // dismissed as an artefact, which is the more expensive mistake.
    dailyDeliveryNote:
      (li.stats?.deliveryData ?? []).length > 0
        ? "every entry is a COMPLETE day and the series ends yesterday in network time — there is no partial current day here, so a fall in the last value is a real change, not a reporting lag" +
          (li.seriesFromReport ? " (from a report: GAM sends no series on this line item)" : "")
        : undefined,
    missingCreatives: li.missingCreatives,
    missingCreativesInformative: creativeFlagMeaning(li.lineItemType).meaningful,
    verdict: "NO_GOAL",
  };

  if (li.status === "COMPLETED") {
    // A COMPLETED item is not automatically a successful one. GAM reports the
    // lifecycle state; whether the goal was MET is a separate question, and
    // both numbers are already on `base`. Skipping this comparison reported a
    // 17.7% shortfall with a makegood attached as HEALTHY.
    const attainment = goalAttainment(li, delivered, goalUnits, hasGoal);
    if (!attainment) return { ...base, verdict: "COMPLETED" };
    if (attainment.pct >= COMPLETED_ATTAINMENT_OK_PCT) {
      return { ...base, verdict: "COMPLETED", goalAttainmentPct: attainment.pct };
    }
    return {
      ...base,
      verdict: "UNDER_DELIVERED",
      goalAttainmentPct: attainment.pct,
      shortfall: attainment.shortfall,
      note:
        `flight ended having delivered ${attainment.pct}% of its ${goalUnits!.toLocaleString("en-US")} ` +
        `${li.goal?.unitType ?? "unit"} goal — ${attainment.shortfall.toLocaleString("en-US")} short`,
    };
  }
  if (li.status && !["DELIVERING", "DELIVERY_EXTENDED", "READY"].includes(li.status)) {
    return { ...base, verdict: "NOT_DELIVERING", note: `status ${li.status} — not currently delivering` };
  }
  if (!hasGoal) {
    return { ...base, verdict: "NO_GOAL", note: "no delivery goal (e.g. house/AdX fill) — pacing not applicable" };
  }

  // 1st choice: GAM's own indicator (correct for every goal type incl. DAILY/CPD)
  const indicator = li.deliveryIndicator;
  if (indicator?.expectedDeliveryPercentage !== undefined && indicator.actualDeliveryPercentage !== undefined) {
    const expected = indicator.expectedDeliveryPercentage;
    const actual = indicator.actualDeliveryPercentage;
    const ratio = expected > 0 ? actual / expected : actual > 0 ? Infinity : 1;
    return {
      ...base,
      expectedPct: Math.round(expected * 10) / 10,
      actualPct: Math.round(actual * 10) / 10,
      pacingRatio: Number.isFinite(ratio) ? Math.round(ratio * 1000) / 1000 : ratio,
      verdict: verdictFromRatio(ratio),
      pacingSource: "gam_delivery_indicator",
    };
  }

  // fallback: elapsed-time math (LIFETIME goals with bounded flights only)
  const startMs = li.startTime ? Date.parse(li.startTime) : undefined;
  if (li.goal?.goalType === "LIFETIME" && startMs !== undefined && endMs !== undefined && endMs > startMs && delivered !== undefined) {
    const elapsed = Math.min(1, Math.max(0, (now.getTime() - startMs) / (endMs - startMs)));
    const expectedUnits = goalUnits! * elapsed;
    const actualPct = (delivered / goalUnits!) * 100;
    const expectedPct = elapsed * 100;
    const ratio = expectedUnits > 0 ? delivered / expectedUnits : delivered > 0 ? Infinity : 1;
    return {
      ...base,
      expectedPct: Math.round(expectedPct * 10) / 10,
      actualPct: Math.round(actualPct * 10) / 10,
      pacingRatio: Number.isFinite(ratio) ? Math.round(ratio * 1000) / 1000 : ratio,
      verdict: verdictFromRatio(ratio),
      pacingSource: "elapsed_time_math",
    };
  }

  return {
    ...base,
    verdict: "NO_GOAL",
    note: "goal present but neither GAM's delivery indicator nor elapsed-time math applies (unbounded flight or non-LIFETIME goal without indicator)",
  };
}

const PACING_FIELDS =
  "name,displayName,order,orderDisplayName,lineItemType,status,costType,startTime,endTime,endTimeUnlimited,goal,stats,deliveryIndicator,missingCreatives";

export const checkPacingTool = defineTool({
  name: "gam_check_pacing",
  description:
    "MODE: read-only. Live line-item stats; a short report fills the 7-day series where GAM sends none (seconds). UI: **Delivery → Line items** (delivery progress). Pacing verdicts for one line item or a " +
    "whole order: AHEAD (≥105% of expected) / ON_PACE (95–105%) / BEHIND (80–95%) / AT_RISK (<80%) / COMPLETED / " +
    "UNDER_DELIVERED (flight ended below 99% of goal) / NOT_DELIVERING / NO_GOAL. Uses GAM's own delivery indicator (expected vs actual %, correct for all goal types " +
    "incl. DAILY/CPD) with elapsed-time math as fallback. OUTPUT: per-line-item rows with expected/actual %, " +
    "pacing ratio, 7-day daily delivery series, recentPerDay vs neededPerDay, days remaining, missing-creatives flag; order mode adds a verdict " +
    "summary. WHEN TO USE: 'how is campaign X pacing', daily delivery checks, finding under-delivering items. " +
    "For 'will it catch up' use gam_forecast_delivery (predicted delivery); for remaining inventory use gam_forecast_existing_line_item.",
  inputSchema: {
    line_item_id: z.string().optional().describe("Pace ONE line item."),
    order_id: z.string().optional().describe("Pace every line item in an order (up to 200)."),
    only_problems: z.boolean().optional().describe("Order mode: return only BEHIND, AT_RISK and UNDER_DELIVERED rows, plus rows with an informative missing-creatives flag."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const lineItemId = args.line_item_id as string | undefined;
    const orderId = args.order_id as string | undefined;
    if (!lineItemId && !orderId) throw new Error("Provide line_item_id or order_id.");
    if (lineItemId && !/^\d+$/.test(lineItemId)) throw new Error("line_item_id must be a numeric GAM id");
    if (orderId && !/^\d+$/.test(orderId)) throw new Error("order_id must be a numeric GAM id");
    const now = new Date();
    // the delivery series is dated in NETWORK time, not UTC — a series
    // labelled in the wrong zone is worse than an unlabelled one
    const { timeZoneId } = await networkMeta(networkCode);

    if (lineItemId) {
      const li = (await restGet(`networks/${networkCode}/lineItems/${lineItemId}`, networkCode)) as RestLineItemPacing;
      await fillDeliverySeries(networkCode, [li], timeZoneId, now);
      return { networkCode, timeZoneId, pacing: computePacing(li, now, timeZoneId) };
    }

    const { items, exhausted } = await restListAll<RestLineItemPacing>(
      `networks/${networkCode}/lineItems`,
      networkCode,
      "lineItems",
      {
        // archived items are no longer pacing anything — they only inflated the summary
        filter: and(cond("order", "=", `networks/${networkCode}/orders/${orderId as string}`), cond("archived", "=", false)),
        maxItems: 200,
        params: { $fields: `nextPageToken,lineItems(${PACING_FIELDS})` },
      },
    );
    await fillDeliverySeries(networkCode, items, timeZoneId, now);
    let rows = items.map((li) => computePacing(li, now, timeZoneId));
    const summary: Record<string, number> = {};
    for (const row of rows) summary[row.verdict] = (summary[row.verdict] ?? 0) + 1;
    if (args.only_problems) {
      // a programmatic line item is always flagged missing-creatives — including it
      // here would bury the genuinely behind items in false positives
      rows = rows.filter(
        (r) =>
          r.verdict === "BEHIND" ||
          r.verdict === "AT_RISK" ||
          r.verdict === "UNDER_DELIVERED" ||
          (r.missingCreatives && r.missingCreativesInformative),
      );
    }
    return {
      networkCode,
      orderId,
      lineItemCount: items.length,
      ...(exhausted ? {} : { note: "order has more line items than the 200 analyzed — page gam_find_line_items for the rest" }),
      summary,
      rows,
    };
  },
});
