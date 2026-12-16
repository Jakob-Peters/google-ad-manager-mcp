import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { findLineItemsTool, getLineItemTool } = await import("../../src/tools/lineitems.js");
const { findOrdersTool, getOrderTool } = await import("../../src/tools/orders.js");

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

const LINE_ITEM = {
  name: "networks/1111/lineItems/42",
  displayName: "Takeover Oct",
  order: "networks/1111/orders/7",
  orderDisplayName: "Acme Order",
  lineItemType: "SPONSORSHIP",
  status: "DELIVERING",
  costType: "CPD",
  rate: { currencyCode: "EUR", units: "1500" },
  priority: 4,
  startTime: "2026-10-01T00:00:00Z",
  endTime: "2026-10-31T21:59:00Z",
  goal: { goalType: "DAILY", unitType: "IMPRESSIONS", units: "100000" },
  stats: { impressionsDelivered: "50000", clicksDelivered: "120", viewableImpressionsDelivered: "30000", deliveryData: ["10", "20"] },
  deliveryIndicator: { expectedDeliveryPercentage: 50, actualDeliveryPercentage: 55 },
  missingCreatives: false,
  creativePlaceholders: [{ size: { width: 970, height: 250 }, expectedCreativeCount: 2 }],
  targeting: { geoTargeting: {} },
};

describe("gam_find_line_items", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("shapes rows: money rate, int64 stats, goal, order name", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ lineItems: [LINE_ITEM], totalSize: 1 }));
    const result = (await findLineItemsTool.handler({ cost_type: "CPD" })) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]).toMatchObject({
      id: "42",
      name: "Takeover Oct",
      orderId: "7",
      orderName: "Acme Order",
      costType: "CPD",
      rate: { amount: 1500, currency: "EUR" },
      sizes: ["970x250"],
      goal: { type: "DAILY", unitType: "IMPRESSIONS", units: 100000 },
      delivered: { impressions: 50000, clicks: 120, viewableImpressions: 30000 },
    });
  });

  it("composes filters: archived-by-default, order scoping, status", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ lineItems: [] }));
    await findLineItemsTool.handler({ order_id: "7", status: "DELIVERING" });
    const filter = new URL(String(vi.mocked(fetch).mock.calls[0]![0])).searchParams.get("filter")!;
    expect(filter).toContain('order = "networks/1111/orders/7"');
    expect(filter).toContain("archived = false");
    expect(filter).toContain('status = "DELIVERING"');
  });

  it("rejects malformed live_on_date", async () => {
    await expect(findLineItemsTool.handler({ live_on_date: "oktober" })).rejects.toThrow(/YYYY-MM-DD/);
  });

  it("live_on_date bounds are in the NETWORK time zone (DST-aware)", async () => {
    vi.mocked(fetch).mockImplementation((url) =>
      Promise.resolve(
        String(url).includes("/lineItems")
          ? jsonResponse({ lineItems: [] })
          : jsonResponse({ timeZone: "Europe/Berlin", effectiveRootAdUnit: "networks/1111/adUnits/1" }),
      ),
    );
    await findLineItemsTool.handler({ live_on_date: "2026-10-15" }); // CEST = +02:00
    const liCall = vi.mocked(fetch).mock.calls.find(([u]) => String(u).includes("/lineItems"))!;
    const filter = new URL(String(liCall[0])).searchParams.get("filter")!;
    expect(filter).toContain('startTime <= "2026-10-15T23:59:59+02:00"');
    // endTimeUnlimited is not filterable; plain bound includes unlimited items (they carry far-future endTime)
    expect(filter).toContain('endTime >= "2026-10-15T00:00:00+02:00"');
    expect(filter).not.toContain("endTimeUnlimited");
    // winter date → +01:00
    vi.mocked(fetch).mockClear();
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(jsonResponse({ lineItems: [] })));
    await findLineItemsTool.handler({ live_on_date: "2026-12-15" });
    const winterFilter = new URL(String(vi.mocked(fetch).mock.calls[0]![0])).searchParams.get("filter")!;
    expect(winterFilter).toContain("+01:00");
  });

  it("rejects non-numeric ids (wildcard-broadening guard)", async () => {
    await expect(findLineItemsTool.handler({ order_id: "*" })).rejects.toThrow(/numeric GAM id/);
    await expect(getLineItemTool.handler({ line_item_id: "abc" })).rejects.toThrow(/numeric GAM id/);
    await expect(findOrdersTool.handler({ advertiser_id: "*" })).rejects.toThrow(/numeric GAM id/);
  });

  it("normalizes the 9999 sentinel end date to endTimeUnlimited", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ lineItems: [{ ...LINE_ITEM, endTime: "9999-12-31T08:00:00Z", endTimeUnlimited: undefined }], totalSize: 1 }),
    );
    const result = (await findLineItemsTool.handler({})) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]!.endTime).toBeUndefined();
    expect(result.items[0]!.endTimeUnlimited).toBe(true);
  });

  it("truncation + next_page_token surface on limit overfetch", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ lineItems: [LINE_ITEM, { ...LINE_ITEM, name: "networks/1111/lineItems/43" }], nextPageToken: "t2" }),
    );
    const result = (await findLineItemsTool.handler({ limit: 1 })) as { items: unknown[]; truncated: boolean; next_page_token?: string };
    expect(result.items.length).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.next_page_token).toBe("t2");
  });
});

describe("gam_get_line_item", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("returns full detail incl. placeholders, indicator, daily series; trims targeting on request", async () => {
    // fresh Response per call — bodies are single-read (recurring mock trap)
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(jsonResponse(LINE_ITEM)));
    const full = (await getLineItemTool.handler({ line_item_id: "42" })) as Record<string, unknown>;
    expect(full.creativePlaceholders).toEqual([{ size: "970x250", expectedCreativeCount: 2, creativeSizeType: undefined }]);
    expect(full.deliveryIndicator).toEqual({ expectedDeliveryPercentage: 50, actualDeliveryPercentage: 55 });
    // dated, like every other tool that returns this series
    expect(full.dailyDelivery).toEqual([
      { date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), units: 10 },
      { date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), units: 20 },
    ]);
    expect(full.targeting).toEqual({ geoTargeting: {} });
    const trimmed = (await getLineItemTool.handler({ line_item_id: "42", include_targeting: false })) as Record<string, unknown>;
    expect(trimmed.targeting).toBeUndefined();
    expect(trimmed.targetingOmitted).toBe(true);
  });
});

describe("gam_find_orders / gam_get_order", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  const ORDER = {
    name: "networks/1111/orders/7",
    displayName: "Acme Order",
    advertiser: "networks/1111/companies/55",
    trafficker: "networks/1111/users/9",
    status: "APPROVED",
    appliedTeams: ["networks/1111/teams/3"],
    effectiveTeams: ["networks/1111/teams/3"],
    impressionsDelivered: "1000",
    totalClicksDelivered: "5",
    currencyCode: "EUR",
    startTime: "2026-01-01T00:00:00Z",
    endTimeUnlimited: true,
  };

  it("shapes order rows with resource-name → id resolution and team filter via has-operator", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ orders: [ORDER], totalSize: 1 }));
    const result = (await findOrdersTool.handler({ team_id: "3", advertiser_id: "55" })) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]).toMatchObject({
      id: "7",
      advertiserId: "55",
      traffickerUserId: "9",
      teamIds: ["3"],
      endTimeUnlimited: true,
      delivered: { impressions: 1000, clicks: 5 },
    });
    const filter = new URL(String(vi.mocked(fetch).mock.calls[0]![0])).searchParams.get("filter")!;
    expect(filter).toContain('appliedTeams : "networks/1111/teams/3"');
    expect(filter).toContain('advertiser = "networks/1111/companies/55"');
  });

  it("goal units -1 (= none) never leaks into inline order line-item rows", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(ORDER))
      .mockResolvedValueOnce(
        jsonResponse({
          lineItems: [{ name: "networks/1111/lineItems/1", status: "DELIVERING", goal: { goalType: "DAILY", units: "-1" } }],
        }),
      );
    const result = (await getOrderTool.handler({ order_id: "7" })) as { line_items: Array<Record<string, unknown>> };
    expect(result.line_items[0]!.goalUnits).toBeUndefined();
  });

  it("gam_get_order builds the line-item rollup by status", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(ORDER))
      .mockResolvedValueOnce(
        jsonResponse({
          lineItems: [
            { name: "networks/1111/lineItems/1", status: "DELIVERING", stats: { impressionsDelivered: "10" } },
            { name: "networks/1111/lineItems/2", status: "COMPLETED", missingCreatives: true },
            { name: "networks/1111/lineItems/3", status: "DELIVERING" },
          ],
        }),
      );
    const result = (await getOrderTool.handler({ order_id: "7" })) as { rollup: Record<string, unknown> };
    expect(result.rollup).toMatchObject({
      lineItemCount: 3,
      byStatus: { DELIVERING: 2, COMPLETED: 1 },
      totals: { impressions: 10, clicks: 0 },
      missingCreativesCount: 1,
    });
  });
});
