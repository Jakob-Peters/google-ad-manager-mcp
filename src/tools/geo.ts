import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
import { page } from "../gam/shape.js";
import { defineTool } from "./registry.js";

/** @gam-schema GeoTarget */
interface RestGeoTarget {
  name?: string;
  displayName?: string;
  type?: string;
  regionCode?: string;
  targetable?: boolean;
  parentNames?: string[];
}

export const geoLookupTool = defineTool({
  name: "gam_geo_lookup",
  description:
    "MODE: read-only. UI: geo targeting picker. Look up Google Ad Manager geo criteria IDs for geo targeting (forecasts, line items), worldwide: " +
    "countries, regions, municipalities, cities, districts, postal codes, airports. IMPORTANT: names are ENGLISH and without accents " +
    "(Munich, Zurich, Copenhagen); accents in a search are handled, translation is not. " +
    "OUTPUT: per search term, exact name matches first, each {id, name, type, countryCode, parentGeoIds, targetable}; pass ids into forecast " +
    "geo targeting. `targetable: false` = it exists but cannot be targeted: use a parent. Many places share a name: pass country_code. " +
    "WHEN TO USE: before any geo-targeted forecast; to resolve a location name to its GAM criteria id.",
  inputSchema: {
    search: z
      .array(z.string().min(1))
      .min(1)
      .describe("One or more location names to search (English, case-insensitive, substring match)."),
    type: z.string().optional().describe("Restrict to one location type, e.g. COUNTRY, STATE, MUNICIPALITY, CITY, POSTAL_CODE (case, spaces and underscores ignored)."),
    country_code: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional()
      .describe("Restrict to one country (CLDR region code, e.g. DE, US, DK)."),
    limit: z.number().int().min(1).max(100).optional().describe("Max results per search term (default 10)."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const wanted = normalizeType(args.type as string | undefined);
    const country = args.country_code ? cond("regionCode", "=", args.country_code as string) : undefined;
    const limit = (args.limit as number | undefined) ?? 10;

    const list = (name: string, maxItems: number) =>
      restListAll<RestGeoTarget>(`networks/${networkCode}/geoTargets`, networkCode, "geoTargets", { filter: and(name, country), maxItems });

    const results = [];
    for (const term of args.search as string[]) {
      const name = googleSpelling(term);
      try {
        // GAM lists matches in no useful order ("Essen" starts with Hessen), so the exact name is asked for on its own
        // (the type filter and the ranking run here, hence the 200)
        const [exact, partial] = await Promise.all([list(cond("displayName", "=", name), 100), list(contains("displayName", name), 200)]);
        const seen = new Set<string | undefined>();
        const items = [...exact.items, ...partial.items]
          .filter((t) => !seen.has(t.name) && seen.add(t.name) && (!wanted || normalizeType(t.type) === wanted))
          .map((t) => ({
            id: Number(idFromResourceName(t.name)),
            name: t.displayName,
            type: t.type,
            countryCode: t.regionCode,
            parentGeoIds: (t.parentNames ?? []).map((n) => idFromResourceName(n)).filter(Boolean),
            targetable: t.targetable ?? false,
          }));
        const isExact = (t: { name?: string }) => t.name?.toLowerCase() === name.toLowerCase();
        items.sort((a, b) => Number(isExact(b)) - Number(isExact(a)) || Number(b.targetable) - Number(a.targetable) || (a.name?.length ?? 0) - (b.name?.length ?? 0));
        results.push({
          search: term,
          ...page(items.slice(0, limit), { limit, total: wanted && !partial.exhausted ? undefined : wanted ? items.length : partial.totalSize, hasMore: items.length > limit || !partial.exhausted }),
        });
      } catch (error) {
        results.push({ search: term, items: [], offset: 0, truncated: false, note: `geo lookup failed (${error instanceof Error ? error.message : "error"})` });
      }
    }
    return { results };
  },
});

const LOCAL_NAMES: Record<string, string> = { kobenhavn: "Copenhagen", goteborg: "Gothenburg", arhus: "Aarhus" };

/** Google's names carry no accents: São Paulo is "Sao Paulo", Næstved "Naestved". */
function googleSpelling(term: string): string {
  const plain = term.trim().replace(/æ/g, "ae").replace(/Æ/g, "Ae").replace(/ø/g, "o").replace(/Ø/g, "O").replace(/ß/g, "ss").replace(/ł/g, "l").replace(/Ł/g, "L")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return LOCAL_NAMES[plain.toLowerCase()] ?? plain;
}

function normalizeType(value: string | undefined): string | undefined {
  return value?.toUpperCase().replace(/[\s_-]+/g, "");
}
