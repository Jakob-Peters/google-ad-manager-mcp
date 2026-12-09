import { describe, expect, it } from "vitest";
import { resolveMetricAliases } from "../../src/gam/report-vocabulary.js";

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { buildReportFilters, applyHaving } = await import("../../src/gam/rest/report-filter.js");

describe("buildReportFilters — dimension filters go to GAM", () => {
  it("builds a fieldFilter with the dimension, operation and typed values", () => {
    const { filters } = buildReportFilters({ where: [{ dimension: "ORDER_ID", values: ["800001"] }] });
    expect(filters).toEqual([
      {
        fieldFilter: {
          field: { dimension: "ORDER_ID" },
          operation: "IN",
          // an id must stay integral — a digit-string becomes intValue, never a
          // doubleValue that could lose precision past 2^53
          values: [{ intValue: "800001" }],
        },
      },
    ]);
  });

  it("keeps a non-numeric value a string", () => {
    const { filters } = buildReportFilters({
      where: [{ dimension: "AD_UNIT_NAME", operation: "CONTAINS", values: ["billboard"] }],
    });
    expect((filters[0] as never as { fieldFilter: { values: unknown[] } }).fieldFilter.values).toEqual([
      { stringValue: "billboard" },
    ]);
  });

  it("ANDs clauses by default and ORs them on request", () => {
    const where = [
      { dimension: "ORDER_ID", values: ["1"] },
      { dimension: "AD_UNIT_NAME", operation: "CONTAINS" as const, values: ["x"] },
    ];
    expect(buildReportFilters({ where }).filters.length).toBe(2); // a top-level list is ANDed
    const anyOf = buildReportFilters({ where, matchAny: true }).filters;
    expect(anyOf.length).toBe(1);
    expect(anyOf[0]).toHaveProperty("orFilter");
  });

  it("match_any ORs only the where clauses; having stays a separate AND", () => {
    const { describedAs } = buildReportFilters({
      where: [
        { dimension: "DEMAND_CHANNEL_NAME", values: ["Ad Exchange"] },
        { dimension: "DEMAND_CHANNEL_NAME", values: ["Open Bidding"] },
      ],
      having: [{ metric: "REVENUE", operation: "GREATER_THAN", values: [50000] }],
      matchAny: true,
    });
    expect(describedAs).toEqual([
      "(DEMAND_CHANNEL_NAME IN [Ad Exchange] OR DEMAND_CHANNEL_NAME IN [Open Bidding])",
      "REVENUE GREATER_THAN [50000] (applied client-side)",
    ]);
    expect(describedAs.join(" ")).not.toContain("OR REVENUE");
  });

  it("NEVER sends a metric filter — GAM accepts and ignores them", () => {
    const { filters, describedAs } = buildReportFilters({
      having: [{ metric: "IMPRESSIONS", operation: "GREATER_THAN", values: [1000] }],
    });
    expect(filters).toEqual([]); // nothing goes to the API
    expect(describedAs[0]).toContain("applied client-side");
  });

  it("rejects an unknown dimension with suggestions instead of sending it", () => {
    expect(() => buildReportFilters({ where: [{ dimension: "orderId", values: ["1"] }] })).toThrow(/ORDER_ID/);
  });

  it("refuses a numeric operation on a dimension and points at `having`", () => {
    expect(() =>
      buildReportFilters({ where: [{ dimension: "ORDER_ID", operation: "GREATER_THAN" as never, values: [1] }] }),
    ).toThrow(/having/);
  });

  it("refuses a substring operation on a metric and points at `where`", () => {
    expect(() =>
      buildReportFilters({ having: [{ metric: "IMPRESSIONS", operation: "CONTAINS" as never, values: [1] }] }),
    ).toThrow(/where/);
  });

  it("refuses an empty value list — a filter matching nothing is never intended", () => {
    expect(() => buildReportFilters({ where: [{ dimension: "ORDER_ID", values: [] }] })).toThrow(/no values/);
  });

  it("enforces arity: BETWEEN needs two, CONTAINS needs one", () => {
    expect(() => buildReportFilters({ having: [{ metric: "IMPRESSIONS", operation: "BETWEEN", values: [1] }] })).toThrow(
      /exactly two/,
    );
    expect(() =>
      buildReportFilters({ where: [{ dimension: "AD_UNIT_NAME", operation: "CONTAINS", values: ["a", "b"] }] }),
    ).toThrow(/single value/);
  });
});

describe("applyHaving — client-side, and honest about its scope", () => {
  const columns = ["AD_UNIT_NAME", "IMPRESSIONS"];
  const rows: unknown[][] = [
    ["Billboard_1", 38030],
    ["Billboard_2", 53436],
    ["Billboard_3", 9720],
  ];

  it("filters on the named metric column", () => {
    const r = applyHaving(rows, columns, [{ metric: "IMPRESSIONS", operation: "BETWEEN", values: [1000, 50000] }], {
      totalRowCount: 3,
    });
    expect(r.rows.map((x) => x[0])).toEqual(["Billboard_1", "Billboard_3"]);
    expect(r.matched).toBe(2);
    expect(r.partial).toBeUndefined(); // the scan was complete
  });

  it("declares the result PARTIAL when rows were left unfetched", () => {
    const r = applyHaving(rows, columns, [{ metric: "IMPRESSIONS", operation: "GREATER_THAN", values: [1] }], {
      totalRowCount: 5152,
    });
    expect(r.partial).toBeDefined();
    expect(r.partial).toContain("MAY ALSO MATCH");
    expect(r.partial).toContain("5152");
  });

  it("refuses to filter on a metric the report does not select", () => {
    expect(() => applyHaving(rows, columns, [{ metric: "CLICKS", values: [1] }], {})).toThrow(/not among this report/);
  });

  it("covers every operation", () => {
    const one = (operation: never, values: number[]) =>
      applyHaving(rows, columns, [{ metric: "IMPRESSIONS", operation, values }], { totalRowCount: 3 }).matched;
    expect(one("LESS_THAN" as never, [10000])).toBe(1);
    expect(one("LESS_THAN_EQUALS" as never, [9720])).toBe(1);
    expect(one("GREATER_THAN_EQUALS" as never, [38030])).toBe(2);
    expect(one("IN" as never, [9720, 38030])).toBe(2);
    expect(one("NOT_IN" as never, [9720])).toBe(2);
  });

  it("passes rows through untouched when there is nothing to apply", () => {
    const r = applyHaving(rows, columns, [], { totalRowCount: 3 });
    expect(r.rows).toBe(rows);
  });
});

const { describeFilter, describeDefinition } = await import("../../src/gam/rest/report-filter.js");

/**
 * Running a saved report used to report only a COUNT — "applies 1 stored
 * filter" — which tells the reader their rows are scoped without saying to
 * what. The scope is the one fact that decides whether the numbers answer the
 * question asked, and the whole definition is on the report resource.
 */
describe("describeFilter — a stored filter in readable terms", () => {
  it("renders a dimension filter", () => {
    expect(
      describeFilter({
        fieldFilter: { field: { dimension: "ORDER_NAME" }, operation: "NOT_CONTAINS", values: [{ stringValue: "CA#" }] },
      }),
    ).toBe('ORDER_NAME NOT_CONTAINS "CA#"');
  });

  it("marks a metric compared against something other than its own value", () => {
    // RELATIVE_CHANGE / COMPARISON change what the threshold MEANS; rendering
    // them as a plain comparison would misstate the rule
    expect(
      describeFilter({
        fieldFilter: {
          field: { metric: "REVENUE" },
          operation: "LESS_THAN",
          values: [{ doubleValue: -0.5 }],
          metricValueType: "RELATIVE_CHANGE",
        },
      }),
    ).toBe("REVENUE (RELATIVE_CHANGE) LESS_THAN -0.5");
  });

  it("keeps PRIMARY implicit — it is the default and adds noise", () => {
    expect(
      describeFilter({
        fieldFilter: { field: { metric: "IMPRESSIONS" }, operation: "GREATER_THAN", values: [{ intValue: "100" }], metricValueType: "PRIMARY" },
      }),
    ).toBe("IMPRESSIONS GREATER_THAN 100");
  });

  it("recurses through AND / OR / NOT rather than flattening the logic", () => {
    const nested = {
      andFilter: {
        filters: [
          { fieldFilter: { field: { metric: "IMPRESSIONS" }, operation: "LESS_THAN", values: [{ doubleValue: -0.7 }] } },
          { fieldFilter: { field: { metric: "CLICKS" }, operation: "GREATER_THAN_EQUALS", values: [{ intValue: "100" }] } },
        ],
      },
    };
    expect(describeFilter(nested)).toBe("(IMPRESSIONS LESS_THAN -0.7 AND CLICKS GREATER_THAN_EQUALS 100)");
    expect(describeFilter({ orFilter: nested.andFilter })).toContain(" OR ");
    expect(describeFilter({ notFilter: nested.andFilter.filters[0]! })).toMatch(/^NOT /);
  });

  it("does not wrap a single-element group in redundant parentheses", () => {
    expect(
      describeFilter({
        andFilter: { filters: [{ fieldFilter: { field: { dimension: "A" }, operation: "IN", values: [{ intValue: "1" }] } }] },
      }),
    ).toBe("A IN 1");
  });
});

describe("describeDefinition — the whole stored intent", () => {
  it("surfaces filters, flags with their colour, sorts and key bindings", () => {
    const described = describeDefinition({
      filters: [{ fieldFilter: { field: { dimension: "ADVERTISER_ID" }, operation: "IN", values: [{ intValue: "900001" }] } }],
      flags: [
        {
          name: "RED",
          filters: [{ fieldFilter: { field: { metric: "REVENUE" }, operation: "LESS_THAN", values: [{ doubleValue: -0.5 }], metricValueType: "RELATIVE_CHANGE" } }],
        },
      ],
      sorts: [{ field: { metric: "IMPRESSIONS" }, descending: true }],
      customDimensionKeyIds: ["14349740"],
      currencyCode: "EUR",
      comparisonDateRange: { relative: "PREVIOUS_PERIOD" },
    });
    expect(described.filters).toEqual(["ADVERTISER_ID IN 900001"]);
    expect(described.flags).toEqual([{ name: "RED", when: ["REVENUE (RELATIVE_CHANGE) LESS_THAN -0.5"] }]);
    expect(described.sorts).toEqual(["IMPRESSIONS DESC"]);
    expect(described.keyIds).toEqual({ customDimensionKeyIds: ["14349740"] });
    expect(described.currencyCode).toBe("EUR");
    expect(described.comparisonDateRange).toEqual({ relative: "PREVIOUS_PERIOD" });
  });

  it("omits what a report does not use rather than emitting empty scaffolding", () => {
    expect(describeDefinition({ dimensions: ["DATE"], metrics: ["IMPRESSIONS"] })).toEqual({});
    expect(describeDefinition(undefined)).toEqual({});
  });
});


describe("TOTAL_ metric aliases (GAM UI naming)", () => {
  it("maps TOTAL_<X> to <X> when <X> exists, and says so", () => {
    const r = resolveMetricAliases(["TOTAL_IMPRESSIONS", "REVENUE", "TOTAL_AD_REQUESTS"]);
    expect(r.names).toEqual(["IMPRESSIONS", "REVENUE", "AD_REQUESTS"]);
    expect(r.notes).toHaveLength(2);
    expect(r.notes[0]).toContain("TOTAL_IMPRESSIONS → IMPRESSIONS");
  });
  it("leaves unknown names alone so the normal 'did you mean' error still fires", () => {
    expect(resolveMetricAliases(["TOTAL_NONSENSE"]).names).toEqual(["TOTAL_NONSENSE"]);
  });
});
