import { z } from "zod";
import { idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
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
  preroll?: unknown;
  midrolls?: unknown[];
  postroll?: unknown;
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

export const adRulesTool = defineRestListTool<RestAdRule & RestAdSpot, Record<string, unknown>>({
  name: "gam_ad_rules",
  description:
    "MODE: read-only. UI: **Video → Ad rules**. How video ad breaks are configured. kind=rules lists ad rules " +
    "(status, priority, flight, frequency-cap behavior, per-stream and per-pod impression caps, and which break " +
    "positions are configured — preroll / midrolls / postroll); kind=spots lists AD SPOTS (break templates: max " +
    "ads, min/max ad duration, total duration, flexible/custom flags, allowed line item types, backfill and " +
    "inventory-sharing blocks). " +
    "OUTPUT: rule or spot rows. WHEN TO USE: video demand setup questions — 'how many ads are allowed in a " +
    "break', 'which rule applies here', pod/break configuration audits.",
  inputSchema: {
    kind: z.enum(["rules", "spots"]).optional().describe("Default rules."),
    search: z.string().optional().describe("Substring match on the display name."),
    status: z.string().optional().describe("kind=rules: exact status filter, e.g. ACTIVE."),
  },
  defaultLimit: 50,
  resource: (ctx) => (ctx.args.kind === "spots" ? "adSpots" : "adRules"),
  filter: (ctx) =>
    and(
      ctx.args.search ? contains("displayName", ctx.args.search as string) : undefined,
      ctx.args.status && ctx.args.kind !== "spots" ? cond("status", "=", ctx.args.status as string) : undefined,
    ) || undefined,
  row: (raw, ctx) => {
    if (ctx.args.kind === "spots") {
      return {
        id: idFromResourceName(raw.name),
        name: raw.displayName,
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
        preroll: Boolean(raw.preroll),
        midrolls: (raw.midrolls ?? []).length,
        postroll: Boolean(raw.postroll),
      },
    };
  },
  extra: (_rows, ctx) => ({ kind: (ctx.args.kind as string | undefined) ?? "rules" }),
  ignoredInputs: (ctx) => (ctx.args.status && ctx.args.kind === "spots" ? ["status"] : []),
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

export const taxonomyCategoriesTool = defineRestListTool<RestTaxonomyCategory, Record<string, unknown>>({
  name: "gam_taxonomy_categories",
  description:
    "MODE: read-only. The IAB/Google TAXONOMY categories used to classify content and audience: id, name, full " +
    "ancestor path, taxonomy type, and whether the node is grouping-only (not directly assignable). " +
    "OUTPUT: category rows with their hierarchy path. WHEN TO USE: resolving taxonomy ids seen on content, " +
    "audience segments or publisher-provided signal mappings (gam_admin_config).",
  inputSchema: { search: z.string().optional().describe("Substring match on the category name.") },
  defaultLimit: 100,
  maxLimit: 1000,
  resource: "taxonomyCategories",
  filter: (ctx) => (ctx.args.search ? contains("displayName", ctx.args.search as string) : undefined),
  row: (raw) => ({
    id: raw.taxonomyCategoryId ?? idFromResourceName(raw.name),
    name: raw.displayName,
    parentId: raw.parentTaxonomyCategoryId,
    ...renderPath([...(raw.ancestorNames ?? []), raw.displayName]),
    taxonomyType: raw.taxonomyType,
    groupingOnly: raw.groupingOnly ?? false,
  }),
});
