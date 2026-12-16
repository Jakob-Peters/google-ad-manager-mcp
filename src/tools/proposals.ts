import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { idFromResourceName, restGet, restListAll } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
import { moneyFromRest, toNum, type Money } from "../gam/shape.js";
import { goalBlock, type GoalBlock } from "../gam/line-item-settings.js";
import { defineTool } from "./registry.js";
import { defineRestListTool } from "./rest-list.js";

/**
 * H1 gam_find_proposals · H2 gam_get_proposal — REST since rev 20261203 (were
 * SOAP ProposalService + ProposalLineItemService).
 *
 * REST has no proposal workflow `status` (SOAP's DRAFT/PENDING_APPROVAL/…); it
 * exposes sold/archived and the Marketplace negotiation status instead, so the
 * search filters on those.
 */

const NEGOTIATION_STATUS = [
  "SELLER_INITIATED",
  "BUYER_INITIATED",
  "AWAITING_SELLER_REVIEW",
  "AWAITING_BUYER_REVIEW",
  "SELLER_ACCEPTANCE_REQUESTED",
  "BUYER_ACCEPTANCE_REQUESTED",
  "FINALIZED",
  "CANCELLED",
] as const;

interface RawProposal {
  name?: string;
  displayName?: string;
  sold?: boolean;
  archived?: boolean;
  order?: string;
  advertiser?: string;
  agencies?: Array<{ company?: string; type?: string }>;
  startTime?: string;
  endTime?: string;
  currencyCode?: string;
  trafficker?: string;
  primarySalesperson?: string;
  salesPlannerUsers?: string[];
  updateTime?: string;
  supplyPath?: string;
  notes?: string;
  marketplaceInfo?: { negotiationStatus?: string; programmaticBuyer?: string; draftProposal?: boolean; newVersionFromBuyer?: boolean };
}

function shapeProposal(raw: RawProposal) {
  const m = raw.marketplaceInfo;
  return {
    id: idFromResourceName(raw.name),
    name: raw.displayName,
    // Marketplace info only exists on programmatic proposals
    isProgrammatic: Boolean(m),
    negotiationStatus: m?.negotiationStatus,
    ...(m?.draftProposal ? { hasUnsentDraft: true } : {}),
    ...(m?.newVersionFromBuyer ? { newVersionFromBuyer: true } : {}),
    programmaticBuyerId: idFromResourceName(m?.programmaticBuyer),
    supplyPath: raw.supplyPath,
    isSold: raw.sold === true,
    isArchived: raw.archived === true,
    orderId: idFromResourceName(raw.order),
    advertiserId: idFromResourceName(raw.advertiser),
    agencies: (raw.agencies ?? []).map((a) => ({ companyId: idFromResourceName(a.company), type: a.type })),
    startTime: raw.startTime,
    endTime: raw.endTime,
    currencyCode: raw.currencyCode,
    traffickerId: idFromResourceName(raw.trafficker),
    primarySalespersonId: idFromResourceName(raw.primarySalesperson),
    salesPlannerIds: (raw.salesPlannerUsers ?? []).map(idFromResourceName),
    lastModified: raw.updateTime,
  };
}

export const findProposalsTool = defineRestListTool<RawProposal, ReturnType<typeof shapeProposal>>({
  name: "gam_find_proposals",
  description:
    "MODE: read-only. UI: **Sales → Proposals**. Search proposals (sales agreements, incl. programmatic/Marketplace deals): id, name, " +
    "programmatic flag, Marketplace negotiation status (SELLER_INITIATED/AWAITING_BUYER_REVIEW/FINALIZED/…), open-for-edit flag " +
    "(hasUnsentDraft: seller has the proposal open for local edits; buyer updates are held), new-buyer-version flag, programmatic buyer id, supply path, sold/archived flags, linked GAM order id, advertiser + " +
    "agency company ids, flight, currency, trafficker/salesperson user ids; most recently changed first. " +
    "OUTPUT: proposal rows. WHEN TO USE: 'open proposals with buyer X', 'which deals are waiting on us', deal-pipeline questions, " +
    "finding the proposal behind an order. Full detail + proposal line items: gam_get_proposal.",
  resource: "proposals",
  inputSchema: {
    search: z.string().optional().describe("Substring match on proposal name."),
    negotiation_status: z.enum(NEGOTIATION_STATUS).optional().describe("Marketplace negotiation status (programmatic proposals only). Waiting on the seller: BUYER_INITIATED, AWAITING_SELLER_REVIEW, SELLER_ACCEPTANCE_REQUESTED. Waiting on the buyer: AWAITING_BUYER_REVIEW, BUYER_ACCEPTANCE_REQUESTED. SELLER_INITIATED = not yet sent to Marketplace. FINALIZED = accepted by both. CANCELLED."),
    sold: z.boolean().optional().describe("true = only sold proposals (the proposal's order is APPROVED or PAUSED); false = only unsold."),
    advertiser_id: z.string().regex(/^\d+$/).optional().describe("Only this advertiser's (gam_companies or gam_find_advertiser)."),
    include_archived: z.boolean().optional().describe("Default false."),
  },
  filter: ({ args, networkCode }) =>
    and(
      args.search ? contains("displayName", args.search as string) : undefined,
      args.negotiation_status ? cond("marketplaceInfo.negotiationStatus", "=", args.negotiation_status as string) : undefined,
      args.sold !== undefined ? cond("sold", "=", args.sold as boolean) : undefined,
      args.advertiser_id ? cond("advertiser", "=", `networks/${networkCode}/companies/${args.advertiser_id as string}`) : undefined,
      args.include_archived ? undefined : cond("archived", "=", false),
    ),
  orderBy: () => "updateTime desc",
  extra: (_rows, { args }) => (args.include_archived ? {} : { defaults_applied: ["include_archived not set → unarchived proposals only"] }),
  row: (raw) => shapeProposal(raw),
});

interface RawPli {
  name?: string;
  displayName?: string;
  computedStatus?: string;
  lineItemType?: string;
  costType?: string;
  netRate?: unknown;
  goal?: { units?: string; unitType?: string; goalType?: string };
  startTime?: string;
  endTime?: string;
  lineItem?: string;
  sold?: boolean;
  archived?: boolean;
  reservationStatus?: string;
  estimatedMinimumImpressions?: string;
  pauseRole?: string;
  pauseReason?: string;
  buyerPermissionType?: string;
  stats?: { lastSevenDayImpressions?: string[] };
}

/**
 * proposalLineItems.list 400s with Google's DEFAULT field mask ("invalid field
 * path: growbird_display_status", live 2026-12-06) — also with $fields=proposalLineItems.
 * Naming the fields explicitly works, so we always do.
 */
const PLI_FIELDS = [
  "name",
  "displayName",
  "computedStatus",
  "lineItemType",
  "costType",
  "netRate",
  "goal",
  "startTime",
  "endTime",
  "lineItem",
  "sold",
  "archived",
  "reservationStatus",
  "estimatedMinimumImpressions",
  "pauseRole",
  "pauseReason",
  "buyerPermissionType",
  "stats",
];

interface PliRow {
  id?: string;
  name?: string;
  computedStatus?: string;
  lineItemType?: string;
  costType?: string;
  netRate?: Money;
  goal?: Omit<GoalBlock, "type"> & { goalType?: string };
  startTime?: string;
  endTime?: string;
  lineItemId?: string;
  isSold: boolean;
  isArchived: boolean;
  reservationStatus?: string;
  estimatedMinimumImpressions?: number;
  pausedBy?: string;
  pauseReason?: string;
  buyerPermissionType?: string;
  impressionsLast7Days?: number[];
}

function shapePli(r: RawPli): PliRow {
  const { type: goalType, ...goalRest } = goalBlock(r.goal, r.lineItemType) ?? {};
  const goal = goalType ? { goalType, ...goalRest } : undefined;
  const last7 = (r.stats?.lastSevenDayImpressions ?? []).map((v) => toNum(v) ?? 0);
  return {
    id: idFromResourceName(r.name),
    name: r.displayName,
    computedStatus: r.computedStatus,
    lineItemType: r.lineItemType,
    costType: r.costType,
    netRate: moneyFromRest(r.netRate),
    goal,
    startTime: r.startTime,
    endTime: r.endTime,
    lineItemId: idFromResourceName(r.lineItem),
    isSold: r.sold === true,
    isArchived: r.archived === true,
    reservationStatus: r.reservationStatus,
    estimatedMinimumImpressions: toNum(r.estimatedMinimumImpressions),
    ...(r.pauseRole ? { pausedBy: r.pauseRole, pauseReason: r.pauseReason } : {}),
    buyerPermissionType: r.buyerPermissionType,
    ...(last7.length ? { impressionsLast7Days: last7 } : {}),
  };
}

const MAX_PLIS = 500;

export const getProposalTool = defineTool({
  name: "gam_get_proposal",
  description:
    "MODE: read-only. UI: **Sales → Proposals / Proposal line items**. ONE proposal in full: header (negotiation status, buyer, " +
    "advertiser/agencies, trafficker/salesperson ids, flight, currency, sold/archived, notes) PLUS its PROPOSAL LINE ITEMS — per " +
    "line: computed status, type, cost type, NET RATE (converted to currency), goal, flight, linked GAM line item id, reservation " +
    "status, who paused it and why, and impressions for each of the last 7 days (impressionsLast7Days, oldest first, last entry = yesterday). OUTPUT: proposal + proposalLineItems. " +
    "WHEN TO USE: deal detail, 'what's in proposal X and what does it cost', 'is this deal delivering', mapping proposal lines to " +
    "delivering line items (lineItemId → gam_get_line_item / gam_check_pacing).",
  inputSchema: {
    proposal_id: z.string().regex(/^\d+$/).describe("The proposal id (gam_find_proposals)."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const proposalName = `networks/${networkCode}/proposals/${args.proposal_id as string}`;

    const [raw, lines] = await Promise.all([
      restGet(proposalName, networkCode) as Promise<RawProposal>,
      restListAll<RawPli>(`networks/${networkCode}/proposalLineItems`, networkCode, "proposalLineItems", {
        filter: cond("proposal", "=", proposalName),
        maxItems: MAX_PLIS,
        params: { $fields: `nextPageToken,totalSize,${PLI_FIELDS.map((f) => `proposalLineItems.${f}`).join(",")}` },
      }),
    ]);

    const rows = lines.items.map(shapePli);
    return {
      networkCode,
      proposal: { ...shapeProposal(raw), ...(raw.notes ? { notes: raw.notes } : {}) },
      proposalLineItemCount: lines.totalSize ?? rows.length,
      ...(lines.exhausted ? {} : { note: `proposal has more than ${MAX_PLIS} lines — first ${rows.length} shown` }),
      proposalLineItems: rows,
    };
  },
});
