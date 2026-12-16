import { z } from "zod";
import { resolveNetwork } from "../config.js";
import { restListAll, idFromResourceName } from "../gam/rest/client.js";
import { contains, and, cond, or } from "../gam/rest/filter.js";
import { page, toNum } from "../gam/shape.js";
import { defineTool, networkCodeInput } from "./registry.js";
import { defineRestListTool } from "./rest-list.js";

/**
 * G1 gam_targeting_keys · G2 gam_targeting_values · G3 gam_audience_segments.
 * REST resources, live-verified shapes (2026-08-24).
 */

/** @gam-schema CustomTargetingKey */
interface RestTargetingKey {
  name?: string;
  adTagName?: string;
  displayName?: string;
  type?: string;
  status?: string;
  reportableType?: string;
}

/** @gam-schema CustomTargetingValue */
interface RestTargetingValue {
  name?: string;
  adTagName?: string;
  displayName?: string;
  matchType?: string;
  status?: string;
  customTargetingKey?: string;
}

interface RestAudienceSegment {
  name?: string;
  displayName?: string;
  description?: string;
  status?: string;
  segmentType?: string;
  dataProviderDisplayName?: string;
  size?: string;
  mobileWebSize?: string;
  idfaSize?: string;
  adIdSize?: string;
  ppidSize?: string;
  audienceSegmentCategories?: string[];
  /** deprecated predecessor of audienceSegmentCategories — still read as a fallback */
  categoryIds?: string[];
}

export const targetingKeysTool = defineRestListTool({
  name: "gam_targeting_keys",
  description:
    "MODE: read-only. UI: **Inventory → Key-values**. List/search the network's custom targeting keys (key-values): id, code (adTagName), " +
    "display name, type (PREDEFINED/FREEFORM), status, and REPORTABILITY. reportableType is GAM's own value: " +
    "ON = usable via the KEY_VALUES_NAME dimension; CUSTOM_DIMENSION = usable as its OWN report dimension " +
    "(CUSTOM_DIMENSION_<N>_VALUE, passing this key id to gam_run_report custom_dimension_key_ids); OFF = not in " +
    "reports at all. `reportableVia` spells out which. " +
    "OUTPUT: key rows; ids feed gam_targeting_values, forecast custom_targeting, and " +
    "key-value reporting. WHEN TO USE: resolving a key name/code to its id; checking which keys are reportable.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on code (adTagName) or display name."),
    status: z.enum(["ACTIVE", "INACTIVE"]).optional().describe("Only this status. Default: all."),
  },
  resource: "customTargetingKeys",
  filter: ({ args }) =>
    and(
      args.search ? or(contains("adTagName", args.search as string), contains("displayName", args.search as string)) : undefined,
      args.status ? cond("status", "=", args.status as string) : undefined,
    ),
  row: (k: RestTargetingKey) => ({
    id: idFromResourceName(k.name),
    code: k.adTagName,
    name: k.displayName,
    type: k.type,
    status: k.status,
    // never collapse this to a boolean: CUSTOM_DIMENSION keys are the MOST reportable ones
    reportableType: k.reportableType ?? "OFF",
    reportableVia:
      k.reportableType === "CUSTOM_DIMENSION"
        ? "CUSTOM_DIMENSION_<N>_VALUE — pass this key id to gam_run_report(custom_dimension_key_ids) at index N"
        : k.reportableType === "ON"
          ? "KEY_VALUES_NAME / KEY_VALUES_ID dimensions in gam_run_report (no key id needed)"
          : "not reportable — values do not appear in reports",
  }),
});

export const targetingValuesTool = defineRestListTool({
  name: "gam_targeting_values",
  description:
    "MODE: read-only. UI: **Inventory → Key-values**. List/search the values under ONE custom targeting key (key_id required — the GAM API is " +
    "key-scoped; big keys hold 100k+ values, so always search or paginate). OUTPUT: value rows (id, code, display " +
    "name, matchType, status); ids feed forecast custom_targeting and key-value report filters. " +
    "WHEN TO USE: resolving value names→ids for a known key (get key_id from gam_targeting_keys first).",
  inputSchema: {
    key_id: z.string().min(1).describe("The custom targeting key id (from gam_targeting_keys)."),
    search: z.string().optional().describe("Substring match on value code (adTagName) or display name."),
  },
  resource: "customTargetingValues",
  maxLimit: 1000,
  // The nested customTargetingKeys/{id}/customTargetingValues route 400s on this
  // network (Beta quirk, live-verified 2026-08-24) — the standalone resource with a
  // customTargetingKey filter is the working, still key-scoped route.
  filter: ({ args, networkCode }) =>
    and(
      cond("customTargetingKey", "=", `networks/${networkCode}/customTargetingKeys/${args.key_id as string}`),
      args.search ? or(contains("adTagName", args.search as string), contains("displayName", args.search as string)) : undefined,
    ),
  row: (v: RestTargetingValue) => ({
    id: idFromResourceName(v.name),
    code: v.adTagName,
    name: v.displayName,
    matchType: v.matchType,
    status: v.status,
  }),
  extra: (_rows, { args }) => ({ keyId: args.key_id }),
});

export const audienceSegmentsTool = defineTool({
  name: "gam_audience_segments",
  description:
    "MODE: read-only. UI: **Signals → Audience**. List/search audience segments: id, name, status, segmentType (FIRST_PARTY/THIRD_PARTY), " +
    "data provider, and sizes (total/mobileWeb/idfa/adId/ppid). OUTPUT: segment rows; ids (usually numeric; directly or globally licensed third-party segments end in ~direct / ~global) feed " +
    "forecast audience_segment_ids, plus the segment's category ids. kind=categories lists the audience-segment CATEGORY " +
    "tree (id, name, parent id) to resolve those ids. WHEN TO USE: resolving segment names→ids before audience-targeted " +
    "forecasts — never guess segment ids; browsing segments by category.",
  inputSchema: {
    kind: z.enum(["segments", "categories"]).optional().describe("Default segments. categories ignores status/segment_type."),
    search: z.string().optional().describe("Substring match on segment display name."),
    // filters must accept every value the field can HOLD, or a value the tool
    // emits cannot be fed back into the tool that emitted it (G6)
    status: z
      .enum(["ACTIVE", "INACTIVE", "UNUSED"])
      .optional()
      .describe("ACTIVE = available for targeting; INACTIVE = not available for targeting; UNUSED = deactivated by Google because it was unused."),
    segment_type: z
      .enum(["FIRST_PARTY", "THIRD_PARTY", "SHARED"])
      .optional()
      .describe("SHARED = shared into this network by another network."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 50."),
    page_token: z.string().optional().describe("Continue a previous listing."),
    network_code: networkCodeInput,
  },
  handler: async (args) => {
    const networkCode = resolveNetwork(args);
    const search = args.search as string | undefined;
    const status = args.status as string | undefined;
    const segmentType = args.segment_type as string | undefined;
    const limit = (args.limit as number | undefined) ?? 50;

    if (args.kind === "categories") {
      const listed = await restListAll<{ name?: string; displayName?: string; parent?: string }>(
        `networks/${networkCode}/audienceSegmentCategories`,
        networkCode,
        "audienceSegmentCategories",
        { filter: search ? contains("displayName", search) : undefined, maxItems: limit, pageToken: args.page_token as string | undefined },
      );
      const ignored = [status ? "status" : undefined, segmentType ? "segment_type" : undefined].filter(Boolean);
      return {
        networkCode,
        kind: "categories",
        ...page(
          listed.items.map((c) => ({ id: idFromResourceName(c.name), name: c.displayName, parentId: idFromResourceName(c.parent) })),
          { limit, total: listed.totalSize, hasMore: !listed.exhausted },
        ),
        ...(listed.nextPageToken ? { next_page_token: listed.nextPageToken } : {}),
        ...(ignored.length ? { note: `kind=categories does not support ${ignored.join(", ")} — the input was IGNORED` } : {}),
      };
    }

    const filter = and(
      search ? contains("displayName", search) : undefined,
      status ? cond("status", "=", status) : undefined,
      segmentType ? cond("segmentType", "=", segmentType) : undefined,
    );
    const { items, totalSize, exhausted, nextPageToken } = await restListAll<RestAudienceSegment>(
      `networks/${networkCode}/audienceSegments`,
      networkCode,
      "audienceSegments",
      { filter: filter || undefined, maxItems: limit, pageToken: args.page_token as string | undefined },
    );
    const rows = items.map((s) => ({
      id: idFromResourceName(s.name),
      name: s.displayName,
      status: s.status,
      type: s.segmentType,
      provider: s.dataProviderDisplayName,
      sizes: {
        total: toNum(s.size),
        mobileWeb: toNum(s.mobileWebSize),
        idfa: toNum(s.idfaSize),
        adId: toNum(s.adIdSize),
        ppid: toNum(s.ppidSize),
      },
      ...(s.audienceSegmentCategories?.length
        ? { categoryIds: s.audienceSegmentCategories.map(idFromResourceName) }
        : s.categoryIds?.length
          ? { categoryIds: s.categoryIds }
          : {}),
    }));
    return { networkCode, ...page(rows, { limit, total: totalSize, hasMore: !exhausted }), ...(nextPageToken ? { next_page_token: nextPageToken } : {}) };
  },
});
