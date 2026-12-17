import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { sitesTool, childPublishersTool, mobileAppsTool } = await import("../../src/tools/mcm.js");

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

describe("gam_sites", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("searches a domain part by part, since GAM's url wildcard does not cross a dot", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ sites: [{ name: "networks/1111/sites/1", url: "example.dk" }], totalSize: 1 }), { status: 200 }));
    await sitesTool.handler({ search: "example.dk" });
    expect(new URL(String(vi.mocked(fetch).mock.calls[0]![0])).searchParams.get("filter")).toBe('(url = "*example*") AND (url = "*dk*")');
  });

  it("derives origin from childNetworkCode and filters client-side", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        sites: [
          { name: "networks/1111/sites/1", url: "own.example", approvalStatus: "APPROVED" },
          { name: "networks/1111/sites/2", url: "child.example", childNetworkCode: "2222", approvalStatus: "DISAPPROVED", disapprovalReasons: [{ type: "POLICY", details: "x" }] },
        ],
        totalSize: 2,
      }),
    );
    const result = (await sitesTool.handler({ origin: "CHILD" })) as { items: Array<Record<string, unknown>> };
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ url: "child.example", origin: "CHILD", childNetworkCode: "2222", approvalStatus: "DISAPPROVED" });
  });
});

describe("gam_child_publishers", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("converts revenue share millipercent to percent", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        childPublishers: [
          {
            name: "networks/1111/childPublishers/50",
            displayName: "Pub A",
            childNetwork: "2222",
            approvalStatus: "APPROVED",
            delegationType: "MANAGE_INVENTORY",
            parentRevenueShareMillipercent: "17500",
          },
        ],
        totalSize: 1,
      }),
    );
    const result = (await childPublishersTool.handler({})) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]).toMatchObject({ name: "Pub A", childNetworkCode: "2222", parentRevenueSharePct: 17.5 });
  });

  it("earnings_month fetches MCM earnings with month params and converts money", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        mcmEarnings: [
          {
            child: "networks/2222",
            childDisplayName: "Pub A",
            delegationType: "MANAGE_INVENTORY",
            totalEarnings: { currencyCode: "EUR", units: "1000", nanos: 500000000 },
            parentPayment: { currencyCode: "EUR", units: "175" },
            childPayment: { currencyCode: "EUR", units: "825", nanos: 500000000 },
          },
        ],
        totalSize: 1,
      }),
    );
    const result = (await childPublishersTool.handler({ earnings_month: "2026-07" })) as {
      earnings: Array<Record<string, unknown>>;
    };
    const url = decodeURIComponent(String(vi.mocked(fetch).mock.calls[0]![0])).replace(/\+/g, " ");
    expect(url).toContain("mcmEarnings:fetch");
    expect(url).toContain("month.year=2026");
    expect(url).toContain("month.month=7");
    expect(result.earnings[0]).toMatchObject({
      childNetworkCode: "2222",
      childName: "Pub A",
      totalEarnings: { amount: 1000.5, currency: "EUR" },
      parentPayment: { amount: 175, currency: "EUR" },
      childPayment: { amount: 825.5, currency: "EUR" },
    });
  });
});

describe("gam_mobile_apps", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("filters archived by default and shapes rows", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        applications: [
          { name: "networks/1111/applications/9", displayName: "News App", applicationCode: "abc", platform: "ANDROID", approvalStatus: "APPROVED", free: true },
        ],
        totalSize: 1,
      }),
    );
    const result = (await mobileAppsTool.handler({})) as { items: Array<Record<string, unknown>> };
    const url = decodeURIComponent(String(vi.mocked(fetch).mock.calls[0]![0])).replace(/\+/g, " ");
    expect(url).toContain("archived = false");
    expect(result.items[0]).toMatchObject({ id: "9", name: "News App", code: "abc", platform: "ANDROID" });
  });
});
