import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restGet, restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
import { deliveredBlock, deliverySeriesDates, VIEWABLE_UNAVAILABLE_NOTE, moneyFromRest, page, toNum, type Money } from "../gam/shape.js";
import { networkMeta, dayBounds } from "../gam/network-meta.js";
import { deliverySettings, goalBlock, limitsOf, type GoalBlock, type RestDeliverySettings } from "../gam/line-item-settings.js";
import { creativeFlagMeaning } from "../gam/flags.js";
import { defineTool } from "./registry.js";

/**
 * D1 gam_find_line_items · D2 gam_get_line_item — REST lineItems (read-only,
 * full fidelity). Live-verified shape 2026-08-24: displayName, order +
 * orderDisplayName, lineItemType, status, costType, rate (Money), goal,
 * stats (int64 strings + 7-day deliveryData), missingCreatives, targeting.
 */

interface RestLineItem extends RestDeliverySettings {
  name?: string;
  displayName?: string;
  externalLineItemId?: string;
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
  rate?: unknown;
  valueCpm?: unknown;
  deliveryRateType?: string;
  environmentType?: string;
  creativePlaceholders?: Array<{
    // discovery: size type lives at size.sizeType (there is no creativeSizeType field)
    size?: { width?: number; height?: number; sizeType?: string };
    expectedCreativeCount?: number;
  }>;
  frequencyCaps?: unknown[];
  goal?: { goalType?: string; unitType?: string; units?: string };
  stats?: {
    impressionsDelivered?: string;
    clicksDelivered?: string;
    viewableImpressionsDelivered?: string;
    videoStartsDelivered?: string;
    videoCompletionsDelivered?: string;
    deliveryData?: string[];
  };
  deliveryIndicator?: { expectedDeliveryPercentage?: number; actualDeliveryPercentage?: number };
  missingCreatives?: boolean;
  appliedLabels?: unknown[];
  effectiveAppliedLabels?: unknown[];
  customFieldValues?: unknown[];
  targeting?: unknown;
  updateTime?: string;
  notes?: string;
}

interface LineItemRow {
  id?: string;
  name?: string;
  orderId?: string;
  orderName?: string;
  type?: string;
  status?: string;
  costType?: string;
  rate?: Money;
  priority?: number;
  sizes?: string[];
  startTime?: string;
  endTime?: string;
  endTimeUnlimited?: boolean;
  goal?: GoalBlock;
  limits?: ReturnType<typeof limitsOf>;
  delivered?: { impressions?: number; clicks?: number; viewableImpressions?: number };
  missingCreatives?: boolean;
}

const ID_FORMAT = /^\d+$/;
function assertId(name: string, value: string): void {
  if (!ID_FORMAT.test(value)) throw new Error(`${name} must be a numeric GAM id (got ${JSON.stringify(value)})`);
}

function shapeRow(li: RestLineItem): LineItemRow {
  // some records carry the 9999 sentinel instead of the unlimited flag
  const unlimited = li.endTimeUnlimited || li.endTime?.startsWith("9999-");
  return {
    id: idFromResourceName(li.name),
    name: li.displayName,
    orderId: idFromResourceName(li.order),
    orderName: li.orderDisplayName,
    type: li.lineItemType,
    status: li.status,
    costType: li.costType,
    rate: moneyFromRest(li.rate),
    priority: li.priority,
    sizes: li.creativePlaceholders?.map((p) => (p.size?.width ? `${p.size.width}x${p.size.height}` : (p.size?.sizeType ?? "?"))),
    startTime: li.startTime,
    endTime: unlimited ? undefined : li.endTime,
    ...(unlimited ? { endTimeUnlimited: true } : {}),
    goal: goalBlock(li.goal, li.lineItemType),
    ...(limitsOf(li).length ? { limits: limitsOf(li) } : {}),
    delivered: li.stats ? deliveredBlock(li.stats, li.goal?.unitType).block : undefined,
    missingCreatives: li.missingCreatives,
    ...(li.missingCreatives
      ? { missingCreativesInformative: creativeFlagMeaning(li.lineItemType).meaningful }
      : {}),
  };
}

const LINE_ITEM_STATUS = [
  "DELIVERING",
  "READY",
  "PAUSED",
  "PAUSED_INVENTORY_RELEASED",
  "PENDING_APPROVAL",
  "DRAFT",
  "INACTIVE",
  "CANCELED",
  "COMPLETED",
  "DELIVERY_EXTENDED",
  "DISAPPROVED",
] as const;

export const findLineItemsTool = defineTool({
  name: "gam_find_line_items",
  description:
    "MODE: read-only. UI: **Delivery → Line Items**. Search line items by name, order, status, type (STANDARD/SPONSORSHIP/PRICE_PRIORITY/" +
    "AD_EXCHANGE/NETWORK/HOUSE/…), cost type (CPM/CPC/CPD/…), missing-creatives flag, external id, or live-on " +
    "date. OUTPUT: compact rows — id, name, order id+name, type, status, costType + rate, priority, sizes, dates, goal " +
    "(units, or sharePct = share of voice for SPONSORSHIP/NETWORK/HOUSE), limits (a volume limit next to a share, where set), " +
    "delivered counts (live stats, no report needed), missingCreatives. " +
    "WHEN TO USE: finding line items for pacing/troubleshooting/forecast-by-id; 'all CPD sponsorships live this " +
    "week'; 'line items missing creatives'. To search by advertiser: find their orders first (gam_find_orders), " +
    "then filter by order_id here.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on the line item name."),
    order_id: z.string().optional().describe("Only line items in this order."),
    status: z.enum(LINE_ITEM_STATUS).optional().describe("Only line items with this status."),
    line_item_type: z.string().optional().describe("One of SPONSORSHIP, STANDARD, NETWORK, BULK, PRICE_PRIORITY, HOUSE, CLICK_TRACKING, ADSENSE, AD_EXCHANGE, BUMPER, PREFERRED_DEAL, AUDIENCE_EXTENSION. Programmatic guaranteed items are STANDARD/SPONSORSHIP."),
    cost_type: z.enum(["CPM", "CPC", "CPD", "CPA", "VCPM", "CPM_IN_TARGET", "CPF", "CPCV"]).optional().describe("Only line items with this cost type."),
    missing_creatives: z
      .boolean()
      .optional()
      .describe(
        "Only line items carrying GAM's missing-creatives flag. NOTE: on PREFERRED_DEAL, AD_EXCHANGE and ADSENSE " +
        "(the buyer supplies the creative at auction) and CLICK_TRACKING the flag is normal steady state; each row's " +
        "missingCreativesInformative=false marks those. Programmatic guaranteed line items appear as " +
        "STANDARD/SPONSORSHIP and are NOT exempted.",
      ),
    external_id: z.string().optional().describe("Exact externalLineItemId: the publisher's own identifier for the line item (max 255 chars)."),
    live_on_date: z
      .string()
      .optional()
      .describe("YYYY-MM-DD — only line items whose flight covers this date (startTime ≤ date ≤ endTime)."),
    include_archived: z.boolean().optional().describe("Default false."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 50."),
    page_token: z.string().optional().describe("Continue a previous listing."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 50;
    if (args.order_id) assertId("order_id", args.order_id as string);
    const liveOn = args.live_on_date as string | undefined;
    if (liveOn && !/^\d{4}-\d{2}-\d{2}$/.test(liveOn)) throw new Error("live_on_date must be YYYY-MM-DD");
    // date bounds in the NETWORK time zone (UTC bounds mis-include/exclude items near local midnight)
    const bounds = liveOn ? dayBounds(liveOn, (await networkMeta(networkCode)).timeZoneId) : undefined;

    const filter = and(
      (args.search as string | undefined) ? contains("displayName", args.search as string) : undefined,
      (args.order_id as string | undefined)
        ? cond("order", "=", `networks/${networkCode}/orders/${args.order_id as string}`)
        : undefined,
      (args.status as string | undefined) ? cond("status", "=", args.status as string) : undefined,
      (args.line_item_type as string | undefined) ? cond("lineItemType", "=", (args.line_item_type as string).toUpperCase()) : undefined,
      (args.cost_type as string | undefined) ? cond("costType", "=", args.cost_type as string) : undefined,
      args.missing_creatives !== undefined ? cond("missingCreatives", "=", Boolean(args.missing_creatives)) : undefined,
      (args.external_id as string | undefined) ? cond("externalLineItemId", "=", args.external_id as string) : undefined,
      bounds ? cond("startTime", "<=", bounds.end) : undefined,
      // endTimeUnlimited is NOT filterable (live-verified 400); every line item carries a
      // concrete endTime (unlimited ones use a far-future date), so the plain bound suffices
      bounds ? cond("endTime", ">=", bounds.start) : undefined,
      args.include_archived ? undefined : cond("archived", "=", false),
    );

    const { items, totalSize, exhausted, nextPageToken } = await restListAll<RestLineItem>(
      `networks/${networkCode}/lineItems`,
      networkCode,
      "lineItems",
      { filter: filter || undefined, maxItems: limit, pageToken: args.page_token as string | undefined },
    );

    const rows = items.map(shapeRow);
    // an omitted viewable counter must be explained once, not guessed at per row
    const viewableOmitted = rows.some((r) => r.delivered && r.delivered.viewableImpressions === undefined);
    return {
      networkCode,
      ...page(rows, { limit, total: totalSize, hasMore: !exhausted }),
      ...(viewableOmitted ? { valueNotes: [VIEWABLE_UNAVAILABLE_NOTE] } : {}),
      ...(nextPageToken ? { next_page_token: nextPageToken } : {}),
    };
  },
});

export const getLineItemTool = defineTool({
  name: "gam_get_line_item",
  description:
    "MODE: read-only. UI: **Delivery → Line Items**. Everything about ONE line item: identity, flight dates, cost + rate, goal, priority, " +
    "creative placeholders (expected sizes), deliverySettings (delivery rate, creative rotation, display creatives/roadblocking, " +
    "limits, frequency caps, day parts, date ranges, auto extension, contracted units, custom pacing, budget, discount), live delivered stats + 7-day daily delivery series where GAM has one + " +
    "delivery indicator (expected vs actual %), labels, custom fields, notes — and the full targeting object " +
    "(include_targeting=false to trim). OUTPUT: one detailed record. " +
    "WHEN TO USE: troubleshooting ground truth for a specific line item; inputs for pacing analysis. " +
    "NOT the same as gam_find_line_items (search) or gam_forecast_existing_line_item (future availability).",
  inputSchema: {
    line_item_id: z.string().min(1).describe("The GAM line item id."),
    include_targeting: z.boolean().optional().describe("Include the full targeting object (default true)."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    assertId("line_item_id", args.line_item_id as string);
    const li = (await restGet(`networks/${networkCode}/lineItems/${args.line_item_id as string}`, networkCode)) as RestLineItem;

    const { timeZoneId } = await networkMeta(networkCode);
    const includeTargeting = (args.include_targeting as boolean | undefined) ?? true;
    // GAM's missingCreatives can read false on a line item with nothing attached: count for ourselves
    const attached = (await restGet(`networks/${networkCode}/lineItems/${args.line_item_id as string}/creatives`, networkCode, { pageSize: 200 })
      .then((r) => (r as { lineItemCreativeAssociations?: Array<{ status?: string }>; creatives?: Array<{ status?: string }> }))
      .then((r) => r.lineItemCreativeAssociations ?? r.creatives ?? [])
      .catch(() => undefined));
    return {
      networkCode,
      ...shapeRow(li),
      ...(attached
        ? {
            creativesAttached: { total: attached.length, active: attached.filter((a) => a.status === "ACTIVE").length },
            ...(attached.filter((a) => a.status === "ACTIVE").length === 0 ? { creativesNote: "no active creative is attached: it cannot serve, whatever missingCreatives says" } : {}),
          }
        : {}),
      externalId: li.externalLineItemId,
      reservationStatus: li.reservationStatus,
      archived: li.archived,
      environmentType: li.environmentType,
      valueCpm: moneyFromRest(li.valueCpm),
      creativePlaceholders: (li.creativePlaceholders ?? []).map((p) => ({
        size: p.size ? `${p.size.width}x${p.size.height}` : undefined,
        expectedCreativeCount: p.expectedCreativeCount,
        sizeType: p.size?.sizeType,
      })),
      deliverySettings: deliverySettings(li),
      deliveryIndicator: li.deliveryIndicator,
      // same DATED shape as gam_check_pacing and gam_diagnose_line_item — an
      // undated array here while the other two are dated is the cross-tool
      // inconsistency this remediation exists to remove
      dailyDelivery: (() => {
        const units = (li.stats?.deliveryData ?? []).map(Number);
        if (units.length === 0) return undefined;
        const dates = deliverySeriesDates(new Date(), timeZoneId, units.length);
        return units.map((u, i) => ({ date: dates[i]!, units: u }));
      })(),
      ...(li.stats?.deliveryData?.length ? {} : { dailyDeliveryNote: "GAM sends no 7-day series on this line item; gam_check_pacing fetches it from a report" }),
      appliedLabels: li.appliedLabels ?? [],
      customFieldValues: li.customFieldValues ?? [],
      notes: li.notes,
      updateTime: li.updateTime,
      ...(includeTargeting ? { targeting: li.targeting } : { targetingOmitted: true }),
    };
  },
});
