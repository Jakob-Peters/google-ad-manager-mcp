import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { findProposalsTool, getProposalTool } = await import("../../src/tools/proposals.js");

function soapResponse(method: string, inner: string): Response {
  return new Response(
    `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${method}Response xmlns="ns"><rval>${inner}</rval></${method}Response></soap:Body></soap:Envelope>`,
    { status: 200 },
  );
}

const PROPOSAL_XML =
  "<results><id>301</id><isProgrammatic>true</isProgrammatic><dfpOrderId>4001</dfpOrderId><name>Q4 PG deal</name>" +
  "<startDateTime><date><year>2026</year><month>10</month><day>1</day></date><hour>0</hour><minute>0</minute><second>0</second><timeZoneId>Europe/Berlin</timeZoneId></startDateTime>" +
  "<status>APPROVED</status><isArchived>false</isArchived>" +
  "<advertiser><companyId>900</companyId><type>ADVERTISER</type></advertiser>" +
  "<agencies><companyId>950</companyId><type>AGENCY</type></agencies>" +
  "<currencyCode>EUR</currencyCode><isSold>true</isSold>" +
  "<marketplaceInfo><marketplaceId>m1</marketplaceId><negotiationStatus>FINALIZED</negotiationStatus></marketplaceInfo></results>";

describe("gam_find_proposals", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("binds all filters and shapes rows incl. negotiation status and linked order", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      soapResponse("getProposalsByStatement", `<totalResultSetSize>1</totalResultSetSize>${PROPOSAL_XML}`),
    );
    const result = (await findProposalsTool.handler({ search: "Q4", status: "APPROVED", programmatic_only: true })) as {
      items: Array<Record<string, unknown>>;
    };
    const sent = String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body);
    expect(sent).toContain("name LIKE :search AND status = :status AND isProgrammatic = :isProgrammatic AND isArchived = :isArchived");
    expect(sent).toContain("<value>%Q4%</value>");
    expect(sent).toContain('<value xsi:type="BooleanValue"><value>true</value></value>');
    expect(result.items[0]).toMatchObject({
      id: 301,
      name: "Q4 PG deal",
      isProgrammatic: true,
      status: "APPROVED",
      negotiationStatus: "FINALIZED",
      orderId: 4001,
      advertiserId: 900,
      agencyIds: [950],
      isSold: true,
      currencyCode: "EUR",
    });
  });
});

describe("gam_get_proposal", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("joins proposal line items with net rate/cost converted from micros exactly once", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(soapResponse("getProposalsByStatement", `<totalResultSetSize>1</totalResultSetSize>${PROPOSAL_XML}`))
      .mockResolvedValueOnce(
        soapResponse(
          "getProposalLineItemsByStatement",
          "<totalResultSetSize>1</totalResultSetSize>" +
            "<results><id>7001</id><proposalId>301</proposalId><name>PG line 1</name>" +
            "<goal><goalType>LIFETIME</goalType><unitType>IMPRESSIONS</unitType><units>500000</units></goal>" +
            "<dfpLineItemId>5555</dfpLineItemId><lineItemType>SPONSORSHIP</lineItemType><rateType>CPM</rateType>" +
            "<isSold>true</isSold><isArchived>false</isArchived>" +
            "<netRate><currencyCode>EUR</currencyCode><microAmount>45000000</microAmount></netRate>" +
            "<netCost><currencyCode>EUR</currencyCode><microAmount>22500000000</microAmount></netCost>" +
            "<computedStatus>DELIVERING</computedStatus><reservationStatus>RESERVED</reservationStatus></results>",
        ),
      );
    const result = (await getProposalTool.handler({ proposal_id: "301" })) as {
      proposal: Record<string, unknown>;
      proposalLineItems: Array<Record<string, unknown>>;
    };
    const sentLines = String((vi.mocked(fetch).mock.calls[1]![1] as RequestInit).body);
    expect(sentLines).toContain("proposalId = :proposalId");
    expect(result.proposal).toMatchObject({ id: 301, status: "APPROVED" });
    expect(result.proposalLineItems[0]).toMatchObject({
      id: 7001,
      name: "PG line 1",
      computedStatus: "DELIVERING",
      rateType: "CPM",
      netRate: { amount: 45, currency: "EUR" }, // micros ÷ 1e6, exactly once
      netCost: { amount: 22500, currency: "EUR" },
      goal: { units: 500000, unitType: "IMPRESSIONS", goalType: "LIFETIME" },
      lineItemId: 5555,
      reservationStatus: "RESERVED",
    });
  });

  it("errors clearly when the proposal does not exist", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(soapResponse("getProposalsByStatement", "<totalResultSetSize>0</totalResultSetSize>"));
    await expect(getProposalTool.handler({ proposal_id: "999" })).rejects.toThrow(/not found/);
  });
});
