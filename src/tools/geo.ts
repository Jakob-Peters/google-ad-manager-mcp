import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { assertAllowedNetwork, DATA_DIR, getNetworkCode } from "../config.js";
import { restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
import { page } from "../gam/shape.js";
import { defineTool } from "./registry.js";

/**
 * G4 — geo criteria lookup. The local Nordic pack (2,212 DK/SE/NO locations
 * from Google's official geo-targets CSV) is the fast path; anything it cannot
 * answer falls back to the live REST geoTargets resource, so the tool is no
 * longer limited to the Nordics. Every result says which source it came from.
 */

/** @gam-schema GeoTarget */
interface RestGeoTarget {
  name?: string;
  displayName?: string;
  type?: string;
  regionCode?: string;
  targetable?: boolean;
  parentNames?: string[];
}

interface GeoTarget {
  id: number;
  name: string;
  canonical: string;
  type: string;
  countryCode: string;
}

let geoCache: GeoTarget[] | undefined;

function loadGeoTargets(): GeoTarget[] {
  if (!geoCache) {
    const raw = JSON.parse(readFileSync(join(DATA_DIR, "geo-nordic.json"), "utf-8")) as {
      targets: GeoTarget[];
    };
    geoCache = raw.targets;
  }
  return geoCache;
}

export const geoLookupTool = defineTool({
  name: "gam_geo_lookup",
  description:
    "MODE: read-only. UI: geo targeting picker. Look up Google Ad Manager geo criteria IDs for geo targeting (forecasts, line items): " +
    "countries, regions, municipalities, cities, districts, postal codes. Countries covered by the bundled offline pack (data/geo-nordic.json: Denmark, Sweden, Norway) " +
    "answer instantly from it; any other country is looked up live automatically (pass a country_code outside " +
    "the pack, or live=true, to force it). IMPORTANT: names are ENGLISH; Nordic letters are " +
    "matched too ('Næstved', 'Århus', 'København'). " +
    "OUTPUT: per search term, matches with {id, name, type, countryCode} plus canonical (offline pack) or parentGeoIds and " +
    "targetable (live API), and the source that answered it — pass ids into forecast geo targeting. " +
    "WHEN TO USE: before any geo-targeted forecast; to resolve a location name to its GAM criteria id.",
  inputSchema: {
    search: z
      .array(z.string().min(1))
      .min(1)
      .describe("One or more location names to search (English, case-insensitive, substring match)."),
    type: z
      .string()
      .optional()
      .describe(
        "Restrict to one location type. Matching ignores case, spaces and underscores, so both vocabularies work: the " +
          "offline pack uses 'City'/'Postal Code', the live API uses 'CITY'/'STATE'/'AIRPORT'.",
      ),
    country_code: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional()
      .describe("Restrict to one country (CLDR region code, e.g. DE, US, DK). A country outside the offline pack forces a live lookup."),
    live: z.boolean().optional().describe("Force the live API lookup even when the offline pack has matches."),
    limit: z.number().int().min(1).max(100).optional().describe("Max results per search term (default 10)."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const searches = args.search as string[];
    const type = args.type as string | undefined;
    const countryCode = args.country_code as string | undefined;
    const limit = (args.limit as number | undefined) ?? 10;
    // derived from the pack itself so swapping the pack cannot make a constant lie
    const offlineCountries = new Set(loadGeoTargets().map((t) => t.countryCode));
    const forceLive = Boolean(args.live) || (countryCode !== undefined && !offlineCountries.has(countryCode));
    const targets = loadGeoTargets();

    const offline = searches.map((term) => {
      const needle = fold(term);
      const matches = targets.filter(
        (t) =>
          fold(t.name).includes(needle) &&
          (!type || normalizeType(t.type) === normalizeType(type)) &&
          (!countryCode || t.countryCode === countryCode),
      );
      // exact name matches first, then shorter names (more specific search UX)
      matches.sort((a, b) => {
        const aExact = fold(a.name) === needle ? 0 : 1;
        const bExact = fold(b.name) === needle ? 0 : 1;
        return aExact - bExact || a.name.length - b.name.length;
      });
      return { search: term, ...page(matches, { limit, total: matches.length }), source: "offline_pack" as const };
    });

    // anything the Nordic pack cannot answer goes to the live API
    const needsLive = offline.filter((r) => forceLive || r.items.length === 0).map((r) => r.search);
    if (needsLive.length === 0) return { results: offline, note: GEO_NOTE };

    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const liveResults = new Map<string, unknown>();
    for (const term of needsLive) {
      try {
        const { items, totalSize, exhausted } = await restListAll<RestGeoTarget>(`networks/${networkCode}/geoTargets`, networkCode, "geoTargets", {
          filter:
            and(
              contains("displayName", term),
              countryCode ? cond("regionCode", "=", countryCode) : undefined,
            ) || undefined,
          // over-fetch a little because the type filter runs client-side
          maxItems: type ? Math.min(limit * 5, 200) : limit,
        });
        const wanted = normalizeType(type);
        const matched = wanted ? items.filter((t) => normalizeType(t.type) === wanted) : items;
        liveResults.set(term, {
          search: term,
          ...page(
            matched.map((t) => ({
              id: Number(idFromResourceName(t.name)),
              name: t.displayName,
              // live-verified: parentNames holds RESOURCE names, not labels — expose
              // the ids rather than a canonical string full of resource paths
              parentGeoIds: (t.parentNames ?? []).map((n) => idFromResourceName(n)).filter(Boolean),
              type: t.type,
              countryCode: t.regionCode,
              targetable: t.targetable,
            })),
            // the upstream total counts unfiltered rows — suppress it when filtering
            { limit, total: wanted ? undefined : totalSize, hasMore: !exhausted },
          ),
          source: "live_api" as const,
          ...(wanted ? { typeFilter: { applied: type, matchedClientSide: matched.length } } : {}),
          ...(wanted && !exhausted
            ? { note: `the type filter ran on the first ${items.length} name matches only — more ${type} matches may exist; narrow the search` }
            : {}),
        });
      } catch (error) {
        liveResults.set(term, {
          search: term,
          items: [],
          offset: 0,
          truncated: false,
          source: "live_api" as const,
          note: `live geo lookup failed (${error instanceof Error ? error.message : "error"})`,
        });
      }
    }

    return {
      results: offline.map((r) => (liveResults.has(r.search) ? liveResults.get(r.search) : r)),
      note: GEO_NOTE,
    };
  },
});

const LOCAL_NAMES: Record<string, string> = { kobenhavn: "copenhagen", goteborg: "gothenburg" };

/** Google spells Nordic names without their letters, and not consistently: Naestved, Sonderborg, Aarhus. Both sides are folded to one form. */
function fold(value: string): string {
  const f = value.toLowerCase().replace(/æ/g, "ae").replace(/ø/g, "o").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/aa/g, "a");
  return LOCAL_NAMES[f] ?? f;
}

/**
 * The two sources use different type vocabularies — the offline pack is title
 * case ("City", "Postal Code"), the live API is upper snake ("CITY", "STATE",
 * "AIRPORT"), and some live types have no pack equivalent at all. Live-verified
 * 2026-08-24: filtering the live API with a pack type ("Region") returned zero
 * rows for Berlin, which exists as "STATE". So the live path never filters type
 * server-side; it normalizes and filters client-side instead.
 */
function normalizeType(value: string | undefined): string | undefined {
  return value?.toUpperCase().replace(/[\s_-]+/g, "");
}

const GEO_NOTE =
  "Names are English (Google geo data). Countries in the offline pack answer from it; other countries are looked up live. " +
  "On live rows, `targetable: false` means the location exists but cannot be targeted.";
