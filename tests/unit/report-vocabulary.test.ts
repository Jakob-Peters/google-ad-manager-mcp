import { describe, expect, it } from "vitest";

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { loadVocabulary, knownReportTypes, nearestNames, unknownNameMessage } = await import(
  "../../src/gam/report-vocabulary.js"
);
const { resolveReportType } = await import("../../src/tools/report-metadata.js");

describe("vocabulary parsing — compatibility out of prose", () => {
  it("extracts report types and data format from the description", () => {
    const dims = loadVocabulary("dimensions");
    const entry = dims.find((e) => e.name === "ACTIVE_VIEW_MEASUREMENT_SOURCE")!;
    expect(entry.reportTypes).toContain("HISTORICAL");
    expect(entry.dataFormat).toBe("ENUM");
  });

  it("leaves reportTypes undefined when GAM declares none, rather than guessing", () => {
    const dims = loadVocabulary("dimensions");
    // rev 20261203: LANDING_PAGE_DOMAIN gained a declaration; its deprecated predecessor lost one
    const undeclared = dims.find((e) => e.name === "ADVERTISER_DOMAIN_NAME")!;
    expect(undeclared.reportTypes).toBeUndefined();
  });

  it("knows every report type the catalog references", () => {
    const types = knownReportTypes();
    expect(types).toContain("HISTORICAL");
    expect(types).toContain("AD_SPEED");
    expect(types).toContain("REACH");
    // sorted and de-duplicated
    expect([...types].sort()).toEqual(types);
    expect(new Set(types).size).toBe(types.length);
  });

  it("scopes are genuinely different — this is why report_type matters", () => {
    const metrics = loadVocabulary("metrics");
    const historical = metrics.filter((e) => e.reportTypes?.includes("HISTORICAL")).map((e) => e.name);
    const adSpeed = metrics.filter((e) => e.reportTypes?.includes("AD_SPEED")).map((e) => e.name);
    const onlyHistorical = historical.filter((n) => !adSpeed.includes(n));
    expect(onlyHistorical.length).toBeGreaterThan(100);
  });
});

describe("nearestNames — errors that teach", () => {
  it("maps camelCase to the UPPER_SNAKE name the API wants", () => {
    const dims = loadVocabulary("dimensions").map((e) => e.name);
    expect(nearestNames("advertiserName", dims)[0]).toBe("ADVERTISER_NAME");
  });

  it("reaches an inflected term (VIEWABILITY → VIEWABLE)", () => {
    const metrics = loadVocabulary("metrics").map((e) => e.name);
    expect(nearestNames("VIEWABILITY_RATE", metrics, 8)).toContain("ACTIVE_VIEW_VIEWABLE_IMPRESSIONS_RATE");
  });

  it("names the scope the value was wrong FOR", () => {
    const msg = unknownNameMessage("Metric", "CostPerUnit", ["CLICKS", "CTR"], "AD_SPEED");
    expect(msg).toContain('"CostPerUnit"');
    expect(msg).toContain("AD_SPEED");
    expect(msg).toContain("Did you mean");
  });

  it("says so plainly when nothing is close, instead of suggesting noise", () => {
    const msg = unknownNameMessage("Metric", "ZZZZZZZZ", ["CLICKS", "CTR"]);
    expect(msg).toContain("nothing similar exists");
    expect(msg).toContain("gam_report_metadata");
  });
});

describe("resolveReportType — plain words reach the enum", () => {
  it("accepts the real enum", () => {
    expect(resolveReportType("AD_SPEED")).toEqual({ type: "AD_SPEED" });
  });

  it("accepts how a person actually says it", () => {
    expect(resolveReportType("speed")).toEqual({ type: "AD_SPEED" });
    expect(resolveReportType("delivery")).toEqual({ type: "HISTORICAL" });
    expect(resolveReportType("reach")).toEqual({ type: "REACH" });
  });

  it("normalises spacing and case", () => {
    expect(resolveReportType("ad speed")).toEqual({ type: "AD_SPEED" });
    expect(resolveReportType("  historical ")).toEqual({ type: "HISTORICAL" });
  });

  it("lists every valid type when it cannot resolve one", () => {
    const r = resolveReportType("nonsense");
    expect("error" in r).toBe(true);
    if ("error" in r) {
      expect(r.error).toContain("HISTORICAL");
      expect(r.error).toContain("AD_SPEED");
    }
  });
});

const { templatedFamily } = await import("../../src/gam/report-vocabulary.js");

/**
 * The 241 dimensions GAM declares no compatibility for are not obscure: they
 * are the custom-dimension, custom-field, CMS-metadata and enhanced-key-value
 * families. Dropping undeclared entries from scoped lists hid every one of
 * them — including CUSTOM_DIMENSION_*_VALUE, which is how key-values reach a
 * report at all.
 */
describe("templated dimension families", () => {
  it("recognises every family and its slot", () => {
    expect(templatedFamily("CUSTOM_DIMENSION_0_VALUE")).toEqual({ field: "customDimensionKeyIds", slot: 0 });
    expect(templatedFamily("CUSTOM_DIMENSION_7_VALUE_ID")).toEqual({ field: "customDimensionKeyIds", slot: 7 });
    expect(templatedFamily("LINE_ITEM_CUSTOM_FIELD_12_VALUE_BOOL")).toEqual({ field: "lineItemCustomFieldIds", slot: 12 });
    expect(templatedFamily("ORDER_CUSTOM_FIELD_3_VALUE")).toEqual({ field: "orderCustomFieldIds", slot: 3 });
    expect(templatedFamily("CREATIVE_CUSTOM_FIELD_1_VALUE_DOUBLE")).toEqual({ field: "creativeCustomFieldIds", slot: 1 });
    expect(templatedFamily("CMS_METADATA_DIMENSION_9_VALUE")).toEqual({ field: "cmsMetadataDimensionKeyIds", slot: 9 });
    expect(templatedFamily("EKV_DIMENSION_2_VALUE_ID")).toEqual({ field: "ekvDimensionKeyIds", slot: 2 });
  });

  it("does not mistake an ordinary dimension for a templated one", () => {
    expect(templatedFamily("KEY_VALUES_NAME")).toBeUndefined();
    expect(templatedFamily("LINE_ITEM_NAME")).toBeUndefined();
    expect(templatedFamily("ADVERTISER_NAME")).toBeUndefined();
  });

  it("templated dimensions are VISIBLE in a HISTORICAL scope, annotated with what they need", () => {
    const dims = loadVocabulary("dimensions");
    const cd = dims.find((e) => e.name === "CUSTOM_DIMENSION_0_VALUE")!;
    // verified live: this runs in a HISTORICAL report when the key id is supplied
    expect(cd.reportTypes).toContain("HISTORICAL");
    expect(cd.inferredCompatibility).toBe(true); // provenance is stated, not implied
    expect(cd.requiresKeyIds).toBe("customDimensionKeyIds");
    expect(cd.keySlot).toBe(0);
  });

  it("every templated dimension carries its key-id field — none is left unusable", () => {
    const orphans = loadVocabulary("dimensions")
      .filter((e) => templatedFamily(e.name))
      .filter((e) => !e.requiresKeyIds || e.keySlot === undefined);
    expect(orphans.map((e) => e.name)).toEqual([]);
  });

  it("no dimension is invisible in every scope — hiding is what caused this", () => {
    const dims = loadVocabulary("dimensions");
    const invisible = dims.filter((e) => !e.reportTypes || e.reportTypes.length === 0);
    // Two remain undeclared upstream. KEY_VALUES_SET is the important one:
    // GAM's own description says it corresponds to "Key-values" in the UI and
    // then leaves the compatibility list EMPTY. Neither is hidden — scoped
    // lists now INCLUDE undeclared entries with a flag.
    expect(invisible.map((e) => e.name).sort()).toEqual(["ADVERTISER_DOMAIN_NAME", "KEY_VALUES_SET"]);
  });
});
