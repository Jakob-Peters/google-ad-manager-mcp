import { z } from "zod";
import { idFromResourceName, restGet } from "../gam/rest/client.js";
import { and, cond, contains, or } from "../gam/rest/filter.js";
import { capped, moneyFromRest, type Money } from "../gam/shape.js";
import { summarizeTargeting } from "./diagnose.js";
import { defineRestListTool } from "./rest-list.js";

/**
 * gam_pricing_rules — unified pricing rules (floors / target CPMs) over REST
 * (networks.pricingRules, new in rev 20261203; before this the UI's pricing
 * rules had no API at all).
 *
 * Neutral by design: the rows say what GAM has configured — floor type, CPM,
 * which candidates a subrule selects and which inventory the rule targets.
 * Whether a floor is "too low" is a judgement for the caller.
 */

type RawSize = { width?: number; height?: number; sizeType?: string };
type BidderSet = { allSelected?: boolean; bidders?: string[] };

interface RawSubrule {
  id?: string;
  cpmThresholdType?: string;
  cpmThreshold?: unknown;
  updateTime?: string;
  candidateSelector?: {
    sizeSelector?: { targeted?: boolean; sizes?: RawSize[] };
    demandSelector?: {
      remnantLineItemsSelected?: boolean;
      googleDemandTypes?: string[];
      authorizedBuyers?: BidderSet;
      openBidders?: BidderSet;
      sdkBidders?: BidderSet;
      headerBiddingBidders?: BidderSet;
    };
    advertiserBrandSelectors?: Array<{ exchangeAdvertiser?: string; exchangeBrand?: string }>;
    categorySelector?: Record<string, string[] | boolean | undefined>;
    creativeFormatSelector?: Record<string, unknown>;
    skippabilitySelector?: Record<string, unknown>;
    durationSelector?: Record<string, unknown>;
  };
}

interface RawPricingRule {
  name?: string;
  displayName?: string;
  status?: string;
  targeting?: {
    inventoryTargeting?: {
      targetedAdUnits?: Array<{ adUnit?: string; includeDescendants?: boolean }>;
      excludedAdUnits?: Array<{ adUnit?: string; includeDescendants?: boolean }>;
      targetedPlacements?: string[];
    };
    [dimension: string]: unknown;
  };
  pricingSubrules?: RawSubrule[];
}

const sizeText = (s: RawSize) => (s.width !== undefined && s.height !== undefined ? `${s.width}x${s.height}` : "?");
const nonEmpty = (v: unknown) => v !== undefined && v !== null && (typeof v !== "object" || Object.keys(v as object).length > 0);

function bidders(set: BidderSet | undefined): string[] | "ALL" | undefined {
  if (!set) return undefined;
  if (set.allSelected) return "ALL";
  return set.bidders?.length ? set.bidders.map((b) => idFromResourceName(b) ?? b) : undefined;
}

export function shapeSubrule(s: RawSubrule): Record<string, unknown> {
  const c = s.candidateSelector ?? {};
  const appliesTo: Record<string, unknown> = {};

  // targeted:true with no list = every size. With a list, only an explicit targeted:true means
  // "these sizes": proto3 JSON OMITS false, so an absent flag is the EXCLUSION case.
  if (c.sizeSelector?.sizes?.length) {
    appliesTo[c.sizeSelector.targeted === true ? "sizes" : "sizesExcept"] = c.sizeSelector.sizes.map(sizeText);
  }

  const d = c.demandSelector;
  if (d) {
    const demand: Record<string, unknown> = {};
    if (d.googleDemandTypes?.length) demand.googleDemandTypes = d.googleDemandTypes;
    for (const [k, v] of Object.entries({ authorizedBuyers: d.authorizedBuyers, openBidders: d.openBidders, sdkBidders: d.sdkBidders, headerBiddingBidders: d.headerBiddingBidders })) {
      const b = bidders(v);
      if (b) demand[k] = b;
    }
    if (d.remnantLineItemsSelected) demand.remnantLineItems = true;
    // nothing selected in the demand selector = the rule does not narrow by demand
    if (Object.keys(demand).length) appliesTo.demand = demand;
  }

  if (c.advertiserBrandSelectors?.length) {
    appliesTo.exchangeAdvertisers = c.advertiserBrandSelectors.map((a) => ({
      ...(a.exchangeAdvertiser ? { advertiserId: idFromResourceName(a.exchangeAdvertiser) } : {}),
      ...(a.exchangeBrand ? { brandId: idFromResourceName(a.exchangeBrand) } : {}),
    }));
  }
  if (nonEmpty(c.categorySelector)) {
    appliesTo.categories = Object.fromEntries(
      Object.entries(c.categorySelector!).map(([k, v]) => [k, Array.isArray(v) ? v.map((x) => idFromResourceName(x) ?? x) : v]),
    );
  }
  for (const k of ["creativeFormatSelector", "skippabilitySelector", "durationSelector"] as const) {
    if (nonEmpty(c[k])) appliesTo[k.replace(/Selector$/, "")] = c[k];
  }

  return {
    id: s.id,
    type: s.cpmThresholdType,
    cpm: moneyFromRest(s.cpmThreshold) as Money | undefined,
    appliesTo: Object.keys(appliesTo).length ? appliesTo : "all candidates",
    ...(s.updateTime ? { priceLastChanged: s.updateTime } : {}),
  };
}

const AD_UNIT_SAMPLE = 10;
const VALUE_SAMPLE = 20;

interface CustomTargeting {
  customTargetingClauses?: Array<{
    customTargetingLiterals?: Array<{ customTargetingKey?: string; negative?: boolean; customTargetingValues?: string[] }>;
    audienceSegmentTargetings?: unknown[];
    cmsMetadataTargetings?: unknown[];
  }>;
}
interface DeviceCategories {
  targetedCategories?: string[];
  excludedCategories?: string[];
}
/** Ids until `nameTargeting` swaps in the names. */
interface KeyValueCondition {
  key?: string;
  is: "any of" | "none of";
  values: string[];
  valuesTotal?: number;
}
interface ReadableTargeting {
  keyValues?: { anyOf: Array<{ allOf: KeyValueCondition[]; audienceSegments?: number; cmsMetadata?: number }> };
  devices?: { targeted?: string[]; excluded?: string[] };
  [dimension: string]: unknown;
}

const ids = (list: string[] | undefined) => (list ?? []).map((v) => idFromResourceName(v) ?? v);

/** Key-values and devices spelled out (they decide what the rule covers); every other dimension as counts. */
function readableTargeting(targeting: Record<string, unknown>, full: boolean): ReadableTargeting {
  const { customTargeting, technologyTargeting, requestPlatformTargeting, ...rest } = targeting as {
    requestPlatformTargeting?: { requestPlatforms?: string[] };
    customTargeting?: CustomTargeting;
    technologyTargeting?: { deviceCategoryTargeting?: DeviceCategories };
  };
  const { deviceCategoryTargeting: device, ...otherTechnology } = technologyTargeting ?? {};
  return {
    ...(customTargeting?.customTargetingClauses?.length
      ? {
          keyValues: {
            anyOf: customTargeting.customTargetingClauses.map((c) => ({
              allOf: (c.customTargetingLiterals ?? []).map((l) => {
                const all = ids(l.customTargetingValues);
                const shown = full ? { items: all, truncated: false } : capped(all, VALUE_SAMPLE, "values");
                return {
                  key: idFromResourceName(l.customTargetingKey),
                  is: l.negative ? ("none of" as const) : ("any of" as const),
                  values: shown.items,
                  ...(shown.truncated ? { valuesTotal: all.length } : {}),
                };
              }),
              ...(c.audienceSegmentTargetings?.length ? { audienceSegments: c.audienceSegmentTargetings.length } : {}),
              ...(c.cmsMetadataTargetings?.length ? { cmsMetadata: c.cmsMetadataTargetings.length } : {}),
            })),
          },
        }
      : {}),
    ...(device
      ? {
          devices: {
            ...(device.targetedCategories?.length ? { targeted: ids(device.targetedCategories) } : {}),
            ...(device.excludedCategories?.length ? { excluded: ids(device.excludedCategories) } : {}),
          },
        }
      : {}),
    ...(requestPlatformTargeting?.requestPlatforms?.length ? { platforms: requestPlatformTargeting.requestPlatforms } : {}),
    ...summarizeTargeting({ ...rest, ...(Object.keys(otherTechnology).length ? { technologyTargeting: otherTechnology } : {}) }),
  };
}

type Named = { name?: string; adTagName?: string; displayName?: string };

/** id → name for a set of ids, 50 to a request. A failed lookup leaves ids, it never fails the tool. */
async function namesOf(networkCode: string, collection: string, wanted: Set<string>): Promise<Map<string, string>> {
  const all = [...wanted];
  const chunks = Array.from({ length: Math.ceil(all.length / 50) }, (_, i) => all.filter((_, j) => Math.floor(j / 50) === i));
  const pages = await Promise.all(
    chunks.map((chunk) =>
      restGet(`networks/${networkCode}/${collection}`, networkCode, {
        filter: or(...chunk.map((id) => cond("name", "=", `networks/${networkCode}/${collection}/${id}`))),
        pageSize: 50,
      }).catch(() => ({})),
    ),
  );
  return new Map(
    pages
      .flatMap((p) => (p as Record<string, Named[]>)[collection] ?? [])
      .map((n) => [idFromResourceName(n.name)!, n.adTagName || n.displayName || idFromResourceName(n.name)!]),
  );
}

async function nameTargeting(rows: Array<Record<string, unknown>>, networkCode: string): Promise<void> {
  const targetings = rows.map((r) => r.otherTargeting as ReadableTargeting | undefined).filter((t) => t !== undefined);
  const conditions = targetings.flatMap((t) => t.keyValues?.anyOf ?? []).flatMap((c) => c.allOf);
  const devices = targetings.flatMap((t) => (t.devices ? [t.devices] : []));
  const [keys, values, categories] = await Promise.all([
    namesOf(networkCode, "customTargetingKeys", new Set(conditions.flatMap((c) => (c.key ? [c.key] : [])))),
    namesOf(networkCode, "customTargetingValues", new Set(conditions.flatMap((c) => c.values))),
    namesOf(networkCode, "deviceCategories", new Set(devices.flatMap((d) => [...(d.targeted ?? []), ...(d.excluded ?? [])]))),
  ]);
  for (const c of conditions) {
    c.key = keys.get(c.key ?? "") ?? c.key;
    c.values = c.values.map((v) => values.get(v) ?? v);
  }
  for (const d of devices) {
    if (d.targeted) d.targeted = d.targeted.map((v) => categories.get(v) ?? v);
    if (d.excluded) d.excluded = d.excluded.map((v) => categories.get(v) ?? v);
  }
}

export function shapePricingRule(raw: RawPricingRule, fullInventory = false): Record<string, unknown> {
  const inv = raw.targeting?.inventoryTargeting;
  const unit = (u: { adUnit?: string; includeDescendants?: boolean }) => ({ id: idFromResourceName(u.adUnit), descendants: u.includeDescendants === true });
  // RON rules target 100+ ad units — listing them all turns 5 rules into ~10k tokens. Show a capped
  // sample with the true count; full_inventory=true (or one rule via search) returns everything.
  const cap = (list: Array<{ adUnit?: string; includeDescendants?: boolean }> | undefined) => {
    const all = (list ?? []).map(unit);
    return fullInventory || all.length <= AD_UNIT_SAMPLE ? { items: all } : { items: all.slice(0, AD_UNIT_SAMPLE), total: all.length };
  };
  const { inventoryTargeting: _inv, ...otherTargeting } = raw.targeting ?? {};
  return {
    id: idFromResourceName(raw.name),
    name: raw.displayName,
    status: raw.status,
    subrules: (raw.pricingSubrules ?? []).map(shapeSubrule),
    inventory: inv
      ? (() => {
          const targeted = cap(inv.targetedAdUnits);
          const excluded = cap(inv.excludedAdUnits);
          return {
            targetedAdUnits: targeted.items,
            ...(targeted.total ? { targetedAdUnitsTotal: targeted.total, targetedAdUnitsTruncated: true } : {}),
            excludedAdUnits: excluded.items,
            ...(excluded.total ? { excludedAdUnitsTotal: excluded.total, excludedAdUnitsTruncated: true } : {}),
            targetedPlacementIds: (inv.targetedPlacements ?? []).map(idFromResourceName),
          };
        })()
      : "no inventory targeting (whole network)",
    ...(Object.keys(otherTargeting).length ? { otherTargeting: readableTargeting(otherTargeting, fullInventory) } : {}),
  };
}

export const pricingRulesTool = defineRestListTool<RawPricingRule, Record<string, unknown>>({
  name: "gam_pricing_rules",
  description:
    "MODE: read-only. UI: **Inventory → Pricing rules** (unified pricing rules). The network's floor / target-CPM rules: per rule — " +
    "name, status, and per subrule the threshold TYPE (FLOOR / TARGET / OPTIMIZED) and CPM (converted to currency) plus what it " +
    "applies to (sizes, demand channels — Google demand, Authorized Buyers, Open Bidding, SDK and header-bidding bidders, remnant " +
    "line items — exchange advertisers/brands, ad categories, format/skippability/duration); and the inventory the rule targets " +
    "(targeted/excluded ad unit ids with descendant flag — the first 10 per rule plus the total; full_inventory=true for all — and " +
    "placement ids); key-value targeting by name (keyValues.anyOf = alternatives, allOf = conditions that must all hold; the first " +
    `${VALUE_SAMPLE} values per condition, all with full_inventory) and device categories by name, other dimensions as counts. ` +
    "Default: ACTIVE rules only. OUTPUT: rule rows. WHEN TO USE: 'what is the floor on X', floor audits, 'which rule applies to " +
    "this size/buyer'. Resolve ad unit ids with gam_get_ad_unit; floors on individual private-auction deals (and whether a deal is " +
    "exempt from these rules) live on gam_private_auctions.",
  resource: "pricingRules",
  inputSchema: {
    status: z.enum(["ACTIVE", "INACTIVE", "ARCHIVED", "ANY"]).optional().describe("Default ACTIVE."),
    search: z.string().optional().describe("Substring match on rule name."),
    full_inventory: z
      .boolean()
      .optional()
      .describe(`List EVERY targeted/excluded ad unit id and key-value (default: first ${AD_UNIT_SAMPLE} ad units and ${VALUE_SAMPLE} values + the totals).`),
  },
  filter: ({ args }) => {
    const status = (args.status as string | undefined) ?? "ACTIVE";
    return and(status === "ANY" ? undefined : cond("status", "=", status), args.search ? contains("displayName", args.search as string) : undefined);
  },
  extra: (_rows, { args }) => ({
    status: (args.status as string | undefined) ?? "ACTIVE",
    ...(args.status ? {} : { defaults_applied: ["status not given → ACTIVE rules only (pass status=ANY to include inactive/archived)"] }),
  }),
  row: (raw, { args }) => shapePricingRule(raw, args.full_inventory === true),
  enrich: async (rows, { networkCode }) => {
    await nameTargeting(rows, networkCode);
    return rows;
  },
});
