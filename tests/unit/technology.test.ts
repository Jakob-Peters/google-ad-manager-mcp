import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { technologyTargetsTool } = await import("../../src/tools/technology.js");

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

describe("gam_technology_targets", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("routes each kind to its own resource and shapes id + name", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ deviceCategories: [{ name: "networks/1111/deviceCategories/30004", displayName: "Connected TV" }], totalSize: 5 }),
    );
    const result = (await technologyTargetsTool.handler({ kind: "device_categories" })) as {
      items: Array<Record<string, unknown>>; kind: string;
    };
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain("/deviceCategories");
    expect(result.items[0]).toEqual({ id: "30004", name: "Connected TV" });
    expect(result.kind).toBe("device_categories");
  });

  it("carries kind-specific detail (carrier region, device manufacturer, versions)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        mobileCarriers: [{ name: "networks/1111/mobileCarriers/70", displayName: "TDC", regionCode: "DK" }],
        totalSize: 1,
      }),
    );
    const carriers = (await technologyTargetsTool.handler({ kind: "mobile_carriers" })) as { items: Array<Record<string, unknown>> };
    expect(carriers.items[0]).toMatchObject({ id: "70", name: "TDC", regionCode: "DK" });

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ browsers: [{ name: "networks/1111/browsers/5", displayName: "Chrome", majorVersion: "130" }], totalSize: 1 }),
    );
    const browsers = (await technologyTargetsTool.handler({ kind: "browsers" })) as { items: Array<Record<string, unknown>> };
    expect(browsers.items[0]!.version).toMatchObject({ major: "130" });
  });

  it("composes a name for operating_system_versions (no displayName in the API) and skips search there", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        operatingSystemVersions: [{ name: "networks/1111/operatingSystemVersions/9", majorVersion: 17, minorVersion: 4, microVersion: 1 }],
        totalSize: 1,
      }),
    );
    const result = (await technologyTargetsTool.handler({ kind: "operating_system_versions", search: "17" })) as {
      items: Array<Record<string, unknown>>; note?: string;
    };
    expect(result.items[0]!.name).toBe("17.4.1");
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).not.toContain("filter=");
    expect(result.note).toContain("search");
  });

  it("filters by display name through the builder", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ browsers: [], totalSize: 0 }));
    await technologyTargetsTool.handler({ kind: "browsers", search: "Chrome" });
    const url = decodeURIComponent(String(vi.mocked(fetch).mock.calls[0]![0])).replace(/\+/g, " ");
    expect(url).toContain('displayName = "*Chrome*"');
  });

  it("drops GAM's -1 'unspecified' sentinel from composed version labels", async () => {
    // live-caught by the eval suite: micro version -1 rendered as "2.0.-1"
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ operatingSystemVersions: [{ name: "networks/1111/operatingSystemVersions/3", majorVersion: 2, minorVersion: 0, microVersion: -1 }] }),
    );
    const result = (await technologyTargetsTool.handler({ kind: "operating_system_versions" })) as {
      items: Array<Record<string, unknown>>;
    };
    expect(result.items[0]!.name).toBe("2.0");
  });
});
