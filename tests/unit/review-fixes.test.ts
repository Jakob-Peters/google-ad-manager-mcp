import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

/** Regression pins for the defects found in the 2026-12-06 full-repo review. */
const { isMoneyMetric, isSummable, computeTotals } = await import("../../src/gam/rest/reports.js");
const { computePacing } = await import("../../src/tools/pacing.js");
const { deliverySeriesDates } = await import("../../src/gam/shape.js");
const { dayBounds } = await import("../../src/gam/network-meta.js");
const { translateError } = await import("../../src/gam/errors.js");
const { formatsOf } = await import("../../src/tools/creatives-yield.js");
const { lineItemVerdict } = await import("../../src/tools/diagnose.js");
const { fetchUsersByIds } = await import("../../src/tools/people.js");

describe("report metric classification comes from the catalog's declared data format", () => {
  it("converts REVENUE_VERIFICATION revenues (MONEY) but not their impression count", () => {
    expect(isMoneyMetric("REVENUE_VERIFICATION_REVENUE_WITHOUT_CPD")).toBe(true);
    expect(isMoneyMetric("REVENUE_VERIFICATION_CPD_REVENUE")).toBe(true);
    expect(isMoneyMetric("REVENUE_VERIFICATION_IMPRESSIONS")).toBe(false);
  });
  it("does not divide non-money metrics whose names merely look like money", () => {
    expect(isMoneyMetric("AD_EXCHANGE_LIFT")).toBe(false);
    expect(isMoneyMetric("REVENUE")).toBe(true);
    expect(isMoneyMetric("IMPRESSIONS")).toBe(false);
  });
  it("never sums uniques, per-X averages or reach", () => {
    for (const m of ["UNIQUE_VISITORS", "REACH_IMPRESSIONS", "AD_EXCHANGE_REVENUE_PER_AD_VIEWER", "GOOGLE_ANALYTICS_VIEWS_PER_USER", "AD_EXCHANGE_LIFT"]) {
      expect(isSummable(m), m).toBe(false);
    }
    expect(isSummable("IMPRESSIONS")).toBe(true);
    expect(isSummable("REVENUE")).toBe(true);
    const totals = computeTotals(["IMPRESSIONS", "UNIQUE_VISITORS"], 1, [
      ["2026-12-01", 10, 5],
      ["2026-12-02", 20, 6],
    ]);
    expect(totals.IMPRESSIONS).toBe(30);
    expect(totals.UNIQUE_VISITORS).toMatch(/not derivable/);
  });
});

describe("pacing measures a goal in its own unit", () => {
  const base = {
    name: "networks/1/lineItems/9",
    lineItemType: "STANDARD",
    status: "COMPLETED",
    startTime: "2026-01-01T00:00:00Z",
    endTime: "2026-02-01T00:00:00Z",
  };
  it("COMPLETED_VIEWS uses videoCompletionsDelivered — 70k views of 100k is UNDER_DELIVERED, not 130%", () => {
    const row = computePacing(
      { ...base, goal: { goalType: "LIFETIME", unitType: "COMPLETED_VIEWS", units: "100000" }, stats: { impressionsDelivered: "130000", videoCompletionsDelivered: "70000" } },
      new Date("2026-03-01T00:00:00Z"),
      "Europe/Berlin",
    );
    expect(row.verdict).toBe("UNDER_DELIVERED");
    expect(row.goalAttainmentPct).toBe(70);
  });
  it("IN_TARGET_IMPRESSIONS has no matching counter, so no attainment is claimed", () => {
    const row = computePacing(
      { ...base, goal: { goalType: "LIFETIME", unitType: "IN_TARGET_IMPRESSIONS", units: "100000" }, stats: { impressionsDelivered: "130000" } },
      new Date("2026-03-01T00:00:00Z"),
      "Europe/Berlin",
    );
    expect(row.goalAttainmentPct).toBeUndefined();
  });
});

describe("calendar math across DST", () => {
  it("delivery dates step calendar days even just after the spring change", () => {
    // Mon 2026-03-30 00:30 CEST = 2026-03-29T22:30Z — the change was Sun 2026-03-29 02:00
    expect(deliverySeriesDates(new Date("2026-03-29T22:30:00Z"), "Europe/Berlin", 3)).toEqual(["2026-03-27", "2026-03-28", "2026-03-29"]);
  });
  it("day bounds carry each end's own offset on a DST-change day", () => {
    expect(dayBounds("2026-03-29", "Europe/Berlin")).toEqual({ start: "2026-03-29T00:00:00+01:00", end: "2026-03-29T23:59:59+02:00" });
    expect(dayBounds("2026-10-25", "Europe/Berlin")).toEqual({ start: "2026-10-25T00:00:00+02:00", end: "2026-10-25T23:59:59+01:00" });
    expect(dayBounds("2026-07-01", "Europe/Berlin")).toEqual({ start: "2026-07-01T00:00:00+02:00", end: "2026-07-01T23:59:59+02:00" });
  });
});

describe("error classification reads the status code only at the start", () => {
  it("a NOT_FOUND mentioning 429 in an id stays NOT_FOUND", () => {
    expect(translateError("404 NOT_FOUND networks/1/adUnits/429 does not exist").type).toBe("NOT_FOUND");
    expect(translateError("429 RESOURCE_EXHAUSTED slow down").type).toBe("QUOTA");
  });
});

describe("yield group format flags", () => {
  it("false is an EXCLUSION, reported separately from included formats", () => {
    expect(formatsOf({ bannerEnabled: true, nativeAdvancedEnabled: false })).toEqual(["BANNER"]);
    expect(formatsOf({ bannerEnabled: true, nativeAdvancedEnabled: false }, false)).toEqual(["NATIVE_ADVANCED"]);
  });
});

describe("diagnose verdict", () => {
  const fail = (check: string) => ({ check, status: "FAIL" as const, detail: check });
  it("a line item PAUSED today is BROKEN even though it delivered yesterday", () => {
    const v = lineItemVerdict([fail("lifecycle")], [], 120_000);
    expect(v.verdict).toBe("BROKEN");
    expect(v.contradictions).toEqual([]);
  });
  it("an inferred FAIL (creatives) is still capped at IMPAIRED by recent delivery", () => {
    const v = lineItemVerdict([fail("creatives")], [], 120_000);
    expect(v.verdict).toBe("IMPAIRED");
    expect(v.contradictions).toHaveLength(1);
  });
  it("a missing 7-day series is UNKNOWN, not zero: an inferred FAIL stays IMPAIRED", () => {
    const v = lineItemVerdict([fail("creatives")], [], undefined);
    expect(v.verdict).toBe("IMPAIRED");
    expect(v.contradictions[0]).toContain("unknown");
  });
  it("a KNOWN zero still escalates an inferred FAIL to BROKEN", () => {
    expect(lineItemVerdict([fail("creatives")], [], 0).verdict).toBe("BROKEN");
    // some delivery does not contradict a shortage for the rest of the goal
    expect(lineItemVerdict([fail("inventory_contention")], [], 120_000)).toEqual({ verdict: "IMPAIRED", contradictions: [] });
  });
});

describe("fetchUsersByIds", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());
  it("a quota error on the GET fallback is raised, never reported as 'not on this network'", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(JSON.stringify({ users: [] }), { status: 200 }))
      .mockResolvedValue(new Response(JSON.stringify({ error: { code: 400, status: "FAILED_PRECONDITION", message: "bad" } }), { status: 400 }));
    await expect(fetchUsersByIds("1111", ["42"])).rejects.toThrow(/400/);
  });
});
