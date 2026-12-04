import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { creativeFlagMeaning } = await import("../../src/gam/flags.js");
const { checkCreatives } = await import("../../src/tools/diagnose.js");
const { computePacing } = await import("../../src/tools/pacing.js");

/**
 * Regression pins: gam_diagnose_line_item
 * returned verdict BROKEN for a PREFERRED_DEAL that was serving normally, because GAM's
 * `missingCreatives` flag was treated as a hard cannot-serve blocker
 * regardless of line item type.
 */

const ACTIVE_970x250 = [{ status: "ACTIVE", effectiveSizes: ["970x250"], name: "c", type: "ProgrammaticCreative" }];
const PLACEHOLDER_970x250 = { creativePlaceholders: [{ size: { width: 970, height: 250, sizeType: "PIXEL" } }] };

describe("creativeFlagMeaning", () => {
  it("treats the flag as noise on types whose creatives arrive from the buyer", () => {
    for (const type of ["PREFERRED_DEAL", "PROGRAMMATIC_GUARANTEED", "AD_EXCHANGE", "ADSENSE", "ADMOB", "CLICK_TRACKING"]) {
      const meaning = creativeFlagMeaning(type);
      expect(meaning.meaningful, `${type} must not be judged on missingCreatives`).toBe(false);
      expect(meaning.reason).toBeTruthy();
    }
  });

  it("treats the flag as real on trafficked types", () => {
    for (const type of ["STANDARD", "SPONSORSHIP", "PRICE_PRIORITY", "HOUSE", "NETWORK", "BULK"]) {
      expect(creativeFlagMeaning(type).meaningful, `${type} must still be judged on missingCreatives`).toBe(true);
    }
  });

  it("fails OPEN on an unknown type — a new GAM enum surfaces a check, it does not silence one", () => {
    expect(creativeFlagMeaning("SOME_FUTURE_TYPE").meaningful).toBe(true);
    expect(creativeFlagMeaning(undefined).meaningful).toBe(true);
  });
});

describe("checkCreatives — type gating", () => {
  it("does NOT fail a PREFERRED_DEAL carrying the missing-creatives flag", () => {
    const checks = checkCreatives(
      { ...PLACEHOLDER_970x250, missingCreatives: true, lineItemType: "PREFERRED_DEAL" },
      ACTIVE_970x250,
    );
    const creatives = checks.find((c) => c.check === "creatives")!;
    expect(creatives.status).not.toBe("FAIL");
    expect(creatives.detail).toMatch(/carries no signal/i);
  });

  it("still fails a STANDARD line item with no creative covering its only size", () => {
    const checks = checkCreatives(
      { ...PLACEHOLDER_970x250, missingCreatives: true, lineItemType: "STANDARD" },
      [{ status: "ACTIVE", effectiveSizes: ["300x250"] }],
    );
    expect(checks.find((c) => c.check === "creatives")!.status).toBe("FAIL");
    expect(checks.find((c) => c.check === "creative_size_fit")!.status).toBe("FAIL");
  });

  it("never ships creatives:FAIL above creative_size_fit:OK — the two must be reconciled", () => {
    for (const type of ["STANDARD", "PREFERRED_DEAL", "SPONSORSHIP", "HOUSE"]) {
      const checks = checkCreatives(
        { ...PLACEHOLDER_970x250, missingCreatives: true, lineItemType: type },
        ACTIVE_970x250,
      );
      const creatives = checks.find((c) => c.check === "creatives")!;
      const sizeFit = checks.find((c) => c.check === "creative_size_fit");
      if (sizeFit?.status === "OK") {
        expect(creatives.status, `${type}: FAIL cannot sit above a passing size-fit check`).not.toBe("FAIL");
      }
    }
  });

  it("keeps the zero-association case honest for programmatic types", () => {
    const checks = checkCreatives({ missingCreatives: true, lineItemType: "AD_EXCHANGE", creativePlaceholders: [] }, []);
    expect(checks[0]!.status).toBe("INFO");
  });
});

describe("computePacing — the flag travels with its own applicability", () => {
  it("marks the flag uninformative on programmatic types so consumers cannot misread it", () => {
    const row = computePacing(
      { name: "networks/1111/lineItems/1", status: "DELIVERING", lineItemType: "PREFERRED_DEAL", missingCreatives: true },
      new Date("2026-08-24T12:00:00Z"),
    );
    expect(row.missingCreatives).toBe(true);
    expect(row.missingCreativesInformative).toBe(false);
  });

  it("keeps it informative on STANDARD", () => {
    const row = computePacing(
      { name: "networks/1111/lineItems/1", status: "DELIVERING", lineItemType: "STANDARD", missingCreatives: true },
      new Date("2026-08-24T12:00:00Z"),
    );
    expect(row.missingCreativesInformative).toBe(true);
  });
});

/**
 * Lint gate: a bare `.slice(0, n)` on a result array is how a payload comes to
 * claim 12 and ship 10. Anything capping a list must go through capped() or
 * emit its own explicit *Truncated flag alongside.
 */
describe("no silent caps in src/tools", () => {
  it("every list cap is either capped() or paired with an explicit truncation flag", () => {
    const dir = join(process.cwd(), "src/tools");
    const offenders: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      const lines = readFileSync(join(dir, file), "utf8").split("\n");
      lines.forEach((line, i) => {
        const m = /\.slice\(0,\s*(\d+)\)/.exec(line);
        if (!m) return;
        // not list caps: string truncation, date slicing, and a slice rendered
        // straight into a message as an illustrative example (".map(…).join(…)")
        if (/toISOString|snippet|Date\.parse|`\$\{/.test(line)) return;
        if (/\.slice\(0,\s*\d+\)\s*\n?\s*\.?map\(.*\.join\(/.test(line)) return;
        // `for (const x of xs.slice(0, n))` bounds WORK, not a returned list
        if (/for\s*\(\s*const\s+\w+\s+of\s+[\w.]+\.slice\(0,\s*\d+\)\s*\)/.test(line)) return;
        const window = lines.slice(Math.max(0, i - 4), i + 6).join("\n");
        if (/[Tt]runcated|capped\(/.test(window)) return;
        offenders.push(`${file}:${i + 1} ${line.trim()}`);
      });
    }
    expect(offenders, `silent list caps found — route through capped():\n${offenders.join("\n")}`).toEqual([]);
  });
});
