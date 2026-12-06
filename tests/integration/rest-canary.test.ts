import { describe, expect, it } from "vitest";

/**
 * Canaries for Google-side REST defects we route around. Each one PASSES while
 * the defect exists and FAILS the day Google fixes it — that failure is the
 * signal to delete the workaround it names. Production, read-only: 2 forecasts.
 * Gated: GAM_INTEGRATION=1 npm run test:integration
 */

const LIVE = process.env.GAM_INTEGRATION === "1";
const LONG = 300_000;

describe.skipIf(!LIVE)("REST canaries (rev 20261203)", () => {
  it("prospective availability forecast still IGNORES deviceCategoryTargeting → keep the SOAP fallback in src/gam/rest/forecast.ts", async () => {
    const { restPost } = await import("../../src/gam/rest/client.js");
    const { buildAvailabilityForecastBody } = await import("../../src/gam/rest/forecast.js");
    const { networkMeta } = await import("../../src/gam/network-meta.js");
    const net = process.env.GOOGLE_AD_MANAGER_NETWORK_CODE!;
    const meta = await networkMeta(net);
    const params = {
      startDate: "now",
      endDate: new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10),
      sizes: [[970, 250]] as Array<[number, number]>,
      timeZoneId: meta.timeZoneId,
      networkCode: net,
      targeting: { targetedAdUnitIds: [meta.rootAdUnitId!] },
    };
    const body = buildAvailabilityForecastBody(params) as { forecastingLineItem: { lineItem: { targeting: Record<string, unknown> } } };
    const matched = async () =>
      Number(
        ((await restPost(`networks/${net}:runAvailabilityForecast`, net, body)) as { availabilityForecastResult?: { matchedUnits?: string } })
          .availabilityForecastResult?.matchedUnits,
      );
    const all = await matched();
    // smartphone-only: a 970x250 desktop size should collapse to a sliver if the targeting were applied
    body.forecastingLineItem.lineItem.targeting.technologyTargeting = {
      deviceCategoryTargeting: { targetedCategories: [`networks/${net}/deviceCategories/30001`] },
    };
    const smartphone = await matched();
    expect(
      smartphone,
      `REST now honours device categories (${smartphone} vs ${all}) — remove the SOAP routing in src/gam/rest/forecast.ts and trim src/gam/soap/forecast.ts`,
    ).toBe(all);
  }, LONG);
});
