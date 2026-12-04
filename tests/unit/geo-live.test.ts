import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { geoLookupTool } = await import("../../src/tools/geo.js");

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

const BERLIN = {
  geoTargets: [
    {
      name: "networks/1111/geoTargets/20226",
      displayName: "Berlin",
      type: "STATE",
      regionCode: "DE",
      targetable: true,
      parentNames: ["networks/1111/geoTargets/2276"],
    },
  ],
  totalSize: 6,
};

describe("gam_geo_lookup — live fallback beyond the Nordic pack", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("answers Nordic terms from the offline pack without any API call", async () => {
    const result = (await geoLookupTool.handler({ search: ["Copenhagen"], limit: 2 })) as {
      results: Array<{ source: string; items: Array<{ id: number }> }>;
    };
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    expect(result.results[0]!.source).toBe("offline_pack");
    expect(result.results[0]!.items.some((i) => i.id === 1005010)).toBe(true);
  });

  it("falls back to the live API for a term the pack cannot answer", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json(BERLIN));
    const result = (await geoLookupTool.handler({ search: ["Berlin"], limit: 2 })) as {
      results: Array<{ source: string; items: Array<Record<string, unknown>> }>;
    };
    expect(result.results[0]!.source).toBe("live_api");
    expect(result.results[0]!.items[0]).toMatchObject({ id: 20226, name: "Berlin", countryCode: "DE", targetable: true });
    // live parentNames hold RESOURCE names — expose ids, never a canonical string of paths
    expect(result.results[0]!.items[0]!.parentGeoIds).toEqual(["2276"]);
    expect(JSON.stringify(result.results[0])).not.toContain("networks/1111/geoTargets");
  });

  it("a non-Nordic country_code forces the live path and filters on it", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json(BERLIN));
    await geoLookupTool.handler({ search: ["Berlin"], country_code: "DE" });
    const url = decodeURIComponent(String(vi.mocked(fetch).mock.calls[0]![0])).replace(/\+/g, " ");
    expect(url).toContain('regionCode = "DE"');
    expect(url).toContain('displayName = "*Berlin*"');
  });

  it("live=true forces the API even when the pack has matches", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ geoTargets: [], totalSize: 0 }));
    const result = (await geoLookupTool.handler({ search: ["Copenhagen"], live: true })) as {
      results: Array<{ source: string }>;
    };
    expect(vi.mocked(fetch)).toHaveBeenCalled();
    expect(result.results[0]!.source).toBe("live_api");
  });

  it("a live failure degrades to an empty result with a note, never a thrown tool", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("geo service down"));
    const result = (await geoLookupTool.handler({ search: ["Atlantis"] })) as {
      results: Array<{ items: unknown[]; note?: string }>;
    };
    expect(result.results[0]!.items).toEqual([]);
    expect(String(result.results[0]!.note)).toContain("failed");
  });
});
