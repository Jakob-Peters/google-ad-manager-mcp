import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { soapCall, child, children, num, text, first, soapDateTimeNode } from "../gam/soap/client.js";
import { statementXml, MAX_PAGE_SIZE, type BindValue } from "../gam/soap/statement.js";
import { moneyFromMicros, page, type Money } from "../gam/shape.js";
import { defineTool } from "./registry.js";

/**
 * H1 gam_find_proposals · H2 gam_get_proposal — SOAP ProposalService +
 * ProposalLineItemService (proposals are absent from the REST API).
 */

const PROPOSAL_STATUS = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED"] as const;

interface ProposalRow {
  id?: number;
  name?: string;
  isProgrammatic?: boolean | undefined;
  status?: string;
  negotiationStatus?: string;
  isSold?: boolean;
  isArchived?: boolean;
  orderId?: number;
  advertiserId?: number;
  agencyIds?: number[];
  startTime?: string;
  endTime?: string;
  currencyCode?: string;
  primaryTraffickerId?: number;
  primarySalespersonId?: number;
  salesPlannerIds?: number[];
  lastModified?: string;
}

function soapBool(record: Record<string, unknown>, name: string): boolean | undefined {
  const raw = text(record, name);
  return raw === undefined ? undefined : raw === "true";
}

function shapeProposal(record: Record<string, unknown>): ProposalRow {
  const advertiser = first<Record<string, unknown>>(record.advertiser);
  const marketplace = first<Record<string, unknown>>(record.marketplaceInfo);
  const salesperson = first<Record<string, unknown>>(record.primarySalesperson);
  const orderId = num(record, "dfpOrderId");
  return {
    id: num(record, "id"),
    name: text(record, "name"),
    isProgrammatic: soapBool(record, "isProgrammatic"),
    status: text(record, "status"),
    negotiationStatus: marketplace ? text(marketplace, "negotiationStatus") : undefined,
    isSold: soapBool(record, "isSold"),
    isArchived: soapBool(record, "isArchived"),
    ...(orderId !== undefined && orderId > 0 ? { orderId } : {}),
    advertiserId: advertiser ? num(advertiser, "companyId") : undefined,
    agencyIds: children(record, "agencies")
      .map((a) => num(a, "companyId"))
      .filter((id): id is number => id !== undefined),
    startTime: soapDateTimeNode(first(record.startDateTime)),
    endTime: soapDateTimeNode(first(record.endDateTime)),
    currencyCode: text(record, "currencyCode"),
    primaryTraffickerId: num(record, "primaryTraffickerId"),
    primarySalespersonId: salesperson ? num(salesperson, "userId") : undefined,
    salesPlannerIds: children<unknown>(record, "salesPlannerIds")
      .map((n) => Number(typeof n === "string" ? n : ((n as Record<string, unknown>)?.["_"] ?? NaN)))
      .filter(Number.isFinite),
    lastModified: soapDateTimeNode(first(record.lastModifiedDateTime)),
  };
}

async function fetchProposals(
  networkCode: string,
  spec: { where?: string; values?: Record<string, BindValue>; limit: number; offset?: number },
): Promise<{ rows: ProposalRow[]; total?: number }> {
  const result = await soapCall({
    service: "ProposalService",
    method: "getProposalsByStatement",
    bodyXml: `<filterStatement>${statementXml({
      where: spec.where,
      orderBy: "id DESC",
      limit: spec.limit,
      offset: spec.offset,
      values: spec.values,
    })}</filterStatement>`,
    networkCode,
  });
  const rval = child(result.response, "rval");
  return {
    rows: children(rval, "results").map((r) => shapeProposal(r)),
    total: num(rval, "totalResultSetSize"),
  };
}

export const findProposalsTool = defineTool({
  name: "gam_find_proposals",
  description:
    "MODE: read-only. UI: **Sales → Proposals**. Search proposals (sales agreements, incl. programmatic/Marketplace deals): id, name, " +
    "programmatic flag, status (DRAFT/PENDING_APPROVAL/APPROVED/REJECTED), Marketplace negotiation status, " +
    "sold flag, linked GAM order id, advertiser/agency company ids, flight, currency. " +
    "OUTPUT: proposal rows. WHEN TO USE: 'open proposals with buyer X', deal-pipeline questions, finding the " +
    "proposal behind an order. Full detail + proposal line items: gam_get_proposal.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on proposal name."),
    status: z.enum(PROPOSAL_STATUS).optional(),
    programmatic_only: z.boolean().optional().describe("Only programmatic (Marketplace) proposals."),
    include_archived: z.boolean().optional().describe("Default false."),
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional().describe("Default 50."),
    offset: z.number().int().min(0).optional(),
    network_code: z.string().optional(),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 50;
    const offset = (args.offset as number | undefined) ?? 0;

    const conditions: string[] = [];
    const values: Record<string, BindValue> = {};
    if (args.search) {
      conditions.push("name LIKE :search");
      values.search = `%${args.search as string}%`;
    }
    if (args.status) {
      conditions.push("status = :status");
      values.status = args.status as string;
    }
    if (args.programmatic_only) {
      conditions.push("isProgrammatic = :isProgrammatic");
      values.isProgrammatic = true;
    }
    if (!args.include_archived) {
      conditions.push("isArchived = :isArchived");
      values.isArchived = false;
    }

    const { rows, total } = await fetchProposals(networkCode, {
      where: conditions.join(" AND ") || undefined,
      values,
      limit: Math.min(limit + 1, MAX_PAGE_SIZE),
      offset,
    });
    return { networkCode, ...page(rows, { limit, offset, total }) };
  },
});

interface ProposalLineItemRow {
  id?: number;
  name?: string;
  computedStatus?: string;
  lineItemType?: string;
  rateType?: string;
  netRate?: Money;
  netCost?: Money;
  goal?: { units?: number; unitType?: string; goalType?: string };
  startTime?: string;
  endTime?: string;
  lineItemId?: number;
  isSold?: boolean;
  isArchived?: boolean;
  reservationStatus?: string;
  estimatedMinimumImpressions?: number;
}

function soapMoney(node: unknown): Money | undefined {
  const money = first<Record<string, unknown>>(node);
  if (!money) return undefined;
  return moneyFromMicros(text(money, "currencyCode"), text(money, "microAmount"));
}

export const getProposalTool = defineTool({
  name: "gam_get_proposal",
  description:
    "MODE: read-only. UI: **Sales → Proposals / Proposal line items**. ONE proposal in full: header (status, negotiation status, advertiser/agencies, salespeople/" +
    "trafficker ids, flight, currency, sold/archived) PLUS its PROPOSAL LINE ITEMS — per line: computed status, " +
    "type, rate type, NET RATE + NET COST (converted to currency), goal, flight, linked GAM line item id, " +
    "reservation status. OUTPUT: proposal + proposalLineItems. " +
    "WHEN TO USE: deal detail, 'what's in proposal X and what does it cost', mapping proposal lines to delivering " +
    "line items (lineItemId → gam_get_line_item / gam_check_pacing).",
  inputSchema: {
    proposal_id: z.string().regex(/^\d+$/).describe("The proposal id (gam_find_proposals)."),
    network_code: z.string().optional(),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const proposalId = Number(args.proposal_id as string);

    const { rows } = await fetchProposals(networkCode, {
      where: "id = :id",
      values: { id: proposalId },
      limit: 1,
    });
    const proposal = rows[0];
    if (!proposal) throw new Error(`Proposal ${args.proposal_id} not found`);

    const result = await soapCall({
      service: "ProposalLineItemService",
      method: "getProposalLineItemsByStatement",
      bodyXml: `<filterStatement>${statementXml({
        where: "proposalId = :proposalId",
        limit: MAX_PAGE_SIZE,
        values: { proposalId },
      })}</filterStatement>`,
      networkCode,
    });
    const rval = child(result.response, "rval");
    const total = num(rval, "totalResultSetSize");
    const lines: ProposalLineItemRow[] = children(rval, "results").map((r) => {
      const record = r as Record<string, unknown>;
      const goal = first<Record<string, unknown>>(record.goal);
      const lineItemId = num(record, "dfpLineItemId");
      return {
        id: num(record, "id"),
        name: text(record, "name"),
        computedStatus: text(record, "computedStatus"),
        lineItemType: text(record, "lineItemType"),
        rateType: text(record, "rateType"),
        netRate: soapMoney(record.netRate),
        netCost: soapMoney(record.netCost),
        goal: goal
          ? { units: num(goal, "units"), unitType: text(goal, "unitType"), goalType: text(goal, "goalType") }
          : undefined,
        startTime: soapDateTimeNode(first(record.startDateTime)),
        endTime: soapDateTimeNode(first(record.endDateTime)),
        ...(lineItemId !== undefined && lineItemId > 0 ? { lineItemId } : {}),
        isSold: soapBool(record, "isSold"),
        isArchived: soapBool(record, "isArchived"),
        reservationStatus: text(record, "reservationStatus"),
        estimatedMinimumImpressions: num(record, "estimatedMinimumImpressions"),
      };
    });

    return {
      networkCode,
      proposal,
      proposalLineItemCount: lines.length,
      ...(total !== undefined && total > lines.length ? { note: `proposal has ${total} lines — first ${lines.length} shown` } : {}),
      proposalLineItems: lines,
    };
  },
});
