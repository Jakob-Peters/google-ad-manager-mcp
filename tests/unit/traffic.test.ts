import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
vi.mock("../../src/gam/network-meta.js", () => ({
  networkMeta: vi.fn(async () => ({ timeZoneId: "Europe/Berlin", rootAdUnitId: "999" })),
}));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { trafficDataTool } = await import("../../src/tools/traffic.js");

// REST :runTrafficData (rev 20261203). Values arrive as int64 strings.
function trafficResponse(body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

const SERIES = (tag: string, start: string, vals: number[]) => ({
  [tag]: {
    timeSeriesDateRange: {
      startDate: { year: 2026, month: 8, day: Number(start) },
      endDate: { year: 2026, month: 8, day: Number(start) + vals.length - 1 },
    },
    values: vals.map(String),
  },
});

describe("gam_traffic_data", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("parses all three daily series with totals and averages", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      trafficResponse({
        ...SERIES("historicalTimeSeries", "1", [100, 200, 300]),
        ...SERIES("forecastedTimeSeries", "4", [400, 500]),
        ...SERIES("forecastedAssignedTimeSeries", "4", [40, 60]),
        overallDateRange: { startDate: { year: 2026, month: 8, day: 1 }, endDate: { year: 2026, month: 8, day: 5 } },
      }),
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

  it("posts REST targeting + date range to :runTrafficData on the forecast queue", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(trafficResponse(SERIES("historicalTimeSeries", "1", [1])));
    await trafficDataTool.handler({ start_date: "2026-08-01", end_date: "2026-08-02", targeted_ad_unit_ids: ["123"] });
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    expect(String(url)).toContain("networks/1111:runTrafficData");
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({
      targeting: { inventoryTargeting: { targetedAdUnits: [{ adUnit: "networks/1111/adUnits/123", includeDescendants: true }] } },
      requestedDateRange: { startDate: { year: 2026, month: 8, day: 1 }, endDate: { year: 2026, month: 8, day: 2 } },
    });
  });

  it("keeps a positional null for an unparseable day instead of shifting the series", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      trafficResponse({ historicalTimeSeries: { timeSeriesDateRange: {}, values: ["10", "x", "30"] } }),
    );
    const result = (await trafficDataTool.handler({ start_date: "2026-08-01", end_date: "2026-08-03", targeted_ad_unit_ids: ["1"] })) as {
      traffic: { historical: { values: Array<number | null>; total?: number; unparsedDays?: number } };
    };
    expect(result.traffic.historical).toMatchObject({ values: [10, null, 30], total: 40, unparsedDays: 1 });
  });

  it("falls back to run-of-network loudly when no targeting is given", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(trafficResponse(SERIES("historicalTimeSeries", "1", [1])));
    const result = (await trafficDataTool.handler({ start_date: "2026-08-01", end_date: "2026-08-02" })) as {
      defaults_applied?: string[];
    };
    expect(result.defaults_applied?.[0]).toContain("root ad unit 999");
    expect(String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body)).toContain('"adUnit":"networks/1111/adUnits/999"');
  });

  it("geo-only targeting gets root inventory, flagged as narrowed (not run-of-network)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(trafficResponse(SERIES("historicalTimeSeries", "1", [1])));
    const result = (await trafficDataTool.handler({ start_date: "2026-08-01", end_date: "2026-08-02", geo_targeted_location_ids: [2840] })) as {
      defaults_applied?: string[];
    };
    expect(result.defaults_applied?.[0]).toContain("narrowed by the other targeting");
    const body = JSON.parse(String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body));
    expect(body.targeting.inventoryTargeting.targetedAdUnits[0].adUnit).toBe("networks/1111/adUnits/999");
    expect(body.targeting.geoTargeting).toEqual({ targetedGeos: ["networks/1111/geoTargets/2840"] });
  });

  it("rejects a reversed date range before calling GAM", async () => {
    await expect(trafficDataTool.handler({ start_date: "2026-08-05", end_date: "2026-08-01" })).rejects.toThrow(/end_date/);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});
