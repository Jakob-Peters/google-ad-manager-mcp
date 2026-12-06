import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restGet, restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
import { deliveredBlock, page, toNum, VIEWABLE_UNAVAILABLE_NOTE } from "../gam/shape.js";
import { creativeFlagMeaning } from "../gam/flags.js";
import { defineTool } from "./registry.js";

/**
 * D3 gam_find_orders · D4 gam_get_order — REST orders (read-only).
 * Live-verified shape 2026-08-24: displayName, advertiser/trafficker/teams as
 * resource names, status, programmatic, delivered totals as int64 strings.
 */

interface RestOrder {
  name?: string;
  displayName?: string;
  programmatic?: boolean;
  advertiser?: string;
  agency?: string;
  trafficker?: string;
  secondaryTraffickers?: string[];
  salesperson?: string;
  secondarySalespeople?: string[];
  creator?: string;
  currencyCode?: string;
  startTime?: string;
  endTime?: string;
  unlimitedEndTime?: boolean;
  externalOrderId?: string;
  poNumber?: string;
  status?: string;
  archived?: boolean;
  appliedTeams?: string[];
  effectiveTeams?: string[];
  appliedLabels?: unknown[];
  customFieldValues?: unknown[];
  impressionsDelivered?: string;
  totalClicksDelivered?: string;
  totalViewableImpressionsDelivered?: string;
  notes?: string;
  updateTime?: string;
}

// built-in GAM entities (e.g. team -1 "All entities") use negative ids
const ID_FORMAT = /^-?\d+$/;
function assertId(name: string, value: string): void {
  if (!ID_FORMAT.test(value)) throw new Error(`${name} must be a numeric GAM id (got ${JSON.stringify(value)})`);
}

function shapeOrder(o: RestOrder) {
  const unlimited = o.unlimitedEndTime || o.endTime?.startsWith("9999-");
  return {
    id: idFromResourceName(o.name),
    name: o.displayName,
    advertiserId: idFromResourceName(o.advertiser),
    agencyId: idFromResourceName(o.agency),
    traffickerUserId: idFromResourceName(o.trafficker),
    salespersonUserId: idFromResourceName(o.salesperson),
    status: o.status,
    programmatic: o.programmatic ?? false,
    archived: o.archived ?? false,
    currency: o.currencyCode,
    startTime: o.startTime,
    endTime: unlimited ? undefined : o.endTime,
    ...(unlimited ? { endTimeUnlimited: true } : {}),
    teamIds: (o.appliedTeams ?? []).map(idFromResourceName),
    effectiveTeamIds: (o.effectiveTeams ?? []).map(idFromResourceName),
    delivered: deliveredBlock({
      impressionsDelivered: o.impressionsDelivered,
      clicksDelivered: o.totalClicksDelivered,
      viewableImpressionsDelivered: o.totalViewableImpressionsDelivered,
    }).block,
    externalOrderId: o.externalOrderId,
    poNumber: o.poNumber,
  };
}

const ORDER_STATUS = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "DISAPPROVED", "PAUSED", "CANCELED", "DELETED"] as const;

export const findOrdersTool = defineTool({
  name: "gam_find_orders",
  description:
    "MODE: read-only. UI: **Delivery → Orders**. Search orders by name, advertiser, status, team, trafficker, or programmatic flag. " +
    "OUTPUT: compact rows — id, name, advertiser/agency ids, trafficker/salesperson user ids, status, dates, " +
    "team ids (applied + effective), delivered totals (impressions/clicks/viewable, live). " +
    "Ids resolve to names via gam_companies (advertisers), gam_teams, gam_users — raw GAM data only, no naming " +
    "interpretation. WHEN TO USE: 'orders for advertiser X', team-flag checks, finding an order before drilling " +
    "into its line items (gam_find_line_items with order_id).",
  inputSchema: {
    search: z.string().optional().describe("Substring match on the order name."),
    advertiser_id: z.string().optional().describe("Company id of the advertiser (gam_companies)."),
    status: z.enum(ORDER_STATUS).optional().describe("Only orders with this status."),
    team_id: z.string().optional().describe("Only orders with this team applied (gam_teams for ids)."),
    trafficker_user_id: z.string().optional().describe("Only orders trafficked by this user id (gam_users)."),
    programmatic: z.boolean().optional().describe("true = only programmatic orders, false = only non-programmatic."),
    include_archived: z.boolean().optional().describe("Default false."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 50."),
    page_token: z.string().optional().describe("Continue a previous listing."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 50;
    for (const key of ["advertiser_id", "team_id", "trafficker_user_id"] as const) {
      if (args[key]) assertId(key, args[key] as string);
    }

    const filter = and(
      (args.search as string | undefined) ? contains("displayName", args.search as string) : undefined,
      (args.advertiser_id as string | undefined)
        ? cond("advertiser", "=", `networks/${networkCode}/companies/${args.advertiser_id as string}`)
        : undefined,
      (args.status as string | undefined) ? cond("status", "=", args.status as string) : undefined,
      (args.team_id as string | undefined)
        ? cond("appliedTeams", ":", `networks/${networkCode}/teams/${args.team_id as string}`)
        : undefined,
      (args.trafficker_user_id as string | undefined)
        ? cond("trafficker", "=", `networks/${networkCode}/users/${args.trafficker_user_id as string}`)
        : undefined,
      args.programmatic !== undefined ? cond("programmatic", "=", Boolean(args.programmatic)) : undefined,
      args.include_archived ? undefined : cond("archived", "=", false),
    );

    const { items, totalSize, exhausted, nextPageToken } = await restListAll<RestOrder>(
      `networks/${networkCode}/orders`,
      networkCode,
      "orders",
      { filter: filter || undefined, maxItems: limit, pageToken: args.page_token as string | undefined },
    );

    const rows = items.map(shapeOrder);
    const viewableOmitted = rows.some((r) => r.delivered.viewableImpressions === undefined);
    return {
      networkCode,
      ...page(rows, { limit, total: totalSize, hasMore: !exhausted }),
      ...(viewableOmitted ? { valueNotes: [VIEWABLE_UNAVAILABLE_NOTE] } : {}),
      ...(nextPageToken ? { next_page_token: nextPageToken } : {}),
    };
  },
});

export const getOrderTool = defineTool({
  name: "gam_get_order",
  description:
    "MODE: read-only. UI: **Delivery → Orders**. One order in full: identity, advertiser/agency, trafficker/salesperson, teams, dates, " +
    "delivered totals — plus its line items (compact rows with per-item status, goal, delivered) and a rollup " +
    "(count by status, delivered totals across the listed items, missing-creatives count). " +
    "WHEN TO USE: the order-level view for pacing/troubleshooting; before diagnosing a campaign.",
  inputSchema: {
    order_id: z.string().min(1).describe("The GAM order id."),
    include_line_items: z.boolean().optional().describe("Include line-item rows (default true, up to 200)."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const orderId = args.order_id as string;
    assertId("order_id", orderId);

    const order = (await restGet(`networks/${networkCode}/orders/${orderId}`, networkCode)) as RestOrder;
    const result: Record<string, unknown> = {
      networkCode,
      ...shapeOrder(order),
      appliedLabels: order.appliedLabels ?? [],
      customFieldValues: order.customFieldValues ?? [],
      notes: order.notes,
      updateTime: order.updateTime,
    };

    if ((args.include_line_items as boolean | undefined) ?? true) {
      // lightweight inline listing — the dedicated tool offers full filtering
      const { items, exhausted } = await restListAll<{
        name?: string;
        displayName?: string;
        lineItemType?: string;
        status?: string;
        costType?: string;
        goal?: { goalType?: string; unitType?: string; units?: string };
        stats?: { impressionsDelivered?: string; clicksDelivered?: string; viewableImpressionsDelivered?: string };
        missingCreatives?: boolean;
      }>(`networks/${networkCode}/lineItems`, networkCode, "lineItems", {
        filter: cond("order", "=", `networks/${networkCode}/orders/${orderId}`),
        maxItems: 200,
      });
      const lineItems = items.map((li) => ({
        id: idFromResourceName(li.name),
        name: li.displayName,
        type: li.lineItemType,
        status: li.status,
        costType: li.costType,
        // D2: a bare `goalUnits` beside `deliveredImpressions` made a CPC line
        // item read as 160x over-delivery (20,000 CLICK goal vs 3.2M
        // impressions). The unit type is not optional context — it is what
        // makes the two numbers comparable. Shape mirrors gam_find_line_items.
        goal:
          li.goal && li.goal.goalType !== "NONE"
            ? {
                type: li.goal.goalType,
                unitType: li.goal.unitType,
                units: toNum(li.goal.units)! >= 0 ? toNum(li.goal.units) : undefined,
              }
            : undefined,
        delivered: li.stats ? deliveredBlock(li.stats, li.goal?.unitType).block : undefined,
        missingCreatives: li.missingCreatives,
      }));
      const byStatus: Record<string, number> = {};
      for (const li of lineItems) {
        const key = li.status ?? "UNKNOWN";
        byStatus[key] = (byStatus[key] ?? 0) + 1;
      }
      result.line_items = lineItems;
      result.rollup = {
        lineItemCount: lineItems.length,
        ...(exhausted ? {} : { note: "order has more line items than listed — rollup covers the first 200; use gam_find_line_items with order_id + page_token for the rest" }),
        byStatus,
        totals: {
          impressions: lineItems.reduce((sum, li) => sum + (li.delivered?.impressions ?? 0), 0),
          clicks: lineItems.reduce((sum, li) => sum + (li.delivered?.clicks ?? 0), 0),
        },
        // programmatic/backfill items are flagged as a matter of course — counting
        // them here would report a healthy order as having creative gaps
        missingCreativesCount: lineItems.filter(
          (li) => li.missingCreatives && creativeFlagMeaning(li.type).meaningful,
        ).length,
      };
    }

    return result;
  },
});
