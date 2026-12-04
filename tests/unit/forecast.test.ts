import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { buildAvailabilityForecastXml, healTargeting, getAvailabilityForecast, getDeliveryForecastByIds, isPastDate } = await import(
  "../../src/gam/soap/forecast.js"
);

const BASE_PARAMS = {
  startDate: "2030-05-01",
  endDate: "2030-05-31",
  sizes: [[970, 250]] as Array<[number, number]>,
  goalImpressions: 500_000,
  timeZoneId: "Europe/Berlin",
  networkCode: "1111",
};

function forecastResponse(inner: string): string {
  return `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Header><ResponseHeader xmlns="ns"><requestId>rq1</requestId></ResponseHeader></soap:Header>
  <soap:Body><getAvailabilityForecastResponse xmlns="ns"><rval>${inner}</rval></getAvailabilityForecastResponse></soap:Body>
</soap:Envelope>`;
}

function faultResponse(faultstring: string): string {
  return `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body><soap:Fault><faultcode>soap:Server</faultcode><faultstring>${faultstring}</faultstring></soap:Fault></soap:Body>
</soap:Envelope>`;
}

describe("buildAvailabilityForecastXml — element order is the XSD sequence", () => {
  it("orders LineItemSummary fields then targeting; technology BEFORE custom targeting", () => {
    const xml = buildAvailabilityForecastXml({
      ...BASE_PARAMS,
      frequencyCap: { maxImpressions: 3, timeUnit: "WEEK" },
      targeting: {
        targetedAdUnitIds: ["100001"],
        geoTargetedLocationIds: [2208],
        customTargeting: [{ keyId: 200001, valueIds: [300001] }],
        audienceSegmentIds: ["400001"],
        deviceCategories: ["MOBILE"],
      },
    });
    const order = [
      "<startDateTime>",
      "<endDateTime>",
      "<frequencyCaps>",
      "<lineItemType>",
      "<costType>",
      "<creativePlaceholders>",
      "<primaryGoal>",
      "<targeting>",
      "<geoTargeting>",
      "<inventoryTargeting>",
      "<technologyTargeting>",
      "<customTargeting>",
      "<forecastOptions",
    ];
    const positions = order.map((tag) => xml.indexOf(tag));
    for (const [i, pos] of positions.entries()) {
      expect(pos, `${order[i]} missing`).toBeGreaterThan(-1);
      if (i > 0) expect(pos, `${order[i]} must come after ${order[i - 1]}`).toBeGreaterThan(positions[i - 1]!);
    }
    // Location = <id> ONLY, one element per location; device category by global id
    expect(xml).toContain("<targetedLocations><id>2208</id></targetedLocations>");
    expect(xml).toContain("<targetedDeviceCategories><id>30001</id></targetedDeviceCategories>");

    // audience segments ride inside customTargeting as AudienceSegmentCriteria (operator first)
    expect(xml).toContain('<children xsi:type="AudienceSegmentCriteria"><operator>IS</operator><audienceSegmentIds>400001</audienceSegmentIds>');
    expect(xml).toContain('<children xsi:type="CustomCriteria"><keyId>200001</keyId><valueIds>300001</valueIds><operator>IS</operator>');
    // >1 criteria children → AND
    expect(xml).toContain("<logicalOperator>AND</logicalOperator>");
    expect(xml).toContain("<units>500000</units>");
  });

  it("device category ids match GAM's live catalog", () => {
    // live-verified 2026-08-24: 30000 Desktop · 30001 Smartphone · 30002 Tablet
    // · 30003 Feature Phone · 30004 Connected TV. The inherited map sent
    // CONNECTED_TV as 30002 (Tablet) — silently forecasting the wrong audience.
    const ctv = buildAvailabilityForecastXml({ ...BASE_PARAMS, targeting: { targetedAdUnitIds: ["1"], deviceCategories: ["CONNECTED_TV"] } });
    expect(ctv).toContain("<targetedDeviceCategories><id>30004</id></targetedDeviceCategories>");
    const tablet = buildAvailabilityForecastXml({ ...BASE_PARAMS, targeting: { targetedAdUnitIds: ["1"], deviceCategories: ["TABLET"] } });
    expect(tablet).toContain("<targetedDeviceCategories><id>30002</id></targetedDeviceCategories>");
    const feature = buildAvailabilityForecastXml({ ...BASE_PARAMS, targeting: { targetedAdUnitIds: ["1"], deviceCategories: ["FEATURE_PHONE"] } });
    expect(feature).toContain("<targetedDeviceCategories><id>30003</id></targetedDeviceCategories>");
    // MOBILE stays an alias for SMARTPHONE so existing callers keep working
    const mobile = buildAvailabilityForecastXml({ ...BASE_PARAMS, targeting: { targetedAdUnitIds: ["1"], deviceCategories: ["MOBILE"] } });
    expect(mobile).toContain("<targetedDeviceCategories><id>30001</id></targetedDeviceCategories>");
  });

  it('start "now" becomes IMMEDIATELY without a startDateTime struct', () => {
    const xml = buildAvailabilityForecastXml({ ...BASE_PARAMS, startDate: "now", targeting: { targetedAdUnitIds: ["1"] } });
    expect(xml).toContain("<startDateTimeType>IMMEDIATELY</startDateTimeType>");
    expect(xml).not.toContain("<startDateTime>");
  });

  it("omits goal units for max-availability mode", () => {
    const xml = buildAvailabilityForecastXml({ ...BASE_PARAMS, goalImpressions: undefined, targeting: { targetedAdUnitIds: ["1"] } });
    expect(xml).toContain("<primaryGoal><goalType>LIFETIME</goalType><unitType>IMPRESSIONS</unitType></primaryGoal>");
  });

  it("per-size breakdown emits one target per size", () => {
    const xml = buildAvailabilityForecastXml({
      ...BASE_PARAMS,
      sizes: [
        [970, 250],
        [300, 250],
      ],
      perSizeBreakdown: true,
      targeting: { targetedAdUnitIds: ["1"] },
    });
    expect(xml).toContain("<name>970x250</name>");
    expect(xml).toContain("<name>300x250</name>");
  });
});

describe("isPastDate", () => {
  it("flags yesterday, passes today and future", () => {
    expect(isPastDate("2000-01-01", "Europe/Berlin")).toBe(true);
    expect(isPastDate("2999-01-01", "Europe/Berlin")).toBe(false);
    expect(isPastDate("now", "Europe/Berlin")).toBe(false);
  });
});

describe("healTargeting — surgical removal from fault strings", () => {
  it("strips the named invalid custom targeting value, dropping emptied criteria", () => {
    const healing = healTargeting(
      { customTargeting: [{ keyId: 17, valueIds: [111, 222] }, { keyId: 18, valueIds: [333] }] },
      "CustomTargetingError.INVALID_VALUE_FOR_KEY @ trigger:'CustomTargetingValueId{valueId=333, keyId=18}'",
    );
    expect(healing?.healed.customTargeting).toEqual([{ keyId: 17, valueIds: [111, 222] }]);
    expect(healing?.removed.kind).toBe("customTargetingValue");
  });

  it("strips the named untargetable geo location", () => {
    const healing = healTargeting(
      { geoTargetedLocationIds: [2208, 9040148] },
      "GeoTargetingError.UNTARGETABLE_LOCATION @ ; trigger:'Location{id=9040148}'",
    );
    expect(healing?.healed.geoTargetedLocationIds).toEqual([2208]);
  });

  it("falls back to removing the first geo location when the fault names no id", () => {
    const healing = healTargeting({ geoTargetedLocationIds: [2208, 2752] }, "GeoTargetingError.UNTARGETABLE_LOCATION trigger:'Viby'");
    expect(healing?.healed.geoTargetedLocationIds).toEqual([2752]);
  });

  it("keeps only the first ad unit on ancestor conflicts", () => {
    const healing = healTargeting(
      { targetedAdUnitIds: ["root", "child1", "child2"] },
      "InventoryTargetingError.INVENTORY_UNIT_CANNOT_BE_TARGETED_IF_ANCESTOR_IS_TARGETED",
    );
    expect(healing?.healed.targetedAdUnitIds).toEqual(["root"]);
  });

  it("returns undefined for unrecoverable faults", () => {
    expect(healTargeting({ targetedAdUnitIds: ["1"] }, "ServerError.SERVER_ERROR")).toBeUndefined();
  });
});

describe("getAvailabilityForecast — self-healing retry loop", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("heals an invalid key-value, retries, and reports what was removed", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        new Response(faultResponse("CustomTargetingError.INVALID_VALUE_FOR_KEY trigger:'CustomTargetingValueId{valueId=99, keyId=5}'"), {
          status: 500,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          forecastResponse(
            "<unitType>IMPRESSIONS</unitType><availableUnits>800000</availableUnits><matchedUnits>1200000</matchedUnits><possibleUnits>900000</possibleUnits><deliveredUnits>0</deliveredUnits><reservedUnits>0</reservedUnits><contendingLineItems><lineItemId>42</lineItemId><contendingImpressions>1000</contendingImpressions></contendingLineItems>",
          ),
          { status: 200 },
        ),
      );

    const result = await getAvailabilityForecast({
      ...BASE_PARAMS,
      targeting: { targetedAdUnitIds: ["1"], customTargeting: [{ keyId: 5, valueIds: [99, 100] }] },
    });

    expect(result.availableUnits).toBe(800000);
    expect(result.goal).toEqual({ requestedImpressions: 500000, achievable: true, shortfall: 0 });
    expect(result.selfHealed?.retries).toBe(1);
    expect(result.selfHealed?.removed[0]).toMatchObject({ kind: "customTargetingValue" });
    expect(result.contendingLineItems).toEqual({ count: 1, top: [{ lineItemId: 42, contendingImpressions: 1000 }] });
    // second request must no longer contain the stripped value
    const secondBody = String((vi.mocked(fetch).mock.calls[1]![1] as RequestInit).body);
    expect(secondBody).not.toContain("<valueIds>99</valueIds>");
    expect(secondBody).toContain("<valueIds>100</valueIds>");
  });

  it("surfaces unrecoverable faults as translated errors", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(faultResponse("PermissionError.PERMISSION_DENIED"), { status: 500 }));
    await expect(
      getAvailabilityForecast({ ...BASE_PARAMS, targeting: { targetedAdUnitIds: ["1"] } }),
    ).rejects.toThrow(/PERMISSION/);
  });

  it("reports goal shortfall when unachievable", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(forecastResponse("<availableUnits>200000</availableUnits>"), { status: 200 }),
    );
    const result = await getAvailabilityForecast({ ...BASE_PARAMS, targeting: { targetedAdUnitIds: ["1"] } });
    expect(result.goal).toEqual({ requestedImpressions: 500000, achievable: false, shortfall: 300000 });
  });
});

describe("getDeliveryForecastByIds", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("builds the byIds envelope and parses per-line-item forecasts with share-of-matched", async () => {
    const envelope = `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body><getDeliveryForecastByIdsResponse xmlns="ns"><rval>
    <lineItemDeliveryForecasts><lineItemId>1</lineItemId><orderId>9</orderId><unitType>IMPRESSIONS</unitType><predictedDeliveryUnits>500</predictedDeliveryUnits><deliveredUnits>100</deliveredUnits><matchedUnits>1000</matchedUnits></lineItemDeliveryForecasts>
    <lineItemDeliveryForecasts><lineItemId>2</lineItemId><predictedDeliveryUnits>300</predictedDeliveryUnits><matchedUnits>0</matchedUnits></lineItemDeliveryForecasts>
  </rval></getDeliveryForecastByIdsResponse></soap:Body>
</soap:Envelope>`;
    vi.mocked(fetch).mockResolvedValueOnce(new Response(envelope, { status: 200 }));
    const { forecasts } = await getDeliveryForecastByIds([1, 2], "1111", [777]);
    expect(forecasts[0]).toMatchObject({ lineItemId: 1, orderId: 9, predictedDeliveryUnits: 500, matchedUnits: 1000, predictedShareOfMatched: 0.5 });
    expect(forecasts[1]!.predictedShareOfMatched).toBeUndefined(); // matched 0 → no share
    const sent = String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body);
    expect(sent).toContain("<lineItemIds>1</lineItemIds><lineItemIds>2</lineItemIds>");
    expect(sent).toContain("<forecastOptions><ignoredLineItemIds>777</ignoredLineItemIds></forecastOptions>");
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain("ForecastService");
  });
});
