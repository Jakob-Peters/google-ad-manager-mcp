import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { forecastAdjustmentsTool, lineItemTemplatesTool } = await import("../../src/tools/forecast-config.js");

// REST since rev 20261203 (were SOAP AdjustmentService / LineItemTemplateService)
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe("gam_forecast_adjustments", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("lists segments with targeting-dimension presence and adjustment counts", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        trafficForecastSegments: [
          {
            name: "networks/1111/trafficForecastSegments/500101",
            displayName: "site.example",
            forecastAdjustmentCount: 2,
            createTime: "2021-01-01T00:00:00Z",
            targeting: { geoTargeting: { targetedGeos: ["networks/1111/geoTargets/2840"] }, inventoryTargeting: {} },
            targetedAdUnits: ["networks/1111/adUnits/1"],
          },
        ],
        totalSize: 1,
      }),
    );
    const result = (await forecastAdjustmentsTool.handler({})) as { items: Array<Record<string, unknown>>; kind: string };
    expect(result.kind).toBe("segments"); // default
    expect(result.items[0]).toMatchObject({
      id: "500101",
      name: "site.example",
      activeAdjustmentCount: 2,
      created: "2021-01-01T00:00:00Z",
      targetingDimensions: ["geoTargeting", "inventoryTargeting"],
      targetedAdUnitIds: ["1"],
    });
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain("networks/1111/trafficForecastSegments");
  });

  it("shapes each volume type and converts the historical multiplier from millipercent", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        forecastAdjustments: [
          {
            name: "networks/1111/forecastAdjustments/1",
            displayName: "Daily boost",
            trafficForecastSegment: "networks/1111/trafficForecastSegments/500101",
            status: "ACTIVE",
            volumeType: "DAILY_VOLUME",
            dateRange: { startDate: { year: 2026, month: 9, day: 1 }, endDate: { year: 2026, month: 9, day: 3 } },
            dailyVolumeSettings: { adOpportunityCounts: ["10000", "20000"] },
          },
          {
            name: "networks/1111/forecastAdjustments/2",
            displayName: "Historic",
            volumeType: "HISTORICAL_BASIS_VOLUME",
            historicalBasisVolumeSettings: { useParentTrafficForecastSegmentTargeting: true, multiplierMilliPercent: "125000" },
          },
        ],
      }),
    );
    const result = (await forecastAdjustmentsTool.handler({ kind: "adjustments", segment_id: "500101" })) as {
      items: Array<Record<string, unknown>>;
    };
    const url = new URL(String(vi.mocked(fetch).mock.calls[0]![0]));
    expect(url.pathname).toContain("networks/1111/forecastAdjustments");
    // filter built by the escaping builder, never interpolated
    expect(url.searchParams.get("filter")).toBe('trafficForecastSegment = "networks/1111/trafficForecastSegments/500101"');
    expect(result.items[0]).toMatchObject({
      segmentId: "500101",
      status: "ACTIVE",
      volumeType: "DAILY_VOLUME",
      dateRange: { startDate: "2026-09-01", endDate: "2026-09-03" },
      dailyVolume: { days: 2, total: 30000 },
    });
    expect(result.items[1]!.historicalBasis).toMatchObject({ useSegmentTargeting: true, multiplierPercent: 125 });
  });

  it("an absent multiplier is omitted, never rendered as 0 ('force to zero')", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ forecastAdjustments: [{ name: "x/1", volumeType: "HISTORICAL_BASIS_VOLUME", historicalBasisVolumeSettings: {} }] }),
    );
    const result = (await forecastAdjustmentsTool.handler({ kind: "adjustments" })) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]!.historicalBasis).not.toHaveProperty("multiplierPercent");
  });

  it("says segment_id was ignored for kind=segments instead of silently dropping it", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ trafficForecastSegments: [] }));
    const result = (await forecastAdjustmentsTool.handler({ segment_id: "500101" })) as { note?: string };
    expect(result.note).toContain("segment_id");
  });
});

describe("gam_line_item_templates", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("shapes template defaults", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        lineItemTemplates: [
          {
            name: "networks/1111/lineItemTemplates/140001",
            displayName: "Unnamed template",
            defaultTemplate: true,
            lineItemType: "STANDARD",
            deliveryRateType: "EVENLY",
            roadblockingType: "ONE_OR_MORE",
            creativeRotationType: "OPTIMIZED",
            sameAdvertiserExceptionEnabled: false,
          },
        ],
        totalSize: 1,
      }),
    );
    const result = (await lineItemTemplatesTool.handler({})) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]).toMatchObject({
      id: "140001",
      isDefault: true,
      lineItemType: "STANDARD",
      deliveryRateType: "EVENLY",
      creativeRotationType: "OPTIMIZED",
      sameAdvertiserException: false,
    });
  });
});
