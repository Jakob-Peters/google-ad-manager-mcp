import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { findCreativesTool, yieldGroupsTool } = await import("../../src/tools/creatives-yield.js");

// REST since rev 20261203 (were SOAP CreativeService / YieldGroupService)
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const params = (call: number) => new URL(String(vi.mocked(fetch).mock.calls[call]![0])).searchParams;

describe("gam_find_creatives", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("builds name/advertiser/size filters (quoted, never interpolated raw) and shapes rows", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        creatives: [
          {
            name: "networks/1111/creatives/77",
            displayName: "Summer banner",
            advertiser: "networks/1111/companies/900",
            size: { width: 970, height: 250, sizeType: "PIXEL" },
            previewUrl: "https://p",
            updateTime: "2026-08-01T07:00:00Z",
            html5Creative: {},
          },
        ],
        totalSize: 1,
      }),
    );
    const result = (await findCreativesTool.handler({ search: "summer", advertiser_id: "900", size: "970x250" })) as {
      items: Array<Record<string, unknown>>;
    };
    const filter = params(0).get("filter")!;
    expect(filter).toContain('displayName = "*summer*"');
    expect(filter).toContain('advertiser = "networks/1111/companies/900"');
    expect(filter).toContain("size.width = 970");
    expect(filter).toContain("size.height = 250");
    expect(params(0).get("orderBy")).toBe("updateTime desc");
    expect(result.items[0]).toMatchObject({
      id: 77,
      name: "Summer banner",
      type: "Html5Creative",
      size: "970x250",
      advertiserId: 900,
      previewUrl: "https://p",
      lastModified: "2026-08-01T07:00:00Z",
    });
  });

  it("escapes quotes in the search so it cannot break out of the filter string", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ creatives: [] }));
    await findCreativesTool.handler({ search: 'a" OR name = "x' });
    expect(params(0).get("filter")).toBe('displayName = "*a\\" OR name = \\"x*"');
  });

  it("fetches specific ids via a name-OR list of validated digits", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ creatives: [] }));
    await findCreativesTool.handler({ creative_ids: ["1", "2"] });
    expect(params(0).get("filter")).toBe('(name = "networks/1111/creatives/1") OR (name = "networks/1111/creatives/2")');
  });
});

describe("gam_yield_groups", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("derives formats/platforms from targeting, converts manual CPM once, and names each partner", async () => {
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (String(url).includes("/yieldPartners"))
        return json({ yieldPartners: [{ name: "networks/1111/yieldPartners/4444", displayName: "Rubicon Project", company: "networks/1111/companies/4444" }] });
      return json({
        yieldGroups: [
          {
            name: "networks/1111/yieldGroups/55",
            displayName: "Web banners",
            status: "ACTIVE",
            targeting: {
              requestFormatTargeting: { bannerEnabled: true, nativeAdvancedEnabled: false },
              requestPlatformTargeting: { requestPlatforms: ["BROWSER"] },
              inventoryTargeting: { targetedAdUnits: [{ adUnit: "a" }, { adUnit: "b" }] },
            },
            adSources: [
              {
                adSourceId: "9001",
                company: "networks/1111/companies/4444",
                status: "ACTIVE",
                manualCpm: { currencyCode: "EUR", units: "12", nanos: 500000000 },
                overrideDynamicCpm: true,
                openBiddingSettings: { integrationType: "OPEN_BIDDING" },
              },
            ],
          },
        ],
        totalSize: 1,
      });
    });
    const result = (await yieldGroupsTool.handler({ search: "banners" })) as { items: Array<Record<string, unknown>> };
    expect(params(0).get("filter")).toBe('displayName = "*banners*"'); // REST: name IS filterable server-side
    expect(result.items[0]).toMatchObject({
      id: "55",
      name: "Web banners",
      status: "ACTIVE",
      formats: ["BANNER"],
      platforms: ["BROWSER"],
      inventoryTargeting: { targetedAdUnits: 2, excludedAdUnits: 0, targetedPlacements: 0 },
    });
    expect((result.items[0]!.adSources as Array<Record<string, unknown>>)[0]).toEqual({
      adSourceId: "9001",
      companyId: "4444",
      partnerName: "Rubicon Project",
      status: "ACTIVE",
      integrationType: "OPEN_BIDDING",
      manualCpm: { amount: 12.5, currency: "EUR" }, // units+nanos, exactly once
      overrideDynamicCpm: true,
    });
  });

  it("kind=partners folds settings into ACTIVE formats per environment", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        yieldPartners: [
          {
            name: "networks/1111/yieldPartners/4444",
            displayName: "Rubicon Project",
            company: "networks/1111/companies/4444",
            settings: [
              { status: "ACTIVE", environment: "WEB", format: "BANNER", integrationType: "OPEN_BIDDING" },
              { status: "ACTIVE", environment: "MOBILE", platform: "IOS", format: "BANNER", integrationType: "OPEN_BIDDING" },
              { status: "DEPRECATED", environment: "WEB", format: "NATIVE", integrationType: "OPEN_BIDDING" },
            ],
          },
        ],
      }),
    );
    const result = (await yieldGroupsTool.handler({ kind: "partners" })) as { items: Array<Record<string, unknown>> };
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain("/yieldPartners");
    expect(vi.mocked(fetch).mock.calls.length).toBe(1); // no partner-name enrichment call for partners
    expect(result.items[0]).toEqual({
      id: "4444",
      name: "Rubicon Project",
      companyId: "4444",
      integrationTypes: ["OPEN_BIDDING"],
      activeFormatsByEnvironment: { WEB: ["BANNER"], "MOBILE/IOS": ["BANNER"] },
      deprecatedSettings: 1,
    });
  });
});
