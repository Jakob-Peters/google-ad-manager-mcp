import { describe, expect, it } from "vitest";
import { and, cond, contains, inList, not, or } from "../../src/gam/rest/filter.js";

describe("AIP-160 filter builder", () => {
  it("builds simple comparisons", () => {
    expect(cond("displayName", "=", "Front page")).toBe('displayName = "Front page"');
    expect(cond("costType", "=", "CPD")).toBe('costType = "CPD"');
    expect(cond("updateTime", ">", "2026-01-01T00:00:00Z")).toBe('updateTime > "2026-01-01T00:00:00Z"');
    expect(cond("orderId", "=", 12345)).toBe("orderId = 12345");
    expect(cond("archived", "=", false)).toBe("archived = false");
  });

  it("supports the has-operator", () => {
    expect(cond("appliedTeams", ":", "networks/1/teams/2")).toBe('appliedTeams : "networks/1/teams/2"');
  });

  it("wraps needles in wildcards for contains(), preserving explicit wildcards", () => {
    expect(contains("displayName", "takeover")).toBe('displayName = "*takeover*"');
    expect(contains("displayName", "JV_*")).toBe('displayName = "JV_*"');
  });

  it("escapes quotes and backslashes in string values", () => {
    expect(cond("displayName", "=", 'he said "hi"')).toBe('displayName = "he said \\"hi\\""');
    expect(cond("displayName", "=", "back\\slash")).toBe('displayName = "back\\\\slash"');
  });

  it("rejects invalid field names", () => {
    expect(() => cond('displayName" OR 1=1', "=", "x")).toThrow(/Invalid filter field/);
    expect(() => cond("display name", "=", "x")).toThrow(/Invalid filter field/);
  });

  it("ALWAYS parenthesizes AND/OR groups (OR binds tighter than AND in AIP-160)", () => {
    // a AND b OR c would parse as a AND (b OR c) — explicit parens remove the trap
    const f = and(cond("status", "=", "DELIVERING"), or(cond("costType", "=", "CPD"), cond("costType", "=", "CPC")));
    expect(f).toBe('(status = "DELIVERING") AND ((costType = "CPD") OR (costType = "CPC"))');
  });

  it("collapses single-element groups without parens", () => {
    expect(and(cond("a", "=", 1))).toBe("a = 1");
    expect(or(cond("a", "=", 1))).toBe("a = 1");
  });

  it("drops empty parts", () => {
    expect(and("", undefined, cond("a", "=", 1))).toBe("a = 1");
    expect(and()).toBe("");
  });

  it("preserves internal runs of spaces in values (review blocker regression)", () => {
    expect(cond("displayName", "=", "Front  page")).toBe('displayName = "Front  page"');
    expect(contains("displayName", "top  scroll")).toBe('displayName = "*top  scroll*"');
  });

  it("builds IN-style lists as OR chains", () => {
    expect(inList("lineItemType", ["SPONSORSHIP", "STANDARD"])).toBe(
      '(lineItemType = "SPONSORSHIP") OR (lineItemType = "STANDARD")',
    );
  });

  it("negates with NOT", () => {
    expect(not(cond("archived", "=", true))).toBe("NOT (archived = true)");
  });
});
