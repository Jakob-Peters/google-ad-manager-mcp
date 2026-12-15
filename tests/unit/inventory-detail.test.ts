import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { getAdUnitTool, findPlacementsTool, adUnitSizesTool } = await import("../../src/tools/inventory-detail.js");

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

const AD_UNIT = {
  name: "networks/1111/adUnits/42",
  adUnitId: "42",
  displayName: "leaderboard_1",
  adUnitCode: "leaderboard_1",
  status: "ACTIVE",
  parentAdUnit: "networks/1111/adUnits/9",
  parentPath: [
    { parentAdUnit: "networks/1111/adUnits/1", displayName: "root" },
    { parentAdUnit: "networks/1111/adUnits/9", displayName: "site.example" },
  ],
  hasChildren: false,
  explicitlyTargeted: true,
  adUnitSizes: [
    { size: { width: 970, height: 250, sizeType: "PIXEL" }, environmentType: "BROWSER" },
    { size: { width: 1, height: 1, sizeType: "FLUID" }, environmentType: "BROWSER" },
  ],
  effectiveAppliedLabels: [{ label: "networks/1111/labels/77", negated: true }],
  effectiveLabelFrequencyCaps: [{ label: "networks/1111/labels/78", frequencyCap: { maxImpressions: "3" } }],
  appliedTeams: ["networks/1111/teams/5"],
  updateTime: "2026-08-01T00:00:00Z",
};

describe("gam_get_ad_unit", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("shapes the full record incl. path, typed sizes, labels, and containing placements", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(AD_UNIT))
      .mockResolvedValueOnce(
        jsonResponse({
          placements: [{ name: "networks/1111/placements/300", displayName: "News pack", status: "ACTIVE" }],
          totalSize: 1,
        }),
      );
    const result = (await getAdUnitTool.handler({ ad_unit_id: "42" })) as Record<string, unknown>;
    expect(result).toMatchObject({
      id: "42",
      code: "leaderboard_1",
      path: "root > site.example > leaderboard_1",
      explicitlyTargeted: true,
      teamIds: ["5"],
    });
    expect(result.sizes).toEqual([
      { size: "970x250", environment: "BROWSER" },
      { size: "1x1 (FLUID)", environment: "BROWSER" },
    ]);
    expect(result.labels).toMatchObject({
      effective: [{ labelId: "77", negated: true }],
      frequencyCaps: [{ labelId: "78", frequencyCap: { maxImpressions: "3" } }],
    });
    expect(result.placements).toEqual([{ id: "300", name: "News pack", status: "ACTIVE" }]);
    // reverse lookup uses the has-operator on the repeated resource-name field
    const placementUrl = String(vi.mocked(fetch).mock.calls[1]![0]);
    expect(decodeURIComponent(placementUrl).replace(/\+/g, " ")).toContain('targetedAdUnits : "networks/1111/adUnits/42"');
  });

  it("placement lookup failure degrades to a note, never fails the detail", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(AD_UNIT))
      .mockRejectedValueOnce(new Error("placements down"));
    const result = (await getAdUnitTool.handler({ ad_unit_id: "42" })) as Record<string, unknown>;
    expect(result.id).toBe("42");
    expect(result.placements).toBeUndefined();
    expect(String(result.placementsNote)).toContain("failed");
  });
});

describe("gam_find_placements", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("filters by name substring + status and maps ad unit ids", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        placements: [
          {
            name: "networks/1111/placements/300",
            placementId: "300",
            displayName: "News pack",
            placementCode: "news",
            status: "ACTIVE",
            targetedAdUnits: ["networks/1111/adUnits/42", "networks/1111/adUnits/43"],
          },
        ],
        totalSize: 1,
      }),
    );
    const result = (await findPlacementsTool.handler({ search: "news", status: "ACTIVE" })) as {
      items: Array<Record<string, unknown>>;
    };
    const url = decodeURIComponent(String(vi.mocked(fetch).mock.calls[0]![0])).replace(/\+/g, " ");
    expect(url).toContain('displayName = "*news*"');
    expect(url).toContain('status = "ACTIVE"');
    expect(result.items[0]).toMatchObject({ id: "300", code: "news", adUnitCount: 2, adUnitIds: ["42", "43"] });
  });
});

describe("gam_ad_unit_sizes", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("lists typed sizes with environment filter", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        adUnitSizes: [
          { size: { width: 300, height: 250, sizeType: "PIXEL" }, environmentType: "BROWSER" },
          { size: { width: 640, height: 480, sizeType: "PIXEL" }, environmentType: "VIDEO_PLAYER" },
        ],
        totalSize: 2,
      }),
    );
    const result = (await adUnitSizesTool.handler({ environment: "BROWSER" })) as { items: Array<Record<string, unknown>> };
    const url = decodeURIComponent(String(vi.mocked(fetch).mock.calls[0]![0])).replace(/\+/g, " ");
    expect(url).toContain('environmentType = "BROWSER"');
    expect(result.items[0]).toMatchObject({ size: "300x250", width: 300, height: 250, sizeType: "PIXEL" });
  });
});
