import { z } from "zod";
import { idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
import { defineRestListTool } from "./rest-list.js";

/**
 * V2-P1 gam_creative_config (UI: Delivery → Native, creative sets/wrappers)
 * · gam_programmatic_buyers (buyer identity behind deals)
 * · gam_ad_review_center (UI: Brand safety → Ad review centre, read-only).
 */

interface RestCreativeSet { name?: string; displayName?: string; masterCreative?: string; companionCreatives?: string[]; updateTime?: string }
interface RestCreativeWrapper {
  name?: string;
  label?: string;
  status?: string;
  ordering?: string;
  creativeWrapperType?: string;
  htmlHeader?: string;
  htmlFooter?: string;
  ampHeader?: string;
  ampFooter?: string;
  videoTrackingUrls?: unknown;
  headerCreative?: string;
  footerCreative?: string;
}
interface RestNativeStyle {
  name?: string;
  displayName?: string;
  status?: string;
  creativeTemplate?: string;
  size?: { width?: number; height?: number; sizeType?: string };
  targeting?: Record<string, unknown>;
  htmlSnippet?: string;
  cssSnippet?: string;
}

type CreativeConfigRaw = RestCreativeSet & RestCreativeWrapper & RestNativeStyle;

export const creativeConfigTool = defineRestListTool<CreativeConfigRaw, Record<string, unknown>>({
  name: "gam_creative_config",
  description:
    "MODE: read-only. Creative DELIVERY configuration. kind=native_styles (UI: **Delivery → Native**) — native " +
    "templates with size, creative template, targeting presence and whether HTML/CSS snippets are set; " +
    "kind=wrappers — creative wrappers (tracking HTML/AMP injected around creatives, their label, ordering and " +
    "type); kind=sets — creative sets pairing a master creative with companions (video companion setups). " +
    "OUTPUT: config rows. WHEN TO USE: 'why is extra tracking on this creative' (wrappers), native format " +
    "inventory, video master/companion pairings. The creatives themselves are on gam_find_creatives.",
  inputSchema: {
    kind: z.enum(["native_styles", "wrappers", "sets"]).optional().describe("Default native_styles."),
    search: z.string().optional().describe("Substring match on the display name (native styles and sets)."),
    status: z.string().optional().describe("Exact status filter, e.g. ACTIVE/INACTIVE."),
  },
  defaultLimit: 50,
  resource: (ctx) =>
    ctx.args.kind === "wrappers" ? "creativeWrappers" : ctx.args.kind === "sets" ? "creativeSets" : "nativeStyles",
  filter: (ctx) =>
    and(
      ctx.args.search && ctx.args.kind !== "wrappers" ? contains("displayName", ctx.args.search as string) : undefined,
      ctx.args.status && ctx.args.kind !== "sets" ? cond("status", "=", ctx.args.status as string) : undefined,
    ) || undefined,
  row: (raw, ctx) => {
    const kind = (ctx.args.kind as string | undefined) ?? "native_styles";
    const id = idFromResourceName(raw.name);
    if (kind === "sets") {
      return {
        id,
        name: raw.displayName,
        masterCreativeId: idFromResourceName(raw.masterCreative),
        companionCreativeIds: (raw.companionCreatives ?? []).map((c) => idFromResourceName(c)),
        updateTime: raw.updateTime,
      };
    }
    if (kind === "wrappers") {
      return {
        id,
        labelId: idFromResourceName(raw.label),
        status: raw.status,
        ordering: raw.ordering,
        wrapperType: raw.creativeWrapperType,
        has: {
          htmlHeader: Boolean(raw.htmlHeader),
          htmlFooter: Boolean(raw.htmlFooter),
          ampHeader: Boolean(raw.ampHeader),
          ampFooter: Boolean(raw.ampFooter),
          videoTracking: Boolean(raw.videoTrackingUrls),
        },
        headerCreativeId: idFromResourceName(raw.headerCreative),
        footerCreativeId: idFromResourceName(raw.footerCreative),
      };
    }
    return {
      id,
      name: raw.displayName,
      status: raw.status,
      creativeTemplateId: idFromResourceName(raw.creativeTemplate),
      size: raw.size?.width !== undefined ? `${raw.size.width}x${raw.size.height}` : undefined,
      sizeType: raw.size?.sizeType,
      targetingDimensions: raw.targeting ? Object.keys(raw.targeting) : [],
      has: { htmlSnippet: Boolean(raw.htmlSnippet), cssSnippet: Boolean(raw.cssSnippet) },
    };
  },
  extra: (_rows, ctx) => ({ kind: (ctx.args.kind as string | undefined) ?? "native_styles" }),
  ignoredInputs: (ctx) => [
    ...(ctx.args.search && ctx.args.kind === "wrappers" ? ["search (creative wrappers have no display name)"] : []),
    ...(ctx.args.status && ctx.args.kind === "sets" ? ["status"] : []),
  ],
});

interface RestProgrammaticBuyer {
  name?: string;
  displayName?: string;
  buyerAccountId?: string;
  parentAccountId?: string;
  partnerClientId?: string;
  agency?: boolean;
  preferredDealsEnabled?: boolean;
  programmaticGuaranteedEnabled?: boolean;
}
interface RestPartner {
  name?: string;
  displayName?: string;
  email?: string;
  phone?: string;
  externalId?: string;
  creditStatus?: string;
  comment?: string;
  updateTime?: string;
}

export const programmaticBuyersTool = defineRestListTool<RestProgrammaticBuyer & RestPartner, Record<string, unknown>>({
  name: "gam_programmatic_buyers",
  description:
    "MODE: read-only. Who is buying programmatically. kind=buyers lists PROGRAMMATIC BUYERS — buyer account id, " +
    "parent account, agency flag, and whether preferred deals / programmatic guaranteed are enabled for them " +
    "(UI: Delivery → **Bidders**, buyer side); kind=partners lists partner companies with credit status. " +
    "OUTPUT: buyer or partner rows. WHEN TO USE: resolving the buyerAccountId seen on private auction deals " +
    "(gam_private_auctions) and proposals (gam_find_proposals) to a real buyer name; deal-desk questions.",
  inputSchema: {
    kind: z.enum(["buyers", "partners"]).optional().describe("Default buyers."),
    search: z.string().optional().describe("Substring match on the display name."),
  },
  defaultLimit: 50,
  resource: (ctx) => (ctx.args.kind === "partners" ? "partners" : "programmaticBuyers"),
  filter: (ctx) => (ctx.args.search ? contains("displayName", ctx.args.search as string) : undefined),
  row: (raw, ctx) => {
    if (ctx.args.kind === "partners") {
      return {
        id: idFromResourceName(raw.name),
        name: raw.displayName,
        email: raw.email || undefined,
        phone: raw.phone || undefined,
        externalId: raw.externalId || undefined,
        creditStatus: raw.creditStatus,
        comment: raw.comment || undefined,
        updateTime: raw.updateTime,
      };
    }
    return {
      id: idFromResourceName(raw.name),
      name: raw.displayName,
      buyerAccountId: raw.buyerAccountId,
      parentAccountId: raw.parentAccountId || undefined,
      partnerClientId: raw.partnerClientId || undefined,
      agency: raw.agency ?? false,
      preferredDealsEnabled: raw.preferredDealsEnabled ?? false,
      programmaticGuaranteedEnabled: raw.programmaticGuaranteedEnabled ?? false,
    };
  },
  extra: (_rows, ctx) => ({ kind: (ctx.args.kind as string | undefined) ?? "buyers" }),
});

interface RestAdReviewCenterAd {
  name?: string;
  adReviewCenterAdId?: string;
  status?: string;
  manualReviewStatuses?: string[];
  productType?: string;
  previewUrl?: string;
}

/**
 * The web property is addressed by an ALIAS in the URL, and the alias is
 * lowerCamelCase — not the ExchangeSyndicationProduct enum spelling. Discovery:
 * networks/{code}/webProperties/{display|videoAndAudio|mobileApp|games}
 */
const PRODUCTS = ["DISPLAY", "MOBILE_APP", "VIDEO_AND_AUDIO", "GAMES"] as const;
const PRODUCT_ALIAS: Record<(typeof PRODUCTS)[number], string> = {
  DISPLAY: "display",
  MOBILE_APP: "mobileApp",
  VIDEO_AND_AUDIO: "videoAndAudio",
  GAMES: "games",
};

export const adReviewCenterTool = defineRestListTool<RestAdReviewCenterAd, Record<string, unknown>>({
  name: "gam_ad_review_center",
  description:
    "MODE: read-only. UI: **Brand safety → Ad review centre**. The ads that actually ran on our inventory and " +
    "their review state: ALLOWED / BLOCKED / UNREVIEWED, manual review statuses, product type and a preview " +
    "URL. Search by text on the ad or its destination URL, by buyer account, or by a time window. " +
    "OUTPUT: ad rows. WHEN TO USE: brand-safety questions — 'what ran on our sites', 'is this advertiser " +
    "blocked', reviewing what needs a decision. READ-ONLY: allowing or blocking an ad is a write and is not " +
    "exposed by this server.",
  inputSchema: {
    product: z.enum(PRODUCTS).optional().describe("Which web property to search. Default DISPLAY."),
    status: z.enum(["ALLOWED", "BLOCKED", "UNREVIEWED"]).optional(),
    search_text: z.string().optional().describe("Match text on the ad or in its destination URL."),
    buyer_account_id: z.string().optional(),
    start_time: z.string().optional().describe("RFC3339 lower bound, e.g. 2026-08-01T00:00:00Z."),
    end_time: z.string().optional().describe("RFC3339 upper bound."),
  },
  defaultLimit: 50,
  // custom :search verb, not a plain list — parent is the web property alias
  resource: (ctx) =>
    `webProperties/${PRODUCT_ALIAS[(ctx.args.product as keyof typeof PRODUCT_ALIAS | undefined) ?? "DISPLAY"]}/adReviewCenterAds:search`,
  itemsKey: "adReviewCenterAds",
  params: (ctx) => {
    const p: Record<string, string> = {
      // this response carries no totalSize — asking for it in the mask would 400
      $fields: "nextPageToken,adReviewCenterAds",
    };
    if (ctx.args.status) p.status = ctx.args.status as string;
    if (ctx.args.search_text) p.searchText = ctx.args.search_text as string;
    if (ctx.args.buyer_account_id) p.buyerAccountId = ctx.args.buyer_account_id as string;
    if (ctx.args.start_time) p["dateTimeRange.startTime"] = ctx.args.start_time as string;
    if (ctx.args.end_time) p["dateTimeRange.endTime"] = ctx.args.end_time as string;
    return p;
  },
  row: (raw) => ({
    id: raw.adReviewCenterAdId ?? idFromResourceName(raw.name),
    status: raw.status,
    manualReviewStatuses: raw.manualReviewStatuses ?? [],
    productType: raw.productType,
    previewUrl: raw.previewUrl,
  }),
  extra: (_rows, ctx) => ({ product: (ctx.args.product as string | undefined) ?? "DISPLAY" }),
});
