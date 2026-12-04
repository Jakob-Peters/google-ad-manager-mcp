import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { adUnitTreeTool, clearAdUnitCache } = await import("../../src/tools/inventory.js");
const { targetingKeysTool, targetingValuesTool } = await import("../../src/tools/targeting.js");

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

const AD_UNITS = {
  adUnits: [
    { name: "networks/1111/adUnits/1", displayName: "root", hasChildren: true, status: "ACTIVE" },
    { name: "networks/1111/adUnits/2", displayName: "publisher", parentAdUnit: "networks/1111/adUnits/1", hasChildren: true, status: "ACTIVE" },
    { name: "networks/1111/adUnits/3", displayName: "takeover", parentAdUnit: "networks/1111/adUnits/2", explicitlyTargeted: true, status: "ACTIVE", adUnitCode: "pub_takeover" },
  ],
};

describe("gam_ad_unit_tree", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    clearAdUnitCache();
  });
  afterEach(() => vi.unstubAllGlobals());

  // Paths follow GAM's own AdUnit.parentPath convention: ancestors BELOW the
  // network root. The root is identical for every unit, so including it added a
  // segment here that gam_get_ad_unit did not have, and joins across the two
  // silently failed. See renderPath().
  it("resolves full paths (root excluded, as GAM's parentPath does) and the special-ad-unit mark", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(AD_UNITS));
    const result = (await adUnitTreeTool.handler({ search: "takeover" })) as {
      items: Array<{ id: string; path?: string; specialAdUnit: boolean }>;
      totalUnitsInNetwork: number;
    };
    expect(result.totalUnitsInNetwork).toBe(3);
    expect(result.items[0]).toMatchObject({ id: "3", specialAdUnit: true, path: "publisher > takeover" });
  });

  it("serves from cache on the second call (no second fetch) and refreshes on demand", async () => {
    // fresh Response per call — a Response body is single-read
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(jsonResponse(AD_UNITS)));
    await adUnitTreeTool.handler({});
    await adUnitTreeTool.handler({ parent_ad_unit_id: "1" });
    expect(vi.mocked(fetch).mock.calls.length).toBe(1);
    await adUnitTreeTool.handler({ refresh: true });
    expect(vi.mocked(fetch).mock.calls.length).toBe(2);
  });

  it("filters direct children by parent id", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse(AD_UNITS));
    const result = (await adUnitTreeTool.handler({ parent_ad_unit_id: "2" })) as { items: Array<{ id: string }> };
    expect(result.items.map((r) => r.id)).toEqual(["3"]);
  });
});

describe("gam_targeting_keys / values", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  // reportableType has THREE values and collapsing it to a boolean marked the
  // five most reportable keys on the network as reportable:false —
  // CUSTOM_DIMENSION keys are the ones usable as their own report dimension.
  it.each([
    ["ON", "KEY_VALUES_NAME"],
    ["CUSTOM_DIMENSION", "CUSTOM_DIMENSION_<N>_VALUE"],
    ["OFF", "not reportable"],
  ])("emits reportableType %s verbatim and says what it buys", async (reportableType, expectedVia) => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        customTargetingKeys: [
          { name: "networks/1111/customTargetingKeys/200002", adTagName: "segvendor", displayName: "Segment: Vendor", type: "PREDEFINED", status: "ACTIVE", reportableType },
        ],
        totalSize: 1,
      }),
    );
    const result = (await targetingKeysTool.handler({ search: "segvendor" })) as {
      items: Array<{ id?: string; reportableType: string; reportableVia: string }>;
    };
    expect(result.items[0]!.id).toBe("200002");
    expect(result.items[0]!.reportableType).toBe(reportableType);
    expect(result.items[0]!.reportableVia).toContain(expectedVia);
  });

  it("composes the search filter on adTagName", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ customTargetingKeys: [], totalSize: 0 }));
    await targetingKeysTool.handler({ search: "segvendor" });
    const url = new URL(String(vi.mocked(fetch).mock.calls[0]![0]));
    expect(url.searchParams.get("filter")).toContain('adTagName = "*segvendor*"');
  });

  it("VALUES use the standalone route with a key-scoped filter (nested route 400s — live-verified regression)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        customTargetingValues: [
          { name: "networks/1111/customTargetingValues/300002", adTagName: "sport", matchType: "EXACT", status: "ACTIVE" },
        ],
      }),
    );
    const result = (await targetingValuesTool.handler({ key_id: "200002", search: "sport" })) as { items: Array<{ id?: string; code?: string }> };
    expect(result.items[0]).toMatchObject({ id: "300002", code: "sport" });

    const url = new URL(String(vi.mocked(fetch).mock.calls[0]![0]));
    expect(url.pathname).toBe("/v1/networks/1111/customTargetingValues"); // standalone, NOT nested
    const filter = url.searchParams.get("filter")!;
    expect(filter).toContain('customTargetingKey = "networks/1111/customTargetingKeys/200002"');
    expect(filter).toContain("*sport*");
  });
});
