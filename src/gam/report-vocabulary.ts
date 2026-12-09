import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CATALOG_DIR } from "../config.js";

/**
 * V3-Phase3 — structured report vocabulary.
 *
 * GAM ships each dimension's and metric's report-type compatibility and data
 * format inside its DESCRIPTION PROSE:
 *
 *   "…Compatible with the following report types: `HISTORICAL` `AD_SPEED`
 *    Data format: `ENUM`"
 *
 * so the only way to ask "what can an AD_SPEED report use?" was to substring-
 * search prose, which conflates a report-type name with any sentence that
 * happens to mention it and cannot be combined with a concept search. This
 * module parses that prose ONCE into real fields, which is what turns
 * report_type from a text filter into a scope.
 *
 * Coverage at pin 20260820: 531/772 dimensions and 531/532 metrics declare
 * compatibility. The rest are mostly the LINE_ITEM_CUSTOM_FIELD_* family.
 * Entries with NO declared compatibility are reported as such, never silently
 * dropped from a filtered list — an omission an agent cannot see is worse than
 * a caveat it can.
 */

export interface VocabEntry {
  name: string;
  description: string;
  /** Report types this is declared compatible with; undefined = GAM declares none. */
  reportTypes?: string[];
  /** STRING | ENUM | IDENTIFIER | INTEGER | MONEY | PERCENT | DOUBLE | DATE | … */
  dataFormat?: string;
  /** Templated dimension: the ReportDefinition field that must carry the key id. */
  requiresKeyIds?: string;
  /** Which slot of that array this dimension reads (CUSTOM_DIMENSION_3_VALUE → 3). */
  keySlot?: number;
  /** true when reportTypes was inferred rather than declared by GAM. */
  inferredCompatibility?: boolean;
}

/**
 * Templated dimension families.
 *
 * GAM declares NO report-type compatibility for these 241 dimensions, so a
 * scoped list that silently drops undeclared entries hid every one of them —
 * including CUSTOM_DIMENSION_*_VALUE, which is how key-values reach a report,
 * and the custom-field families. They are not obscure: for a network that
 * reports on bidders and formats through key-values they are the point.
 *
 * They are also unusable without a companion key-id array. Verified live:
 * CUSTOM_DIMENSION_0_VALUE with customDimensionKeyIds:["<key id>"]
 * returns rows in a HISTORICAL report; the SAME report without the key ids
 * fails `400 INVALID_ARGUMENT An error has occurred.` — which tells the caller
 * nothing at all. Hence both the annotation and the client-side check.
 */
const TEMPLATED_FAMILIES: Array<{ pattern: RegExp; field: string }> = [
  { pattern: /^LINE_ITEM_CUSTOM_FIELD_(\d+)_/, field: "lineItemCustomFieldIds" },
  { pattern: /^ORDER_CUSTOM_FIELD_(\d+)_/, field: "orderCustomFieldIds" },
  { pattern: /^CREATIVE_CUSTOM_FIELD_(\d+)_/, field: "creativeCustomFieldIds" },
  { pattern: /^CMS_METADATA_DIMENSION_(\d+)_/, field: "cmsMetadataDimensionKeyIds" },
  { pattern: /^CUSTOM_DIMENSION_(\d+)_/, field: "customDimensionKeyIds" },
  { pattern: /^EKV_DIMENSION_(\d+)_/, field: "ekvDimensionKeyIds" },
];

export function templatedFamily(name: string): { field: string; slot: number } | undefined {
  for (const { pattern, field } of TEMPLATED_FAMILIES) {
    const m = pattern.exec(name);
    if (m) return { field, slot: Number(m[1]) };
  }
  return undefined;
}

const COMPAT_RE = /Compatible with the following report types:\s*([^]*?)(?:Data format:|$)/;
const FORMAT_RE = /Data format:\s*`([A-Z_]+)`/;
const TICKED_RE = /`([A-Z_][A-Z0-9_]*)`/g;

function parseEntry(raw: { name: string; description: string }): VocabEntry {
  const compat = COMPAT_RE.exec(raw.description);
  const types = compat ? [...compat[1]!.matchAll(TICKED_RE)].map((m) => m[1]!) : [];
  const format = FORMAT_RE.exec(raw.description);
  const templated = templatedFamily(raw.name);
  return {
    name: raw.name,
    description: raw.description.replace(/\s+/g, " ").trim(),
    ...(types.length > 0
      ? { reportTypes: [...new Set(types)] }
      : // GAM declares nothing for templated dimensions. Verified working in
        // HISTORICAL, so say HISTORICAL and mark the provenance rather than
        // dropping them out of every scoped list, which is what hid them.
        templated
        ? { reportTypes: ["HISTORICAL"], inferredCompatibility: true }
        : {}),
    ...(format ? { dataFormat: format[1] } : {}),
    ...(templated ? { requiresKeyIds: templated.field, keySlot: templated.slot } : {}),
  };
}

const FILES: Record<string, string> = {
  dimensions: "report-dimensions.json",
  metrics: "report-metrics.json",
  date_ranges: "report-date-ranges.json",
};

const cache = new Map<string, VocabEntry[]>();

export function loadVocabulary(kind: string): VocabEntry[] {
  let entries = cache.get(kind);
  if (!entries) {
    const file = FILES[kind];
    if (!file) throw new Error(`unknown vocabulary kind ${kind}`);
    const raw = JSON.parse(readFileSync(join(CATALOG_DIR, file), "utf-8")) as Array<{
      name: string;
      description: string;
    }>;
    entries = raw.map(parseEntry);
    cache.set(kind, entries);
  }
  return entries;
}

/** Every report type any dimension or metric declares — the real scope list. */
export function knownReportTypes(): string[] {
  const seen = new Set<string>();
  for (const kind of ["dimensions", "metrics"]) {
    for (const e of loadVocabulary(kind)) for (const t of e.reportTypes ?? []) seen.add(t);
  }
  return [...seen].sort();
}

/**
 * Nearest names to something the caller got wrong.
 *
 * An error that only says "unknown" costs a round trip and teaches nothing; an
 * error that names the alternatives is self-correcting. Ranked by shared
 * word-parts first (GAM names are underscore-compounded, so a caller who wants
 * viewability usually got one word right) then by simple closeness.
 */
export function nearestNames(wanted: string, candidates: string[], howMany = 5): string[] {
  // GAM names are UPPER_SNAKE; callers frequently type camelCase (PQL columns
  // are camelCase, so the habit is well-earned). Split camelCase into the same
  // shape before comparing, or "CostPerUnit" has no word boundaries at all and
  // degrades to a prefix match on "C".
  const w = wanted
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  const words = w.split("_").filter((p) => p.length > 2);
  const wordSet = new Set(words);
  const scored = candidates.map((name) => {
    const parts = name.split("_").filter((p) => p.length > 2);
    let exact = 0;
    let stem = 0;
    for (const part of parts) {
      if (wordSet.has(part)) {
        exact += 1;
        continue;
      }
      // "VIEWABILITY" should reach "VIEWABLE", "IMPRESSION" should reach
      // "IMPRESSIONS" — an exact word match alone is too brittle for a
      // vocabulary that inflects its own terms
      if (words.some((qw) => (qw.length >= 4 && part.startsWith(qw.slice(0, 4))) || part.startsWith(qw) || qw.startsWith(part))) {
        stem += 1;
      }
    }
    const substring = name.includes(w) || w.includes(name) ? 1 : 0;
    // cheap closeness: longest common prefix, so typos land near their target
    let prefix = 0;
    while (prefix < Math.min(w.length, name.length) && w[prefix] === name[prefix]) prefix += 1;
    return { name, score: exact * 1000 + stem * 200 + substring * 100 + prefix };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || a.name.length - b.name.length)
    .slice(0, howMany)
    .map((s) => s.name);
}

/**
 * The message an unknown name should produce: what was wrong, what SCOPE it
 * was wrong for, and what to try instead.
 */
export function unknownNameMessage(
  what: string,
  wanted: string,
  candidates: string[],
  scope?: string,
): string {
  const near = nearestNames(wanted, candidates);
  const scoped = scope ? ` for report type ${scope}` : "";
  return near.length > 0
    ? `${what} "${wanted}" is not valid${scoped}. Did you mean ${near.map((n) => `"${n}"`).join(", ")}?`
    : `${what} "${wanted}" is not valid${scoped}, and nothing similar exists. ` +
      `List the valid names with gam_report_metadata(kind=${what.toLowerCase()}s${scope ? `, report_type=${scope}` : ""}).`;
}

/**
 * GAM UI-style "Total" metric names.
 *
 * The GAM UI labels the all-demand metrics "Total impressions", "Total
 * revenue", "Total ad requests", and the old SOAP API used TOTAL_* names, so
 * people (and models) write TOTAL_IMPRESSIONS. The REST API names that family
 * WITHOUT the prefix (IMPRESSIONS, REVENUE, AD_REQUESTS) and rejects TOTAL_*.
 * No REST metric starts with TOTAL_, so TOTAL_<X> maps to <X> whenever <X>
 * exists; the caller is told about every mapping.
 */
export function resolveMetricAliases(names: string[]): { names: string[]; notes: string[] } {
  const known = new Set(loadVocabulary("metrics").map((e) => e.name));
  const notes: string[] = [];
  const resolved = names.map((n) => {
    if (known.has(n) || !n.startsWith("TOTAL_")) return n;
    const bare = n.slice("TOTAL_".length);
    if (!known.has(bare)) return n;
    notes.push(`${n} → ${bare} (GAM UI "Total" metric; the API name has no TOTAL_ prefix)`);
    return bare;
  });
  return { names: resolved, notes };
}
