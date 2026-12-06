import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

// REST catalogs new in rev 20261203 + gam_pricing_rules
const { programmaticBuyersTool } = await import("../../src/tools/creative-config.js");
const { taxonomyCategoriesTool, adRulesTool } = await import("../../src/tools/video.js");
const { audienceSegmentsTool } = await import("../../src/tools/targeting.js");
const { pricingRulesTool, shapeSubrule } = await import("../../src/tools/pricing-rules.js");

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const url = (call = 0) => new URL(String(vi.mocked(fetch).mock.calls[call]![0]));

beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
afterEach(() => vi.unstubAllGlobals());

describe("gam_programmatic_buyers — new kinds", () => {
  it("bidders: buyer_type narrows per page and suppresses the (unfiltered) total", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        json({
          bidders: [
            { name: "networks/1111/bidders/1", displayName: "A", buyerTypes: ["AUTHORIZED_BUYER"] },
            { name: "networks/1111/bidders/2", displayName: "B", buyerTypes: ["OPEN_BIDDER", "HEADER_BIDDER"] },
          ],
          totalSize: 560,
          nextPageToken: "t",
        }),
      )
      .mockResolvedValueOnce(json({ bidders: [], nextPageToken: "t2" })); // sparse page: more exists, stop here
    const r = (await programmaticBuyersTool.handler({ kind: "bidders", buyer_type: "HEADER_BIDDER" })) as Record<string, unknown>;
    expect(url().pathname).toContain("/networks/1111/bidders");
    expect(r.items).toEqual([{ id: "2", name: "B", buyerTypes: ["OPEN_BIDDER", "HEADER_BIDDER"] }]);
    expect(r.total).toBeUndefined();
    expect(r.note).toMatch(/buyer_type is applied per page/);
  });

  it("bidders without buyer_type keep the server total (the client filter is inactive)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ bidders: [{ name: "networks/1111/bidders/1", displayName: "A" }], totalSize: 1 }));
    const r = (await programmaticBuyersTool.handler({ kind: "bidders" })) as Record<string, unknown>;
    expect(r.total).toBe(1);
    expect(r.note).toBeUndefined();
  });

  it("exchange_brands: filters by exchange advertiser resource name", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ exchangeBrands: [{ name: "networks/1111/exchangeBrands/9", displayName: "Converse", status: "ACTIVE", exchangeAdvertiser: "networks/1111/exchangeAdvertisers/15887" }] }),
    );
    const r = (await programmaticBuyersTool.handler({ kind: "exchange_brands", exchange_advertiser_id: "15887" })) as { items: unknown[] };
    expect(url().searchParams.get("filter")).toBe('exchangeAdvertiser = "networks/1111/exchangeAdvertisers/15887"');
    expect(r.items).toEqual([{ id: "9", name: "Converse", status: "ACTIVE", exchangeAdvertiserId: "15887" }]);
  });

  it("says when a kind-specific input does not apply", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ exchangeAdvertisers: [] }));
    const r = (await programmaticBuyersTool.handler({ kind: "exchange_advertisers", buyer_type: "OPEN_BIDDER" })) as { note?: string };
    expect(r.note).toMatch(/buyer_type \(only applies to kind=bidders\)/);
  });
});

describe("gam_taxonomy_categories kind=ad_categories", () => {
  it("filters by type and shapes parent/children ids", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        adCategories: [
          { name: "networks/1111/adCategories/10137", displayName: "Leisure Gambling", type: "GENERAL", parent: "networks/1111/adCategories/10015", children: ["networks/1111/adCategories/13767"] },
        ],
      }),
    );
    const r = (await taxonomyCategoriesTool.handler({ kind: "ad_categories", ad_category_type: "GENERAL", search: "Gambl" })) as { items: unknown[]; kind: string };
    expect(url().pathname).toContain("/adCategories");
    expect(url().searchParams.get("filter")).toBe('(displayName = "*Gambl*") AND (type = "GENERAL")');
    expect(r.kind).toBe("ad_categories");
    expect(r.items).toEqual([{ id: "10137", name: "Leisure Gambling", type: "GENERAL", parentId: "10015", childIds: ["13767"] }]);
  });
});

describe("gam_ad_rules kind=break_templates", () => {
  it("lists the ordered spots with their fill type", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        breakTemplates: [
          {
            name: "networks/1111/breakTemplates/3",
            displayName: "Midroll pod",
            adTagName: "mid",
            customTemplate: true,
            adBreakOptimizationType: "REVENUE",
            fillOrderDirectionType: "LEFT_TO_RIGHT",
            breakTemplateMembers: [
              { adSpot: "networks/1111/adSpots/11", adSpotFillType: "REQUIRED" },
              { adSpot: "networks/1111/adSpots/12", adSpotFillType: "OPTIONAL" },
            ],
          },
        ],
      }),
    );
    const r = (await adRulesTool.handler({ kind: "break_templates", status: "ACTIVE" })) as { items: Array<Record<string, unknown>>; note?: string };
    expect(url().searchParams.get("filter")).toBeNull(); // status does not apply to templates…
    expect(r.note).toMatch(/status/); // …and the tool says so
    expect(r.items[0]).toEqual({
      id: "3",
      name: "Midroll pod",
      adTagName: "mid",
      customTemplate: true,
      optimization: "REVENUE",
      fillOrder: "LEFT_TO_RIGHT",
      spots: [
        { adSpotId: "11", fill: "REQUIRED" },
        { adSpotId: "12", fill: "OPTIONAL" },
      ],
    });
  });
});

describe("gam_audience_segments", () => {
  it("segments carry their category ids", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ audienceSegments: [{ name: "networks/1111/audienceSegments/99", displayName: "S", audienceSegmentCategories: ["networks/1111/audienceSegmentCategories/20"] }] }),
    );
    const r = (await audienceSegmentsTool.handler({})) as { items: Array<Record<string, unknown>> };
    expect(r.items[0]!.categoryIds).toEqual(["20"]);
  });

  it("kind=categories lists the category tree and flags inputs it cannot honour", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ audienceSegmentCategories: [{ name: "networks/1111/audienceSegmentCategories/1073", displayName: "College Sports", parent: "networks/1111/audienceSegmentCategories/20" }], totalSize: 1 }),
    );
    const r = (await audienceSegmentsTool.handler({ kind: "categories", status: "ACTIVE" })) as Record<string, unknown>;
    expect(url().pathname).toContain("/audienceSegmentCategories");
    expect(r.items).toEqual([{ id: "1073", name: "College Sports", parentId: "20" }]);
    expect(r.note).toMatch(/status/);
  });
});

describe("gam_pricing_rules", () => {
  it("defaults to ACTIVE and says so; converts money once; lists targeted ad units", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        pricingRules: [
          {
            name: "networks/1111/pricingRules/5",
            displayName: "RON anchor",
            status: "ACTIVE",
            pricingSubrules: [{ id: "1", cpmThresholdType: "FLOOR", cpmThreshold: { currencyCode: "EUR", units: "8", nanos: 500000000 }, candidateSelector: { sizeSelector: { targeted: true }, demandSelector: { remnantLineItemsSelected: false } } }],
            targeting: {
              inventoryTargeting: { targetedAdUnits: [{ adUnit: "networks/1111/adUnits/42", includeDescendants: true }] },
              customTargeting: { customTargetingClauses: [{}] },
            },
          },
        ],
      }),
    );
    const r = (await pricingRulesTool.handler({})) as Record<string, unknown>;
    expect(url().searchParams.get("filter")).toBe('status = "ACTIVE"');
    expect(r.defaults_applied).toEqual([expect.stringMatching(/ACTIVE rules only/)]);
    const row = (r.items as Array<Record<string, unknown>>)[0]!;
    expect(row.subrules).toEqual([{ id: "1", type: "FLOOR", cpm: { amount: 8.5, currency: "EUR" }, appliesTo: "all candidates" }]);
    expect(row.inventory).toEqual({ targetedAdUnits: [{ id: "42", descendants: true }], excludedAdUnits: [], targetedPlacementIds: [] });
    expect(row.otherTargeting).toEqual({ customTargeting: { customTargetingClauses: 1 } });
  });

  it("caps a rule's ad unit list at 10 with the true total; full_inventory lists all", async () => {
    const units = Array.from({ length: 170 }, (_, i) => ({ adUnit: `networks/1111/adUnits/${i}`, includeDescendants: true }));
    const rule = { pricingRules: [{ name: "networks/1111/pricingRules/1", displayName: "RON", status: "ACTIVE", targeting: { inventoryTargeting: { targetedAdUnits: units } } }] };
    vi.mocked(fetch).mockResolvedValueOnce(json(rule)).mockResolvedValueOnce(json(rule));
    const capped = ((await pricingRulesTool.handler({})) as { items: Array<{ inventory: Record<string, unknown> }> }).items[0]!.inventory;
    expect((capped.targetedAdUnits as unknown[]).length).toBe(10);
    expect(capped).toMatchObject({ targetedAdUnitsTotal: 170, targetedAdUnitsTruncated: true });
    const full = ((await pricingRulesTool.handler({ full_inventory: true })) as { items: Array<{ inventory: Record<string, unknown> }> }).items[0]!.inventory;
    expect((full.targetedAdUnits as unknown[]).length).toBe(170);
    expect(full.targetedAdUnitsTruncated).toBeUndefined();
  });

  it("status=ANY drops the status filter and the default flag", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ pricingRules: [] }));
    const r = (await pricingRulesTool.handler({ status: "ANY" })) as Record<string, unknown>;
    expect(url().searchParams.get("filter")).toBeNull();
    expect(r.defaults_applied).toBeUndefined();
  });

  it("reads a size list as an EXCLUSION unless targeted is explicitly true", () => {
    const sizes = [{ width: 300, height: 600 }];
    expect(shapeSubrule({ candidateSelector: { sizeSelector: { targeted: true, sizes } } }).appliesTo).toEqual({ sizes: ["300x600"] });
    expect(shapeSubrule({ candidateSelector: { sizeSelector: { targeted: false, sizes } } }).appliesTo).toEqual({ sizesExcept: ["300x600"] });
    expect(shapeSubrule({ candidateSelector: { sizeSelector: { sizes } } }).appliesTo).toEqual({ sizesExcept: ["300x600"] });
  });

  it("summarises demand, advertisers and categories as ids", () => {
    const s = shapeSubrule({
      cpmThresholdType: "TARGET",
      candidateSelector: {
        demandSelector: { googleDemandTypes: ["GOOGLE_ADS"], authorizedBuyers: { allSelected: true }, openBidders: { bidders: ["networks/1111/bidders/102"] } },
        advertiserBrandSelectors: [{ exchangeAdvertiser: "networks/1111/exchangeAdvertisers/0" }],
        categorySelector: { sensitiveCategories: ["networks/%network_code%/adCategories/1010004"] },
      },
    });
    expect(s.appliesTo).toEqual({
      demand: { googleDemandTypes: ["GOOGLE_ADS"], authorizedBuyers: "ALL", openBidders: ["102"] },
      exchangeAdvertisers: [{ advertiserId: "0" }],
      categories: { sensitiveCategories: ["1010004"] },
    });
  });
});
