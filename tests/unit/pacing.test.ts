import { describe, expect, it } from "vitest";

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { computePacing } = await import("../../src/tools/pacing.js");

const NOW = new Date("2026-08-24T12:00:00Z");

const BASE = {
  name: "networks/1111/lineItems/42",
  displayName: "LI",
  status: "DELIVERING",
  goal: { goalType: "LIFETIME", unitType: "IMPRESSIONS", units: "100000" },
  stats: { impressionsDelivered: "50000" },
};

describe("computePacing", () => {
  it("prefers GAM's delivery indicator and maps ratio to verdicts", () => {
    const cases: Array<[number, number, string]> = [
      [50, 55, "AHEAD"], // ratio 1.10
      [50, 50, "ON_PACE"],
      [50, 44, "BEHIND"], // 0.88
      [50, 30, "AT_RISK"], // 0.60
    ];
    for (const [expected, actual, verdict] of cases) {
      const row = computePacing(
        { ...BASE, deliveryIndicator: { expectedDeliveryPercentage: expected, actualDeliveryPercentage: actual } },
        NOW,
      );
      expect(row.verdict, `${actual}/${expected}`).toBe(verdict);
      expect(row.pacingSource).toBe("gam_delivery_indicator");
    }
  });

  it("falls back to elapsed-time math for LIFETIME goals without an indicator", () => {
    const row = computePacing(
      { ...BASE, startTime: "2026-08-14T12:00:00Z", endTime: "2026-09-03T12:00:00Z" }, // 50% elapsed
      NOW,
    );
    expect(row.pacingSource).toBe("elapsed_time_math");
    expect(row.expectedPct).toBe(50);
    expect(row.actualPct).toBe(50);
    expect(row.verdict).toBe("ON_PACE");
    expect(row.daysRemaining).toBe(10);
  });

  it("COMPLETED / non-delivering / goalless items get their own verdicts", () => {
    // BASE completed at 50,000 of a 100,000 goal — finishing is not succeeding
    expect(computePacing({ ...BASE, status: "COMPLETED" }, NOW).verdict).toBe("UNDER_DELIVERED");
    expect(computePacing({ ...BASE, status: "PAUSED" }, NOW).verdict).toBe("NOT_DELIVERING");
    expect(computePacing({ ...BASE, goal: { goalType: "NONE", units: "-1" } }, NOW).verdict).toBe("NO_GOAL");
  });

  it("a COMPLETED item that MET its goal stays COMPLETED", () => {
    const row = computePacing({ ...BASE, status: "COMPLETED", stats: { impressionsDelivered: "100000" } }, NOW);
    expect(row.verdict).toBe("COMPLETED");
    expect(row.goalAttainmentPct).toBe(100);
    expect(row.shortfall).toBeUndefined();
  });

  it("reports attainment and shortfall on a flight that ended short (the makegood case)", () => {
    // 658,400 delivered of an 800,000 LIFETIME goal
    const row = computePacing(
      {
        ...BASE,
        status: "COMPLETED",
        goal: { goalType: "LIFETIME", unitType: "IMPRESSIONS", units: "800000" },
        stats: { impressionsDelivered: "658400" },
      },
      NOW,
    );
    expect(row.verdict).toBe("UNDER_DELIVERED");
    expect(row.goalAttainmentPct).toBe(82.3);
    expect(row.shortfall).toBe(141600);
    expect(row.note).toContain("141,600");
  });

  it("never compares goal units to a delivered counter when they are not the same unit", () => {
    // DAILY goals: units is a per-day target, delivered is lifetime
    expect(
      computePacing({ ...BASE, status: "COMPLETED", goal: { goalType: "DAILY", unitType: "IMPRESSIONS", units: "1000" } }, NOW)
        .verdict,
    ).toBe("COMPLETED");
    // SPONSORSHIP goals: units is a percentage of available inventory
    expect(
      computePacing({ ...BASE, status: "COMPLETED", lineItemType: "SPONSORSHIP" }, NOW).verdict,
    ).toBe("COMPLETED");
  });

  it("measures a VIEWABLE_IMPRESSIONS goal against viewable impressions, not raw ones", () => {
    // 49,100 viewable of a 50,000 goal, 82,000 raw.
    // Reading raw impressions here would report 164% attainment.
    const row = computePacing(
      {
        ...BASE,
        status: "COMPLETED",
        goal: { goalType: "LIFETIME", unitType: "VIEWABLE_IMPRESSIONS", units: "50000" },
        stats: { impressionsDelivered: "82000", viewableImpressionsDelivered: "49100" },
      },
      NOW,
    );
    expect(row.delivered).toBe(49100);
    expect(row.goalAttainmentPct).toBe(98.2);
    expect(row.verdict).toBe("UNDER_DELIVERED");
  });

  it("paces CLICKS goals against clicks delivered", () => {
    const row = computePacing(
      {
        ...BASE,
        goal: { goalType: "LIFETIME", unitType: "CLICKS", units: "1000" },
        stats: { impressionsDelivered: "999999", clicksDelivered: "500" },
        deliveryIndicator: { expectedDeliveryPercentage: 50, actualDeliveryPercentage: 50 },
      },
      NOW,
    );
    expect(row.delivered).toBe(500);
  });

  it("unbounded flights without an indicator report NO_GOAL with an honest note", () => {
    const row = computePacing({ ...BASE, endTimeUnlimited: true, endTime: "2037-01-01T08:00:00Z" }, NOW);
    expect(row.verdict).toBe("NO_GOAL");
    expect(row.note).toContain("unbounded");
    expect(row.daysRemaining).toBeUndefined();
  });
});
