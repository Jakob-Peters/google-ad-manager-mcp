import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
import { page, moneyFromRest, type Money } from "../gam/shape.js";
import { defineTool } from "./registry.js";

/**
 * H3 gam_private_auctions — private auctions + their deals (REST).
 * J4 gam_labels — the network's labels (REST).
 */

interface RestPrivateAuction {
  name?: string;
  privateAuctionId?: string;
  displayName?: string;
  description?: string;
  archived?: boolean;
  sellerContactUsers?: string[];
  updateTime?: string;
}

interface RestPrivateAuctionDeal {
  name?: string;
  privateAuctionDealId?: string;
  privateAuctionId?: string;
  privateAuctionDisplayName?: string;
  status?: string;
  externalDealId?: string;
  programmaticBuyer?: string; // current: networks/{code}/programmaticBuyers/{id}
  buyerAccountId?: string; // deprecated fallback
  buyerData?: { buyerEmails?: string[] };
  floorPrice?: unknown;
  dealPriority?: { priorityTier?: string };
  auctionPriorityEnabled?: boolean;
  creativeSizes?: Array<{ width?: number; height?: number; sizeType?: string }>;
  startTime?: string;
  endTime?: string;
  updateTime?: string;
  archived?: boolean;
  publisherFloorExempt?: boolean;
  blockOverrideEnabled?: boolean;
  buyerPermissionType?: string;
  targeting?: Record<string, unknown>;
}

export const privateAuctionsTool = defineTool({
  name: "gam_private_auctions",
  description:
    "MODE: read-only. UI: **Sales → Private auctions**. Private auctions and (optionally) their DEALS. Auction rows: id, name, description, " +
    "archived, seller contacts. With include_deals or auction_id: deal rows — programmatic buyer id (gam_programmatic_buyers), status (PENDING/ACTIVE/SELLER_PAUSED/BUYER_PAUSED/CANCELED/COMPLETED), FLOOR " +
    "PRICE (in the deal's own currency, e.g. SEK on a Swedish deal; converted from micros, NOT exchanged into the network currency), whether the deal skips the network's pricing rules (publisherFloorExempt), priority over open auction, block-override flag, buyer " +
    "permission (negotiator only / bidder), deal priority, creative sizes, external deal id, flight, archived flag, and which " +
    "targeting dimensions it carries. " +
    "OUTPUT: auctions (+deals). WHEN TO USE: 'what private auctions run', floor-price reviews, " +
    "'which buyers have deals on X'. Programmatic PROPOSALS (PG/preferred deals) live on gam_find_proposals.",
  inputSchema: {
    auction_id: z.string().regex(/^\d+$/).optional().describe("Only this auction's deals."),
    search: z.string().optional().describe("Substring match on auction name."),
    include_archived: z.boolean().optional().describe("Default false."),
    include_deals: z.boolean().optional().describe("Attach deals (default false; automatic with auction_id)."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 50."),
    page_token: z.string().optional().describe("Continuation token from the previous page's next_page_token."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 50;
    const auctionId = args.auction_id as string | undefined;
    if (auctionId && !Number.isSafeInteger(Number(auctionId))) throw new Error("auction_id exceeds the safe integer range");

    const filter = and(
      (args.search as string | undefined) ? contains("displayName", args.search as string) : undefined,
      auctionId ? cond("privateAuctionId", "=", Number(auctionId)) : undefined,
      args.include_archived || auctionId ? undefined : cond("archived", "=", false),
    );
    const { items, totalSize, exhausted, nextPageToken } = await restListAll<RestPrivateAuction>(
      `networks/${networkCode}/privateAuctions`,
      networkCode,
      "privateAuctions",
      { filter: filter || undefined, maxItems: limit, pageToken: args.page_token as string | undefined },
    );

    let dealsByAuction = new Map<string, Array<Record<string, unknown>>>();
    let dealsNote: string | undefined;
    if (args.include_deals || auctionId) {
      try {
        const { items: deals, exhausted: dealsExhausted } = await restListAll<RestPrivateAuctionDeal>(
          `networks/${networkCode}/privateAuctionDeals`,
          networkCode,
          "privateAuctionDeals",
          { filter: auctionId ? cond("privateAuctionId", "=", Number(auctionId)) : undefined, maxItems: 500 },
        );
        dealsByAuction = new Map();
        for (const deal of deals) {
          const key = String(deal.privateAuctionId ?? "");
          const list = dealsByAuction.get(key) ?? [];
          list.push({
            id: deal.privateAuctionDealId ?? idFromResourceName(deal.name),
            status: deal.status,
            programmaticBuyerId: deal.programmaticBuyer ? idFromResourceName(deal.programmaticBuyer) : deal.buyerAccountId,
            buyerEmails: deal.buyerData?.buyerEmails,
            externalDealId: deal.externalDealId || undefined,
            floorPrice: moneyFromRest(deal.floorPrice) as Money | undefined,
            dealPriority: deal.dealPriority?.priorityTier,
            auctionPriorityEnabled: deal.auctionPriorityEnabled,
            creativeSizes: (deal.creativeSizes ?? [])
              .map((s) => (s.width !== undefined && s.height !== undefined ? `${s.width}x${s.height}` : undefined))
              .filter((s): s is string => Boolean(s)),
            ...(deal.startTime ? { startTime: deal.startTime } : {}),
            endTime: deal.endTime,
            archived: deal.archived === true,
            // floor-exempt deals bypass unified pricing rules — the floor above is then the ONLY floor
            publisherFloorExempt: deal.publisherFloorExempt === true,
            blockOverrideEnabled: deal.blockOverrideEnabled === true,
            buyerPermissionType: deal.buyerPermissionType,
            targetingDimensions: Object.keys(deal.targeting ?? {}),
          });
          dealsByAuction.set(key, list);
        }
        if (!dealsExhausted) dealsNote = "deal join hit its 500-deal cap — some auctions' deal lists may be incomplete";
      } catch (error) {
        dealsNote = `deal join failed (${error instanceof Error ? error.message : "error"})`;
      }
    }

    const rows = items.map((a) => {
      const id = a.privateAuctionId ?? idFromResourceName(a.name);
      return {
        id,
        name: a.displayName,
        description: a.description || undefined,
        archived: a.archived ?? false,
        sellerContactUserIds: (a.sellerContactUsers ?? []).map((u) => idFromResourceName(u)),
        updateTime: a.updateTime,
        ...(args.include_deals || auctionId ? { deals: dealsByAuction.get(String(id)) ?? [] } : {}),
      };
    });
    return {
      networkCode,
      ...page(rows, { limit, total: totalSize, hasMore: !exhausted }),
      ...(nextPageToken ? { next_page_token: nextPageToken } : {}),
      ...(dealsNote ? { dealsNote } : {}),
      ...(args.include_archived || auctionId ? {} : { defaults_applied: ["include_archived not set → unarchived auctions only"] }),
    };
  },
});

interface RestLabel {
  name?: string;
  displayName?: string;
  description?: string;
  types?: string[];
  active?: boolean;
}

export const labelsTool = defineTool({
  name: "gam_labels",
  description:
    "MODE: read-only. The network's labels: id, name, description, types (AD_EXCLUSION/COMPETITIVE_EXCLUSION/" +
    "AD_UNIT_FREQUENCY_CAP/CANONICAL_CATEGORY/CREATIVE_WRAPPER), active flag. " +
    "OUTPUT: label rows — ids resolve appliedLabels on ad units (gam_get_ad_unit), companies, line items. " +
    "WHEN TO USE: resolving label ids→names, auditing competitive-exclusion or frequency-cap labels.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on label name."),
    include_inactive: z.boolean().optional().describe("Default false."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 100."),
    page_token: z.string().optional().describe("Continuation token from the previous page's next_page_token."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 100;
    const filter = and(
      (args.search as string | undefined) ? contains("displayName", args.search as string) : undefined,
      args.include_inactive ? undefined : cond("active", "=", true),
    );
    const { items, totalSize, exhausted, nextPageToken } = await restListAll<RestLabel>(
      `networks/${networkCode}/labels`,
      networkCode,
      "labels",
      { filter: filter || undefined, maxItems: limit, pageToken: args.page_token as string | undefined },
    );
    const rows = items.map((l) => ({
      id: idFromResourceName(l.name),
      name: l.displayName,
      description: l.description || undefined,
      types: l.types ?? [],
      active: l.active ?? true,
    }));
    return {
      networkCode,
      ...(args.include_inactive ? {} : { defaults_applied: ["include_inactive not set → active labels only"] }),
      ...page(rows, { limit, total: totalSize, hasMore: !exhausted }),
      ...(nextPageToken ? { next_page_token: nextPageToken } : {}),
    };
  },
});
