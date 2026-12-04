import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { findCreativesTool, yieldGroupsTool } = await import("../../src/tools/creatives-yield.js");

function soapResponse(method: string, inner: string): Response {
  return new Response(
    `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${method}Response xmlns="ns"><rval>${inner}</rval></${method}Response></soap:Body></soap:Envelope>`,
    { status: 200 },
  );
}

describe("gam_find_creatives", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("binds name/advertiser/size filters and shapes rows with xsi:type", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      soapResponse(
        "getCreativesByStatement",
        "<totalResultSetSize>1</totalResultSetSize>" +
          '<results xsi:type="ns:Html5Creative"><id>77</id><name>Summer banner</name><advertiserId>900</advertiserId>' +
          "<size><width>970</width><height>250</height></size><previewUrl>https://p</previewUrl>" +
          "<lastModifiedDateTime><date><year>2026</year><month>8</month><day>1</day></date><hour>9</hour><minute>0</minute><second>0</second><timeZoneId>Europe/Berlin</timeZoneId></lastModifiedDateTime></results>",
      ),
    );
    const result = (await findCreativesTool.handler({ search: "summer", advertiser_id: "900", size: "970x250" })) as {
      items: Array<Record<string, unknown>>;
    };
    const sent = String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body);
    expect(sent).toContain("name LIKE :search AND advertiserId = :advertiserId AND width = :width AND height = :height");
    expect(sent).toContain("<value>%summer%</value>"); // bound, not interpolated
    expect(result.items[0]).toMatchObject({
      id: 77,
      name: "Summer banner",
      type: "Html5Creative",
      size: "970x250",
      advertiserId: 900,
      previewUrl: "https://p",
      lastModified: "2026-08-01T09:00:00 Europe/Berlin",
    });
  });

  it("fetches specific ids via IN list of validated digits", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(soapResponse("getCreativesByStatement", "<totalResultSetSize>0</totalResultSetSize>"));
    await findCreativesTool.handler({ creative_ids: ["1", "2"] });
    const sent = String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body);
    expect(sent).toContain("id IN (1, 2)");
  });
});

describe("gam_yield_groups", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("shapes groups with ad sources, converted manual CPM, and inventory count", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      soapResponse(
        "getYieldGroupsByStatement",
        "<totalResultSetSize>1</totalResultSetSize>" +
          "<results><yieldGroupId>55</yieldGroupId><yieldGroupName>Web banners</yieldGroupName>" +
          "<exchangeStatus>ACTIVE</exchangeStatus><format>BANNER</format><environmentType>WEB</environmentType>" +
          "<targeting><inventoryTargeting><targetedAdUnits><adUnitId>1</adUnitId></targetedAdUnits><targetedAdUnits><adUnitId>2</adUnitId></targetedAdUnits></inventoryTargeting></targeting>" +
          "<adSources><adSourceId>9001</adSourceId><companyId>4444</companyId><status>ACTIVE</status>" +
          "<manualCpm><currencyCode>EUR</currencyCode><microAmount>12500000</microAmount></manualCpm>" +
          "<overrideDynamicCpm>true</overrideDynamicCpm></adSources></results>",
      ),
    );
    const result = (await yieldGroupsTool.handler({ search: "banners" })) as { items: Array<Record<string, unknown>> };
    const sent = String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body);
    // live-verified: yieldGroupName is NOT filterable (UNEXECUTABLE) — search is client-side
    expect(sent).not.toContain("LIKE");
    // live-verified quirk: this service's parameter element is <statement>,
    // not <filterStatement> (filterStatement 500s with an unmarshalling error)
    expect(sent).toContain("<statement><query>");
    expect(sent).not.toContain("<filterStatement>");
    expect(result.items[0]).toMatchObject({
      id: 55,
      name: "Web banners",
      exchangeStatus: "ACTIVE",
      format: "BANNER",
      environment: "WEB",
      inventoryTargeting: { targetedAdUnits: 2, excludedAdUnits: 0, targetedPlacements: 0 },
    });
    expect((result.items[0]!.adSources as Array<Record<string, unknown>>)[0]).toEqual({
      adSourceId: 9001,
      companyId: 4444,
      status: "ACTIVE",
      manualCpm: { amount: 12.5, currency: "EUR" }, // micros ÷ 1e6, exactly once
      overrideDynamicCpm: true,
    });
  });
});
