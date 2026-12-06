import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { privateAuctionsTool, labelsTool } = await import("../../src/tools/auctions-labels.js");

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

describe("gam_private_auctions", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("joins deals with floor price converted via units+nanos exactly once", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        jsonResponse({
          privateAuctions: [
            { name: "networks/1111/privateAuctions/70", privateAuctionId: "70", displayName: "Premium display", archived: false },
          ],
          totalSize: 1,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          privateAuctionDeals: [
            {
              name: "networks/1111/privateAuctionDeals/700",
              privateAuctionDealId: "700",
              privateAuctionId: "70",
              status: "ACTIVE",
              programmaticBuyer: "networks/1111/programmaticBuyers/12345",
              buyerAccountId: "99999",
              floorPrice: { currencyCode: "EUR", units: "45", nanos: 500000000 },
              dealPriority: { priorityTier: "TIER2" },
              creativeSizes: [{ width: 970, height: 250 }, { width: 1, height: 1, sizeType: "NATIVE" }],
            },
          ],
        }),
      );
    const result = (await privateAuctionsTool.handler({ auction_id: "70" })) as { items: Array<Record<string, unknown>> };
    const dealsUrl = decodeURIComponent(String(vi.mocked(fetch).mock.calls[1]![0])).replace(/\+/g, " ");
    expect(dealsUrl).toContain("privateAuctionId = 70");
    const deals = result.items[0]!.deals as Array<Record<string, unknown>>;
    expect(deals[0]).toMatchObject({
      id: "700",
      status: "ACTIVE",
      programmaticBuyerId: "12345", // current field wins over the deprecated buyerAccountId
      dealPriority: "TIER2",
      floorPrice: { amount: 45.5, currency: "EUR" },
      creativeSizes: ["970x250", "1x1"],
    });
  });

  it("deal join failure degrades to a note", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({ privateAuctions: [{ name: "networks/1111/privateAuctions/70", privateAuctionId: "70" }], totalSize: 1 }))
      .mockRejectedValueOnce(new Error("deals down"));
    const result = (await privateAuctionsTool.handler({ include_deals: true })) as Record<string, unknown>;
    expect((result.items as unknown[]).length).toBe(1);
    expect(String(result.dealsNote)).toContain("failed");
  });
});

describe("gam_labels", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("filters active labels by default and shapes rows", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        labels: [
          { name: "networks/1111/labels/77", displayName: "Betting exclusion", types: ["COMPETITIVE_EXCLUSION"], active: true },
        ],
        totalSize: 1,
      }),
    );
    const result = (await labelsTool.handler({})) as { items: Array<Record<string, unknown>> };
    const url = decodeURIComponent(String(vi.mocked(fetch).mock.calls[0]![0])).replace(/\+/g, " ");
    expect(url).toContain("active = true");
    expect(result.items[0]).toMatchObject({ id: "77", name: "Betting exclusion", types: ["COMPETITIVE_EXCLUSION"] });
  });
});
