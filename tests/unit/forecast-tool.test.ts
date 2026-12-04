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

const FORECAST_OK = `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body><getAvailabilityForecastResponse xmlns="ns"><rval><availableUnits>1000</availableUnits></rval></getAvailabilityForecastResponse></soap:Body>
</soap:Envelope>`;

describe("gam_forecast_availability handler (A9 contract + guards)", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("A9: no targeting → root-ad-unit fallback with a loud defaults_applied flag", async () => {
    vi.mocked(fetch).mockImplementation((url) =>
      Promise.resolve(
        String(url).includes("admanager.googleapis.com")
          ? new Response(NETWORK_JSON, { status: 200 })
          : new Response(FORECAST_OK, { status: 200 }),
      ),
    );
    const result = (await forecastAvailabilityTool.handler({
      start_date: "now",
      end_date: "2999-12-31",
      sizes: [[300, 250]],
    })) as { defaults_applied?: string[]; forecast: { availableUnits?: number } };
    expect(result.defaults_applied?.[0]).toContain("9999");
    expect(result.forecast.availableUnits).toBe(1000);
    // the SOAP envelope must actually target the root unit
    const soapCallArgs = vi.mocked(fetch).mock.calls.find(([u]) => String(u).includes("ads.google.com"));
    expect(String((soapCallArgs![1] as RequestInit).body)).toContain("<adUnitId>9999</adUnitId>");
  });

  it("no defaults_applied when targeting is explicit", async () => {
    vi.mocked(fetch).mockImplementation((url) =>
      Promise.resolve(
        String(url).includes("admanager.googleapis.com")
          ? new Response(NETWORK_JSON, { status: 200 })
          : new Response(FORECAST_OK, { status: 200 }),
      ),
    );
    const result = (await forecastAvailabilityTool.handler({
      start_date: "now",
      end_date: "2999-12-31",
      sizes: [[300, 250]],
      targeted_ad_unit_ids: ["123"],
    })) as { defaults_applied?: string[] };
    expect(result.defaults_applied).toBeUndefined();
  });

  it("rejects past start dates before any SOAP call", async () => {
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(new Response(NETWORK_JSON, { status: 200 })));
    await expect(
      forecastAvailabilityTool.handler({ start_date: "2000-01-01", end_date: "2999-12-31", sizes: [[300, 250]] }),
    ).rejects.toThrow(/in the past/);
    expect(vi.mocked(fetch).mock.calls.every(([u]) => !String(u).includes("ads.google.com"))).toBe(true);
  });

  it("rejects hallucination-shaped audience segment ids before any SOAP call", async () => {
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
