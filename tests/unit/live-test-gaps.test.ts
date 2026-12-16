import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
vi.mock("../../src/gam/network-meta.js", () => ({ networkMeta: vi.fn(async () => ({ timeZoneId: "Europe/Berlin" })) }));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { clearScratchCache } = await import("../../src/gam/rest/reports.js");
const { fillDeliverySeries } = await import("../../src/gam/delivery-series.js");
const { deliveryRestrictions, deliverySettings, goalBlock } = await import("../../src/gam/line-item-settings.js");
const { runReportTool } = await import("../../src/tools/report.js");
const { computePacing } = await import("../../src/tools/pacing.js");
const { checkDeliverySettings } = await import("../../src/tools/diagnose.js");
const { pricingRulesTool } = await import("../../src/tools/pricing-rules.js");
const { lineItemFindings } = await import("../../src/write/checks.js");
const { assertWritableFields, entityFor } = await import("../../src/write/resources.js");

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const row = (id: string, n: number) => ({ dimensionValues: [{ intValue: id }], metricValueGroups: [{ primaryValues: [{ intValue: String(n) }] }] });

/** A report API that serves `pages` from fetchRows and records the created definition. */
function reportApi(pages: Array<Record<string, unknown>>) {
  const created: Array<Record<string, any>> = [];
  let page = 0;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.includes(":fetchRows")) return json(pages[page++]);
    if (url.includes(":run")) return json({ name: "networks/1111/operations/reports/runs/8" });
    if (url.includes("/operations/")) return json({ done: true, response: { reportResult: "networks/1111/reports/7/results/9" } });
    if (init?.method === "POST") {
      created.push(JSON.parse(String(init.body)));
      return json({ name: "networks/1111/reports/7" });
    }
    return json({ reports: [] });
  });
  return created;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  clearScratchCache();
});
afterEach(() => vi.unstubAllGlobals());

describe("reports read everything and return what was asked", () => {
  const PAGES = [
    { totalRowCount: 3, rows: [row("1", 10), row("2", 20)], nextPageToken: "p2" },
    { totalRowCount: 3, rows: [row("3", 500)] },
  ];
  const ARGS = { dimensions: ["ORDER_ID"], metrics: ["IMPRESSIONS"], date_range_relative: "YESTERDAY" };

  it("totals and having cover rows beyond max_rows", async () => {
    reportApi(PAGES);
    const r = (await runReportTool.handler({ ...ARGS, max_rows: 1, having: [{ metric: "IMPRESSIONS", values: [15] }] })) as any;
    expect(r.totals.IMPRESSIONS).toBe(530);
    expect(r.havingScannedRows).toBe(3);
    expect(r.havingMatchedRows).toBe(2);
    expect(r.havingIncomplete).toBeUndefined();
    expect(r.rows).toEqual([[2, 20]]);
    expect(r.truncated).toBe(true);
  });

  it("says the rows are not ranked unless sorted, and sends the sort to GAM", async () => {
    const created = reportApi([...PAGES, ...PAGES]);
    const plain = (await runReportTool.handler({ ...ARGS, max_rows: 1 })) as any;
    expect(plain.valueNotes.join()).toContain("NOT ranked");
    const sorted = (await runReportTool.handler({ ...ARGS, max_rows: 1, sort: [{ field: "TOTAL_IMPRESSIONS" }] })) as any;
    expect(created[1]!.reportDefinition.sorts).toEqual([{ field: { metric: "IMPRESSIONS" }, descending: true }]);
    expect(sorted.sortedBy).toEqual(["IMPRESSIONS DESC"]);
  });

  it("refuses a sort on a field the report does not have", async () => {
    await expect(runReportTool.handler({ ...ARGS, sort: [{ field: "REVENUE" }] })).rejects.toThrow(/not in this report/);
  });
});

describe("the 7-day series is filled from a report where GAM sends none", () => {
  const NOW = new Date("2026-12-16T10:00:00Z");
  const LI = {
    name: "networks/1111/lineItems/5",
    lineItemType: "STANDARD",
    status: "DELIVERING",
    startTime: "2026-12-12T23:00:00Z", // 13 Dec in network time
    endTime: "2026-12-26T10:00:00Z",
    goal: { goalType: "LIFETIME", unitType: "IMPRESSIONS", units: "1000" },
    stats: { impressionsDelivered: "100" },
  };

  it("zero-fills days without a row, leaves out days before the start, and shows needed vs recent", async () => {
    reportApi([{ totalRowCount: 1, rows: [{ dimensionValues: [{ intValue: "5" }, { intValue: "20261214" }], metricValueGroups: [{ primaryValues: [{ intValue: "90" }] }] }] }]);
    const li = structuredClone(LI);
    await fillDeliverySeries("1111", [li], "Europe/Berlin", NOW);
    const p = computePacing(li, NOW, "Europe/Berlin");
    expect(p.dailyDelivery).toEqual([
      { date: "2026-12-13", units: 0 },
      { date: "2026-12-14", units: 90 },
      { date: "2026-12-15", units: 0 },
    ]);
    expect(p.recentPerDay).toBe(30);
    expect(p.neededPerDay).toBe(90);
    expect(p.dailyDeliveryNote).toContain("from a report");
  });

  it("runs no report when GAM has the series, and survives a failed one", async () => {
    await fillDeliverySeries("1111", [{ ...LI, stats: { deliveryData: ["1"] } }], "Europe/Berlin", NOW);
    expect(fetch).not.toHaveBeenCalled();
    vi.mocked(fetch).mockImplementation(async () => new Response("{}", { status: 403 }));
    const li: any = structuredClone(LI);
    await fillDeliverySeries("1111", [li], "Europe/Berlin", NOW);
    expect(li.stats.deliveryData).toBeUndefined();
  });
});

describe("line item settings", () => {
  it("a share-of-voice goal is a percentage, a volume goal is units", () => {
    expect(goalBlock({ goalType: "DAILY", unitType: "IMPRESSIONS", units: "25" }, "SPONSORSHIP")).toEqual({
      type: "DAILY", unitType: "IMPRESSIONS", sharePct: 25, shareOf: "available impressions",
    });
    expect(goalBlock({ goalType: "LIFETIME", unitType: "CLICKS", units: "25" }, "STANDARD")).toEqual({ type: "LIFETIME", unitType: "CLICKS", units: 25 });
  });

  const LIMITED = {
    lineItemType: "SPONSORSHIP",
    deliveryRateType: "EVENLY",
    roadblockingType: "ONLY_ONE",
    secondaryGoals: [{ goalType: "LIFETIME", unitType: "IMPRESSIONS", units: "1000" }],
    frequencyCaps: [{ maxImpressions: "3", timeAmount: "1", timeUnit: "DAY" }],
    targeting: { dayPartTargeting: { daypartingTimeZone: "PUBLISHER", targetedDayParts: [{ dayOfWeek: "MONDAY", startTime: { hours: 8 }, endTime: { hours: 17, minutes: 30 } }] } },
  };

  it("spells out limits, caps and day parts", () => {
    expect(deliverySettings(LIMITED)).toMatchObject({
      limits: [{ type: "LIFETIME", unitType: "IMPRESSIONS", units: 1000 }],
      dayParts: ["MONDAY 08:00-17:30"],
      displayCreatives: "ONLY_ONE",
    });
    expect(deliveryRestrictions(LIMITED)).toHaveLength(4);
  });

  it("restrictions are a cause only when the item is behind, or its limit is reached", () => {
    expect(checkDeliverySettings(LIMITED, { verdict: "ON_PACE", delivered: 5 }).status).toBe("INFO");
    expect(checkDeliverySettings(LIMITED, { verdict: "BEHIND", delivered: 5 }).status).toBe("WARN");
    expect(checkDeliverySettings(LIMITED, { verdict: "ON_PACE", delivered: 1000 }).detail).toContain("is reached");
  });

  it("the write tools accept every delivery setting", () => {
    const li = entityFor("line_item", ["campaign"]);
    const fields = {
      deliveryRateType: "FRONTLOADED", creativeRotationType: "OPTIMIZED", roadblockingType: "ONLY_ONE", companionDeliveryOption: "OPTIONAL",
      autoExtensionDays: 3, frequencyCaps: LIMITED.frequencyCaps, secondaryGoals: LIMITED.secondaryGoals, contractedUnitsBought: "10",
      costType: "VCPM", goal: { goalType: "LIFETIME", unitType: "VIEWABLE_IMPRESSIONS", units: "10" }, discount: { discountType: "PERCENTAGE", discount: 10 },
      deliveryForecastSource: "FORECASTING", priority: 8, skippableAdType: "ANY", competitiveConstraintScope: "POD",
      targeting: { ...LIMITED.targeting, dateTimeRangeTargeting: { targetedRange: [{ startTime: "2027-01-01T00:00:00Z", endTime: "2027-01-02T00:00:00Z" }] } },
    };
    expect(() => assertWritableFields(li, fields, "update")).not.toThrow();
  });

  it("refuses a share above 100 and an extension over 7 days", () => {
    const f = lineItemFindings({ lineItemType: "SPONSORSHIP", goal: { goalType: "DAILY", units: "50000" }, autoExtensionDays: 10 });
    expect(f.problems.join()).toContain("PERCENTAGE");
    expect(f.problems.join()).toContain("maximum of 7");
    const limited = { lineItemType: "SPONSORSHIP", goal: { goalType: "DAILY", units: "25" }, secondaryGoals: LIMITED.secondaryGoals };
    expect(lineItemFindings({ ...limited, costType: "CPD" }).problems.join()).toContain("CPD");
    expect(lineItemFindings({ ...limited, costType: "CPM" }).problems).toEqual([]);
  });
});

describe("gam_pricing_rules", () => {
  it("names key-values and devices instead of counting them", async () => {
    const N = "networks/1111";
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/customTargetingKeys")) return json({ customTargetingKeys: [{ name: `${N}/customTargetingKeys/1`, adTagName: "bidder" }] });
      if (url.includes("/customTargetingValues")) return json({ customTargetingValues: [{ name: `${N}/customTargetingValues/2`, adTagName: "acme" }] });
      if (url.includes("/deviceCategories")) return json({ deviceCategories: [{ name: `${N}/deviceCategories/30001`, displayName: "Smartphone" }] });
      return json({ pricingRules: [{ name: `${N}/pricingRules/9`, targeting: {
        customTargeting: { customTargetingClauses: [{ customTargetingLiterals: [{ negative: true, customTargetingKey: `${N}/customTargetingKeys/1`, customTargetingValues: [`${N}/customTargetingValues/2`, `${N}/customTargetingValues/3`] }] }] },
        technologyTargeting: { deviceCategoryTargeting: { targetedCategories: [`${N}/deviceCategories/30001`] } },
      } }] });
    });
    const r = (await pricingRulesTool.handler({})) as any;
    expect(r.items[0].otherTargeting).toEqual({
      keyValues: { anyOf: [{ allOf: [{ key: "bidder", is: "none of", values: ["acme", "3"] }] }] }, // an unresolved id stays an id
      devices: { targeted: ["Smartphone"] },
    });
  });
});

describe("report dates", () => {
  it("DATE, WEEK and MONTH_YEAR are readable; other whole numbers are left alone", async () => {
    reportApi([{ totalRowCount: 1, rows: [{ dimensionValues: ["20261123", "20261123", "1522", "1524", "20261123"].map((intValue) => ({ intValue })), metricValueGroups: [{ primaryValues: [{ intValue: "5" }] }] }] }]);
    const r = (await runReportTool.handler({ dimensions: ["DATE", "WEEK", "MONTH_YEAR", "MONTH_YEAR", "ORDER_ID"], metrics: ["IMPRESSIONS"], date_range_relative: "YESTERDAY" })) as { rows: unknown[][] };
    expect(r.rows[0]).toEqual(["2026-11-23", "2026-11-23", "2026-11", "2027-01", 20261123, 5]);
  });
});
