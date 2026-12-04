import { describe, expect, it } from "vitest";
import { isoFromSoapDateTime, moneyFromMicros, moneyFromRest, page, deliveredBlock, capped, deliverySeriesDates, formatDateInZone} from "../../src/gam/shape.js";

describe("money shaping — converted exactly once", () => {
  it("REST {units, nanos} → amount", () => {
    expect(moneyFromRest({ currencyCode: "EUR", units: "125", nanos: 500_000_000 })).toEqual({
      amount: 125.5,
      currency: "EUR",
    });
    expect(moneyFromRest({ currencyCode: "EUR", units: 40 })).toEqual({ amount: 40, currency: "EUR" });
    expect(moneyFromRest({ currencyCode: "EUR", nanos: 250_000_000 })).toEqual({ amount: 0.25, currency: "EUR" });
  });

  it("REST money handles absent value", () => {
    expect(moneyFromRest(undefined)).toBeUndefined();
    expect(moneyFromRest({})).toBeUndefined();
  });

  it("SOAP micros → amount (÷1e6 exactly once)", () => {
    expect(moneyFromMicros("EUR", "45000000")).toEqual({ amount: 45, currency: "EUR" });
    expect(moneyFromMicros("EUR", 1_250_000)).toEqual({ amount: 1.25, currency: "EUR" });
    expect(moneyFromMicros("EUR", undefined)).toBeUndefined();
  });
});

describe("SOAP DateTime → ISO", () => {
  it("renders date + time + tz", () => {
    expect(
      isoFromSoapDateTime({
        date: { year: "2026", month: "9", day: "30" },
        hour: 23,
        minute: 59,
        second: 59,
        timeZoneId: "Europe/Copenhagen",
      }),
    ).toBe("2026-09-30T23:59:59 Europe/Copenhagen");
  });

  it("renders date-only when no time", () => {
    expect(isoFromSoapDateTime({ date: { year: 2026, month: 1, day: 5 } })).toBe("2026-01-05");
  });

  it("handles absent input", () => {
    expect(isoFromSoapDateTime(undefined)).toBeUndefined();
    expect(isoFromSoapDateTime({})).toBeUndefined();
  });
});

describe("page envelope — honest totals + truncation", () => {
  it("marks truncation and nextOffset when items exceed limit", () => {
    const p = page([1, 2, 3, 4, 5], { limit: 3, offset: 0 });
    expect(p.items).toEqual([1, 2, 3]);
    expect(p.truncated).toBe(true);
    expect(p.nextOffset).toBe(3);
  });

  it("signals more pages from a known total", () => {
    const p = page([1, 2, 3], { limit: 3, offset: 0, total: 10 });
    expect(p.truncated).toBe(true);
    expect(p.nextOffset).toBe(3);
    expect(p.total).toBe(10);
  });

  it("items.length === limit without total: hasMore drives honesty", () => {
    // upstream pager knows whether pages remain — page() must not guess
    const more = page([1, 2, 3], { limit: 3, offset: 0, hasMore: true });
    expect(more.truncated).toBe(true);
    expect(more.nextOffset).toBe(3);
    const done = page([1, 2, 3], { limit: 3, offset: 0, hasMore: false });
    expect(done.truncated).toBe(false);
    expect(done.nextOffset).toBeUndefined();
  });

  it("keeps micro precision on money (6dp) instead of rounding to cents", () => {
    expect(moneyFromMicros("EUR", 4500)).toEqual({ amount: 0.0045, currency: "EUR" });
    expect(moneyFromMicros("EUR", 1_234_567)).toEqual({ amount: 1.234567, currency: "EUR" });
  });

  it("is clean when everything fit", () => {
    const p = page([1, 2], { limit: 5, offset: 0, total: 2 });
    expect(p.truncated).toBe(false);
    expect(p.nextOffset).toBeUndefined();
  });
});

describe("deliveredBlock", () => {
  it("omits viewableImpressions when GAM did not populate it", () => {
    // live shape: a CPM reservation with 3.2M impressions and a hard 0 viewable.
    // Emitting that 0 makes an agent report 0% viewability, which is false —
    // the counter simply is not measured on this line item.
    const { block, viewableOmitted } = deliveredBlock(
      { impressionsDelivered: "3214383", clicksDelivered: "20003", viewableImpressionsDelivered: "0" },
      "CLICKS",
    );
    expect(block).toEqual({ impressions: 3214383, clicks: 20003 });
    expect("viewableImpressions" in block).toBe(false);
    expect(viewableOmitted).toBe(true);
  });

  it("keeps a populated viewable counter (AdX / VCPM)", () => {
    const { block, viewableOmitted } = deliveredBlock(
      { impressionsDelivered: "82000", clicksDelivered: "33", viewableImpressionsDelivered: "49100" },
      "VIEWABLE_IMPRESSIONS",
    );
    expect(block.viewableImpressions).toBe(49100);
    expect(viewableOmitted).toBe(false);
  });

  it("keeps a ZERO viewable counter when viewability IS the goal — there it means 'none yet'", () => {
    const { block, viewableOmitted } = deliveredBlock(
      { impressionsDelivered: "500", viewableImpressionsDelivered: "0" },
      "VIEWABLE_IMPRESSIONS",
    );
    expect(block.viewableImpressions).toBe(0);
    expect(viewableOmitted).toBe(false);
  });
});

describe("capped", () => {
  it("passes short lists through untouched", () => {
    expect(capped([1, 2, 3], 10, "things")).toEqual({ items: [1, 2, 3], truncated: false });
  });

  it("caps and states the full figure so a count can never contradict the array", () => {
    const r = capped([1, 2, 3, 4, 5], 2, "line items");
    expect(r.items).toEqual([1, 2]);
    expect(r.truncated).toBe(true);
    expect(r.note).toContain("2 of 5 line items");
  });
});

describe("deliverySeriesDates", () => {
  // Verified against a dated report: a line item returned
  // [120000,124000,118000,122000,112000,108000,71000] and a dated report gave
  // 2026-08-19 → 2026-08-25 for exactly those figures. So the series ends
  // YESTERDAY and never contains a partial today — which is why the low final
  // value (71,000 vs 108,000) is a real delivery change, not an artefact.
  const NOW = new Date("2026-08-26T06:00:00Z");

  it("ends yesterday in network time and spans exactly `count` days", () => {
    const dates = deliverySeriesDates(NOW, "Europe/Berlin", 7);
    expect(dates).toEqual([
      "2026-08-19",
      "2026-08-20",
      "2026-08-21",
      "2026-08-22",
      "2026-08-23",
      "2026-08-24",
      "2026-08-25",
    ]);
  });

  it("never includes today — a partial day would read as a delivery collapse", () => {
    expect(deliverySeriesDates(NOW, "Europe/Berlin", 7)).not.toContain("2026-08-26");
  });

  it("aligns a short series to the END, so the newest entry is still yesterday", () => {
    expect(deliverySeriesDates(NOW, "Europe/Berlin", 3)).toEqual(["2026-08-23", "2026-08-24", "2026-08-25"]);
  });

  it("dates in NETWORK time, not UTC — the boundary differs by zone", () => {
    // 00:30 UTC on the 26th is already 02:30 on the 26th in Berlin, but still
    // the 25th in Los Angeles: yesterday is a different day in each
    const lateNight = new Date("2026-08-26T00:30:00Z");
    expect(deliverySeriesDates(lateNight, "Europe/Berlin", 1)).toEqual(["2026-08-25"]);
    expect(deliverySeriesDates(lateNight, "America/Los_Angeles", 1)).toEqual(["2026-08-24"]);
  });

  it("falls back to UTC rather than throwing on a bad zone", () => {
    expect(formatDateInZone(NOW, "Not/AZone")).toBe("2026-08-26");
  });
});
