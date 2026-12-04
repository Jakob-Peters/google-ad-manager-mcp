import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

/**
 * G6 — enum round-trip.
 *
 * Every value a tool EMITS must be accepted by that tool's own filters.
 * gam_audience_segments returned status "UNUSED" while its own status filter
 * accepted only ACTIVE and INACTIVE: a value the tool produced could not be
 * fed back into the tool that produced it, and there was no way to ask for
 * the unused segments at all.
 *
 * That class is mechanically detectable — the pinned discovery doc holds the
 * real enum for every REST field — so it is a linter, not an audit.
 */

interface DiscoveryEnum {
  schema: string;
  property: string;
  values: string[];
}

const discovery = JSON.parse(readFileSync(join(process.cwd(), "catalog/discovery.json"), "utf-8")) as {
  schemas: Record<string, { properties?: Record<string, { enum?: string[] }> }>;
};

const enumsByProperty = new Map<string, DiscoveryEnum[]>();
for (const [schema, def] of Object.entries(discovery.schemas ?? {})) {
  for (const [property, prop] of Object.entries(def.properties ?? {})) {
    if (!prop.enum || prop.enum.length === 0) continue;
    const list = enumsByProperty.get(property) ?? [];
    // GAM prefixes every enum with an *_UNSPECIFIED sentinel that is never a
    // real value and must never appear in a filter
    list.push({ schema, property, values: prop.enum.filter((v) => !v.endsWith("_UNSPECIFIED")) });
    enumsByProperty.set(property, list);
  }
}

function snakeToCamel(name: string): string {
  return name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

/** `param: z.enum(["A", "B"])` occurrences with their offset in the source. */
function toolEnums(source: string): Array<{ param: string; values: string[]; index: number; line: number }> {
  const out: Array<{ param: string; values: string[]; index: number; line: number }> = [];
  const re = /(\w+):\s*z\s*\n?\s*\.enum\(\[([^\]]*)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const values = [...m[2]!.matchAll(/"([^"]+)"/g)].map((v) => v[1]!);
    if (values.length === 0) continue;
    out.push({ param: m[1]!, values, index: m.index, line: source.slice(0, m.index).split("\n").length });
  }
  return out;
}

/**
 * Each `defineTool({…})` block, so an enum is only ever compared against the
 * schema THAT tool reads. Matching per FILE is too coarse — most files hold
 * several tools, and cross-matching one tool's enum against another's schema
 * produces noise that gets a linter switched off.
 */
function toolBlocks(source: string): Array<{ start: number; end: number; name: string }> {
  const blocks: Array<{ start: number; end: number; name: string }> = [];
  const re = /defineTool\(\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    let depth = 0;
    let i = m.index + "defineTool(".length;
    const start = i;
    for (; i < source.length; i += 1) {
      if (source[i] === "{") depth += 1;
      else if (source[i] === "}") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const body = source.slice(start, i);
    blocks.push({ start, end: i, name: /name:\s*"([^"]+)"/.exec(body)?.[1] ?? "?" });
  }
  return blocks;
}

/** REST resource path → discovery schema name (adUnits → AdUnit). */
function schemaFromResource(resource: string): string {
  const singular = resource.endsWith("ies")
    ? `${resource.slice(0, -3)}y`
    : resource.endsWith("ses")
      ? resource.slice(0, -2)
      : resource.endsWith("s")
        ? resource.slice(0, -1)
        : resource;
  return singular.charAt(0).toUpperCase() + singular.slice(1);
}

describe("G6 — enum filters round-trip against the pinned schema", () => {
  it("no tool filter omits values its own schema can emit", () => {
    const dir = join(process.cwd(), "src/tools");
    const findings: string[] = [];

    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      const source = readFileSync(join(dir, file), "utf-8");
      for (const block of toolBlocks(source)) {
        const body = source.slice(block.start, block.end);
        // the REST resources THIS tool reads
        const schemas = new Set(
          [...body.matchAll(/networks\/\$\{networkCode\}\/(\w+)/g)].map((m) => schemaFromResource(m[1]!)),
        );
        if (schemas.size === 0) continue; // SOAP-only tool: nothing to check against

        for (const { param, values, line } of toolEnums(body)) {
          const property = snakeToCamel(param);
          for (const candidate of enumsByProperty.get(property) ?? []) {
            if (![...schemas].some((r) => candidate.schema.endsWith(`__${r}`))) continue;
            const missing = candidate.values.filter((v) => !values.includes(v));
            if (missing.length > 0) {
              const at = source.slice(0, block.start).split("\n").length + line - 1;
              findings.push(
                `${file}:${at} ${block.name} — ${param} accepts [${values.join(", ")}] but ` +
                  `${candidate.property} can be [${candidate.values.join(", ")}]; cannot filter for: ${missing.join(", ")}`,
              );
            }
          }
        }
      }
    }

    expect(findings, `enum round-trip failures:\n${findings.join("\n")}`).toEqual([]);
  });
});
