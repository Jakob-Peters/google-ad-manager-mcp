import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { buildAvailabilityForecastBody, getAvailabilityForecast, getAvailabilityForecastById, getDeliveryForecastByIds, zonedToUtc, parseAvailability } =
  await import("../../src/gam/rest/forecast.js");

const BASE = {
  startDate: "2030-05-01",
  endDate: "2030-05-31",
  sizes: [[970, 250]] as Array<[number, number]>,
  goalImpressions: 500_000,
  timeZoneId: "Europe/Berlin",
  networkCode: "1111",
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const restError = (status: number, message: string, field: string, reason = "COMMON_ERROR_NOT_FOUND") =>
  json(
    {
      error: {
        code: status,
        message,
        status: status === 500 ? "INTERNAL" : "INVALID_ARGUMENT",
        details: [
          { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason },
          { "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: [{ field, description: message, reason }] },
        ],
      },
    },
    status,
  );
const sentBody = (call: number) => JSON.parse(String((vi.mocked(fetch).mock.calls[call]![1] as RequestInit).body));

describe("zonedToUtc", () => {
  it("converts network wall-clock to UTC across DST", () => {
    expect(zonedToUtc({ year: 2030, month: 1, day: 15 }, 0, 0, 0, "Europe/Berlin")).toBe("2030-01-14T23:00:00Z"); // CET +1
    expect(zonedToUtc({ year: 2030, month: 7, day: 15 }, 23, 59, 59, "Europe/Berlin")).toBe("2030-07-15T21:59:59Z"); // CEST +2
  });
});

describe("buildAvailabilityForecastBody", () => {
  it("maps targeting to REST resource names, one AND-clause, targetEndTime (endTime is output-only)", () => {
    const body = buildAvailabilityForecastBody({
      ...BASE,
      frequencyCap: { maxImpressions: 3, timeUnit: "WEEK" },
      includeContendingLineItems: true,
      perSizeBreakdown: true,
      targeting: {
        targetedAdUnitIds: ["100001"],
        targetedPlacementIds: ["77"],
        geoTargetedLocationIds: [2840],
        customTargeting: [
          { keyId: 14, valueIds: [448, 449] },
          { keyId: 15, valueIds: [500], operator: "IS_NOT" },
        ],
        audienceSegmentIds: ["400001"],
      },
    }) as { forecastingLineItem: { lineItem: Record<string, unknown> }; availabilityForecastOptions: Record<string, unknown> };
    const li = body.forecastingLineItem.lineItem;
    expect(li).not.toHaveProperty("endTime");
    expect(li.startTime).toBe("2030-04-30T22:00:00Z");
    expect(li.targetEndTime).toBe("2030-05-31T21:59:59Z");
    expect(li.goal).toEqual({ goalType: "LIFETIME", unitType: "IMPRESSIONS", units: "500000" });
    expect(li.frequencyCaps).toEqual([{ maxImpressions: "3", timeAmount: "1", timeUnit: "WEEK" }]);
    expect(li.targeting).toEqual({
      geoTargeting: { targetedGeos: ["networks/1111/geoTargets/2840"] },
      inventoryTargeting: {
        targetedAdUnits: [{ adUnit: "networks/1111/adUnits/100001", includeDescendants: true }],
        targetedPlacements: ["networks/1111/placements/77"],
      },
      customTargeting: {
        // ONE clause: REST ORs clauses and ANDs inside a clause
        customTargetingClauses: [
          {
            customTargetingLiterals: [
              { customTargetingKey: "networks/1111/customTargetingKeys/14", customTargetingValues: ["networks/1111/customTargetingValues/448", "networks/1111/customTargetingValues/449"] },
              { customTargetingKey: "networks/1111/customTargetingKeys/15", customTargetingValues: ["networks/1111/customTargetingValues/500"], negative: true },
            ],
            audienceSegmentTargetings: [{ audienceSegments: ["networks/1111/audienceSegments/400001"] }],
          },
        ],
      },
    });
    expect(body.availabilityForecastOptions).toMatchObject({
      contendingLineItemsIncluded: true,
      breakdown: { targets: [{ displayName: "970x250", creativePlaceholder: { size: { width: 970, height: 250, sizeType: "PIXEL" } } }] },
    });
  });

  it('"now" starts a few minutes ahead (REST has no IMMEDIATELY) and max-availability omits units', () => {
    const now = Date.UTC(2030, 0, 1, 12, 0, 0);
    const body = buildAvailabilityForecastBody({ ...BASE, startDate: "now", goalImpressions: undefined, targeting: { targetedAdUnitIds: ["1"] } }, now) as {
      forecastingLineItem: { lineItem: { startTime: string; goal: unknown } };
    };
    expect(body.forecastingLineItem.lineItem.startTime).toBe("2030-01-01T12:05:00.000Z");
    expect(body.forecastingLineItem.lineItem.goal).toEqual({ goalType: "LIFETIME", unitType: "IMPRESSIONS" });
  });
});

describe("parseAvailability", () => {
  it("parses int64 strings, ranks contenders, surfaces the viewable alternative, sums size windows", () => {
    const r = parseAvailability(
      {
        unitType: "IMPRESSIONS",
        availableUnits: "800",
        matchedUnits: "1200",
        alternativeUnitTypeForecasts: [
          { unitType: "IMPRESSIONS", availableUnits: "800" },
          { unitType: "VIEWABLE_IMPRESSIONS", availableUnits: "500", matchedUnits: "700" },
        ],
        contendingLineItems: [
          { lineItem: "networks/1/lineItems/5", contendingUnits: "10" },
          { lineItem: "networks/1/lineItems/6", contendingUnits: "99" },
        ],
        breakdowns: [
          { namedEntries: [{ displayName: "970x250", forecast: { matched: "5", available: "4" } }] },
          { namedEntries: [{ displayName: "970x250", forecast: { matched: "6", available: "1" } }] },
        ],
      },
      1000,
    );
    expect(r.availableUnits).toBe(800);
    expect(r.goal).toEqual({ requestedImpressions: 1000, achievable: false, shortfall: 200 });
    expect(r.alternativeUnitTypes).toEqual([{ unitType: "VIEWABLE_IMPRESSIONS", availableUnits: 500, matchedUnits: 700, possibleUnits: undefined }]);
    expect(r.contendingLineItems).toEqual({ count: 2, top: [{ lineItemId: 6, contendingImpressions: 99 }, { lineItemId: 5, contendingImpressions: 10 }] });
    expect(r.sizeBreakdowns).toEqual([{ name: "970x250", matched: 11, available: 5, possible: 0 }]);
  });
});

describe("getAvailabilityForecast — REST self-healing", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("on a NOT_FOUND key-value, looks each value up, drops only the 404, and retries", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(restError(400, "Entity was not found.", "lineItem.targeting.customTargeting.customTargetingClauses.customTargetingLiterals"))
      .mockResolvedValueOnce(json({ name: "networks/1111/customTargetingValues/100" })) // 100 exists
      .mockResolvedValueOnce(json({ error: { code: 404, message: "not found", status: "NOT_FOUND" } }, 404)) // 99 stale
      .mockResolvedValueOnce(json({ availabilityForecastResult: { availableUnits: "800000" } }));
    const result = await getAvailabilityForecast({ ...BASE, targeting: { targetedAdUnitIds: ["1"], customTargeting: [{ keyId: 5, valueIds: [100, 99] }] } });
    expect(result.availableUnits).toBe(800000);
    expect(result.selfHealed).toEqual({ retries: 1, removed: [{ kind: "customTargetingValue", detail: "keyId=5 valueId=99" }] });
    expect(JSON.stringify(sentBody(3))).not.toContain("customTargetingValues/99");
    expect(JSON.stringify(sentBody(3))).toContain("customTargetingValues/100");
  });

  it("treats two 500s on a geo GET as missing (GAM's answer for a nonexistent geo), one as transient", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(json({ error: { code: 500, message: "Internal error encountered.", status: "INTERNAL" } }, 500))
      .mockResolvedValueOnce(json({ name: "networks/1111/geoTargets/2840", targetable: true }))
      .mockResolvedValueOnce(json({ error: { code: 500, message: "Internal", status: "INTERNAL" } }, 500))
      .mockResolvedValueOnce(json({ error: { code: 500, message: "Internal", status: "INTERNAL" } }, 500))
      .mockResolvedValueOnce(json({ availabilityForecastResult: { availableUnits: "1" } }));
    const result = await getAvailabilityForecast({ ...BASE, targeting: { targetedAdUnitIds: ["1"], geoTargetedLocationIds: [2840, 999] } });
    expect(result.selfHealed?.removed).toEqual([{ kind: "geoLocation", detail: "locationId=999" }]);
    expect(sentBody(4).forecastingLineItem.lineItem.targeting.geoTargeting).toEqual({ targetedGeos: ["networks/1111/geoTargets/2840"] });
  });

  it("keeps the first ad unit on an ancestor conflict", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(restError(400, "can't be included because its parent is included", "lineItem.targeting.inventoryTargeting", "INVENTORY_TARGETING_ERROR_INVENTORY_UNIT_CANNOT_BE_TARGETED_IF_ANCESTOR_IS_TARGETED"))
      .mockResolvedValueOnce(json({ availabilityForecastResult: {} }));
    const result = await getAvailabilityForecast({ ...BASE, targeting: { targetedAdUnitIds: ["root", "child"] } });
    expect(result.selfHealed?.removed[0]?.kind).toBe("adUnitAncestorConflict");
    expect(sentBody(1).forecastingLineItem.lineItem.targeting.inventoryTargeting.targetedAdUnits).toHaveLength(1);
  });

  it("surfaces an unrepairable error with the field path in the message", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(restError(403, "denied", "lineItem", "PERMISSION_DENIED"));
    await expect(getAvailabilityForecast({ ...BASE, targeting: { targetedAdUnitIds: ["1"] } })).rejects.toThrow(/PERMISSION/);
  });

  it("routes device-category forecasts to SOAP (REST ignores deviceCategoryTargeting — live 2026-12-06)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(
        `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><getAvailabilityForecastResponse xmlns="ns"><rval><availableUnits>42</availableUnits></rval></getAvailabilityForecastResponse></soap:Body></soap:Envelope>`,
        { status: 200 },
      ),
    );
    const result = await getAvailabilityForecast({ ...BASE, targeting: { targetedAdUnitIds: ["1"], deviceCategories: ["SMARTPHONE"] } });
    expect(result.availableUnits).toBe(42);
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain("/ForecastService");
    expect(result).not.toHaveProperty("requestId");
  });
});

describe("existing line items", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("forecasts an existing line item by resource name and returns its ids", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ availabilityForecastResult: { lineItem: "networks/1111/lineItems/7", order: "networks/1111/orders/9", availableUnits: "5" } }),
    );
    const r = await getAvailabilityForecastById(7, "1111");
    expect(r).toMatchObject({ lineItemId: 7, orderId: 9, availableUnits: 5 });
    expect(sentBody(0)).toEqual({
      existingLineItem: "networks/1111/lineItems/7",
      availabilityForecastOptions: { contendingLineItemsIncluded: true, targetingCriteriaBreakdownIncluded: false },
    });
  });

  it("delivery forecast: ids → resource names, ignored items, share-of-matched", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        deliveryForecastResult: {
          lineItemDeliveryForecasts: [
            { lineItem: "networks/1111/lineItems/1", order: "networks/1111/orders/9", predictedDeliveryUnits: "500", matchedUnits: "1000" },
            { lineItem: "networks/1111/lineItems/2", predictedDeliveryUnits: "300", matchedUnits: "0" },
          ],
        },
      }),
    );
    const { forecasts } = await getDeliveryForecastByIds([1, 2], "1111", [777]);
    expect(forecasts[0]).toMatchObject({ lineItemId: 1, orderId: 9, predictedDeliveryUnits: 500, predictedShareOfMatched: 0.5 });
    expect(forecasts[1]!.predictedShareOfMatched).toBeUndefined();
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain("networks/1111:runDeliveryForecast");
    expect(sentBody(0)).toEqual({
      existingLineItems: { lineItems: ["networks/1111/lineItems/1", "networks/1111/lineItems/2"] },
      deliveryForecastOptions: { ignoredLineItems: ["networks/1111/lineItems/777"] },
    });
  });
});
