import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { creativeConfigTool, programmaticBuyersTool, adReviewCenterTool } = await import("../../src/tools/creative-config.js");
const { adminConfigTool, suggestedAdUnitsTool } = await import("../../src/tools/admin-config.js");

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const url = (i = 0) => decodeURIComponent(String(vi.mocked(fetch).mock.calls[i]![0])).replace(/\+/g, " ");

describe("gam_creative_config", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("summarizes wrapper content presence without dumping snippets", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ creativeWrappers: [{ name: "networks/1111/creativeWrappers/500001", label: "networks/1111/labels/500001", status: "INACTIVE", ordering: "NO_PREFERENCE", creativeWrapperType: "HTML", htmlHeader: "<script>x</script>", headerCreative: "networks/1111/creatives/600001" }], totalSize: 1 }),
    );
    const result = (await creativeConfigTool.handler({ kind: "wrappers" })) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]).toMatchObject({
      id: "500001",
      labelId: "500001",
      wrapperType: "HTML",
      has: { htmlHeader: true, htmlFooter: false, videoTracking: false },
      headerCreativeId: "600001",
    });
    expect(JSON.stringify(result.items[0])).not.toContain("<script>");
  });

  it("shapes native styles with size and snippet presence", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ nativeStyles: [{ name: "networks/1111/nativeStyles/7", displayName: "Article native", status: "ACTIVE", size: { width: 1, height: 1, sizeType: "NATIVE" }, creativeTemplate: "networks/1111/creativeTemplates/99", htmlSnippet: "<div/>", targeting: { inventoryTargeting: {} } }] }),
    );
    const result = (await creativeConfigTool.handler({})) as { items: Array<Record<string, unknown>>; kind: string };
    expect(result.kind).toBe("native_styles");
    expect(result.items[0]).toMatchObject({ size: "1x1", sizeType: "NATIVE", creativeTemplateId: "99", targetingDimensions: ["inventoryTargeting"], has: { htmlSnippet: true, cssSnippet: false } });
  });
});

describe("gam_programmatic_buyers", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("exposes deal-capability flags used to resolve deal buyer ids", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ programmaticBuyers: [{ name: "networks/1111/programmaticBuyers/150001", displayName: "Example Buyer (Example DSP)", buyerAccountId: "150001", parentAccountId: "150002", preferredDealsEnabled: true, programmaticGuaranteedEnabled: true }], totalSize: 1234 }),
    );
    const result = (await programmaticBuyersTool.handler({})) as { items: Array<Record<string, unknown>>; total?: number };
    expect(result.items[0]).toMatchObject({ buyerAccountId: "150001", parentAccountId: "150002", agency: false, preferredDealsEnabled: true });
    expect(result.total).toBe(1234);
  });
});

describe("gam_ad_review_center", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("targets the web property by product alias and passes search params (no totalSize in the mask)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ adReviewCenterAds: [{ name: "networks/1111/webProperties/DISPLAY/adReviewCenterAds/5", adReviewCenterAdId: "5", status: "BLOCKED", manualReviewStatuses: ["PENDING"], productType: "DISPLAY", previewUrl: "https://p" }] }),
    );
    const result = (await adReviewCenterTool.handler({ product: "VIDEO_AND_AUDIO", status: "BLOCKED", search_text: "casino" })) as {
      items: Array<Record<string, unknown>>; product: string;
    };
    const u = url();
    // live-verified: the URL segment is the lowerCamelCase ALIAS, not the enum
    // spelling (the enum spelling 404s; with the alias the SA gets a 403 instead)
    expect(u).toContain("/webProperties/videoAndAudio/adReviewCenterAds:search");
    expect(u).toContain("status=BLOCKED");
    expect(u).toContain("searchText=casino");
    // this response carries no totalSize — requesting it in the field mask would 400
    expect(u).toContain("$fields=nextPageToken,adReviewCenterAds");
    expect(result.items[0]).toMatchObject({ id: "5", status: "BLOCKED", previewUrl: "https://p" });
    expect(result.product).toBe("VIDEO_AND_AUDIO");
  });
});

describe("gam_admin_config", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("shapes roles (incl. negative built-in ids) and custom fields with dropdown options", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ roles: [{ name: "networks/1111/roles/-29", roleId: "-29", displayName: "Legal manager", builtIn: true, status: "ACTIVE" }], totalSize: 65 }),
    );
    const roles = (await adminConfigTool.handler({ kind: "roles" })) as { items: Array<Record<string, unknown>> };
    expect(roles.items[0]).toMatchObject({ id: "-29", name: "Legal manager", builtIn: true });

    vi.mocked(fetch).mockResolvedValueOnce(
      json({ customFields: [{ name: "networks/1111/customFields/700001", customFieldId: "700001", displayName: "Product", entityType: "ORDER", dataType: "DROP_DOWN", status: "ACTIVE", options: [{ customFieldOptionId: "700002", displayName: "Option A" }] }] }),
    );
    const fields = (await adminConfigTool.handler({ kind: "custom_fields" })) as { items: Array<Record<string, unknown>> };
    expect(fields.items[0]).toMatchObject({ id: "700001", dataType: "DROP_DOWN", options: [{ id: "700002", name: "Option A" }] });
  });

  it("skips the displayName filter for signal_mappings (the resource has none)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ entitySignalsMappings: [{ name: "networks/1111/entitySignalsMappings/8", taxonomyCategories: ["networks/1111/taxonomyCategories/1000496"], audienceSegment: "networks/1111/audienceSegments/77" }] }),
    );
    const result = (await adminConfigTool.handler({ kind: "signal_mappings", search: "x" })) as { items: Array<Record<string, unknown>> };
    expect(url()).not.toContain("displayName");
    expect(result.items[0]).toMatchObject({ id: "8", taxonomyCategoryIds: ["1000496"], audienceSegmentId: "77" });
    expect(result.items[0]!.contentBundleId).toBeUndefined();
  });
});

describe("gam_suggested_ad_units", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("renders the existing code path from AdUnitParent objects, not [object Object]", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        suggestedAdUnits: [
          {
            name: "networks/1111/suggestedAdUnits/100004",
            weeklyRequestCount: "2008",
            newCodePath: ["rectangle_1_srp"],
            existingCodePath: [
              { adUnitCode: "1111", parentAdUnit: "networks/1111/adUnits/1" },
              { adUnitCode: "news", parentAdUnit: "networks/1111/adUnits/2" },
              { adUnitCode: "example.com", parentAdUnit: "networks/1111/adUnits/100005" },
            ],
            targetPlatform: "WEB",
            adUnitSizes: [{ size: { width: 300, height: 250 } }],
          },
        ],
        totalSize: 17,
      }),
    );
    const result = (await suggestedAdUnitsTool.handler({})) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]).toMatchObject({
      weeklyRequestCount: 2008,
      newCodePath: "rectangle_1_srp",
      existingPath: "1111 > news > example.com",
      parentAdUnitId: "100005",
      sizes: ["300x250"],
    });
    expect(JSON.stringify(result.items[0])).not.toContain("[object Object]");
  });
});
