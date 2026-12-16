import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restGet, restListAll, idFromResourceName } from "../gam/rest/client.js";
import { cond } from "../gam/rest/filter.js";
import { networkMeta } from "../gam/network-meta.js";
import { pqlSelect } from "../gam/soap/pql.js";
import { getAvailabilityForecastById } from "../gam/rest/forecast.js";
import { toNum, capped } from "../gam/shape.js";
import { creativeFlagMeaning } from "../gam/flags.js";
import { fillDeliverySeries } from "../gam/delivery-series.js";
import { deliveryRestrictions, deliverySettings, limitsOf, type RestDeliverySettings } from "../gam/line-item-settings.js";
import { fetchLicas, fetchCreatives, type CreativeRow } from "./creatives-lica.js";
import { computePacing, type PacingRow } from "./pacing.js";
import { resolveUserNames } from "./pql.js";
import { defineTool } from "./registry.js";

/**
 * E1 gam_diagnose_line_item — composite troubleshooter. Runs the checks a
 * trafficker would run by hand: lifecycle → flight window → order state →
 * creatives (associations + size fit) → targeting presence → pacing →
 * recent changes → optional inventory/contention forecast.
 *
 * Every verdict is derived from GAM facts only — no naming conventions, no
 * external business rules (isolation principle).
 */

type CheckStatus = "OK" | "WARN" | "FAIL" | "INFO" | "SKIPPED";

interface Check {
  check: string;
  status: CheckStatus;
  detail: string;
  data?: unknown;
}

/** @gam-schema LineItem */
interface RestLineItemFull extends RestDeliverySettings {
  name?: string;
  displayName?: string;
  order?: string;
  orderDisplayName?: string;
  lineItemType?: string;
  priority?: number;
  status?: string;
  reservationStatus?: string;
  archived?: boolean;
  startTime?: string;
  endTime?: string;
  endTimeUnlimited?: boolean;
  costType?: string;
  deliveryRateType?: string;
  creativePlaceholders?: Array<{
    size?: { width?: number; height?: number; sizeType?: string };
    expectedCreativeCount?: number;
  }>;
  frequencyCaps?: unknown[];
  goal?: { goalType?: string; unitType?: string; units?: string };
  stats?: { impressionsDelivered?: string; clicksDelivered?: string; viewableImpressionsDelivered?: string; deliveryData?: string[] };
  deliveryIndicator?: { expectedDeliveryPercentage?: number; actualDeliveryPercentage?: number };
  missingCreatives?: boolean;
  targeting?: Record<string, unknown>;
  updateTime?: string;
}

interface RestOrder {
  name?: string;
  displayName?: string;
  status?: string;
  archived?: boolean;
  startTime?: string;
  endTime?: string;
}

const SERVABLE_LI_STATUS = new Set(["DELIVERING", "DELIVERY_EXTENDED", "READY"]);
const BLOCKING_ORDER_STATUS: Record<string, string> = {
  DRAFT: "the order is still a draft",
  PENDING_APPROVAL: "the order is awaiting approval",
  DISAPPROVED: "the order was disapproved",
  PAUSED: "the order is paused (PAUSED is a legacy order state — also check the line items' own status)",
  CANCELED: "the order is canceled",
  DELETED: "the order is deleted",
};

/**
 * Lifecycle / order-state FAILs are GAM's CURRENT state (paused, archived, canceled…): an item paused
 * today cannot serve now, whatever it delivered yesterday. Only inferred FAILs (creatives, flight) are
 * contradicted by recent delivery — those cap the verdict at IMPAIRED with the evidence named.
 */
export function lineItemVerdict(
  fails: Check[],
  warns: Check[],
  deliveredLast7Days: number | undefined, // undefined = GAM returned no 7-day series
): { verdict: "BROKEN" | "IMPAIRED" | "HEALTHY"; contradictions: string[] } {
  const servingNow = deliveredLast7Days !== undefined && deliveredLast7Days > 0;
  const unknown = deliveredLast7Days === undefined;
  const definitive = fails.filter((c) => c.check === "lifecycle" || c.check === "order_state");
  const soft = fails.filter((c) => !definitive.includes(c));
  // an inferred failure only escalates to BROKEN when recent delivery is KNOWN to be zero
  const verdict =
    definitive.length > 0 || (soft.length > 0 && !servingNow && !unknown)
      ? "BROKEN"
      : fails.length + warns.length > 0
        ? "IMPAIRED"
        : "HEALTHY";
  const contradictions =
    definitive.length === 0 && soft.length > 0 && (servingNow || unknown)
      ? soft.map((c) =>
          unknown
            ? `check '${c.check}' failed (${c.detail}) but GAM returned no 7-day delivery series, so whether it is still ` +
              `serving is unknown — capped at IMPAIRED, verify with a report before escalating`
            : `check '${c.check}' failed (${c.detail}) but this line item delivered ${deliveredLast7Days!.toLocaleString("en-US")} ` +
              `impressions in the last 7 days — capped at IMPAIRED, verify before escalating`,
        )
      : [];
  return { verdict, contradictions };
}

function checkLifecycle(li: RestLineItemFull): Check {
  if (li.archived) return { check: "lifecycle", status: "FAIL", detail: "line item is archived — it cannot serve" };
  const status = li.status ?? "UNKNOWN";
  if (status === "COMPLETED") return { check: "lifecycle", status: "INFO", detail: "line item has COMPLETED — it finished its flight/goal" };
  if (status === "PAUSED") return { check: "lifecycle", status: "FAIL", detail: "line item is PAUSED — it will not serve until resumed" };
  if (status === "INACTIVE") return { check: "lifecycle", status: "FAIL", detail: "line item is INACTIVE" };
  if (status === "DRAFT") return { check: "lifecycle", status: "FAIL", detail: "line item is a DRAFT — it was never activated" };
  if (status === "PENDING_APPROVAL") return { check: "lifecycle", status: "FAIL", detail: "line item is awaiting approval" };
  if (status === "CANCELED") return { check: "lifecycle", status: "FAIL", detail: "line item is CANCELED" };
  if (status === "DISAPPROVED") return { check: "lifecycle", status: "FAIL", detail: "line item is DISAPPROVED — not eligible to serve" };
  if (status === "PAUSED_INVENTORY_RELEASED")
    return { check: "lifecycle", status: "FAIL", detail: "line item is PAUSED with its reserved inventory released" };
  if (SERVABLE_LI_STATUS.has(status)) return { check: "lifecycle", status: "OK", detail: `status ${status}` };
  return { check: "lifecycle", status: "WARN", detail: `unrecognized status ${status}` };
}

function checkFlight(li: RestLineItemFull, now: Date): Check {
  const unlimited = li.endTimeUnlimited || li.endTime?.startsWith("9999-");
  const start = li.startTime ? Date.parse(li.startTime) : undefined;
  const end = !unlimited && li.endTime ? Date.parse(li.endTime) : undefined;
  if (start !== undefined && start > now.getTime()) {
    return { check: "flight_window", status: "WARN", detail: `flight has not started yet — starts ${li.startTime}` };
  }
  if (end !== undefined && end < now.getTime()) {
    // a finished/archived item's past end date is its normal state, not a defect
    const expectedToBeOver = li.status === "COMPLETED" || li.archived;
    return {
      check: "flight_window",
      status: expectedToBeOver ? "INFO" : "FAIL",
      detail: `flight ended ${li.endTime}`,
    };
  }
  return {
    check: "flight_window",
    status: "OK",
    detail:
      li.startTime === undefined && end === undefined && !unlimited
        ? "no flight dates set"
        : unlimited
          ? `in flight since ${li.startTime ?? "(no start)"} (no end date)`
          : `in flight ${li.startTime ?? "(no start)"} → ${li.endTime ?? "(no end)"}`,
  };
}

function checkOrder(order: RestOrder | undefined): Check {
  if (!order) return { check: "order_state", status: "SKIPPED", detail: "order could not be fetched" };
  if (order.archived) return { check: "order_state", status: "FAIL", detail: `order "${order.displayName}" is archived` };
  const status = order.status ?? "UNKNOWN";
  const blocking = BLOCKING_ORDER_STATUS[status];
  if (blocking) return { check: "order_state", status: "FAIL", detail: `${blocking} (order "${order.displayName}")` };
  return { check: "order_state", status: "OK", detail: `order "${order.displayName}" is ${status}` };
}

interface CreativeCheckInput {
  status?: string;
  effectiveSizes: string[];
  name?: string;
  type?: string;
  /** association-level flight override has already ended (LICA endDateTime past) */
  flightEnded?: boolean;
}

export function checkCreatives(
  li: Pick<RestLineItemFull, "missingCreatives" | "creativePlaceholders" | "lineItemType">,
  associations: CreativeCheckInput[],
  options: { sizesKnown: boolean } = { sizesKnown: true },
): Check[] {
  const checks: Check[] = [];
  const active = associations.filter((a) => a.status === "ACTIVE" && !a.flightEnded);
  const flightEnded = associations.filter((a) => a.status === "ACTIVE" && a.flightEnded);

  // Programmatic/backfill/click-tracking types never carry LICAs up front, and
  // GAM flags them missingCreatives as a matter of course. The flag is NOT
  // authoritative there — treating it as a blocker reported healthy deals as
  // BROKEN. See src/gam/flags.ts.
  const flag = creativeFlagMeaning(li.lineItemType);

  if (associations.length === 0) {
    checks.push(
      li.missingCreatives && flag.meaningful
        ? { check: "creatives", status: "FAIL", detail: "no creatives are associated and GAM flags the line item as missing creatives" }
        : {
            check: "creatives",
            status: "INFO",
            detail: flag.meaningful
              ? "no creative associations (normal for programmatic/AdX/click-tracking types)"
              : `no creative associations, and GAM's missing-creatives flag carries no signal here — ${flag.reason}`,
          },
    );
    return checks;
  }
  if (active.length === 0) {
    checks.push({
      check: "creatives",
      status: "FAIL",
      detail:
        flightEnded.length > 0
          ? `no servable creatives — ${flightEnded.length} active association(s) have ENDED flight overrides, the rest are inactive`
          : `all ${associations.length} creative association(s) are inactive — nothing can serve`,
    });
    return checks;
  }
  // Size fit is computed BEFORE the creatives verdict so the two can be
  // reconciled: shipping `creatives: FAIL` above `creative_size_fit: OK` is
  // incoherent, and the reader has no way to tell which one to believe.
  const sizeFit = options.sizesKnown ? computeSizeFit(li, active) : undefined;
  const everySizeCovered = sizeFit?.status === "OK";

  if (li.missingCreatives && !flag.meaningful) {
    checks.push({
      check: "creatives",
      status: "INFO",
      detail:
        `GAM flags this line item as missing creatives, but that flag carries no signal here — ${flag.reason}. ` +
        `${active.length} active association(s) present.`,
    });
  } else if (li.missingCreatives && everySizeCovered) {
    // the flag says one thing and the inventory of active creatives says another
    checks.push({
      check: "creatives",
      status: "WARN",
      detail:
        "GAM flags this line item as missing creatives, yet every expected size has an active creative — " +
        "the flag may be stale, or a size/placeholder was added without a creative",
    });
  } else if (li.missingCreatives) {
    checks.push({ check: "creatives", status: "FAIL", detail: "GAM flags this line item as missing creatives" });
  } else if (active.length < associations.length) {
    checks.push({
      check: "creatives",
      status: "WARN",
      detail:
        `${associations.length - active.length} of ${associations.length} association(s) not servable ` +
        `(${flightEnded.length} ended flight override(s)); ${active.length} active`,
    });
  } else {
    checks.push({ check: "creatives", status: "OK", detail: `${active.length} active creative(s)` });
  }

  if (!sizeFit) {
    checks.push({ check: "creative_size_fit", status: "SKIPPED", detail: "creative details could not be fetched — size coverage unknown" });
    return checks;
  }
  if (sizeFit.status !== "NONE") checks.push(sizeFit.check);
  return checks;
}

/** Every PIXEL placeholder should have at least one active creative that can fill it. */
function computeSizeFit(
  li: Pick<RestLineItemFull, "creativePlaceholders">,
  active: CreativeCheckInput[],
): { status: "OK" | "FAIL" | "WARN" | "NONE"; check: Check } {
  const servableSizes = new Set(active.flatMap((a) => a.effectiveSizes));
  const unfilled: string[] = [];
  let sizeMatched = 0;
  for (const ph of li.creativePlaceholders ?? []) {
    // discovery: the size type lives at size.sizeType (PIXEL/ASPECT_RATIO/NATIVE/FLUID/…)
    if (ph.size?.sizeType && ph.size.sizeType !== "PIXEL") continue;
    const size = ph.size?.width !== undefined && ph.size?.height !== undefined ? `${ph.size.width}x${ph.size.height}` : undefined;
    if (!size) continue;
    sizeMatched += 1;
    if (!servableSizes.has(size)) unfilled.push(size);
  }
  if (unfilled.length > 0) {
    const status = sizeMatched === unfilled.length ? "FAIL" : "WARN";
    return {
      status,
      check: {
        check: "creative_size_fit",
        status,
        detail: `expected size(s) with NO active creative: ${unfilled.join(", ")} (active creatives serve: ${[...servableSizes].join(", ") || "none"})`,
        data: { activeCreatives: active.map((a) => ({ name: a.name, type: a.type, sizes: a.effectiveSizes })) },
      },
    };
  }
  if (sizeMatched > 0) {
    return {
      status: "OK",
      check: { check: "creative_size_fit", status: "OK", detail: "every expected size has an active creative" },
    };
  }
  return { status: "NONE", check: { check: "creative_size_fit", status: "INFO", detail: "no pixel-sized placeholders to check" } };
}

/** Presence summary of a REST Targeting object — counts, no interpretation. */
export function summarizeTargeting(targeting: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!targeting) return undefined;
  const summary: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(targeting)) {
    if (Array.isArray(value)) summary[key] = value.length;
    else if (value !== null && typeof value === "object") {
      const inner: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) inner[k] = Array.isArray(v) ? v.length : v;
      summary[key] = inner;
    } else summary[key] = value;
  }
  return summary;
}

function checkTargeting(li: RestLineItemFull): Check {
  const summary = summarizeTargeting(li.targeting);
  if (!summary) return { check: "targeting", status: "WARN", detail: "line item carries no targeting object", data: undefined };
  const inventory = summary.inventoryTargeting as Record<string, unknown> | undefined;
  const hasInventory =
    inventory && Object.values(inventory).some((v) => (typeof v === "number" ? v > 0 : Boolean(v)));
  return {
    check: "targeting",
    status: hasInventory ? "OK" : "INFO",
    detail: hasInventory
      ? `targeting dimensions present: ${Object.keys(summary).join(", ")}`
      : "no inventory targeting found — may be intentional (run-of-network), verify where it should serve",
    data: summary,
  };
}

function checkPacingVerdict(pacing: PacingRow): Check {
  const base = { check: "pacing", data: { expectedPct: pacing.expectedPct, actualPct: pacing.actualPct, ratio: pacing.pacingRatio, source: pacing.pacingSource } };
  const rate =
    pacing.neededPerDay !== undefined && pacing.recentPerDay !== undefined
      ? `; needs ${pacing.neededPerDay.toLocaleString("en-US")} a day to finish on goal, recent days average ${pacing.recentPerDay.toLocaleString("en-US")}`
      : "";
  switch (pacing.verdict) {
    case "AT_RISK":
      // under-delivery is impairment, not structural breakage — BROKEN is reserved for cannot-serve states
      return { ...base, status: "WARN", detail: `AT_RISK — delivered ${pacing.actualPct ?? "?"}% vs ${pacing.expectedPct ?? "?"}% expected${rate}` };
    case "BEHIND":
      return { ...base, status: "WARN", detail: `BEHIND — delivered ${pacing.actualPct ?? "?"}% vs ${pacing.expectedPct ?? "?"}% expected${rate}` };
    case "AHEAD":
      return { ...base, status: "INFO", detail: `AHEAD of pace (${pacing.actualPct ?? "?"}% vs ${pacing.expectedPct ?? "?"}%)` };
    case "ON_PACE":
      return { ...base, status: "OK", detail: `on pace (${pacing.actualPct ?? "?"}% vs ${pacing.expectedPct ?? "?"}%)` };
    case "COMPLETED":
      return {
        ...base,
        status: "INFO",
        detail: pacing.goalAttainmentPct !== undefined ? `completed at ${pacing.goalAttainmentPct}% of goal` : "completed",
      };
    case "UNDER_DELIVERED":
      // the flight is over, so this can never be recovered — a warning, not a
      // cannot-serve failure, but it must never read as healthy
      return {
        ...base,
        status: "WARN",
        detail:
          pacing.note ??
          `UNDER_DELIVERED — finished at ${pacing.goalAttainmentPct ?? "?"}% of goal (${pacing.shortfall ?? "?"} short)`,
      };
    case "NOT_DELIVERING":
      return { ...base, status: "INFO", detail: pacing.note ?? "not currently delivering" };
    default:
      return { ...base, status: "INFO", detail: pacing.note ?? "no delivery goal — pacing not applicable" };
  }
}

/** Frequency caps, day parts, limits and roadblocking: likely causes only when the item is in fact behind. */
export function checkDeliverySettings(li: RestDeliverySettings, pacing: Pick<PacingRow, "verdict" | "delivered">): Check {
  const restrictions = deliveryRestrictions(li);
  const reached = limitsOf(li).find((l) => l.type === "LIFETIME" && l.unitType === "IMPRESSIONS" && (pacing.delivered ?? 0) >= l.units);
  const data = deliverySettings(li);
  if (reached) return { check: "delivery_settings", status: "WARN", detail: `its limit of ${reached.units.toLocaleString("en-US")} ${reached.unitType} is reached`, data };
  if (restrictions.length === 0) return { check: "delivery_settings", status: "OK", detail: "no caps, day parts or limits hold delivery back", data };
  const behind = pacing.verdict === "AT_RISK" || pacing.verdict === "BEHIND" || pacing.verdict === "UNDER_DELIVERED";
  return { check: "delivery_settings", status: behind ? "WARN" : "INFO", detail: `settings that limit delivery: ${restrictions.join("; ")}`, data };
}

/**
 * LICA flight-override end times render as "YYYY-MM-DDTHH:mm:ss <tz>". Parse
 * the wall-clock prefix as UTC and require 24h past-due slack so no timezone
 * offset can mislabel a still-live association as ended.
 */
export function licaFlightEnded(endTime: string | undefined, now: Date): boolean {
  if (!endTime) return false;
  const ms = Date.parse(`${endTime.slice(0, 19)}Z`);
  return Number.isFinite(ms) && ms < now.getTime() - 86_400_000;
}

function localDate(msEpoch: number, timeZoneId: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timeZoneId, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(msEpoch));
}

async function recentChanges(networkCode: string, lineItemId: string, timeZoneId: string, now: Date): Promise<Check> {
  try {
    const { rows } = await pqlSelect({
      selectText: "SELECT Id, ChangeDateTime, Operation, UserId FROM Change_History",
      statement: {
        where: "ChangeDateTime >= :start AND ChangeDateTime <= :end AND EntityType = :et AND EntityId = :id",
        values: {
          // today plus the 6 prior local days = a 7-calendar-day window
          start: { dateTime: `${localDate(now.getTime() - 6 * 86_400_000, timeZoneId)}T00:00:00`, timeZoneId },
          end: { dateTime: `${localDate(now.getTime(), timeZoneId)}T23:59:59`, timeZoneId },
          et: "LINE_ITEM",
          id: Number(lineItemId),
        },
        orderBy: "ChangeDateTime DESC",
        limit: 10,
      },
      networkCode,
    });
    if (rows.length === 0) return { check: "recent_changes", status: "INFO", detail: "no changes in the last 7 days" };
    const userIds = [...new Set(rows.map((r) => String(r[3] ?? "")).filter(Boolean))];
    const names = await resolveUserNames(networkCode, userIds).catch(() => new Map<string, string>());
    const entries = rows.map((r) => ({
      time: r[1],
      operation: r[2],
      user: names.get(String(r[3] ?? "")) ?? String(r[3] ?? "unknown"),
    }));
    return {
      check: "recent_changes",
      status: "INFO",
      detail: `${rows.length === 10 ? "10+" : rows.length} change(s) in the last 7 days — latest by ${entries[0]!.user} at ${entries[0]!.time}`,
      data: { truncated: rows.length === 10, entries },
    };
  } catch (error) {
    return { check: "recent_changes", status: "SKIPPED", detail: `change log unavailable (${error instanceof Error ? error.message : "error"})` };
  }
}

async function contentionCheck(networkCode: string, lineItemId: string, li: RestLineItemFull): Promise<Check> {
  if (!SERVABLE_LI_STATUS.has(li.status ?? "")) {
    return { check: "inventory_contention", status: "SKIPPED", detail: `forecast only applies to READY/DELIVERING items (status ${li.status})` };
  }
  try {
    const forecast = await getAvailabilityForecastById(Number(lineItemId), networkCode, { includeContendingLineItems: true });
    // "remaining" is only meaningful for absolute-impression goals: forecast
    // units are impressions, and SPONSORSHIP/NETWORK/HOUSE goals are percentages
    const absoluteImpressionGoal =
      li.goal?.unitType === "IMPRESSIONS" &&
      !["SPONSORSHIP", "NETWORK", "HOUSE"].includes(li.lineItemType ?? "");
    const goalUnits = absoluteImpressionGoal ? toNum(li.goal?.units) : undefined;
    const delivered = toNum(li.stats?.impressionsDelivered) ?? 0;
    const remaining = goalUnits !== undefined && goalUnits >= 0 ? Math.max(0, goalUnits - delivered) : undefined;
    const available = forecast.availableUnits;
    const data = {
      availableUnits: forecast.availableUnits,
      matchedUnits: forecast.matchedUnits,
      remainingGoalUnits: remaining,
      contendingLineItems: forecast.contendingLineItems,
    };
    if (remaining !== undefined && available !== undefined && available < remaining) {
      return {
        check: "inventory_contention",
        status: "FAIL",
        detail: `insufficient inventory — ${available} units available vs ${remaining} still needed (see contending line items)`,
        data,
      };
    }
    return {
      check: "inventory_contention",
      status: "OK",
      detail: remaining !== undefined ? `${available} units available vs ${remaining} still needed` : `${available} units available`,
      data,
    };
  } catch (error) {
    return { check: "inventory_contention", status: "SKIPPED", detail: `forecast failed (${error instanceof Error ? error.message : "error"})` };
  }
}

export const diagnoseLineItemTool = defineTool({
  name: "gam_diagnose_line_item",
  description:
    "MODE: read-only, composite. UI: **Delivery → Line items**. One-call troubleshooting of 'why is this line item not delivering (properly)': " +
    "lifecycle status, flight window, order approval state, creative associations + expected-size coverage, " +
    "targeting presence, pacing verdict (with the daily rate needed vs recent), delivery settings that hold it back (frequency caps, day parts, limits, roadblocking), and who changed it in the last 7 days. Pass include_forecast=true to " +
    "also run an inventory/contention forecast (costs forecast quota; READY/DELIVERING/DELIVERY_EXTENDED items only). " +
    "OUTPUT: verdict (BROKEN = a cannot-serve blocker (lifecycle/order state), or failed checks with no delivery in the " +
    "last 7 days; IMPAIRED = warnings, or failed checks contradicted by recent delivery — see contradictions; HEALTHY) " +
    "+ delivered (lifetime, last 7 days, dated dailyDelivery) + likely_causes + per-check detail + checks_skipped " +
    "when sub-lookups failed. " +
    "WHEN TO USE: any 'line item X is not serving / under-delivering, why?' question. For deeper follow-ups use " +
    "gam_get_line_item, gam_line_item_creatives, gam_check_pacing, gam_change_history.",
  inputSchema: {
    line_item_id: z.string().regex(/^\d+$/).describe("The GAM line item id."),
    include_forecast: z.boolean().optional().describe("Also run a contention forecast (default false — uses forecast quota)."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const lineItemId = args.line_item_id as string;
    if (!Number.isSafeInteger(Number(lineItemId))) throw new Error("line_item_id exceeds the safe integer range");
    const now = new Date();

    const li = (await restGet(`networks/${networkCode}/lineItems/${lineItemId}`, networkCode)) as RestLineItemFull;
    const orderId = idFromResourceName(li.order);

    // every sub-fetch past the line item itself is best-effort — a timezone or
    // creative lookup failing must degrade the affected check, never the diagnosis
    const [order, licas, meta] = await Promise.all([
      orderId
        ? restGet(`networks/${networkCode}/orders/${orderId}`, networkCode).then((o) => o as RestOrder).catch(() => undefined)
        : Promise.resolve(undefined),
      fetchLicas(networkCode, Number(lineItemId)).catch(() => undefined),
      networkMeta(networkCode).catch(() => ({ timeZoneId: "UTC", rootAdUnitId: undefined, tzAssumed: true })),
    ]);

    // join creatives for effective serving sizes (LICA sizes report what can serve)
    let associations: CreativeCheckInput[] | undefined;
    let creativeJoinOk = true;
    if (licas) {
      const creativeIds = licas.map((l) => l.creativeId).filter((id): id is number => id !== undefined);
      const creatives = await fetchCreatives(networkCode, creativeIds).catch(() => {
        creativeJoinOk = false;
        return new Map<number, CreativeRow>();
      });
      associations = licas.map((lica) => {
        const creative = lica.creativeId !== undefined ? creatives.get(lica.creativeId) : undefined;
        return {
          status: lica.status,
          name: creative?.name,
          type: creative?.type,
          effectiveSizes: lica.sizes.length > 0 ? lica.sizes : creative?.size ? [creative.size] : [],
          flightEnded: licaFlightEnded(lica.endTime, now),
        };
      });
    }

    const checks: Check[] = [checkLifecycle(li), checkFlight(li, now)];
    checks.push(
      orderId
        ? checkOrder(order)
        : { check: "order_state", status: "SKIPPED", detail: "line item carries no order reference" },
    );
    if (associations) checks.push(...checkCreatives(li, associations, { sizesKnown: creativeJoinOk }));
    else checks.push({ check: "creatives", status: "SKIPPED", detail: "creative associations could not be fetched" });
    checks.push(checkTargeting(li));
    await fillDeliverySeries(networkCode, [li], meta.timeZoneId, now);
    const pacing = computePacing(li, now, meta.timeZoneId);
    checks.push(checkPacingVerdict(pacing), checkDeliverySettings(li, pacing));
    checks.push(await recentChanges(networkCode, lineItemId, meta.timeZoneId, now));
    if (args.include_forecast) checks.push(await contentionCheck(networkCode, lineItemId, li));
    else checks.push({ check: "inventory_contention", status: "SKIPPED", detail: "not requested (include_forecast=false)" });

    const fails = checks.filter((c) => c.status === "FAIL");
    const warns = checks.filter((c) => c.status === "WARN");
    // an unrequested forecast is a deliberate skip, not lost confidence
    const skipped = checks
      .filter((c) => c.status === "SKIPPED" && !c.detail.startsWith("not requested"))
      .map((c) => c.check);

    // A verdict must be falsifiable in-band: ship the delivery evidence the
    // judgement rests on, and refuse to call something BROKEN when it is
    // demonstrably serving. `pacing` already holds GAM's own last-7-days
    // delivery array (from a report where GAM sends none) — this used to be computed and then discarded, which is
    // how a high-volume deal got reported as BROKEN with no figures in the
    // payload to contradict it. GAM does not always return the series; when it
    // is missing, recent delivery is UNKNOWN, never zero.
    const recent = pacing.dailyDelivery ?? [];
    const deliveredLast7Days =
      recent.length > 0 ? recent.reduce((sum, d) => sum + (Number.isFinite(d.units) ? d.units : 0), 0) : undefined;
    const evidence = {
      lifetimeDelivered: pacing.delivered,
      deliveredLast7Days: deliveredLast7Days ?? null,
      ...(deliveredLast7Days === undefined
        ? { deliveredLast7DaysNote: "no 7-day delivery series: GAM sent none and a report could not fill it; recent delivery is unknown, not zero" }
        : {}),
      // dated, newest last, ending yesterday in network time
      dailyDelivery: recent,
      ...(recent.length > 0 ? { deliveryWindow: { start: recent[0]!.date, end: recent.at(-1)!.date } } : {}),
    };

    const { verdict, contradictions } = lineItemVerdict(fails, warns, deliveredLast7Days);

    return {
      networkCode,
      lineItemId,
      name: li.displayName,
      orderId,
      orderName: li.orderDisplayName ?? order?.displayName,
      type: li.lineItemType,
      status: li.status,
      verdict,
      delivered: evidence,
      ...(contradictions.length > 0 ? { contradictions } : {}),
      ...(skipped.length > 0 ? { checks_skipped: skipped, note: "some checks could not run — the verdict covers the checks that did" } : {}),
      ...("tzAssumed" in meta ? { defaults_applied: ["network time zone lookup failed → assumed UTC for dates"] } : {}),
      likely_causes: [...fails, ...warns].map((c) => c.detail),
      checks,
    };
  },
});

/**
 * E2 gam_diagnose_order — order-level troubleshooting: order state, line-item
 * delivery summary (pacing verdicts across the whole order), creative gaps,
 * and who changed the order recently. GAM facts only (isolation principle).
 */

const ORDER_PACING_FIELDS =
  "name,displayName,order,orderDisplayName,lineItemType,status,costType,startTime,endTime,endTimeUnlimited,goal,stats,deliveryIndicator,missingCreatives,archived";

export const diagnoseOrderTool = defineTool({
  name: "gam_diagnose_order",
  description:
    "MODE: read-only, composite. UI: **Delivery → Orders**. One-call troubleshooting of a whole ORDER: approval/lifecycle state, per-line-" +
    "item pacing verdict summary (AHEAD/ON_PACE/BEHIND/AT_RISK/…), missing-creatives count, the worst problem " +
    "items, and who changed the order in the last 7 days. " +
    "OUTPUT: verdict (BROKEN = the order itself cannot serve, IMPAIRED = items under-delivering or missing " +
    "creatives, HEALTHY) + likely_causes + summaries. " +
    "WHEN TO USE: 'why is campaign/order X under-delivering', order health checks. " +
    "Per-line-item depth: gam_diagnose_line_item.",
  inputSchema: {
    order_id: z.string().regex(/^\d+$/).describe("The GAM order id."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const orderId = args.order_id as string;
    if (!Number.isSafeInteger(Number(orderId))) throw new Error("order_id exceeds the safe integer range");
    const now = new Date();

    const order = (await restGet(`networks/${networkCode}/orders/${orderId}`, networkCode)) as RestOrder;

    const [lineItemsResult, meta] = await Promise.all([
      restListAll<Parameters<typeof computePacing>[0]>(`networks/${networkCode}/lineItems`, networkCode, "lineItems", {
        filter: cond("order", "=", `networks/${networkCode}/orders/${orderId}`),
        maxItems: 200,
        params: { $fields: `nextPageToken,totalSize,lineItems(${ORDER_PACING_FIELDS})` },
      }).catch(() => undefined),
      networkMeta(networkCode).catch(() => ({ timeZoneId: "UTC", rootAdUnitId: undefined, tzAssumed: true })),
    ]);

    const checks: Check[] = [checkOrder(order)];

    let pacingRows: PacingRow[] = [];
    let archivedCount = 0;
    if (lineItemsResult) {
      const activeItems = lineItemsResult.items.filter((li) => {
        const archived = (li as { archived?: boolean }).archived === true;
        if (archived) archivedCount += 1;
        return !archived;
      });
      pacingRows = activeItems.map((li) => computePacing(li, now, meta.timeZoneId));
      const summary: Record<string, number> = {};
      for (const row of pacingRows) summary[row.verdict] = (summary[row.verdict] ?? 0) + 1;
      // only count the flag where it carries signal — programmatic/backfill line
      // items are flagged as a matter of course (src/gam/flags.ts)
      const flagged = pacingRows.filter((r) => r.missingCreatives && creativeFlagMeaning(r.type).meaningful);
      const missingCreatives = flagged.length;
      const exemptFlagged = pacingRows.filter((r) => r.missingCreatives && !creativeFlagMeaning(r.type).meaningful).length;
      const behindish = (summary.BEHIND ?? 0) + (summary.AT_RISK ?? 0);
      const underDelivered = summary.UNDER_DELIVERED ?? 0;
      const active = (summary.AHEAD ?? 0) + (summary.ON_PACE ?? 0) + behindish;

      if (pacingRows.length === 0) {
        checks.push({ check: "line_items", status: "WARN", detail: archivedCount > 0 ? `order has no unarchived line items (${archivedCount} archived)` : "order has no line items" });
      } else if (active === 0 && underDelivered === 0) {
        // nothing pacing: fine if everything COMPLETED/no-goal, a problem if items are blocked
        const blocked = summary.NOT_DELIVERING ?? 0;
        checks.push({
          check: "line_items",
          status: blocked > 0 ? "WARN" : "INFO",
          detail:
            blocked > 0
              ? `no line items are actively delivering — ${blocked} of ${pacingRows.length} are in blocked states (paused/draft/inactive/…)`
              : `no line items are actively pacing (${JSON.stringify(summary)})`,
          data: summary,
        });
      } else if (underDelivered > 0) {
        checks.push({
          check: "line_items",
          status: "WARN",
          detail: `${underDelivered} of ${pacingRows.length} line item(s) finished BELOW goal (UNDER_DELIVERED)`,
          data: summary,
        });
      } else if (behindish > 0) {
        checks.push({
          check: "line_items",
          status: "WARN",
          detail: `${behindish} of ${pacingRows.length} line item(s) BEHIND or AT_RISK`,
          data: summary,
        });
      } else {
        checks.push({ check: "line_items", status: "OK", detail: `${pacingRows.length} line item(s), none behind pace`, data: summary });
      }
      const exemptNote =
        exemptFlagged > 0
          ? ` (${exemptFlagged} further programmatic/backfill line item(s) carry the flag, where it is normal and carries no signal)`
          : "";
      checks.push(
        missingCreatives > 0
          ? { check: "creatives", status: "WARN", detail: `${missingCreatives} line item(s) flagged missing creatives${exemptNote}` }
          : { check: "creatives", status: "OK", detail: `no meaningful missing-creatives flags${exemptNote}` },
      );
      if (archivedCount > 0) {
        checks.push({ check: "coverage", status: "INFO", detail: `${archivedCount} archived line item(s) excluded from the analysis` });
      }
      if (!lineItemsResult.exhausted) {
        checks.push({ check: "coverage", status: "INFO", detail: "order has more than the 200 line items analyzed" });
      }
    } else {
      checks.push({ check: "line_items", status: "SKIPPED", detail: "line items could not be fetched" });
    }

    checks.push(await orderRecentChanges(networkCode, orderId, meta.timeZoneId, now));

    const fails = checks.filter((c) => c.status === "FAIL");
    const warns = checks.filter((c) => c.status === "WARN");
    const verdict = fails.length > 0 ? "BROKEN" : warns.length > 0 ? "IMPAIRED" : "HEALTHY";
    // a HEALTHY verdict over checks that never ran must say so (mirrors gam_diagnose_line_item)
    const orderSkipped = checks.filter((c) => c.status === "SKIPPED").map((c) => c.check);
    const problemRows = pacingRows
      .filter(
        (r) =>
          r.verdict === "AT_RISK" ||
          r.verdict === "BEHIND" ||
          r.verdict === "UNDER_DELIVERED" ||
          (r.missingCreatives && creativeFlagMeaning(r.type).meaningful),
      )
      .map((r) => ({
        id: r.id,
        name: r.name,
        type: r.type,
        verdict: r.verdict,
        actualPct: r.actualPct,
        expectedPct: r.expectedPct,
        // a verdict ships the numbers it rests on, or the reader cannot check it
        goalAttainmentPct: r.goalAttainmentPct,
        shortfall: r.shortfall,
        delivered: r.delivered,
        goalUnits: r.goal?.units,
        ...(r.goal?.sharePct !== undefined ? { goalSharePct: r.goal.sharePct } : {}),
        missingCreatives: r.missingCreatives,
      }));
    const problems = capped(problemRows, 10, "problem line items");

    return {
      networkCode,
      orderId,
      orderName: order.displayName,
      orderStatus: order.status,
      verdict,
      ...(orderSkipped.length > 0 ? { checks_skipped: orderSkipped, note: "some checks could not run — the verdict covers the checks that did" } : {}),
      ...("tzAssumed" in meta ? { defaults_applied: ["network time zone lookup failed → assumed UTC for dates"] } : {}),
      likely_causes: [...fails, ...warns].map((c) => c.detail),
      checks,
      ...(problems.items.length > 0
        ? {
            problemLineItems: problems.items,
            problemLineItemCount: problemRows.length,
            ...(problems.truncated ? { problemLineItemsTruncated: true, note: problems.note } : {}),
          }
        : {}),
    };
  },
});

async function orderRecentChanges(networkCode: string, orderId: string, timeZoneId: string, now: Date): Promise<Check> {
  try {
    const { rows } = await pqlSelect({
      selectText: "SELECT Id, ChangeDateTime, Operation, UserId FROM Change_History",
      statement: {
        where: "ChangeDateTime >= :start AND ChangeDateTime <= :end AND EntityType = :et AND EntityId = :id",
        values: {
          start: { dateTime: `${localDate(now.getTime() - 6 * 86_400_000, timeZoneId)}T00:00:00`, timeZoneId },
          end: { dateTime: `${localDate(now.getTime(), timeZoneId)}T23:59:59`, timeZoneId },
          et: "ORDER",
          id: Number(orderId),
        },
        orderBy: "ChangeDateTime DESC",
        limit: 10,
      },
      networkCode,
    });
    if (rows.length === 0) return { check: "recent_changes", status: "INFO", detail: "no order-level changes in the last 7 days" };
    const userIds = [...new Set(rows.map((r) => String(r[3] ?? "")).filter(Boolean))];
    const names = await resolveUserNames(networkCode, userIds).catch(() => new Map<string, string>());
    const entries = rows.map((r) => ({ time: r[1], operation: r[2], user: names.get(String(r[3] ?? "")) ?? String(r[3] ?? "unknown") }));
    return {
      check: "recent_changes",
      status: "INFO",
      detail: `${rows.length === 10 ? "10+" : rows.length} order-level change(s) in the last 7 days — latest by ${entries[0]!.user} at ${entries[0]!.time}`,
      data: { truncated: rows.length === 10, entries },
    };
  } catch (error) {
    return { check: "recent_changes", status: "SKIPPED", detail: `change log unavailable (${error instanceof Error ? error.message : "error"})` };
  }
}
