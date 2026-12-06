import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restListAll, idFromResourceName } from "../gam/rest/client.js";
import { renderPath, page } from "../gam/shape.js";
import { defineTool } from "./registry.js";

/**
 * F1 gam_ad_unit_tree — the ad-unit hierarchy (cached 1h per network).
 * Live-verified fields: name, displayName, adUnitCode, parentAdUnit, status,
 * explicitlyTargeted (= the "special ad unit" mark), hasChildren, updateTime.
 */

interface RestAdUnit {
  name?: string;
  displayName?: string;
  adUnitCode?: string;
  parentAdUnit?: string;
  status?: string;
  explicitlyTargeted?: boolean;
  hasChildren?: boolean;
  updateTime?: string;
}

interface AdUnitRow {
  id: string;
  name?: string;
  code?: string;
  parentId?: string;
  path?: string;
  pathSegments?: string[];
  status?: string;
  specialAdUnit: boolean;
  hasChildren: boolean;
}

interface AdUnitCache {
  fetchedAt: number;
  rows: AdUnitRow[];
  exhausted: boolean;
}

const CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_UNITS_FETCH = 30_000;
const adUnitCache = new Map<string, AdUnitCache>();

async function loadAdUnits(networkCode: string, refresh: boolean): Promise<AdUnitCache> {
  const cached = adUnitCache.get(networkCode);
  if (!refresh && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached;

  const { items, exhausted } = await restListAll<RestAdUnit>(`networks/${networkCode}/adUnits`, networkCode, "adUnits", {
    maxItems: MAX_UNITS_FETCH,
  });
  const rows: AdUnitRow[] = items.map((u) => ({
    id: idFromResourceName(u.name) ?? "?",
    name: u.displayName,
    code: u.adUnitCode,
    parentId: idFromResourceName(u.parentAdUnit),
    status: u.status,
    specialAdUnit: u.explicitlyTargeted ?? false,
    hasChildren: u.hasChildren ?? false,
  }));

  // Resolve full paths from the flat list, using the SAME convention as GAM's
  // own AdUnit.parentPath: ancestors BELOW the network's root ad unit. The
  // root is identical for every unit, so including it added a segment to every
  // path here that gam_get_ad_unit did not have — and any join on path across
  // the two failed silently. See renderPath().
  const byId = new Map(rows.map((r) => [r.id, r]));
  const rootIds = new Set(rows.filter((r) => !r.parentId || !byId.has(r.parentId)).map((r) => r.id));
  for (const row of rows) {
    const chain: AdUnitRow[] = [];
    let current: AdUnitRow | undefined = row;
    let hops = 0;
    while (current && hops < 32) {
      if (!rootIds.has(current.id)) chain.unshift(current);
      current = current.parentId ? byId.get(current.parentId) : undefined;
      hops += 1;
    }
    const rendered = renderPath(chain.map((c) => ({ displayName: c.name, adUnitCode: c.code, id: c.id })));
    row.path = rendered.path;
    row.pathSegments = rendered.pathSegments;
  }

  const fresh: AdUnitCache = { fetchedAt: Date.now(), rows, exhausted };
  adUnitCache.set(networkCode, fresh);
  return fresh;
}

export const adUnitTreeTool = defineTool({
  name: "gam_ad_unit_tree",
  description:
    "MODE: read-only, cached 1h. UI: **Inventory → Ad units**. The ad-unit hierarchy: id, name, code, parent, full path, status, " +
    "specialAdUnit (= GAM's 'explicitly targeted' mark — only serves when targeted directly), hasChildren. " +
    "Filter by name/code search, parent (direct children), or status. OUTPUT: flat rows with resolved paths — " +
    "ids feed forecast/targeting inputs. WHEN TO USE: resolving ad-unit names→ids for forecasts, structure " +
    "questions, finding a publisher's units. Set refresh=true after known GAM inventory changes.",
  inputSchema: {
    search: z.string().optional().describe("Case-insensitive substring on name, code, or path."),
    parent_ad_unit_id: z.string().optional().describe("Only direct children of this ad unit."),
    status: z.enum(["ACTIVE", "INACTIVE", "ARCHIVED"]).optional().describe("Only this status. Default: all."),
    include_special_only: z.boolean().optional().describe("Only 'special' (explicitly targeted) ad units."),
    limit: z.number().int().min(1).max(1000).optional().describe("Default 100."),
    offset: z.number().int().min(0).optional().describe("Rows to skip, from the previous page's nextOffset. Default 0."),
    refresh: z.boolean().optional().describe("Bypass the 1h cache."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const cache = await loadAdUnits(networkCode, Boolean(args.refresh));

    const search = (args.search as string | undefined)?.toLowerCase();
    const parentId = args.parent_ad_unit_id as string | undefined;
    const status = args.status as string | undefined;
    const specialOnly = Boolean(args.include_special_only);
    const limit = (args.limit as number | undefined) ?? 100;
    const offset = (args.offset as number | undefined) ?? 0;

    let rows = cache.rows;
    if (parentId) rows = rows.filter((r) => r.parentId === parentId);
    if (status) rows = rows.filter((r) => r.status === status);
    if (specialOnly) rows = rows.filter((r) => r.specialAdUnit);
    if (search) rows = rows.filter((r) => adUnitMatches(r, search));

    return {
      networkCode,
      cacheAgeSeconds: Math.round((Date.now() - cache.fetchedAt) / 1000),
      totalUnitsInNetwork: cache.rows.length,
      ...(cache.exhausted ? {} : { note: `network has more than ${MAX_UNITS_FETCH} ad units — tree truncated at fetch` }),
      matched: rows.length,
      ...page(rows.slice(offset, offset + limit + 1), { limit, offset, total: rows.length }),
    };
  },
});

/** Test seam. */
export function clearAdUnitCache(): void {
  adUnitCache.clear();
}

// re-export for other tools needing name resolution (E1 diagnose etc., M2)
/**
 * The ONE ad-unit search predicate.
 *
 * gam_sites' scopeNote counted matching ad units with its own name/code test
 * while gam_ad_unit_tree matched name OR code OR PATH — so the note said "40
 * ad units" and the tool it pointed at said 110, for the same question. A
 * cross-tool answer that disagrees with the tool it cites is worse than no
 * answer; both now ask the same question.
 */
export function adUnitMatches(row: { name?: string; code?: string; path?: string }, search: string): boolean {
  const needle = search.toLowerCase();
  return (
    (row.name?.toLowerCase().includes(needle) ?? false) ||
    (row.code?.toLowerCase().includes(needle) ?? false) ||
    (row.path?.toLowerCase().includes(needle) ?? false)
  );
}

export { loadAdUnits };
export type { AdUnitRow };
