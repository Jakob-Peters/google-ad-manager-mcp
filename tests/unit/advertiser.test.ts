import { describe, expect, it } from "vitest";

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { editDistance, matchQuality, searchStems } = await import("../../src/tools/advertiser.js");
const { parseCsv } = await import("../../src/tools/misc-inventory.js");

describe("matchQuality — surviving GAM's own typos", () => {
  it("reaches a misspelled advertiser that substring search cannot", () => {
    // live: an advertiser is spelled "Haralt Hardware (Agency A) (Old)".
    // gam_find_orders emits that id; gam_companies(search="harald") cannot find it.
    const m = matchQuality("harald", "Haralt Hardware (Agency A) (Old)");
    expect(m).toEqual({ quality: "near", distance: 1 });
  });

  it("ranks a literal hit above a spelling variant", () => {
    expect(matchQuality("harald", "Harald Hardware")?.quality).toBe("contains");
    expect(matchQuality("acme", "Acme")?.quality).toBe("exact");
  });

  it("does not fuzz short queries into noise", () => {
    // 4 chars gets no edit budget — "acme" must not match "acne", "ache", "aces"
    expect(matchQuality("acme", "Acne Corp")).toBeUndefined();
    expect(matchQuality("acme", "Acme Corp")?.quality).toBe("contains");
  });

  it("compares against WORDS, so a long company name cannot swallow a short query", () => {
    // without per-word comparison, whole-string distance would reject this
    expect(matchQuality("hardware", "Haralt Hardware (Agency A) (Old)")?.quality).toBe("contains");
    // and an unrelated brand of similar length must still not match
    expect(matchQuality("harald", "Seaside Hotel Northbay")).toBeUndefined();
  });

  it("scales tolerance with query length", () => {
    expect(matchQuality("examplemedia", "Examplmedia A/S")?.quality).toBe("near"); // 8+ chars → 2 edits
    expect(matchQuality("lumen", "Lumin")?.quality).toBe("near"); // 5-7 chars → 1 edit
    expect(matchQuality("lumen", "Lomin")).toBeUndefined(); // 2 edits, over budget
  });
});

describe("matchQuality — multi-word queries", () => {
  it("reaches the typo variant from the phrasing a person actually uses", () => {
    // "harald" worked and "harald hardware" silently did not, because matching
    // compared the WHOLE query against each word of the name. A brand is
    // normally typed in full, so that was the common case failing.
    expect(matchQuality("harald hardware", "Haralt Hardware (Agency A) (Old)")).toEqual({ quality: "near", distance: 1 });
  });

  it("still matches the clean multi-word name as a substring", () => {
    expect(matchQuality("harald hardware", "Harald Hardware A/S")?.quality).toBe("contains");
  });

  it("requires EVERY query token to land — a partial phrase is a different company", () => {
    expect(matchQuality("harald hardware", "Harald Nielsen Elsalg")).toBeUndefined();
    expect(matchQuality("harald hardware", "Seaside Hotel Haraldsby")).toBeUndefined();
  });

  it("tolerates word order and corporate suffixes without calling them typos", () => {
    expect(matchQuality("hardware harald", "Harald Hardware A/S")?.quality).toBe("contains");
  });

  it("does not let a short token fuzz into a different brand", () => {
    // "rubin" (5) gets a 1-edit budget; "rubyn" is within it, "ribyn" is not
    expect(matchQuality("rubin", "Rubyn Group")?.quality).toBe("near");
    expect(matchQuality("rubin", "Ribyn Group")).toBeUndefined();
  });
});

describe("searchStems", () => {
  it("shortens the query so a trailing-character typo is reachable server-side", () => {
    // GAM's filter has no fuzzy operator: a near-match must be FETCHED to be ranked
    expect(searchStems("harald")).toContain("harald");
    expect(searchStems("harald")).toContain("haral");
  });

  it("sweeps each distinctive TOKEN of a multi-word query", () => {
    // `contains "harald nybor"` cannot reach "Haralt Hardware" — the typo is
    // inside the phrase, so the candidate is never fetched to be ranked at all
    const stems = searchStems("harald hardware");
    expect(stems).toContain("harald hardware");
    expect(stems).toContain("hardware");
    expect(stems.some((s) => s.startsWith("haral"))).toBe(true);
  });

  it("leaves short queries alone rather than sweeping the whole network", () => {
    expect(searchStems("rubin")).toEqual(["rubin"]);
  });
});

describe("editDistance", () => {
  it("measures substitutions, insertions and deletions", () => {
    expect(editDistance("harald", "harals")).toBe(1);
    expect(editDistance("abc", "abc")).toBe(0);
    expect(editDistance("kitten", "sitting")).toBe(3);
  });

  it("bails out early on hopeless length gaps instead of doing the work", () => {
    expect(editDistance("ab", "abcdefghij")).toBe(99);
  });
});

describe("parseCsv — GAM export reader", () => {
  it("reads a plain table", () => {
    expect(parseCsv("a,b,c\n1,2,3\n")).toEqual([
      ["a", "b", "c"],
      ["1", "2", "3"],
    ]);
  });

  it("respects quoted fields containing commas and escaped quotes", () => {
    expect(parseCsv('domain,name\nx.example,"Acme, A/S"\ny.example,"He said ""hi"""\n')).toEqual([
      ["domain", "name"],
      ["x.example", "Acme, A/S"],
      ["y.example", 'He said "hi"'],
    ]);
  });

  it("drops the trailing blank line GAM emits rather than yielding a phantom row", () => {
    expect(parseCsv("a,b\n1,2\n\n").length).toBe(2);
  });

  it("handles CRLF line endings", () => {
    expect(parseCsv("a,b\r\n1,2\r\n")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });
});
