import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
vi.mock("../../src/gam/network-meta.js", () => ({
  networkMeta: vi.fn(async () => ({ timeZoneId: "Europe/Berlin", rootAdUnitId: "999" })),
}));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { trafficDataTool } = await import("../../src/tools/traffic.js");

function trafficResponse(inner: string): Response {
  return new Response(
    `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><getTrafficDataResponse xmlns="ns"><rval>${inner}</rval></getTrafficDataResponse></soap:Body></soap:Envelope>`,
    { status: 200 },
  );
}

const SERIES = (tag: string, start: string, vals: number[]) =>
  `<${tag}><timeSeriesDateRange><startDate><year>2026</year><month>8</month><day>${start}</day></startDate>` +
  `<endDate><year>2026</year><month>8</month><day>${Number(start) + vals.length - 1}</day></endDate></timeSeriesDateRange>` +
  vals.map((v) => `<values>${v}</values>`).join("") +
  `</${tag}>`;

describe("gam_traffic_data", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("parses all three daily series with totals and averages", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      trafficResponse(
        SERIES("historicalTimeSeries", "1", [100, 200, 300]) +
          SERIES("forecastedTimeSeries", "4", [400, 500]) +
          SERIES("forecastedAssignedTimeSeries", "4", [40, 60]) +
          "<overallDateRange><startDate><year>2026</year><month>8</month><day>1</day></startDate><endDate><year>2026</year><month>8</month><day>5</day></endDate></overallDateRange>",
      ),
    );
    const result = (await trafficDataTool.handler({
      start_date: "2026-08-01",
      end_date: "2026-08-05",
      targeted_ad_unit_ids: ["123"],
    })) as { traffic: Record<string, { values: number[]; total?: number; dailyAverage?: number; startDate?: string }>; defaults_applied?: string[] };

    expect(result.traffic.historical).toMatchObject({ startDate: "2026-08-01", values: [100, 200, 300], total: 600, dailyAverage: 200 });
    expect(result.traffic.forecasted).toMatchObject({ values: [400, 500], total: 900, dailyAverage: 450 });
    expect(result.traffic.forecastedAssigned).toMatchObject({ total: 100 });
    expect(result.defaults_applied).toBeUndefined(); // targeting was given
  });

  it("emits targeting exactly once and the date range in XSD order", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(trafficResponse(SERIES("historicalTimeSeries", "1", [1])));
    await trafficDataTool.handler({ start_date: "2026-08-01", end_date: "2026-08-02", targeted_ad_unit_ids: ["123"] });
    const body = String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body);
    // live-verified: targetingXml() carries its own <targeting> wrapper — double
    // wrapping fails XSD validation ("expected geoTargeting|inventoryTargeting|…")
    expect(body.match(/<targeting>/g)).toHaveLength(1);
    expect(body).toContain("<trafficDataRequest><targeting>");
    expect(body).toContain("<requestedDateRange><startDate><year>2026</year><month>8</month><day>1</day></startDate>");
    expect(body.indexOf("<targeting>")).toBeLessThan(body.indexOf("<requestedDateRange>"));
  });

  it("falls back to run-of-network loudly when no targeting is given", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(trafficResponse(SERIES("historicalTimeSeries", "1", [1])));
    const result = (await trafficDataTool.handler({ start_date: "2026-08-01", end_date: "2026-08-02" })) as {
      defaults_applied?: string[];
    };
    expect(result.defaults_applied?.[0]).toContain("root ad unit 999");
    expect(String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body)).toContain("<adUnitId>999</adUnitId>");
  });

  it("rejects a reversed date range before calling GAM", async () => {
    await expect(trafficDataTool.handler({ start_date: "2026-08-05", end_date: "2026-08-01" })).rejects.toThrow(/end_date/);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});
