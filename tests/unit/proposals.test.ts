import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { findProposalsTool, getProposalTool } = await import("../../src/tools/proposals.js");

// REST since rev 20261203. Proposals carry no workflow `status` any more — the
// search filters on negotiation status / sold / advertiser instead.
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const PROPOSAL = {
  name: "networks/1111/proposals/301",
  displayName: "Q4 PG deal",
  order: "networks/1111/orders/4001",
  startTime: "2026-09-30T22:00:00Z",
  archived: false,
  sold: true,
  advertiser: "networks/1111/companies/900",
  agencies: [{ company: "networks/1111/companies/950", type: "PRIMARY_AGENCY" }],
  currencyCode: "EUR",
  marketplaceInfo: { negotiationStatus: "FINALIZED", programmaticBuyer: "networks/1111/programmaticBuyers/77" },
};

describe("gam_find_proposals", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("builds all filters server-side and shapes rows incl. negotiation status and linked order", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ proposals: [PROPOSAL], totalSize: 1 }));
    const result = (await findProposalsTool.handler({ search: "Q4", negotiation_status: "FINALIZED", sold: true, advertiser_id: "900" })) as {
      items: Array<Record<string, unknown>>;
    };
    const url = new URL(String(vi.mocked(fetch).mock.calls[0]![0]));
    expect(url.searchParams.get("filter")).toBe(
      '(displayName = "*Q4*") AND (marketplaceInfo.negotiationStatus = "FINALIZED") AND (sold = true) AND ' +
        '(advertiser = "networks/1111/companies/900") AND (archived = false)',
    );
    expect(url.searchParams.get("orderBy")).toBe("updateTime desc");
    expect(result.items[0]).toMatchObject({
      id: "301",
      name: "Q4 PG deal",
      isProgrammatic: true,
      negotiationStatus: "FINALIZED",
      programmaticBuyerId: "77",
      orderId: "4001",
      advertiserId: "900",
      agencies: [{ companyId: "950", type: "PRIMARY_AGENCY" }],
      isSold: true,
      currencyCode: "EUR",
    });
  });

  it("include_archived drops the archived filter", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ proposals: [] }));
    await findProposalsTool.handler({ include_archived: true });
    expect(new URL(String(vi.mocked(fetch).mock.calls[0]![0])).searchParams.get("filter")).toBeNull();
  });
});

describe("gam_get_proposal", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("joins proposal line items with net rate converted from units+nanos exactly once, via an explicit field mask", async () => {
    vi.mocked(fetch).mockImplementation(async (url) =>
      String(url).includes("/proposalLineItems")
        ? json({
            proposalLineItems: [
              {
                name: "networks/1111/proposalLineItems/7001",
                displayName: "PG line 1",
                goal: { goalType: "LIFETIME", unitType: "IMPRESSIONS", units: "500000" },
                lineItem: "networks/1111/lineItems/5555",
                lineItemType: "SPONSORSHIP",
                costType: "CPM",
                sold: true,
                archived: false,
                netRate: { currencyCode: "EUR", units: "45" },
                computedStatus: "DELIVERING",
                reservationStatus: "RESERVED",
                stats: { lastSevenDayImpressions: ["1", "2", "3", "4", "5", "6", "7"] },
              },
            ],
            totalSize: 1,
          })
        : json(PROPOSAL),
    );
    const result = (await getProposalTool.handler({ proposal_id: "301" })) as {
      proposal: Record<string, unknown>;
      proposalLineItems: Array<Record<string, unknown>>;
    };
    const pliUrl = new URL(String(vi.mocked(fetch).mock.calls.find(([u]) => String(u).includes("/proposalLineItems"))![0]));
    expect(pliUrl.searchParams.get("filter")).toBe('proposal = "networks/1111/proposals/301"');
    // Google's DEFAULT mask 400s (growbird_display_status) — fields must be named explicitly
    const mask = pliUrl.searchParams.get("$fields")!;
    expect(mask).toContain("proposalLineItems.netRate");
    expect(mask).not.toMatch(/(^|,)proposalLineItems(,|$)/);
    expect(result.proposal).toMatchObject({ id: "301", negotiationStatus: "FINALIZED" });
    expect(result.proposalLineItems[0]).toMatchObject({
      id: "7001",
      name: "PG line 1",
      computedStatus: "DELIVERING",
      costType: "CPM",
      netRate: { amount: 45, currency: "EUR" },
      goal: { units: 500000, unitType: "IMPRESSIONS", goalType: "LIFETIME" },
      lineItemId: "5555",
      reservationStatus: "RESERVED",
      impressionsLast7Days: [1, 2, 3, 4, 5, 6, 7],
    });
  });

  it("errors clearly when the proposal does not exist", async () => {
    vi.mocked(fetch).mockImplementation(async () => json({ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } }, 404));
    await expect(getProposalTool.handler({ proposal_id: "999" })).rejects.toThrow(/not found/i);
  });
});
