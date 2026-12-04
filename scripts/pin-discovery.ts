/**
 * Pin the REST discovery document and generate the report catalog.
 *
 * Writes:
 *   catalog/pin.json                — {revision, pinnedAt, dimensionCount, metricCount}
 *   catalog/discovery.json          — the full pinned discovery doc (for codegen + diffing)
 *   catalog/report-dimensions.json  — [{name, description}]
 *   catalog/report-metrics.json     — [{name, description}]
 *   catalog/report-date-ranges.json — [{name, description}]
 *   catalog/resources.json          — resource → methods index (reference)
 *
 * Re-run to refresh; diff catalog/pin.json revision to detect upstream changes
 * (the Beta ships ~2 breaking changes/quarter — see _notes/rest-vs-soap.md §5).
 */
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DISCOVERY_URL = "https://admanager.googleapis.com/$discovery/rest?version=v1";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CATALOG = join(ROOT, "catalog");

interface EnumProperty {
  type?: string;
  enum?: string[];
  enumDescriptions?: string[];
  items?: EnumProperty;
}

interface Schema {
  properties?: Record<string, EnumProperty & { $ref?: string; description?: string }>;
  enum?: string[];
  enumDescriptions?: string[];
}

interface DiscoveryDoc {
  revision?: string;
  schemas?: Record<string, Schema>;
  resources?: Record<string, unknown>;
}

function enumPairs(prop: EnumProperty | undefined): Array<{ name: string; description: string }> {
  const source = prop?.enum ? prop : prop?.items;
  if (!source?.enum) return [];
  return source.enum.map((name, i) => ({
    name,
    description: source.enumDescriptions?.[i] ?? "",
  }));
}

/** Find the schema (or property) whose enum contains a sentinel value. */
function findEnumBySentinel(doc: DiscoveryDoc, sentinel: string): Array<{ name: string; description: string }> {
  for (const schema of Object.values(doc.schemas ?? {})) {
    if (schema.enum?.includes(sentinel)) return enumPairs(schema as EnumProperty);
    for (const prop of Object.values(schema.properties ?? {})) {
      const pairs = enumPairs(prop);
      if (pairs.some((p) => p.name === sentinel)) return pairs;
    }
  }
  return [];
}

function methodIndex(resources: Record<string, unknown>, prefix = ""): Record<string, string[]> {
  const index: Record<string, string[]> = {};
  for (const [name, raw] of Object.entries(resources)) {
    const resource = raw as { methods?: Record<string, unknown>; resources?: Record<string, unknown> };
    const path = prefix ? `${prefix}.${name}` : name;
    if (resource.methods) index[path] = Object.keys(resource.methods).sort();
    if (resource.resources) Object.assign(index, methodIndex(resource.resources, path));
  }
  return index;
}

async function main(): Promise<void> {
  console.error(`Fetching discovery doc: ${DISCOVERY_URL}`);
  const response = await fetch(DISCOVERY_URL);
  if (!response.ok) throw new Error(`Discovery fetch failed: HTTP ${response.status}`);
  const doc = (await response.json()) as DiscoveryDoc;
  if (!doc.revision) throw new Error("Discovery doc has no revision field");

  const previous = existsSync(join(CATALOG, "pin.json"))
    ? (JSON.parse(readFileSync(join(CATALOG, "pin.json"), "utf-8")) as { revision?: string })
    : undefined;

  const dimensions = findEnumBySentinel(doc, "AD_UNIT_NAME");
  const metrics = findEnumBySentinel(doc, "AD_SERVER_IMPRESSIONS");
  const dateRanges = findEnumBySentinel(doc, "LAST_30_DAYS");
  // the sentinel could in principle match a huge enum (e.g. Dimensions) — a real
  // relative-date enum is a few dozen values; anything else is an extraction bug
  if (dateRanges.length === 0 || dateRanges.length >= 100) {
    throw new Error(`Date-range enum extraction looks wrong (${dateRanges.length} values)`);
  }
  if (dimensions.length < 100) throw new Error(`Dimension enum extraction looks wrong (${dimensions.length} values)`);
  if (metrics.length < 50) throw new Error(`Metric enum extraction looks wrong (${metrics.length} values)`);

  mkdirSync(CATALOG, { recursive: true });
  writeFileSync(join(CATALOG, "discovery.json"), JSON.stringify(doc));
  writeFileSync(
    join(CATALOG, "report-dimensions.json"),
    JSON.stringify(dimensions.filter((d) => !/UNSPECIFIED/.test(d.name)), null, 1),
  );
  writeFileSync(
    join(CATALOG, "report-metrics.json"),
    JSON.stringify(metrics.filter((m) => !/UNSPECIFIED/.test(m.name)), null, 1),
  );
  writeFileSync(
    join(CATALOG, "report-date-ranges.json"),
    JSON.stringify(dateRanges.filter((d) => !/UNSPECIFIED/.test(d.name)), null, 1),
  );
  writeFileSync(join(CATALOG, "resources.json"), JSON.stringify(methodIndex(doc.resources ?? {}), null, 1));
  writeFileSync(
    join(CATALOG, "pin.json"),
    JSON.stringify(
      {
        revision: doc.revision,
        pinnedAt: new Date().toISOString(),
        dimensionCount: dimensions.length,
        metricCount: metrics.length,
      },
      null,
      2,
    ),
  );

  console.error(
    `Pinned discovery revision ${doc.revision}` +
      (previous?.revision && previous.revision !== doc.revision
        ? ` (CHANGED from ${previous.revision} — review the beta release notes before continuing!)`
        : previous?.revision
          ? " (unchanged)"
          : " (first pin)"),
  );
  console.error(`Dimensions: ${dimensions.length} · Metrics: ${metrics.length} · Date ranges: ${dateRanges.length}`);
}

main().catch((error) => {
  console.error("pin-discovery failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
