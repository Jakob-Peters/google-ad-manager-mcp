import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { page } = await import("../../src/gam/shape.js");

const TOOLS_DIR = join(process.cwd(), "src/tools");
const toolFiles = readdirSync(TOOLS_DIR).filter((f) => f.endsWith(".ts"));

/** Each `defineTool({…})` / `defineRestListTool({…})` body. */
function toolBodies(source: string): Array<{ name: string; body: string }> {
  const out: Array<{ name: string; body: string }> = [];
  const re = /define(?:Rest List|RestList|)Tool\(\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    let depth = 0;
    let i = m.index + m[0].length - 1;
    const start = i;
    for (; i < source.length; i += 1) {
      if (source[i] === "{") depth += 1;
      else if (source[i] === "}") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const body = source.slice(start, i);
    out.push({ name: /name:\s*"([^"]+)"/.exec(body)?.[1] ?? "?", body });
  }
  return out;
}

/**
 * G1 — count/array agreement.
 *
 * `total` must describe what the caller can actually PAGE THROUGH. gam_users
 * client-filtered its rows AFTER capturing GAM's server-side total, so page()
 * saw 2 rows against a total of 3, concluded a page was missing, and emitted
 * nextOffset:2 — a cursor that returns nothing. The gap was filtering, and it
 * was reported as truncation. The hidden row was the salesperson on a deal
 * running to 2030.
 *
 * Structural rule: a tool that narrows its rows in-process must not hand
 * page() a server-derived total.
 */
describe("G1 — a filtered list never reports a server total", () => {
  it("no tool passes a server-derived total after filtering rows in-process", () => {
    const findings: string[] = [];
    // names that hold a count from the API, not from the array we are returning
    const SERVER_TOTALS = /total:\s*(totalSize|total)\b/;

    for (const file of toolFiles) {
      const source = readFileSync(join(TOOLS_DIR, file), "utf-8");
      for (const { name, body } of toolBodies(source)) {
        // an in-process narrowing of the rows we are about to return
        const narrows = /\brows\s*=\s*rows\.filter\(|\brows\s*=\s*\w+\.filter\(/.test(body);
        if (!narrows) continue;
        const pageCalls = [...body.matchAll(/page\(([^;]*?)\)\s*[,)]/gs)];
        for (const call of pageCalls) {
          if (SERVER_TOTALS.test(call[1]!)) {
            findings.push(
              `${file} ${name} — rows are filtered in-process but page() is handed a server total; ` +
                `the gap will be reported as pagination. Recompute the total, or report the dropped rows.`,
            );
          }
        }
      }
    }
    expect(findings, `count/array gate:\n${findings.join("\n")}`).toEqual([]);
  });

  it("page() never invents a cursor when the total matches what was returned", () => {
    const p = page([1, 2], { limit: 50, total: 2 });
    expect(p.truncated).toBe(false);
    expect(p.nextOffset).toBeUndefined();
  });

  it("page() DOES offer a cursor when the total genuinely exceeds the page", () => {
    const p = page([1, 2], { limit: 50, offset: 0, total: 9 });
    expect(p.truncated).toBe(true);
    expect(p.nextOffset).toBe(2);
    // a tool that takes no offset (page_token lists) says truncated, without a cursor it would refuse
    expect(page([1, 2], { limit: 50, total: 9 })).toEqual({ items: [1, 2], total: 9, truncated: true });
  });
});

/**
 * G4 — state vs evidence. A tool that emits a judgement must ship the data
 * that judgement rests on, so the caller can check it. This is the
 * generalisation of the diagnose fix: a confident verdict with no numbers
 * beside it is the single most dangerous payload shape we produce.
 */
describe("G4 — verdicts ship their evidence", () => {
  it("every tool that returns a verdict also returns delivery figures", () => {
    const findings: string[] = [];
    for (const file of toolFiles) {
      const source = readFileSync(join(TOOLS_DIR, file), "utf-8");
      for (const { name, body } of toolBodies(source)) {
        // does this tool RETURN a verdict field (not merely read one)?
        if (!/\n\s*verdict,|\bverdict:\s/.test(body)) continue;
        const shipsEvidence = /delivered|dailyDelivery|goalAttainment|pacingRows|actualPct/.test(body);
        if (!shipsEvidence) {
          findings.push(`${file} ${name} — returns a verdict with no delivery evidence beside it`);
        }
      }
    }
    expect(findings, `verdict-without-evidence:\n${findings.join("\n")}`).toEqual([]);
  });
});

/**
 * G7 — doc vs behaviour. A declared type/scope restriction that nothing checks
 * is worse than no docstring: gam_forecast_existing_line_item states it is
 * supported for STANDARD and SPONSORSHIP only, then returned a full forecast
 * for a PREFERRED_DEAL without comment. Either the doc is wrong or GAM coerced
 * silently, and the caller could not tell which.
 */
describe("G7 — declared restrictions are enforced or reported", () => {
  it("a tool that claims a type restriction checks the type at runtime", () => {
    const findings: string[] = [];
    for (const file of toolFiles) {
      const source = readFileSync(join(TOOLS_DIR, file), "utf-8");
      for (const { name, body } of toolBodies(source)) {
        const claims = /supports? this for|supported for|only for|line items only/i.test(body);
        if (!claims) continue;
        // the claim must be backed by an actual runtime check or a surfaced caveat
        const enforced = /lineItemType|defaults_applied|valueNotes|unsupportedType|checks_skipped|note:/.test(body);
        if (!enforced) {
          findings.push(`${file} ${name} — documents a type restriction that nothing verifies or reports`);
        }
      }
    }
    expect(findings, `doc-vs-behaviour:\n${findings.join("\n")}`).toEqual([]);
  });
});

/**
 * G2b — one field name per concept.
 *
 * Renaming a field in two of the three tools that emit it produced exactly the
 * defect class this remediation is about: gam_check_pacing and
 * gam_diagnose_line_item returned a DATED delivery series while
 * gam_get_line_item still returned the old positional array, so the same
 * concept had two shapes depending on which tool you asked. A canonical
 * renderer only helps if every emitter actually uses it.
 */
describe("G2b — a concept is emitted under ONE field name across all tools", () => {
  const CONCEPTS: Array<{ concept: string; canonical: string; banned: string[] }> = [
    {
      concept: "7-day delivery series",
      canonical: "dailyDelivery",
      banned: ["dailyDeliveryLast7Days", "deliveryData:", "last7Days:"],
    },
    {
      concept: "hierarchy path",
      canonical: "path",
      // every path must come from renderPath, never a hand-rolled join
      banned: ['.join(" > ")'],
    },
  ];

  it.each(CONCEPTS)("$concept is only ever `$canonical`", ({ canonical, banned }) => {
    const offenders: string[] = [];
    for (const file of toolFiles) {
      const source = readFileSync(join(TOOLS_DIR, file), "utf-8");
      source.split("\n").forEach((line, i) => {
        if (line.trimStart().startsWith("//") || line.trimStart().startsWith("*")) return;
        for (const bad of banned) {
          if (line.includes(bad)) offenders.push(`${file}:${i + 1} uses "${bad}" — the canonical field is "${canonical}"`);
        }
      });
    }
    expect(offenders, `inconsistent field naming:\n${offenders.join("\n")}`).toEqual([]);
  });
});

/**
 * G5 — numeric agreement, with tolerance, and ONLY where agreement is possible.
 *
 * The same logical figure served by two tools must agree within a live-counter
 * band. The scope restriction is the whole design: GAM's live delivery counters
 * drift by a few impressions between calls (24,197,370 vs 24,197,402 was
 * observed), so equality is wrong; and FORECAST volumes move by billions within
 * a session as inventory and reservations change (36.9bn → 18.0bn for one line
 * item), so comparing those at all would produce constant false positives.
 * A gate that cries wolf gets switched off, which is worse than not having it.
 */
describe("G5 — live counters agree within tolerance; forecasts are excluded", () => {
  /** Live counters drift between calls; 0.5% covers observed drift without hiding a real divergence. */
  const TOLERANCE = 0.005;

  function agrees(a: number, b: number): boolean {
    if (a === b) return true;
    const scale = Math.max(Math.abs(a), Math.abs(b));
    return scale === 0 ? true : Math.abs(a - b) / scale <= TOLERANCE;
  }

  it("accepts observed live-counter drift", () => {
    // the real pair seen across gam_find_line_items and gam_forecast_delivery
    expect(agrees(24_197_370, 24_197_402)).toBe(true);
  });

  it("still rejects a genuine divergence", () => {
    expect(agrees(686_148, 833_333)).toBe(false); // delivered vs goal — different things
    expect(agrees(40, 110)).toBe(false); // the N1 ad-unit count mismatch
  });

  it("is not applied to forecast volumes, which legitimately move", () => {
    // 36.9bn → 18.0bn within one session is expected, not a defect
    expect(agrees(36_890_758_065, 18_000_000_000)).toBe(false);
    // ...which is exactly why forecast figures must never be fed to this gate
  });

  /**
   * The structural half: a cross-tool count must be produced by the SAME
   * predicate as the tool it cites. gam_sites' scopeNote counted ad units with
   * its own name/code test while pointing the caller at gam_ad_unit_tree, which
   * matches name OR code OR path — 40 versus 110 for the same question.
   */
  it("a tool that cites another tool's count uses that tool's own predicate", () => {
    const findings: string[] = [];
    for (const file of toolFiles) {
      const source = readFileSync(join(TOOLS_DIR, file), "utf-8");
      // a hand-rolled ad-unit name/code test outside inventory.ts is a second
      // definition of a question inventory.ts already answers
      source.split("\n").forEach((line, i) => {
        if (file === "inventory.ts") return;
        if (/\.name\?\.toLowerCase\(\)\.includes\(.*\|\|.*\.code\?\.toLowerCase\(\)\.includes\(/.test(line)) {
          findings.push(`${file}:${i + 1} re-implements ad-unit matching — use adUnitMatches() from inventory.ts`);
        }
      });
    }
    expect(findings, `duplicate matching logic:\n${findings.join("\n")}`).toEqual([]);
  });
});

/**
 * G8 — advertised parameters exist.
 *
 * gam_targeting_keys' `reportableVia` tells the caller to pass
 * `gam_run_report(custom_dimension_key_ids)`. If that parameter is ever
 * removed or renamed, the instruction becomes a dead end that a strict client
 * rejects locally — the user never reaches the server and the feature looks
 * broken while working perfectly. Guidance that names another tool's parameter
 * is a contract between two tools, and contracts get tested.
 */
describe("G8 — a parameter named in guidance exists on the tool it names", () => {
  it("every gam_run_report(param) referenced anywhere in src/tools is declared", async () => {
    const { ALL_TOOLS } = await import("../../src/tools/index.js");
    const declared = new Map(ALL_TOOLS.map((t) => [t.name, new Set(Object.keys(t.inputSchema ?? {}))]));

    const findings: string[] = [];
    for (const file of toolFiles) {
      const source = readFileSync(join(TOOLS_DIR, file), "utf-8");
      // matches "gam_run_report(custom_dimension_key_ids)" and friends
      for (const m of source.matchAll(/\b(gam_[a-z_]+)\((\w+)[=)]/g)) {
        const [, tool, param] = m;
        const params = declared.get(tool!);
        if (!params) continue; // not one of ours
        if (!params.has(param!)) {
          findings.push(`${file} points callers at ${tool}(${param}) — no such parameter on ${tool}`);
        }
      }
    }
    expect(findings, `advertised-but-missing parameters:\n${findings.join("\n")}`).toEqual([]);
  });

  it("every requiresKeyIds field maps to a real gam_run_report parameter", async () => {
    const { ALL_TOOLS } = await import("../../src/tools/index.js");
    const { loadVocabulary } = await import("../../src/gam/report-vocabulary.js");
    const runReport = ALL_TOOLS.find((t) => t.name === "gam_run_report")!;
    const params = new Set(Object.keys(runReport.inputSchema ?? {}));

    // ReportDefinition field → the snake_case parameter that fills it
    const expected: Record<string, string> = {
      customDimensionKeyIds: "custom_dimension_key_ids",
      lineItemCustomFieldIds: "line_item_custom_field_ids",
      orderCustomFieldIds: "order_custom_field_ids",
      creativeCustomFieldIds: "creative_custom_field_ids",
      cmsMetadataDimensionKeyIds: "cms_metadata_key_ids",
      ekvDimensionKeyIds: "ekv_dimension_key_ids",
    };

    const fieldsInUse = new Set(
      loadVocabulary("dimensions")
        .map((e) => e.requiresKeyIds)
        .filter((f): f is string => Boolean(f)),
    );
    const unreachable = [...fieldsInUse].filter((f) => !expected[f] || !params.has(expected[f]!));
    expect(
      unreachable,
      `dimensions advertise these key-id fields but gam_run_report cannot accept them:\n${unreachable.join("\n")}`,
    ).toEqual([]);
  });
});
