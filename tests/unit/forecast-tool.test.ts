import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { forecastAvailabilityTool } = await import("../../src/tools/forecast.js");

const NETWORK_JSON = JSON.stringify({
  timeZone: "Europe/Berlin",
  effectiveRootAdUnit: "networks/1111/adUnits/9999",
});

// REST :runAvailabilityForecast (rev 20261203)
const FORECAST_OK = JSON.stringify({ availabilityForecastResult: { availableUnits: "1000" } });
const isForecast = (url: unknown) => String(url).includes(":runAvailabilityForecast");
const route = () =>
  vi.mocked(fetch).mockImplementation((url) =>
    Promise.resolve(new Response(isForecast(url) ? FORECAST_OK : NETWORK_JSON, { status: 200 })),
  );
const forecastBody = () =>
  JSON.parse(String((vi.mocked(fetch).mock.calls.find(([u]) => isForecast(u))![1] as RequestInit).body)) as {
    forecastingLineItem: { lineItem: { targeting: Record<string, unknown> } };
  };

describe("gam_forecast_availability handler (A9 contract + guards)", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("A9: no targeting → root-ad-unit fallback with a loud defaults_applied flag", async () => {
    route();
    const result = (await forecastAvailabilityTool.handler({
      start_date: "now",
      end_date: "2999-12-31",
      sizes: [[300, 250]],
    })) as { defaults_applied?: string[]; forecast: { availableUnits?: number } };
    expect(result.defaults_applied?.[0]).toContain("no targeting given");
    expect(result.defaults_applied?.[0]).toContain("9999");
    expect(result.forecast.availableUnits).toBe(1000);
    // the request must actually target the root unit
    expect(forecastBody().forecastingLineItem.lineItem.targeting.inventoryTargeting).toEqual({
      targetedAdUnits: [{ adUnit: "networks/1111/adUnits/9999", includeDescendants: true }],
    });
  });

  it("takes third-party segment ids with their licence suffix and refuses guessed ones", async () => {
    route();
    const args = { start_date: "now", end_date: "2999-12-31", sizes: [[300, 250]] };
    await forecastAvailabilityTool.handler({ ...args, audience_segment_ids: ["123456789~direct"] });
    expect(JSON.stringify(forecastBody())).toContain("networks/1111/audienceSegments/123456789\"");
    await expect(forecastAvailabilityTool.handler({ ...args, audience_segment_ids: ["123"] })).rejects.toThrow(/Invalid audience segment/);
  });

  it("share_pct forecasts a sponsorship as a daily percentage, never as a volume", async () => {
    vi.mocked(fetch).mockImplementation((url) =>
      Promise.resolve(new Response(isForecast(url) ? JSON.stringify({ availabilityForecastResult: { availableUnits: "900", matchedUnits: "1000", reservedUnits: "25" } }) : NETWORK_JSON, { status: 200 })),
    );
    const args = { start_date: "now", end_date: "2999-12-31", sizes: [[300, 250]], targeted_ad_unit_ids: ["5"] };
    const r = (await forecastAvailabilityTool.handler({ ...args, share_pct: 25 })) as { forecast: Record<string, unknown> };
    expect(forecastBody().forecastingLineItem.lineItem).toMatchObject({ lineItemType: "SPONSORSHIP", goal: { goalType: "DAILY", unitType: "IMPRESSIONS", units: "25" } });
    expect(r.forecast.share).toMatchObject({ sharePct: 25, impressions: 250, achievable: true });
    expect(r.forecast).not.toHaveProperty("reservedUnits");
    await expect(forecastAvailabilityTool.handler({ ...args, line_item_type: "SPONSORSHIP", goal_impressions: 5000 })).rejects.toThrow(/share_pct/);
    await expect(forecastAvailabilityTool.handler({ ...args, line_item_type: "STANDARD", share_pct: 25 })).rejects.toThrow(/goal_impressions/);
  });

  it("geo-only targeting still gets root inventory (REST requires it), flagged as narrowed — not run-of-network", async () => {
    route();
    const result = (await forecastAvailabilityTool.handler({
      start_date: "now",
      end_date: "2999-12-31",
      sizes: [[300, 250]],
      geo_targeted_location_ids: [2840],
    })) as { defaults_applied?: string[] };
    expect(result.defaults_applied?.[0]).toContain("no ad units/placements given");
    expect(result.defaults_applied?.[0]).toContain("narrowed by the other targeting");
    const t = forecastBody().forecastingLineItem.lineItem.targeting;
    expect(t.inventoryTargeting).toEqual({ targetedAdUnits: [{ adUnit: "networks/1111/adUnits/9999", includeDescendants: true }] });
    expect(t.geoTargeting).toEqual({ targetedGeos: ["networks/1111/geoTargets/2840"] });
  });

  it("no defaults_applied when targeting is explicit", async () => {
    route();
    const result = (await forecastAvailabilityTool.handler({
      start_date: "now",
      end_date: "2999-12-31",
      sizes: [[300, 250]],
      targeted_ad_unit_ids: ["123"],
    })) as { defaults_applied?: string[] };
    expect(result.defaults_applied).toBeUndefined();
  });

  it("rejects past start dates before any forecast call", async () => {
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(new Response(NETWORK_JSON, { status: 200 })));
    await expect(
      forecastAvailabilityTool.handler({ start_date: "2000-01-01", end_date: "2999-12-31", sizes: [[300, 250]] }),
    ).rejects.toThrow(/in the past/);
    expect(vi.mocked(fetch).mock.calls.every(([u]) => !isForecast(u))).toBe(true);
  });

  it("rejects hallucination-shaped audience segment ids before any forecast call", async () => {
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(new Response(NETWORK_JSON, { status: 200 })));
    await expect(
      forecastAvailabilityTool.handler({
        start_date: "now",
        end_date: "2999-12-31",
        sizes: [[300, 250]],
        audience_segment_ids: ["1234"],
      }),
    ).rejects.toThrow(/8\+ digits/);
  });
});
