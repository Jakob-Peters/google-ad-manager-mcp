import { z } from "zod";
import { idFromResourceName, restListAll } from "../gam/rest/client.js";
import { and, cond, contains, inList } from "../gam/rest/filter.js";
import { moneyFromRest, type Money } from "../gam/shape.js";
import { defineRestListTool } from "./rest-list.js";
import { shapeCreative, type RawCreative } from "./creatives-lica.js";

/**
 * J1 gam_find_creatives — network-wide creative search.
 * J3 gam_yield_groups — yield groups + ad sources, and the yield partners behind them.
 * Both REST since rev 20261203 (were SOAP CreativeService / YieldGroupService).
 */

export const findCreativesTool = defineRestListTool<RawCreative, ReturnType<typeof shapeCreative>>({
  name: "gam_find_creatives",
  description:
    "MODE: read-only. UI: **Delivery → Creatives**. Search creatives network-wide: by name substring, advertiser, specific ids, or exact " +
    "size. OUTPUT: creative rows — id, name, type (ImageCreative/ThirdPartyCreative/Html5Creative/…), size, " +
    "advertiser id, click-through destination URL (where the type has one), standalone preview URL, last modified; newest first. " +
    "WHEN TO USE: 'find the creative called X', 'all creatives for advertiser Y', size audits. " +
    "Creatives ON a specific line item (incl. per-creative delivery and preview-on-page) live on gam_line_item_creatives.",
  resource: "creatives",
  inputSchema: {
    search: z.string().optional().describe("Substring match on creative name."),
    advertiser_id: z.string().regex(/^\d+$/).optional().describe("Only this advertiser's (gam_companies or gam_find_advertiser)."),
    creative_ids: z.array(z.string().regex(/^\d+$/)).max(50).optional().describe("Fetch these creative ids (up to 50)."),
    size: z
      .string()
      .regex(/^\d+x\d+$/)
      .optional()
      .describe('Exact creative size, e.g. "970x250".'),
  },
  filter: ({ networkCode, args }) => {
    const n = `networks/${networkCode}`;
    const [width, height] = args.size ? (args.size as string).split("x").map(Number) : [];
    return and(
      args.search ? contains("displayName", args.search as string) : undefined,
      args.advertiser_id ? cond("advertiser", "=", `${n}/companies/${args.advertiser_id as string}`) : undefined,
      (args.creative_ids as string[] | undefined)?.length
        ? inList("name", (args.creative_ids as string[]).map((id) => `${n}/creatives/${id}`))
        : undefined,
      width !== undefined ? and(cond("size.width", "=", width), cond("size.height", "=", height!)) : undefined,
    );
  },
  orderBy: () => "updateTime desc",
  row: (raw) => shapeCreative(raw),
});

// ---------- yield groups ----------

interface RawAdSource {
  adSourceId?: string;
  company?: string;
  status?: string;
  manualCpm?: unknown;
  overrideDynamicCpm?: boolean;
  openBiddingSettings?: { integrationType?: string };
  sdkMediationSettings?: { integrationType?: string; platform?: string };
}

interface RawYieldGroup {
  name?: string;
  displayName?: string;
  status?: string;
  adSources?: RawAdSource[];
  targeting?: {
    requestFormatTargeting?: Record<string, boolean>;
    requestPlatformTargeting?: { requestPlatforms?: string[] };
    inventoryTargeting?: { targetedAdUnits?: unknown[]; excludedAdUnits?: unknown[]; targetedPlacements?: unknown[] };
  };
}

interface RawYieldPartner {
  name?: string;
  displayName?: string;
  company?: string;
  settings?: Array<{ environment?: string; format?: string; status?: string; platform?: string; integrationType?: string }>;
}

/** requestFormatTargeting carries the format as flags: { bannerEnabled: true } → BANNER. */
export function formatsOf(flags: Record<string, boolean> | undefined, want = true): string[] {
  // each flag is true = include, false = EXCLUDE, unset = neither (discovery doc)
  return Object.entries(flags ?? {})
    .filter(([, on]) => on === want)
    .map(([k]) =>
      k
        .replace(/Enabled$/, "")
        .replace(/([a-z])([A-Z])/g, "$1_$2")
        .toUpperCase(),
    );
}

interface YieldRow {
  id?: string;
  name?: string;
  status?: string;
  formats?: string[];
  excludedFormats?: string[];
  platforms?: string[];
  inventoryTargeting?: { targetedAdUnits: number; excludedAdUnits: number; targetedPlacements: number };
  adSources?: Array<{
    adSourceId?: string;
    companyId?: string;
    partnerName?: string;
    status?: string;
    integrationType?: string;
    manualCpm?: Money;
    overrideDynamicCpm: boolean;
  }>;
  companyId?: string;
  integrationTypes?: string[];
  activeFormatsByEnvironment?: Record<string, string[]>;
  deprecatedSettings?: number;
}

export const yieldGroupsTool = defineRestListTool<RawYieldGroup & RawYieldPartner, YieldRow>({
  name: "gam_yield_groups",
  description:
    "MODE: read-only. UI: **Delivery → Yield groups** / **Admin → Yield partners**. kind=groups (default): the network's yield groups " +
    "(Open Bidding / SDK mediation) — id, name, status, format(s) (BANNER/INSTREAM_VIDEO/NATIVE_ADVANCED/INTERSTITIAL/…), " +
    "request platform(s) (BROWSER/MOBILE_APP/VIDEO_PLAYER), inventory-targeting counts, and each group's AD SOURCES with the " +
    "PARTNER NAME already resolved, integration type, status, manual CPM (converted) and dynamic-CPM override flag. " +
    "kind=partners: the yield partners themselves — name, company id, integration types, and the ACTIVE formats per environment (WEB, MOBILE/ANDROID, VIDEO_VAST, …). " +
    "OUTPUT: rows per kind. WHEN TO USE: 'which bidders run in Open Bidding on web', mediation/open-bidding setup audits, manual-CPM reviews. " +
    "Floors that apply to these partners live in gam_pricing_rules.",
  inputSchema: {
    kind: z.enum(["groups", "partners"]).optional().describe("Default groups."),
    search: z.string().optional().describe("Substring match on the group/partner name."),
  },
  resource: ({ args }) => ((args.kind as string | undefined) === "partners" ? "yieldPartners" : "yieldGroups"),
  filter: ({ args }) => (args.search ? contains("displayName", args.search as string) : undefined),
  row: (raw, { args }) => {
    if ((args.kind as string | undefined) === "partners") {
      // raw settings run to dozens of rows per partner (format × environment × platform) — fold them
      const active = (raw.settings ?? []).filter((x) => x.status === "ACTIVE");
      const byEnv: Record<string, string[]> = {};
      for (const x of active) {
        const env = x.platform ? `${x.environment}/${x.platform}` : (x.environment ?? "?");
        if (x.format && !(byEnv[env] ??= []).includes(x.format)) byEnv[env]!.push(x.format);
      }
      const deprecated = (raw.settings ?? []).length - active.length;
      return {
        id: idFromResourceName(raw.name),
        name: raw.displayName,
        companyId: idFromResourceName(raw.company),
        integrationTypes: [...new Set(active.map((x) => x.integrationType).filter((t): t is string => Boolean(t)))],
        activeFormatsByEnvironment: byEnv,
        ...(deprecated > 0 ? { deprecatedSettings: deprecated } : {}),
      };
    }
    const inv = raw.targeting?.inventoryTargeting;
    return {
      id: idFromResourceName(raw.name),
      name: raw.displayName,
      status: raw.status,
      formats: formatsOf(raw.targeting?.requestFormatTargeting),
      ...(formatsOf(raw.targeting?.requestFormatTargeting, false).length
        ? { excludedFormats: formatsOf(raw.targeting?.requestFormatTargeting, false) }
        : {}),
      platforms: raw.targeting?.requestPlatformTargeting?.requestPlatforms ?? [],
      // ad units alone would misread a placement-targeted group as run-of-network
      inventoryTargeting: {
        targetedAdUnits: inv?.targetedAdUnits?.length ?? 0,
        excludedAdUnits: inv?.excludedAdUnits?.length ?? 0,
        targetedPlacements: inv?.targetedPlacements?.length ?? 0,
      },
      adSources: (raw.adSources ?? []).map((s) => ({
        adSourceId: s.adSourceId,
        companyId: idFromResourceName(s.company),
        status: s.status,
        integrationType: s.openBiddingSettings?.integrationType ?? s.sdkMediationSettings?.integrationType,
        manualCpm: moneyFromRest(s.manualCpm),
        overrideDynamicCpm: s.overrideDynamicCpm === true,
      })),
    };
  },
  // one extra (cheap) list call names every ad source's partner — saves the caller a gam_companies round trip per source
  enrich: async (rows, { networkCode, args }) => {
    if ((args.kind as string | undefined) === "partners" || !rows.some((r) => r.adSources?.length)) return rows;
    const { items } = await restListAll<RawYieldPartner>(`networks/${networkCode}/yieldPartners`, networkCode, "yieldPartners", { maxItems: 1000 });
    const names = new Map(items.map((p) => [idFromResourceName(p.company), p.displayName]));
    return rows.map((r) => ({ ...r, adSources: r.adSources?.map((s) => ({ ...s, partnerName: names.get(s.companyId) })) }));
  },
});
