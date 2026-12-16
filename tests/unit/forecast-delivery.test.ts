import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";
const { forecastDeliveryTool } = await import("../../src/tools/forecast.js");

afterEach(() => vi.unstubAllGlobals());
const li = (id: number) => `networks/1111/lineItems/${id}`;
const run = async (lookup: () => Response) => {
  const fetch = vi.fn(async (url: unknown) =>
    String(url).includes(":runDeliveryForecast")
      ? new Response(JSON.stringify({ deliveryForecastResult: { lineItemDeliveryForecasts: [1, 2, 3].map((id) => ({ lineItem: li(id), predictedDeliveryUnits: id === 3 ? "50" : "0" })) } }))
      : lookup(),
  );
  vi.stubGlobal("fetch", fetch);
  const r = (await forecastDeliveryTool.handler({ line_item_ids: ["1", "2", "3"] })) as { forecasts: Array<Record<string, unknown>> };
  return { fetch, forecasts: r.forecasts };
};

it("a 0 for a line item without a goal is not applicable; a 0 with a goal stays a 0", async () => {
  const { fetch, forecasts } = await run(() => new Response(JSON.stringify({ lineItems: [{ name: li(1), goal: { goalType: "NONE" } }, { name: li(2), goal: { goalType: "LIFETIME" } }] })));
  expect(forecasts[0]).toHaveProperty("notApplicable");
  expect(forecasts[0]!.predictedDeliveryUnits).toBeUndefined();
  expect(forecasts[1]!.predictedDeliveryUnits).toBe(0);
  expect(forecasts[2]!.predictedDeliveryUnits).toBe(50);
  expect(fetch).toHaveBeenCalledTimes(2); // one lookup for all zeros
});

it("a failed goal lookup leaves the forecast as GAM sent it", async () => {
  const { forecasts } = await run(() => new Response("{}", { status: 403 }));
  expect(forecasts.map((f) => f.predictedDeliveryUnits)).toEqual([0, 0, 50]);
});
