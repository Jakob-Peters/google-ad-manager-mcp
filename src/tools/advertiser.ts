import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
import { capped, toNum } from "../gam/shape.js";
import { defineTool } from "./registry.js";

/**
 * V3-D4 gam_find_advertiser — the entry point an agent actually reaches for.
 *
 * A brand name was previously unanswerable in one call: you had to know to go
 * gam_companies → advertiser_id → gam_find_orders → gam_find_line_items, and
 * the obvious shortcut (gam_find_line_items(search="acme")) silently
 * under-scopes because it matches LINE ITEM NAMES only. For example, an
 * advertiser can have three orders where a line-item search finds one, because
 * the missed order's line item is named "Mobile / desktop".
 *
 * It also has to survive typos in GAM itself: an advertiser is spelled
 * "Haralt Hardware". gam_find_orders emits its id, and a substring
 * search for "harald" cannot find it — one tool produces an id another tool's
 * search cannot resolve.
 */

interface RestCompany {
  name?: string;
  displayName?: string;
  type?: string;
  creditStatus?: string;
}

/** @gam-schema Order */
interface RestOrderRow {
  name?: string;
  displayName?: string;
  advertiser?: string;
  status?: string;
  programmatic?: boolean;
  archived?: boolean;
  startTime?: string;
  endTime?: string;
  endTimeUnlimited?: boolean;
  impressionsDelivered?: string;
  totalClicksDelivered?: string;
}

/** Levenshtein, capped — we only care whether it is small. */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 4) return 99;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i += 1) {
    const cur = [i, ...Array<number>(n).fill(0)];
    for (let j = 1; j <= n; j += 1) {
      cur[j] = Math.min(
        prev[j]! + 1,
        cur[j - 1]! + 1,
        prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = cur;
  }
  return prev[n]!;
}

/** Spelling variants are rare and high-signal — they never lose a slot to a substring hit. */
const NEAR_MATCH_SLOTS = 5;

export type MatchQuality = "exact" | "contains" | "near";

/** Words worth matching on — drops noise like "a/s", "the", punctuation. */
function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2 && !STOP_TOKENS.has(t));
}

// articles and common legal-entity suffixes (A/S, ApS, AB, Ltd, Inc, GmbH, LLC…)
const STOP_TOKENS = new Set(["a", "s", "the", "and", "as", "aps", "ab", "ltd", "inc", "llc", "gmbh", "co"]);

/** Edit budget for a single word — longer words tolerate more. */
function budgetFor(word: string): number {
  return word.length >= 8 ? 2 : word.length >= 5 ? 1 : 0;
}

/**
 * How well does a company name answer this query?
 *
 * Matching is TOKEN-level on both sides. An earlier version compared the whole
 * query against each word of the name, which worked for "harald" and silently
 * failed for "harald hardware" — the phrasing a person actually uses. Every
 * query token must find a home in the name; if any of them needed an edit to
 * get there, the match is `near`, which is how "Haralt Hardware" is reachable
 * from "Harald Hardware".
 */
export function matchQuality(query: string, name: string | undefined): { quality: MatchQuality; distance: number } | undefined {
  if (!name) return undefined;
  const q = query.toLowerCase().trim();
  const n = name.toLowerCase();
  if (n === q) return { quality: "exact", distance: 0 };
  if (n.includes(q)) return { quality: "contains", distance: 0 };

  const queryTokens = tokens(query);
  const nameTokens = tokens(name);
  if (queryTokens.length === 0 || nameTokens.length === 0) return undefined;

  let totalDistance = 0;
  for (const qt of queryTokens) {
    let best = 99;
    for (const nt of nameTokens) {
      if (nt === qt) {
        best = 0;
        break;
      }
      // a token that merely extends the query word is not a typo
      if (nt.startsWith(qt) || qt.startsWith(nt)) best = Math.min(best, 0);
      else best = Math.min(best, editDistance(qt, nt));
    }
    // every query token has to land somewhere, or this is a different company
    if (best > budgetFor(qt)) return undefined;
    totalDistance += best;
  }
  // all tokens matched exactly but the string differs (word order, suffixes)
  if (totalDistance === 0) return { quality: "contains", distance: 0 };
  return { quality: "near", distance: totalDistance };
}

/**
 * Stems for the server-side sweep. GAM's filter has no fuzzy operator, so the
 * near-match candidates have to be *fetched* before they can be ranked. A
 * shortened prefix is the cheap way to reach a trailing-character typo
 * ("harald" → "haral" reaches both "Harald" and "Harals") without pulling the
 * network's full company list (tens of thousands on large networks).
 */
export function searchStems(query: string): string[] {
  const q = query.toLowerCase().trim();
  const stems = new Set<string>([q]);
  // A multi-word query needs PER-TOKEN sweeps: `contains "harald nybor"` cannot
  // reach "Haralt Hardware", because the typo sits inside the phrase. Sweeping
  // the distinctive tokens separately fetches it, and ranking then decides.
  const parts = tokens(query);
  const distinctive = parts.filter((t) => t.length >= 4).sort((a, b) => b.length - a.length);
  // Sweep at most the two longest tokens: this bounds API WORK, not results.
  // A stem that is never swept can only cost a near-match candidate the chance
  // to be ranked — matchQuality still requires EVERY query token to land, so
  // nothing wrong gets in, and the longest tokens are the distinctive ones.
  for (const token of distinctive.slice(0, 2)) {
    stems.add(token);
    if (token.length >= 6) stems.add(token.slice(0, -1));
  }
  // "Sondergaard" must find "Søndergaard" (and back): GAM's contains() is exact, so
  // also sweep the longest stretch of a token free of letters other alphabets spell differently
  for (const token of distinctive.slice(0, 2)) {
    const plain = token.split(/[oau\u00c0-\u024f]+/).sort((a, b) => b.length - a.length)[0] ?? "";
    if (plain.length >= 4 && plain !== token) stems.add(plain);
  }
  if (parts.length === 1 && q.length >= 6) stems.add(q.slice(0, -1));
  if (parts.length === 1 && q.length >= 8) stems.add(q.slice(0, -2));
  return [...stems];
}

export const findAdvertiserTool = defineTool({
  name: "gam_find_advertiser",
  description:
    "MODE: read-only. UI: **Admin → Companies** + **Delivery → Orders**. START HERE for any question about a BRAND or ADVERTISER by name " +
    "('how is Acme doing', 'what are we running for Example Brand'). Resolves the name to every matching " +
    "advertiser company — including near-matches, because advertiser names in GAM contain typos — and returns " +
    "each one's ORDERS with delivery totals in a single call. " +
    "OUTPUT: `advertisers[]` with id, name, type, creditStatus, matchQuality (exact/contains/near), their orders " +
    "(id, name, status, programmatic, dates, delivered) and a per-advertiser rollup of LIFETIME delivered impressions/clicks across the listed orders (max 100 orders per advertiser; ordersTruncated when capped). " +
    "WHY NOT gam_find_line_items(search=…): that matches LINE ITEM names only, so it silently misses orders whose " +
    "line items are named generically ('Mobile / desktop') — it under-scopes without saying so. " +
    "NEXT: gam_find_line_items(order_id=…) for line items, gam_diagnose_order for health.",
  inputSchema: {
    name: z.string().min(2).optional().describe("Advertiser or brand name, as a human would say it."),
    search: z.string().min(2).optional().describe("Same as name (the argument the other find tools use)."),
    include_orders: z.boolean().optional().describe("Attach each advertiser's orders (default true)."),
    include_archived_orders: z.boolean().optional().describe("Default false."),
    max_advertisers: z.number().int().min(1).max(25).optional().describe("Exact/substring matches to return (default 8); up to 5 spelling-variant matches are added on top."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const query = String(args.name ?? args.search ?? "").trim();
    if (query.length < 2) throw new Error("gam_find_advertiser needs name (or search): at least 2 characters.");
    const maxAdvertisers = (args.max_advertisers as number | undefined) ?? 8;
    const withOrders = (args.include_orders as boolean | undefined) ?? true;

    // sweep each stem server-side, then rank client-side
    const byId = new Map<string, RestCompany>();
    let sweepExhausted = true;
    for (const stem of searchStems(query)) {
      const { items, exhausted } = await restListAll<RestCompany>(
        `networks/${networkCode}/companies`,
        networkCode,
        "companies",
        { filter: contains("displayName", stem), maxItems: 200 },
      );
      if (!exhausted) sweepExhausted = false;
      for (const c of items) {
        const id = idFromResourceName(c.name);
        if (id) byId.set(id, c);
      }
    }

    const ranked = [...byId.entries()]
      .map(([id, c]) => ({ id, company: c, match: matchQuality(query, c.displayName) }))
      .filter((r): r is { id: string; company: RestCompany; match: { quality: MatchQuality; distance: number } } =>
        r.match !== undefined,
      )
      .sort((a, b) => {
        const order = { exact: 0, contains: 1, near: 2 } as const;
        return order[a.match.quality] - order[b.match.quality] || a.match.distance - b.match.distance ||
          (a.company.displayName ?? "").length - (b.company.displayName ?? "").length;
      });

    if (ranked.length === 0) {
      return {
        networkCode,
        query,
        advertisers: [],
        note:
          `no advertiser matches "${query}". Names in GAM may carry suffixes or agency prefixes from the network's own naming scheme — ` +
          `try a shorter fragment. If you have an advertiserId from gam_find_orders, resolve it directly with ` +
          `gam_companies(company_ids=[…]); ids always resolve even when the name is misspelled in GAM.`,
      };
    }

    // Near-matches rank LAST by relevance but are the highest-signal result the
    // tool produces — they are the ones no other tool can reach. Capping the
    // combined list dropped "Haralt Hardware" off the end of a "harald" search,
    // which is the exact failure this tool exists to fix. Reserve slots.
    const solid = ranked.filter((r) => r.match.quality !== "near");
    const near = ranked.filter((r) => r.match.quality === "near");
    const solidShown = capped(solid, maxAdvertisers, "exact/substring matches");
    const nearShown = capped(near, NEAR_MATCH_SLOTS, "spelling variants");
    const expand = {
      items: [...solidShown.items, ...nearShown.items],
      truncated: solidShown.truncated || nearShown.truncated,
      note: [solidShown.note, nearShown.note].filter(Boolean).join("; ") || undefined,
    };
    const advertisers = [];
    for (const entry of expand.items) {
      const base = {
        id: entry.id,
        name: entry.company.displayName,
        type: entry.company.type,
        creditStatus: entry.company.creditStatus,
        matchQuality: entry.match.quality,
        ...(entry.match.quality === "near"
          ? { matchNote: `matched with ${entry.match.distance} character difference — likely a spelling variant in GAM` }
          : {}),
      };
      if (!withOrders) {
        advertisers.push(base);
        continue;
      }
      const { items: orders, exhausted } = await restListAll<RestOrderRow>(
        `networks/${networkCode}/orders`,
        networkCode,
        "orders",
        {
          filter: and(
            cond("advertiser", "=", `networks/${networkCode}/companies/${entry.id}`),
            args.include_archived_orders ? undefined : cond("archived", "=", false),
          ),
          maxItems: 100,
        },
      );
      const orderRows = orders.map((o) => ({
        id: idFromResourceName(o.name),
        name: o.displayName,
        status: o.status,
        programmatic: o.programmatic ?? false,
        startTime: o.startTime,
        endTime: o.endTimeUnlimited || o.endTime?.startsWith("9999-") ? undefined : o.endTime,
        delivered: { impressions: toNum(o.impressionsDelivered), clicks: toNum(o.totalClicksDelivered) },
      }));
      advertisers.push({
        ...base,
        orderCount: orderRows.length,
        ...(exhausted ? {} : { ordersTruncated: true }),
        rollup: {
          impressions: orderRows.reduce((sum, o) => sum + (o.delivered.impressions ?? 0), 0),
          clicks: orderRows.reduce((sum, o) => sum + (o.delivered.clicks ?? 0), 0),
        },
        orders: orderRows,
      });
    }

    const notes: string[] = [];
    if (expand.truncated) notes.push(expand.note!);
    if (!sweepExhausted) notes.push("the company sweep hit its 200-per-stem cap — a rarer spelling variant may be missing");
    if (ranked.some((r) => r.match.quality === "near")) {
      notes.push("one or more matches are SPELLING VARIANTS (matchQuality 'near') — verify they are the same brand before combining their numbers");
    }
    return {
      networkCode,
      query,
      matchCount: ranked.length,
      advertisers,
      ...(notes.length > 0 ? { valueNotes: notes } : {}),
    };
  },
});
