import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { forecastAdjustmentsTool, lineItemTemplatesTool } = await import("../../src/tools/forecast-config.js");

function soapResponse(method: string, inner: string): Response {
  return new Response(
    `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${method}Response xmlns="ns"><rval>${inner}</rval></${method}Response></soap:Body></soap:Envelope>`,
    { status: 200 },
  );
}

describe("gam_forecast_adjustments", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("lists segments with targeting-dimension presence and adjustment counts", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      soapResponse(
        "getTrafficForecastSegmentsByStatement",
        "<totalResultSetSize>1</totalResultSetSize><results><id>45374</id><name>site.example</name>" +
          "<activeForecastAdjustmentCount>2</activeForecastAdjustmentCount>" +
          "<creationDateTime><date><year>2021</year><month>5</month><day>18</day></date><hour>12</hour><minute>43</minute><second>43</second><timeZoneId>Europe/Berlin</timeZoneId></creationDateTime>" +
          "<targeting><geoTargeting><targetedLocations><id>2208</id></targetedLocations></geoTargeting><inventoryTargeting><targetedAdUnits><adUnitId>1</adUnitId></targetedAdUnits></inventoryTargeting></targeting>" +
          "</results>",
      ),
    );
    const result = (await forecastAdjustmentsTool.handler({})) as { items: Array<Record<string, unknown>>; kind: string };
    expect(result.kind).toBe("segments"); // default
    expect(result.items[0]).toMatchObject({
      id: 45374,
      name: "site.example",
      activeAdjustmentCount: 2,
      created: "2021-05-18T12:43:43 Europe/Berlin",
      targetingDimensions: ["geoTargeting", "inventoryTargeting"],
    });
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain("AdjustmentService");
  });

  it("shapes each volume type and converts the historical multiplier from millipercent", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      soapResponse(
        "getForecastAdjustmentsByStatement",
        "<totalResultSetSize>2</totalResultSetSize>" +
          "<results><id>1</id><name>Daily boost</name><trafficForecastSegmentId>45374</trafficForecastSegmentId>" +
          "<status>ACTIVE</status><volumeType>DAILY_VOLUME</volumeType>" +
          "<dateRange><startDate><year>2026</year><month>9</month><day>1</day></startDate><endDate><year>2026</year><month>9</month><day>3</day></endDate></dateRange>" +
          "<dailyVolumeSettings><adOpportunityCounts>10000</adOpportunityCounts><adOpportunityCounts>20000</adOpportunityCounts></dailyVolumeSettings></results>" +
          "<results><id>2</id><name>Historic</name><volumeType>HISTORICAL_BASIS_VOLUME</volumeType>" +
          "<historicalBasisVolumeSettings><useParentTrafficForecastSegmentTargeting>true</useParentTrafficForecastSegmentTargeting>" +
          "<multiplierMilliPercent>125000</multiplierMilliPercent></historicalBasisVolumeSettings></results>",
      ),
    );
    const result = (await forecastAdjustmentsTool.handler({ kind: "adjustments", segment_id: "45374" })) as {
      items: Array<Record<string, unknown>>;
    };
    const sent = String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body);
    expect(sent).toContain("trafficForecastSegmentId = :segmentId"); // bound, not interpolated
    expect(result.items[0]).toMatchObject({
      status: "ACTIVE",
      volumeType: "DAILY_VOLUME",
      dateRange: { startDate: "2026-09-01", endDate: "2026-09-03" },
      dailyVolume: { days: 2, total: 30000 },
    });
    expect(result.items[1]!.historicalBasis).toMatchObject({ useSegmentTargeting: true, multiplierPercent: 125 });
  });
});

describe("gam_line_item_templates", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("shapes template defaults", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      soapResponse(
        "getLineItemTemplatesByStatement",
        "<totalResultSetSize>1</totalResultSetSize><results><id>140001</id><name>Unnamed template</name>" +
          "<isDefault>true</isDefault><lineItemType>STANDARD</lineItemType><deliveryRateType>EVENLY</deliveryRateType>" +
          "<roadblockingType>ONE_OR_MORE</roadblockingType><creativeRotationType>OPTIMIZED</creativeRotationType>" +
          "<enabledForSameAdvertiserException>false</enabledForSameAdvertiserException></results>",
      ),
    );
    const result = (await lineItemTemplatesTool.handler({})) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]).toMatchObject({
      id: 140001,
      isDefault: true,
      lineItemType: "STANDARD",
      deliveryRateType: "EVENLY",
      creativeRotationType: "OPTIMIZED",
      sameAdvertiserException: false,
    });
  });
});
