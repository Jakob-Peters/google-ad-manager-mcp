import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restGet, restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
import { renderPath, page } from "../gam/shape.js";
import { defineTool } from "./registry.js";

/**
 * F2 gam_get_ad_unit — single ad unit detail + which placements contain it.
 * F3 gam_find_placements — list/search placements.
 * F4 gam_ad_unit_sizes — the network's registered ad unit sizes.
 * All REST.
 */

interface RestSize {
  width?: number;
  height?: number;
  sizeType?: string;
}

function sizeLabel(size: RestSize | undefined): string | undefined {
  if (!size || size.width === undefined || size.height === undefined) return undefined;
  const base = `${size.width}x${size.height}`;
  return size.sizeType && size.sizeType !== "PIXEL" ? `${base} (${size.sizeType})` : base;
}

interface RestAdUnit {
  name?: string;
  adUnitId?: string;
  displayName?: string;
  adUnitCode?: string;
  status?: string;
  description?: string;
  parentAdUnit?: string;
  parentPath?: Array<{ parentAdUnit?: string; displayName?: string; adUnitCode?: string }>;
  hasChildren?: boolean;
  explicitlyTargeted?: boolean;
  adUnitSizes?: Array<{ size?: RestSize; environmentType?: string }>;
  appliedLabels?: Array<{ label?: string; negated?: boolean }>;
  effectiveAppliedLabels?: Array<{ label?: string; negated?: boolean }>;
  appliedLabelFrequencyCaps?: Array<{ label?: string; frequencyCap?: unknown }>;
  effectiveLabelFrequencyCaps?: Array<{ label?: string; frequencyCap?: unknown }>;
  appliedTeams?: string[];
  teams?: string[];
  smartSizeMode?: string;
  refreshRateType?: string;
  refreshDelay?: string;
  appliedAdsenseEnabled?: boolean;
  effectiveAdsenseEnabled?: boolean;
  updateTime?: string;
}

interface RestPlacement {
  name?: string;
  placementId?: string;
  displayName?: string;
  placementCode?: string;
  status?: string;
  description?: string;
  targetedAdUnits?: string[];
  updateTime?: string;
}

function labelRefs(applied: Array<{ label?: string; negated?: boolean }> | undefined) {
  return (applied ?? []).map((l) => ({ labelId: idFromResourceName(l.label), ...(l.negated ? { negated: true } : {}) }));
}

export const getAdUnitTool = defineTool({
  name: "gam_get_ad_unit",
  description:
    "MODE: read-only. UI: **Inventory → Ad units**. Full detail for ONE ad unit: code, status, full parent path, supported sizes (with " +
    "size type + environment), explicitly-targeted flag, applied/effective labels and label frequency caps, " +
    "teams, refresh settings, AdSense flags — plus which PLACEMENTS contain it (reverse lookup). " +
    "OUTPUT: one ad unit record. WHEN TO USE: 'what sizes does unit X support', 'which placements include it', " +
    "label/frequency questions on a specific unit. For browsing the hierarchy use gam_ad_unit_tree.",
  inputSchema: {
    ad_unit_id: z.string().regex(/^\d+$/).describe("The GAM ad unit id (gam_ad_unit_tree to find it)."),
    include_placements: z.boolean().optional().describe("Also reverse-look-up containing placements (default true, one extra call)."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const adUnitId = args.ad_unit_id as string;
    const unit = (await restGet(`networks/${networkCode}/adUnits/${adUnitId}`, networkCode)) as RestAdUnit;

    let placements: Array<{ id?: string; name?: string; status?: string }> | undefined;
    let placementsNote: string | undefined;
    if (args.include_placements !== false) {
      try {
        const { items, exhausted } = await restListAll<RestPlacement>(`networks/${networkCode}/placements`, networkCode, "placements", {
          filter: cond("targetedAdUnits", ":", `networks/${networkCode}/adUnits/${adUnitId}`),
          maxItems: 100,
        });
        placements = items.map((p) => ({ id: idFromResourceName(p.name), name: p.displayName, status: p.status }));
        if (!exhausted) placementsNote = "unit is in more than the 100 placements listed";
      } catch (error) {
        placementsNote = `placement reverse-lookup failed (${error instanceof Error ? error.message : "error"})`;
      }
    }

    return {
      networkCode,
      id: unit.adUnitId ?? idFromResourceName(unit.name),
      name: unit.displayName,
      code: unit.adUnitCode,
      status: unit.status,
      description: unit.description || undefined,
      parentId: idFromResourceName(unit.parentAdUnit),
      ...renderPath([...(unit.parentPath ?? []), { displayName: unit.displayName, adUnitCode: unit.adUnitCode }]),
      hasChildren: unit.hasChildren ?? false,
      explicitlyTargeted: unit.explicitlyTargeted ?? false,
      sizes: (unit.adUnitSizes ?? []).map((s) => ({
        size: sizeLabel(s.size),
        environment: s.environmentType,
      })),
      labels: {
        applied: labelRefs(unit.appliedLabels),
        effective: labelRefs(unit.effectiveAppliedLabels),
        frequencyCaps: (unit.effectiveLabelFrequencyCaps ?? unit.appliedLabelFrequencyCaps ?? []).map((c) => ({
          labelId: idFromResourceName(c.label),
          frequencyCap: c.frequencyCap,
        })),
      },
      teamIds: (unit.teams ?? unit.appliedTeams ?? []).map((t) => idFromResourceName(t)), // effective first, like labels
      smartSizeMode: unit.smartSizeMode,
      refresh: unit.refreshRateType ? { type: unit.refreshRateType, delay: unit.refreshDelay } : undefined,
      adsenseEnabled: unit.effectiveAdsenseEnabled ?? unit.appliedAdsenseEnabled,
      updateTime: unit.updateTime,
      ...(placements !== undefined ? { placements } : {}),
      ...(placementsNote ? { placementsNote } : {}),
    };
  },
});

export const findPlacementsTool = defineTool({
  name: "gam_find_placements",
  description:
    "MODE: read-only. List/search the network's placements (named groups of ad units used for targeting): " +
    "id, name, code, status, description, and the ad unit ids they contain. " +
    "OUTPUT: placement rows. WHEN TO USE: 'what placements exist', resolving placement targeting on line items, " +
    "checking which units a placement bundles. Reverse direction (unit → placements) lives on gam_get_ad_unit.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on placement name."),
    status: z.enum(["ACTIVE", "INACTIVE", "ARCHIVED"]).optional().describe("Only this status. Default: all."),
    include_ad_unit_ids: z.boolean().optional().describe("Include each placement's ad unit ids (default true; capped at 100 per placement)."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 50."),
    page_token: z.string().optional().describe("Continuation token from the previous page's next_page_token."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 50;
    const filter = and(
      (args.search as string | undefined) ? contains("displayName", args.search as string) : undefined,
      (args.status as string | undefined) ? cond("status", "=", args.status as string) : undefined,
    );
    const { items, totalSize, exhausted, nextPageToken } = await restListAll<RestPlacement>(
      `networks/${networkCode}/placements`,
      networkCode,
      "placements",
      { filter: filter || undefined, maxItems: limit, pageToken: args.page_token as string | undefined },
    );
    const includeUnits = args.include_ad_unit_ids !== false;
    const rows = items.map((p) => {
      const unitIds = (p.targetedAdUnits ?? []).map((u) => idFromResourceName(u)).filter(Boolean);
      return {
        id: p.placementId ?? idFromResourceName(p.name),
        name: p.displayName,
        code: p.placementCode,
        status: p.status,
        description: p.description || undefined,
        adUnitCount: unitIds.length,
        ...(includeUnits
          ? { adUnitIds: unitIds.slice(0, 100), ...(unitIds.length > 100 ? { adUnitIdsTruncated: true } : {}) }
          : {}),
      };
    });
    return {
      networkCode,
      ...page(rows, { limit, total: totalSize, hasMore: !exhausted }),
      ...(nextPageToken ? { next_page_token: nextPageToken } : {}),
    };
  },
});

export const adUnitSizesTool = defineTool({
  name: "gam_ad_unit_sizes",
  description:
    "MODE: read-only. UI: **Inventory → Ad units** (sizes). The network's registered ad unit sizes: width x height, size type " +
    "(PIXEL/ASPECT_RATIO/INTERSTITIAL/IGNORED/NATIVE/FLUID/AUDIO), and environment (browser/video player). " +
    "OUTPUT: distinct size rows (raise `limit` if truncated — there is no page continuation). " +
    "WHEN TO USE: 'what sizes exist on this network', validating a size before forecasting or creative work. " +
    "Per-unit sizes live on gam_get_ad_unit.",
  inputSchema: {
    environment: z.enum(["BROWSER", "VIDEO_PLAYER"]).optional().describe("Only sizes for this environment."),
    limit: z.number().int().min(1).max(1000).optional().describe("Default 200."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 200;
    const { items, totalSize, exhausted } = await restListAll<{ size?: RestSize; environmentType?: string }>(
      `networks/${networkCode}/adUnitSizes`,
      networkCode,
      "adUnitSizes",
      {
        filter: (args.environment as string | undefined) ? cond("environmentType", "=", args.environment as string) : undefined,
        maxItems: limit + 1,
      },
    );
    const rows = items.map((s) => ({
      size: sizeLabel(s.size),
      width: s.size?.width,
      height: s.size?.height,
      sizeType: s.size?.sizeType,
      environment: s.environmentType,
    }));
    return { networkCode, ...page(rows, { limit, total: totalSize, hasMore: !exhausted }) };
  },
});
