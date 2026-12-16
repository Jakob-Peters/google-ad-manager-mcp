import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { runReport, runSavedReport, clearScratchCache, definitionHash } = await import("../../src/gam/rest/reports.js");

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

// runReportOnce now looks for an existing scratch definition with the same
// hashed name before creating one (D13) — an empty list means "create it"
const NO_SCRATCH = { reports: [] };
const CREATE_OK = { name: "networks/1111/reports/777" };
const RUN_OK = { name: "networks/1111/operations/reports/runs/888" };
const OP_DONE = { done: true, response: { reportResult: "networks/1111/reports/777/results/999" } };
const ROWS = {
  totalRowCount: 2,
  dateRanges: [{ startDate: { year: 2026, month: 8, day: 23 }, endDate: { year: 2026, month: 8, day: 23 } }],
  rows: [
    {
      dimensionValues: [{ intValue: "123" }, { stringValue: "Front page" }],
      metricValueGroups: [{ primaryValues: [{ intValue: "1000000" }, { intValue: "45000000" }] }],
    },
    {
      dimensionValues: [{ intValue: "456" }, { stringValue: "Article" }],
      metricValueGroups: [{ primaryValues: [{ intValue: "500" }, { intValue: "1250000" }] }],
    },
  ],
};

const BASE = {
  networkCode: "1111",
  dimensions: ["AD_UNIT_ID", "AD_UNIT_NAME"],
  metrics: ["IMPRESSIONS", "REVENUE"],
  dateRange: { relative: "YESTERDAY" },
  timeoutMs: 30_000,
};

describe("runReport engine", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    clearScratchCache(); // the scratch cache is process-level by design
  });
  afterEach(() => {
    vi.useRealTimers(); // a timed-out test must not leak fake timers into the next one
    vi.unstubAllGlobals();
  });

  it("the scratch-report cache is per NETWORK — an identical definition on another network never reuses the first one's report", async () => {
    const on = (network: string, body: unknown) => jsonResponse(JSON.parse(JSON.stringify(body).replaceAll("networks/1111/", `networks/${network}/`)));
    const run = (network: string) =>
      vi.mocked(fetch)
        .mockResolvedValueOnce(on(network, NO_SCRATCH))
        .mockResolvedValueOnce(on(network, CREATE_OK))
        .mockResolvedValueOnce(on(network, RUN_OK))
        .mockResolvedValueOnce(on(network, OP_DONE))
        .mockResolvedValueOnce(on(network, ROWS));
    run("1111");
    await runReport(BASE);
    run("2222");
    await runReport({ ...BASE, networkCode: "2222" });
    // the second run looked up / created on ITS OWN network instead of reusing 1111's cached report
    expect(String(vi.mocked(fetch).mock.calls[5]![0])).toContain("/v1/networks/2222/reports");
  });

  it("runs create → run → poll → fetchRows and decodes values (REVENUE as micros, IMPRESSIONS as count)", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(NO_SCRATCH))
      .mockResolvedValueOnce(jsonResponse(CREATE_OK))
      .mockResolvedValueOnce(jsonResponse(RUN_OK))
      .mockResolvedValueOnce(jsonResponse(OP_DONE))
      .mockResolvedValueOnce(jsonResponse(ROWS));

    const table = await runReport(BASE);

    expect(table.columns).toEqual(["AD_UNIT_ID", "AD_UNIT_NAME", "IMPRESSIONS", "REVENUE"]);
    // IMPRESSIONS stays a raw count; REVENUE (micros) → currency units
    expect(table.rows[0]).toEqual([123, "Front page", 1_000_000, 45]);
    expect(table.rows[1]).toEqual([456, "Article", 500, 1.25]);
    expect(table.totalRowCount).toBe(2);
    expect(table.truncated).toBe(false);
    expect(table.valueNotes[0]).toContain("REVENUE");
    expect(table.valueNotes[0]).not.toContain("IMPRESSIONS");

    // request shape: create carried the definition; run hit :run; fetchRows hit :fetchRows
    const createUrl = String(vi.mocked(fetch).mock.calls[1]![0]);
    const runUrl = String(vi.mocked(fetch).mock.calls[2]![0]);
    const fetchRowsUrl = String(vi.mocked(fetch).mock.calls[4]![0]);
    expect(createUrl).toContain("/v1/networks/1111/reports");
    expect(runUrl).toContain("/v1/networks/1111/reports/777:run");
    expect(fetchRowsUrl).toContain("/v1/networks/1111/reports/777/results/999:fetchRows");
    const createBody = JSON.parse(String((vi.mocked(fetch).mock.calls[1]![1] as RequestInit).body)) as {
      reportDefinition: { dateRange: unknown; reportType: string };
    };
    expect(createBody.reportDefinition.reportType).toBe("HISTORICAL");
    expect(createBody.reportDefinition.dateRange).toEqual({ relative: "YESTERDAY" });
  });

  it("polls until done", async () => {
    vi.useFakeTimers();
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(NO_SCRATCH))
      .mockResolvedValueOnce(jsonResponse(CREATE_OK))
      .mockResolvedValueOnce(jsonResponse(RUN_OK))
      .mockResolvedValueOnce(jsonResponse({ done: false }))
      .mockResolvedValueOnce(jsonResponse(OP_DONE))
      .mockResolvedValueOnce(jsonResponse(ROWS));
    const promise = runReport(BASE);
    // the scratch lookup adds a queued request, and the rate-limit queue is
    // process-shared: under-advancing here strands it and every LATER test
    // then blocks on a queue that can never drain
    await vi.advanceTimersByTimeAsync(30_000);
    const table = await promise;
    expect(table.rows.length).toBe(2);
    vi.useRealTimers();
  });

  it("self-heals dimension/metric incompatibility with expandedCompatibility", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(NO_SCRATCH))
      // first create rejects with the incompatibility error
      .mockResolvedValueOnce(
        jsonResponse({ error: { status: "INVALID_ARGUMENT", message: "REPORT_ERROR_CONSTRAINTS_INCOMPATIBILITY: dimensions are not compatible" } }, 400),
      )
      // the healed retry has a DIFFERENT definition, so it looks up its own name
      .mockResolvedValueOnce(jsonResponse(NO_SCRATCH))
      // healed pass succeeds
      .mockResolvedValueOnce(jsonResponse(CREATE_OK))
      .mockResolvedValueOnce(jsonResponse(RUN_OK))
      .mockResolvedValueOnce(jsonResponse(OP_DONE))
      .mockResolvedValueOnce(jsonResponse(ROWS));

    const table = await runReport(BASE);
    expect(table.selfHealed).toContain("expandedCompatibility");
    // calls: [0] scratch lookup, [1] failed create, [2] lookup for the healed
    // definition's own name, [3] the healed create
    const healedCreateBody = JSON.parse(String((vi.mocked(fetch).mock.calls[3]![1] as RequestInit).body)) as {
      reportDefinition: { expandedCompatibility?: boolean };
    };
    expect(healedCreateBody.reportDefinition.expandedCompatibility).toBe(true);
  });

  it("validates the 10-dimension API limit before any call", async () => {
    await expect(
      runReport({ ...BASE, dimensions: Array.from({ length: 11 }, (_, i) => `D${i}`) }),
    ).rejects.toThrow(/at most 10 dimensions/);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("caps rows at maxRows and reports truncation against totalRowCount", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(NO_SCRATCH))
      .mockResolvedValueOnce(jsonResponse(CREATE_OK))
      .mockResolvedValueOnce(jsonResponse(RUN_OK))
      .mockResolvedValueOnce(jsonResponse(OP_DONE))
      .mockResolvedValueOnce(jsonResponse({ ...ROWS, totalRowCount: 50 }));
    const table = await runReport({ ...BASE, maxRows: 2 });
    expect(table.rows.length).toBe(2);
    expect(table.truncated).toBe(true);
  });

  it("R1 regression: dimension columns are NEVER money-converted; metric classification is token-exact", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(NO_SCRATCH))
      .mockResolvedValueOnce(jsonResponse(CREATE_OK))
      .mockResolvedValueOnce(jsonResponse(RUN_OK))
      .mockResolvedValueOnce(jsonResponse(OP_DONE))
      .mockResolvedValueOnce(
        jsonResponse({
          totalRowCount: 1,
          rows: [
            {
              // KEY_VALUES_ID dimension arrives as a big int64 — must pass through verbatim
              dimensionValues: [{ intValue: "300001" }],
              metricValueGroups: [
                { primaryValues: [{ intValue: "1000000" }, { intValue: "2500000" }, { intValue: "7" }] },
              ],
            },
          ],
        }),
      );
    const table = await runReport({
      ...BASE,
      dimensions: ["KEY_VALUES_ID"],
      metrics: ["OFF_PROPERTY_SPEND", "REVENUE", "REVENUE_VERIFICATION_IMPRESSIONS"],
    });
    // dimension id untouched; SPEND + REVENUE converted; REVENUE_VERIFICATION_* is a count
    expect(table.rows[0]).toEqual([300001, 1, 2.5, 7]);
    expect(table.valueNotes[0]).toContain("OFF_PROPERTY_SPEND");
    expect(table.valueNotes[0]).not.toContain("REVENUE_VERIFICATION_IMPRESSIONS");
  });

  it("computes totals: sums, weighted FILL_RATE, derived eCPM/CTR/viewability; never sums rates", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(NO_SCRATCH))
      .mockResolvedValueOnce(jsonResponse(CREATE_OK))
      .mockResolvedValueOnce(jsonResponse(RUN_OK))
      .mockResolvedValueOnce(jsonResponse(OP_DONE))
      .mockResolvedValueOnce(
        jsonResponse({
          totalRowCount: 2,
          rows: [
            { dimensionValues: [{ stringValue: "a" }], metricValueGroups: [{ primaryValues: [
              { intValue: "1000" }, { intValue: "10000000" }, { doubleValue: 10 }, { intValue: "10" }, { doubleValue: 0.01 }, { doubleValue: 0.5 }, { intValue: "400" }, { intValue: "800" },
            ] }] },
            { dimensionValues: [{ stringValue: "b" }], metricValueGroups: [{ primaryValues: [
              { intValue: "3000" }, { intValue: "70000000" }, { doubleValue: 23.3 }, { intValue: "2" }, { doubleValue: 0.00067 }, { doubleValue: 0.7 }, { intValue: "1400" }, { intValue: "1200" },
            ] }] },
          ],
        }),
      );
    const table = await runReport({
      ...BASE,
      dimensions: ["AD_UNIT_NAME"],
      metrics: ["IMPRESSIONS", "REVENUE", "AVERAGE_ECPM", "CLICKS", "CTR", "ACTIVE_VIEW_VIEWABLE_IMPRESSIONS_RATE", "ACTIVE_VIEW_VIEWABLE_IMPRESSIONS", "ACTIVE_VIEW_MEASURABLE_IMPRESSIONS"],
    });
    expect(table.totals).toMatchObject({
      IMPRESSIONS: 4000,
      REVENUE: 80, // 10 + 70 (micros→units before summing)
      CLICKS: 12,
      AVERAGE_ECPM: 20, // 80/4000×1000
      CTR: 0.003, // 12/4000
      ACTIVE_VIEW_VIEWABLE_IMPRESSIONS_RATE: 0.9, // 1800/2000 viewable/measurable
    });
  });

  it("weighted FILL_RATE total uses AD_REQUESTS weights", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(NO_SCRATCH))
      .mockResolvedValueOnce(jsonResponse(CREATE_OK))
      .mockResolvedValueOnce(jsonResponse(RUN_OK))
      .mockResolvedValueOnce(jsonResponse(OP_DONE))
      .mockResolvedValueOnce(
        jsonResponse({
          totalRowCount: 2,
          rows: [
            { dimensionValues: [{ stringValue: "a" }], metricValueGroups: [{ primaryValues: [{ doubleValue: 1 }, { intValue: "100" }] }] },
            { dimensionValues: [{ stringValue: "b" }], metricValueGroups: [{ primaryValues: [{ doubleValue: 0.5 }, { intValue: "900" }] }] },
          ],
        }),
      );
    const table = await runReport({ ...BASE, dimensions: ["AD_UNIT_NAME_ALL_LEVEL"], metrics: ["FILL_RATE", "AD_REQUESTS"] });
    expect(table.totals).toMatchObject({ AD_REQUESTS: 1000, FILL_RATE: 0.55 }); // (1×100 + 0.5×900)/1000
  });

  it("flags the unattributed-bucket note when dimension values are empty", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(NO_SCRATCH))
      .mockResolvedValueOnce(jsonResponse(CREATE_OK))
      .mockResolvedValueOnce(jsonResponse(RUN_OK))
      .mockResolvedValueOnce(jsonResponse(OP_DONE))
      .mockResolvedValueOnce(
        jsonResponse({
          totalRowCount: 1,
          rows: [{ dimensionValues: [{ stringValue: "" }, { stringValue: "x" }], metricValueGroups: [{ primaryValues: [{ intValue: "5" }, { intValue: "1000000" }] }] }],
        }),
      );
    const table = await runReport(BASE);
    expect(table.valueNotes.some((n) => n.includes("unattributed bucket"))).toBe(true);
  });

  it("surfaces failed report runs with the operation error", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(NO_SCRATCH))
      .mockResolvedValueOnce(jsonResponse(CREATE_OK))
      .mockResolvedValueOnce(jsonResponse(RUN_OK))
      .mockResolvedValueOnce(jsonResponse({ done: true, error: { status: "INTERNAL", message: "report engine exploded" } }));
    await expect(runReport(BASE)).rejects.toThrow(/report run failed/);
  });
});

describe("runSavedReport — saved/shared reports run with their own definition", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    clearScratchCache(); // the scratch cache is process-level by design
  });
  afterEach(() => {
    vi.useRealTimers(); // a timed-out test must not leak fake timers into the next one
    vi.unstubAllGlobals();
  });

  const SAVED = {
    name: "networks/1111/reports/555",
    displayName: "MCP test",
    reportDefinition: {
      reportType: "HISTORICAL",
      dimensions: ["DATE", "AD_UNIT_NAME_ALL_LEVEL", "AD_UNIT_ID_ALL_LEVEL"],
      metrics: ["FILL_RATE", "AD_REQUESTS"],
      filters: [{ fieldFilter: { field: { dimension: "AD_UNIT_ID_ALL_LEVEL" }, values: [{ intValue: "100002" }] } }],
    },
  };
  // live-verified shapes (2026-08-24): hierarchy dims arrive as LIST values, and
  // the dimension used in the stored filter is OMITTED from rows entirely
  const SAVED_ROWS = {
    totalRowCount: 2,
    rows: [
      {
        dimensionValues: [{ intValue: "20260823" }, { stringListValue: { values: ["PubA", "puba.example", "anchor"] } }],
        metricValueGroups: [{ primaryValues: [{ doubleValue: 0.5 }, { intValue: "1000" }] }],
      },
      {
        dimensionValues: [{ intValue: "20260823" }, { stringListValue: { values: ["PubA", "puba.example", "leaderboard_1"] } }],
        metricValueGroups: [{ primaryValues: [{ doubleValue: 0.25 }, { intValue: "3000" }] }],
      },
    ],
  };

  it("decodes list dims like the UI CSV, realigns columns for filter-omitted dims, computes weighted totals", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(SAVED)) // get definition
      .mockResolvedValueOnce(jsonResponse({ name: "networks/1111/operations/reports/runs/1" }))
      .mockResolvedValueOnce(jsonResponse({ done: true, response: { reportResult: "networks/1111/reports/555/results/2" } }))
      .mockResolvedValueOnce(jsonResponse(SAVED_ROWS));
    const table = await runSavedReport({ reportId: "555", networkCode: "1111", timeoutMs: 30_000 });
    expect(table.displayName).toBe("MCP test");
    expect(table.reportType).toBe("HISTORICAL");
    // filtered-out dim removed from columns — headers stay truthful
    expect(table.columns).toEqual(["DATE", "AD_UNIT_NAME_ALL_LEVEL", "FILL_RATE", "AD_REQUESTS"]);
    expect(table.rows[0]).toEqual(["2026-08-23", "PubA » puba.example » anchor", 0.5, 1000]);
    // weighted fill over requests: (0.5*1000 + 0.25*3000) / 4000 = 0.3125
    expect(table.totals).toMatchObject({ AD_REQUESTS: 4000, FILL_RATE: 0.3125 });
    expect(table.valueNotes.some((n) => n.includes("omitted from rows"))).toBe(true);
    expect(table.valueNotes.some((n) => n.includes("stored filter"))).toBe(true);
  });

  it("refuses a report with no readable definition (not shared)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ name: "networks/1111/reports/556", displayName: "x" }));
    await expect(runSavedReport({ reportId: "556", networkCode: "1111" })).rejects.toThrow(/shared with the service account/);
  });
});

describe("report types beyond HISTORICAL", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    clearScratchCache(); // the scratch cache is process-level by design
  });
  afterEach(() => {
    vi.useRealTimers(); // a timed-out test must not leak fake timers into the next one
    vi.unstubAllGlobals();
  });

  it("threads reportType into the created definition (default stays HISTORICAL)", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(NO_SCRATCH))
      .mockResolvedValueOnce(jsonResponse(CREATE_OK))
      .mockResolvedValueOnce(jsonResponse(RUN_OK))
      .mockResolvedValueOnce(jsonResponse(OP_DONE))
      .mockResolvedValueOnce(jsonResponse(ROWS));
    await runReport({ ...BASE, reportType: "AD_SPEED" });
    const body = JSON.parse(String((vi.mocked(fetch).mock.calls[1]![1] as RequestInit).body)) as {
      reportDefinition: { reportType: string };
    };
    expect(body.reportDefinition.reportType).toBe("AD_SPEED");

    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(NO_SCRATCH))
      .mockResolvedValueOnce(jsonResponse(CREATE_OK))
      .mockResolvedValueOnce(jsonResponse(RUN_OK))
      .mockResolvedValueOnce(jsonResponse(OP_DONE))
      .mockResolvedValueOnce(jsonResponse(ROWS));
    await runReport(BASE);
    // two runs, each preceded by its own scratch lookup:
    // [0]lookup [1]create [2]run [3]poll [4]rows | [5]lookup [6]create …
    const dflt = JSON.parse(String((vi.mocked(fetch).mock.calls[6]![1] as RequestInit).body)) as {
      reportDefinition: { reportType: string };
    };
    expect(dflt.reportDefinition.reportType).toBe("HISTORICAL");
  });

  it("the ad_speed preset carries its own report type", async () => {
    const { runReportTool } = await import("../../src/tools/report.js");
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(NO_SCRATCH))
      .mockResolvedValueOnce(jsonResponse(CREATE_OK))
      .mockResolvedValueOnce(jsonResponse(RUN_OK))
      .mockResolvedValueOnce(jsonResponse(OP_DONE))
      .mockResolvedValueOnce(jsonResponse({ totalRowCount: 0, rows: [] }));
    await runReportTool.handler({ preset: "ad_speed", date_range_relative: "YESTERDAY" });
    const body = JSON.parse(String((vi.mocked(fetch).mock.calls[1]![1] as RequestInit).body)) as {
      reportDefinition: { reportType: string; metrics: string[] };
    };
    expect(body.reportDefinition.reportType).toBe("AD_SPEED");
    expect(body.reportDefinition.metrics).toContain("TAG_LOAD_TO_FIRST_AD_REQUEST_0_500_PERCENT");
  });
});

/**
 * The scratch-definition cache key. A hash that ignores part of the definition
 * makes two DIFFERENT reports share one definition, and the second caller
 * silently receives the first one's answer.
 *
 * Live bug (2026-08-26): the key was `JSON.stringify(def, Object.keys(def).sort())`
 * and an ARRAY replacer is a property ALLOWLIST applied at every depth. Only
 * top-level names were listed, so every nested object became `{}` —
 * dateRange:{relative:"YESTERDAY"} and {relative:"LAST_7_DAYS"} hashed the
 * same, and so did two different `filters` trees. The reported symptom was the
 * ad_speed preset returning a 7-day window for a YESTERDAY request; the filter
 * collision was worse and went unnoticed.
 */
describe("definitionHash — everything that changes the answer changes the key", () => {
  const base = {
    dimensions: ["DATE", "AD_UNIT_CODE_LEVEL_2"],
    metrics: ["IMPRESSIONS"],
    reportType: "AD_SPEED",
    dateRange: { relative: "YESTERDAY" },
  };

  it("distinguishes relative date ranges", () => {
    expect(definitionHash(base)).not.toBe(definitionHash({ ...base, dateRange: { relative: "LAST_7_DAYS" } }));
  });

  it("distinguishes fixed date ranges", () => {
    const fixed = (d: string) => ({ ...base, dateRange: { fixed: { startDate: { year: 2026, month: 8, day: Number(d) } } } });
    expect(definitionHash(fixed("1"))).not.toBe(definitionHash(fixed("2")));
  });

  it("distinguishes filter trees — a filtered report must not reuse another filter's definition", () => {
    const withOrder = (id: string) => ({
      ...base,
      filters: [{ fieldFilter: { field: { dimension: "ORDER_ID" }, operation: "IN", values: [{ intValue: id }] } }],
    });
    expect(definitionHash(withOrder("1"))).not.toBe(definitionHash(withOrder("2")));
    expect(definitionHash(base)).not.toBe(definitionHash(withOrder("1")));
  });

  it("distinguishes key-id arrays, which bind templated dimensions to a key", () => {
    expect(definitionHash({ ...base, customDimensionKeyIds: ["1"] })).not.toBe(
      definitionHash({ ...base, customDimensionKeyIds: ["2"] }),
    );
  });

  it("distinguishes dimensions, metrics and report type", () => {
    expect(definitionHash(base)).not.toBe(definitionHash({ ...base, metrics: ["CLICKS"] }));
    expect(definitionHash(base)).not.toBe(definitionHash({ ...base, dimensions: ["DATE"] }));
    expect(definitionHash(base)).not.toBe(definitionHash({ ...base, reportType: "HISTORICAL" }));
  });

  it("is STABLE across key order — reuse must still happen for a genuinely identical report", () => {
    const reordered = { dateRange: { relative: "YESTERDAY" }, reportType: "AD_SPEED", metrics: ["IMPRESSIONS"], dimensions: ["DATE", "AD_UNIT_CODE_LEVEL_2"] };
    expect(definitionHash(base)).toBe(definitionHash(reordered));
  });

  it("ignores undefined-valued keys, which do not reach the API either", () => {
    expect(definitionHash(base)).toBe(definitionHash({ ...base, currencyCode: undefined }));
  });
});

/**
 * GAM evaluates a saved report's flags per row and returns `flagValues` — a
 * boolean array POSITIONAL against the definition's `flags`. We were throwing
 * that away, which is the difference between a report and an alert.
 *
 * The mapping is positional, so an off-by-one would attribute RED to a row
 * that only tripped YELLOW. Worth a test of its own.
 */
describe("saved-report flags are decoded per row", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
    clearScratchCache();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const DEFINITION = {
    displayName: "Bidder alerting",
    reportDefinition: {
      dimensions: ["KEY_VALUES_NAME"],
      metrics: ["IMPRESSIONS", "REVENUE_WITHOUT_CPD"],
      reportType: "HISTORICAL",
      flags: [{ name: "YELLOW" }, { name: "RED" }],
    },
  };
  const FLAGGED_ROWS = {
    totalRowCount: 3,
    rows: [
      {
        dimensionValues: [{ stringValue: "hb_bidder=healthy" }],
        metricValueGroups: [{ primaryValues: [{ intValue: "1000" }, { intValue: "5000000" }], flagValues: [false, false] }],
      },
      {
        dimensionValues: [{ stringValue: "hb_bidder=warn" }],
        metricValueGroups: [{ primaryValues: [{ intValue: "200" }, { intValue: "1000000" }], flagValues: [true, false] }],
      },
      {
        dimensionValues: [{ stringValue: "hb_bidder=broken" }],
        metricValueGroups: [{ primaryValues: [{ intValue: "50" }, { intValue: "100000" }], flagValues: [true, true] }],
      },
    ],
  };

  it("maps flagValues to flag NAMES positionally and appends one column", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(DEFINITION))
      .mockResolvedValueOnce(jsonResponse(RUN_OK))
      .mockResolvedValueOnce(jsonResponse(OP_DONE))
      .mockResolvedValueOnce(jsonResponse(FLAGGED_ROWS));

    const table = await runSavedReport({ reportId: "1", networkCode: "1111", timeoutMs: 30_000 });

    expect(table.columns).toEqual(["KEY_VALUES_NAME", "IMPRESSIONS", "REVENUE_WITHOUT_CPD", "FLAGS_TRIGGERED"]);
    // every row keeps the same width as the header
    for (const row of table.rows) expect(row.length).toBe(table.columns.length);
    expect(table.rows.map((r) => r[3])).toEqual(["", "YELLOW", "YELLOW, RED"]);
    expect(table.flaggedRowCount).toBe(2);
    expect(table.flagNames).toEqual(["YELLOW", "RED"]);
  });

  it("adds no flag column at all when the report defines no flags", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({ ...DEFINITION, reportDefinition: { ...DEFINITION.reportDefinition, flags: [] } }))
      .mockResolvedValueOnce(jsonResponse(RUN_OK))
      .mockResolvedValueOnce(jsonResponse(OP_DONE))
      .mockResolvedValueOnce(jsonResponse(FLAGGED_ROWS));

    const table = await runSavedReport({ reportId: "1", networkCode: "1111", timeoutMs: 30_000 });
    expect(table.columns).not.toContain("FLAGS_TRIGGERED");
    expect(table.flagNames).toBeUndefined();
  });
});
