import { z } from "zod";
import { idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains, or } from "../gam/rest/filter.js";
import { renderPath } from "../gam/shape.js";
import { defineRestListTool } from "./rest-list.js";

/**
 * V2-P1 video-demand reads (UI: Video → Content / Ad rules; Inventory → Key-values
 * for content). All REST, all via the Phase 0 list factory.
 */

interface RestContent {
  name?: string;
  displayName?: string;
  status?: string;
  contentStatusSource?: string;
  duration?: string;
  cmsSources?: Array<{ cmsContentId?: string; contentSourceDisplayName?: string }>;
  cmsMetadataValues?: string[];
  contentBundles?: string[];
  hlsIngestStatus?: string;
  dashIngestStatus?: string;
  importTime?: string;
  updateTime?: string;
}
interface RestContentBundle { name?: string; displayName?: string; status?: string; updateTime?: string }
interface RestContentLabel { name?: string; displayName?: string }

type ContentRaw = RestContent & RestContentBundle & RestContentLabel;

const CONTENT_KINDS = { content: "content", bundles: "contentBundles", labels: "contentLabels" } as const;

export const videoContentTool = defineRestListTool<ContentRaw, Record<string, unknown>>({
  name: "gam_video_content",
  description:
    "MODE: read-only. UI: **Video → Content**. The video CONTENT library that video line items target: " +
    "kind=content lists individual videos (status, duration, ingest status for HLS/DASH, CMS source, the " +
    "content bundles and CMS metadata values attached); kind=bundles lists the named content groups used as " +
    "targeting units; kind=labels lists content labels used for exclusions. " +
    "OUTPUT: content/bundle/label rows. WHEN TO USE: video demand questions — 'what content can this video " +
    "campaign target', ingest/availability checks, resolving contentBundle ids seen on line-item targeting. " +
    "The key/value pairs classifying content live on gam_cms_metadata.",
  inputSchema: {
    kind: z.enum(["content", "bundles", "labels"]).optional().describe("Default content."),
    search: z.string().optional().describe("Substring match on the display name."),
    status: z.string().optional().describe("Exact status filter (content/bundles only), e.g. ACTIVE, INACTIVE, ARCHIVED."),
  },
  defaultLimit: 50,
  resource: (ctx) => CONTENT_KINDS[(ctx.args.kind as keyof typeof CONTENT_KINDS) ?? "content"],
  itemsKey: (ctx) => CONTENT_KINDS[(ctx.args.kind as keyof typeof CONTENT_KINDS) ?? "content"],
  filter: (ctx) =>
    and(
      ctx.args.search ? contains("displayName", ctx.args.search as string) : undefined,
      ctx.args.status && ctx.args.kind !== "labels" ? cond("status", "=", ctx.args.status as string) : undefined,
    ) || undefined,
  row: (raw, ctx) => {
    const kind = (ctx.args.kind as string | undefined) ?? "content";
    const base = { id: idFromResourceName(raw.name), name: raw.displayName };
    if (kind !== "content") return { ...base, ...(raw.status ? { status: raw.status } : {}), ...(raw.updateTime ? { updateTime: raw.updateTime } : {}) };
    return {
      ...base,
      status: raw.status,
      statusSource: raw.contentStatusSource,
      duration: raw.duration,
      ingest: { hls: raw.hlsIngestStatus, dash: raw.dashIngestStatus },
        cmsSources: (raw.cmsSources ?? []).map((c) => c.contentSourceDisplayName ?? c.cmsContentId).filter(Boolean),
      contentBundleIds: (raw.contentBundles ?? []).map((b) => idFromResourceName(b)),
      cmsMetadataValueIds: (raw.cmsMetadataValues ?? []).map((v) => idFromResourceName(v)),
      importTime: raw.importTime,
      updateTime: raw.updateTime,
    };
  },
  extra: (_rows, ctx) => ({ kind: (ctx.args.kind as string | undefined) ?? "content" }),
  ignoredInputs: (ctx) => (ctx.args.status && ctx.args.kind === "labels" ? ["status"] : []),
});

interface RestCmsMetadataKey { name?: string; displayName?: string; status?: string }
interface RestCmsMetadataValue { name?: string; displayName?: string; status?: string; key?: string }

export const cmsMetadataTool = defineRestListTool<RestCmsMetadataKey & RestCmsMetadataValue, Record<string, unknown>>({
  name: "gam_cms_metadata",
  description:
    "MODE: read-only. UI: **Video → Content** metadata. The CMS key/value pairs that classify video content — " +
    "the content-side equivalent of key-values (gam_targeting_keys/gam_targeting_values). kind=keys lists the " +
    "metadata keys; kind=values lists values (filter by key_id for one key's values). " +
    "OUTPUT: key or value rows. WHEN TO USE: understanding how video content is tagged, resolving " +
    "cmsMetadataValue ids seen on content or line-item targeting.",
  inputSchema: {
    kind: z.enum(["keys", "values"]).optional().describe("Default keys."),
    key_id: z.string().regex(/^\d+$/).optional().describe("kind=values: only this key's values."),
    search: z.string().optional().describe("Substring match on the display name."),
  },
  defaultLimit: 100,
  resource: (ctx) => (ctx.args.kind === "values" ? "cmsMetadataValues" : "cmsMetadataKeys"),
  filter: (ctx) =>
    and(
      ctx.args.search ? contains("displayName", ctx.args.search as string) : undefined,
      ctx.args.kind === "values" && ctx.args.key_id
        ? cond("key", "=", `networks/${ctx.networkCode}/cmsMetadataKeys/${ctx.args.key_id as string}`)
        : undefined,
    ) || undefined,
  row: (raw) => ({
    id: idFromResourceName(raw.name),
    name: raw.displayName,
    status: raw.status,
    ...(raw.key ? { keyId: idFromResourceName(raw.key) } : {}),
  }),
  extra: (_rows, ctx) => ({ kind: (ctx.args.kind as string | undefined) ?? "keys" }),
  ignoredInputs: (ctx) => (ctx.args.key_id && ctx.args.kind !== "values" ? ["key_id (only applies to kind=values)"] : []),
});

interface RestAdRule {
  name?: string;
  displayName?: string;
  status?: string;
  priority?: number;
  startTime?: string;
  endTime?: string;
  endTimeUnlimited?: boolean;
  frequencyCapBehavior?: string;
  maxImpressionsPerLineItemPerStream?: number;
  maxImpressionsPerLineItemPerPod?: number;
  preroll?: { slotBehavior?: string };
  midrolls?: Array<{ slotBehavior?: string }>;
  postroll?: { slotBehavior?: string };
}
interface RestBreakTemplate {
  adTagName?: string;
  customTemplate?: boolean;
  adBreakOptimizationType?: string;
  fillOrderDirectionType?: string;
  breakTemplateMembers?: Array<{ adSpot?: string; adSpotFillType?: string }>;
}
interface RestAdSpot {
  name?: string;
  displayName?: string;
  canonicalDisplayName?: string;
  maxAds?: number;
  maxDuration?: string;
  minAdDuration?: string;
  maxAdDuration?: string;
  flexible?: boolean;
  customSpot?: boolean;
  backfillBlocked?: boolean;
  inventorySharingBlocked?: boolean;
  allowedLineItemTypes?: string[];
  targetingType?: string;
}

export const adRulesTool = defineRestListTool<RestAdRule & RestAdSpot & RestBreakTemplate, Record<string, unknown>>({
  name: "gam_ad_rules",
  description:
    "MODE: read-only. UI: **Video → Ad rules**. How video ad breaks are configured. kind=rules lists ad rules " +
    "(status, priority, flight, frequency-cap behavior, per-stream and per-pod impression caps, and each break " +
    "position's slot behavior — preroll / midrolls / postroll: ALWAYS_SHOW, NEVER_SHOW, or DEFER to a lower-priority rule); kind=spots lists AD SPOTS (the individual positions a pod is built from: max " +
    "ads, min/max ad duration, total duration, flexible/custom flags, allowed line item types, backfill and " +
    "inventory-sharing blocks); kind=break_templates lists BREAK TEMPLATES (the ordered ad spots that make up a pod — each " +
    "spot id with REQUIRED/OPTIONAL/CONDITIONAL fill, fill order, optimization by position or revenue, ad tag name). " +
    "OUTPUT: rule, spot or template rows. WHEN TO USE: video demand setup questions — 'how many ads are allowed in a " +
    "break', 'which rule applies here', pod/break configuration audits.",
  inputSchema: {
    kind: z.enum(["rules", "spots", "break_templates"]).optional().describe("Default rules."),
    search: z.string().optional().describe("Substring match on the display name."),
    status: z.string().optional().describe("kind=rules: exact status filter, e.g. ACTIVE."),
  },
  defaultLimit: 50,
  resource: (ctx) => (ctx.args.kind === "spots" ? "adSpots" : ctx.args.kind === "break_templates" ? "breakTemplates" : "adRules"),
  // spots and templates only carry a displayName when custom; the system-made ones are
  // labelled by canonicalDisplayName / adTagName — search must reach those too
  filter: (ctx) =>
    and(
      ctx.args.search
        ? ctx.args.kind === "spots"
          ? or(contains("displayName", ctx.args.search as string), contains("canonicalDisplayName", ctx.args.search as string))
          : ctx.args.kind === "break_templates"
            ? or(contains("displayName", ctx.args.search as string), contains("adTagName", ctx.args.search as string))
            : contains("displayName", ctx.args.search as string)
        : undefined,
      ctx.args.status && (ctx.args.kind ?? "rules") === "rules" ? cond("status", "=", ctx.args.status as string) : undefined,
    ) || undefined,
  row: (raw, ctx) => {
    if (ctx.args.kind === "break_templates") {
      return {
        id: idFromResourceName(raw.name),
        name: raw.displayName ?? raw.adTagName,
        adTagName: raw.adTagName,
        customTemplate: raw.customTemplate === true,
        optimization: raw.adBreakOptimizationType,
        fillOrder: raw.fillOrderDirectionType,
        spots: (raw.breakTemplateMembers ?? []).map((m) => ({ adSpotId: idFromResourceName(m.adSpot), fill: m.adSpotFillType })),
      };
    }
    if (ctx.args.kind === "spots") {
      return {
        id: idFromResourceName(raw.name),
        name: raw.displayName ?? raw.canonicalDisplayName,
        canonicalName: raw.canonicalDisplayName,
        maxAds: raw.maxAds,
        maxDuration: raw.maxDuration,
        adDuration: { min: raw.minAdDuration, max: raw.maxAdDuration },
        flexible: raw.flexible,
        customSpot: raw.customSpot,
        backfillBlocked: raw.backfillBlocked,
        inventorySharingBlocked: raw.inventorySharingBlocked,
        allowedLineItemTypes: raw.allowedLineItemTypes ?? [],
        targetingType: raw.targetingType,
      };
    }
    return {
      id: idFromResourceName(raw.name),
      name: raw.displayName,
      status: raw.status,
      priority: raw.priority,
      startTime: raw.startTime,
      ...(raw.endTimeUnlimited ? { endTimeUnlimited: true } : { endTime: raw.endTime }),
      frequencyCapBehavior: raw.frequencyCapBehavior,
      maxImpressionsPerLineItem: { perStream: raw.maxImpressionsPerLineItemPerStream, perPod: raw.maxImpressionsPerLineItemPerPod },
      breaks: {
        // every slot is required on an AdRule; whether it shows ads is its slotBehavior
        preroll: raw.preroll?.slotBehavior,
        midrolls: (raw.midrolls ?? []).map((m) => m.slotBehavior),
        postroll: raw.postroll?.slotBehavior,
      },
    };
  },
  extra: (_rows, ctx) => ({ kind: (ctx.args.kind as string | undefined) ?? "rules" }),
  ignoredInputs: (ctx) => (ctx.args.status && (ctx.args.kind ?? "rules") !== "rules" ? ["status"] : []),
});

interface RestTaxonomyCategory {
  name?: string;
  displayName?: string;
  taxonomyCategoryId?: string;
  parentTaxonomyCategoryId?: string;
  ancestorNames?: string[];
  ancestorTaxonomyCategoryIds?: string[];
  groupingOnly?: boolean;
  taxonomyType?: string;
}
interface RestAdCategory {
  name?: string;
  displayName?: string;
  parent?: string;
  children?: string[];
  type?: string;
}

export const taxonomyCategoriesTool = defineRestListTool<RestTaxonomyCategory & RestAdCategory, Record<string, unknown>>({
  name: "gam_taxonomy_categories",
  description:
    "MODE: read-only. Two category catalogs. kind=taxonomy (default): the IAB/Google TAXONOMY categories used to classify " +
    "content and audience — id, name, full ancestor path, taxonomy type, and whether the node is grouping-only (not directly " +
    "assignable). kind=ad_categories: Google's AD categories — what an ad is about — with type GENERAL / SENSITIVE / " +
    "RESTRICTED / VERTICAL, parent id and child ids (UI: **Protections** → category blocks). " +
    "OUTPUT: category rows. WHEN TO USE: resolving taxonomy ids seen on content, audience segments or signal mappings " +
    "(gam_admin_config); resolving the ad-category ids a pricing rule selects (gam_pricing_rules); 'which sensitive categories exist'.",
  inputSchema: {
    kind: z.enum(["taxonomy", "ad_categories"]).optional().describe("Default taxonomy."),
    search: z.string().optional().describe("Substring match on the category name."),
    ad_category_type: z.enum(["GENERAL", "SENSITIVE", "RESTRICTED", "VERTICAL"]).optional().describe("kind=ad_categories: only this type."),
  },
  defaultLimit: 100,
  maxLimit: 1000,
  resource: (ctx) => (ctx.args.kind === "ad_categories" ? "adCategories" : "taxonomyCategories"),
  filter: (ctx) =>
    and(
      ctx.args.search ? contains("displayName", ctx.args.search as string) : undefined,
      ctx.args.kind === "ad_categories" && ctx.args.ad_category_type ? cond("type", "=", ctx.args.ad_category_type as string) : undefined,
    ) || undefined,
  ignoredInputs: (ctx) => (ctx.args.ad_category_type && ctx.args.kind !== "ad_categories" ? ["ad_category_type (only applies to kind=ad_categories)"] : []),
  extra: (_rows, ctx) => ({ kind: (ctx.args.kind as string | undefined) ?? "taxonomy" }),
  row: (raw, ctx) =>
    ctx.args.kind === "ad_categories"
      ? {
          id: idFromResourceName(raw.name),
          name: raw.displayName,
          type: raw.type,
          parentId: idFromResourceName(raw.parent),
          childIds: (raw.children ?? []).map(idFromResourceName),
        }
      : {
    id: raw.taxonomyCategoryId ?? idFromResourceName(raw.name),
    name: raw.displayName,
    parentId: raw.parentTaxonomyCategoryId,
    ...renderPath([...(raw.ancestorNames ?? []), raw.displayName]),
    taxonomyType: raw.taxonomyType,
    groupingOnly: raw.groupingOnly ?? false,
  },
});
