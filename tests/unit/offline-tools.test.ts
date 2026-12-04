import { describe, expect, it } from "vitest";

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { geoLookupTool } = await import("../../src/tools/geo.js");
const { reportMetadataTool } = await import("../../src/tools/report-metadata.js");

interface GeoResult {
  results: Array<{ search: string; items: Array<{ id: number; name: string; type: string; countryCode: string }> }>;
}

interface MetaResult {
  kind: string;
  catalogRevision: string;
  totalInCatalog: number;
  matched: number;
  items: Array<{ name: string; description: string }>;
}

describe("gam_geo_lookup (local pack)", () => {
  it("finds Copenhagen with its known GAM criteria id", async () => {
    const result = (await geoLookupTool.handler({ search: ["Copenhagen"] })) as GeoResult;
    const first = result.results[0]!.items[0]!;
    expect(first.id).toBe(1005010); // verified id from the offline geo pack
    expect(first.countryCode).toBe("DK");
  });

  it("finds Denmark as a Country with id 2208", async () => {
    const result = (await geoLookupTool.handler({ search: ["Denmark"], type: "Country" })) as GeoResult;
    expect(result.results[0]!.items[0]).toMatchObject({ id: 2208, type: "Country" });
  });

  it("filters by country code", async () => {
    const result = (await geoLookupTool.handler({ search: ["Oslo"], country_code: "NO" })) as GeoResult;
    expect(result.results[0]!.items.length).toBeGreaterThan(0);
    for (const item of result.results[0]!.items) expect(item.countryCode).toBe("NO");
  });

  it("ranks exact matches first", async () => {
    const result = (await geoLookupTool.handler({ search: ["Aarhus"], country_code: "DK" })) as GeoResult;
    expect(result.results[0]!.items[0]!.name.toLowerCase()).toBe("aarhus");
  });
});

describe("gam_report_metadata (pinned catalog)", () => {
  it("finds the pricing-rule dimensions (UPR reporting impact)", async () => {
    const result = (await reportMetadataTool.handler({ kind: "dimensions", search: "pricing_rule" })) as MetaResult;
    const names = result.items.map((e) => e.name);
    expect(names).toContain("PRICING_RULE_ID");
    expect(names).toContain("PRICING_RULE_NAME");
    expect(names).toContain("FIRST_LOOK_PRICING_RULE_ID");
  });

  it("finds fill-rate metrics for the ad_unit_fill_rate preset", async () => {
    const result = (await reportMetadataTool.handler({ kind: "metrics", search: "fill" })) as MetaResult;
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.items.some((e) => /FILL/i.test(e.name) || /fill/i.test(e.description))).toBe(true);
  });

  it("serves relative date ranges incl. LAST_30_DAYS", async () => {
    const result = (await reportMetadataTool.handler({ kind: "date_ranges" })) as MetaResult;
    expect(result.totalInCatalog).toBeGreaterThan(30);
    expect(result.items.map((e) => e.name)).toContain("LAST_30_DAYS");
  });

  it("reports the pinned revision and paginates", async () => {
    const p1 = (await reportMetadataTool.handler({ kind: "dimensions", limit: 5 })) as MetaResult & {
      nextOffset?: number;
    };
    expect(p1.catalogRevision).toMatch(/^\d{8}$/);
    expect(p1.items.length).toBe(5);
    expect(p1.nextOffset).toBe(5);
    expect(p1.totalInCatalog).toBeGreaterThan(700);
  });
});
