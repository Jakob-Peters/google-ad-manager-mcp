import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { geoLookupTool } = await import("../../src/tools/geo.js");
const { geoFindings } = await import("../../src/write/checks.js");

const place = (id: number, displayName: string, regionCode: string, type = "CITY", targetable = true, parents: number[] = []) => ({
  name: `networks/1111/geoTargets/${id}`, displayName, regionCode, type, targetable, parentNames: parents.map((p) => `networks/1111/geoTargets/${p}`),
});
const PLACES = [
  place(1, "Hessen", "DE", "STATE"), place(2, "Essen", "DE", "POST_TOWN", false), place(3, "Essen", "DE", "CITY", true, [1]),
  place(4, "Sao Paulo", "BR"), place(5, "Naestved", "DK"), place(6, "Copenhagen", "DK"), place(7, "Zurich", "CH"),
];
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
type Result = { results: Array<{ items: Array<Record<string, unknown>>; note?: string }> };
const urls = () => vi.mocked(fetch).mock.calls.map((c) => new URL(String(c[0])));

beforeEach(() => vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
  const url = new URL(String(input));
  const id = /geoTargets\/(\d+)$/.exec(url.pathname)?.[1];
  if (id) return json(PLACES.find((p) => p.name.endsWith(`/${id}`)));
  const [, star, name] = /displayName = "(\*?)([^"*]+)/.exec(url.searchParams.get("filter")!)!;
  const hit = PLACES.filter((p) => (star ? p.displayName.toLowerCase().includes(name!.toLowerCase()) : p.displayName.toLowerCase() === name!.toLowerCase()));
  return json({ geoTargets: hit, totalSize: hit.length });
})));
afterEach(() => vi.unstubAllGlobals());

describe("gam_geo_lookup", () => {
  it("puts exact, targetable names first, whatever order GAM lists them in", async () => {
    const r = (await geoLookupTool.handler({ search: ["Essen"] })) as Result;
    expect(r.results[0]!.items.map((i) => i.id)).toEqual([3, 2, 1]);
    expect(r.results[0]!.items[0]).toEqual({ id: 3, name: "Essen", type: "CITY", countryCode: "DE", parentGeoIds: ["1"], targetable: true });
  });

  it("finds names written with accents and local letters, in any country", async () => {
    const r = (await geoLookupTool.handler({ search: ["São Paulo", "Næstved", "København", "Zürich"] })) as Result;
    expect(r.results.map((x) => x.items[0]?.name)).toEqual(["Sao Paulo", "Naestved", "Copenhagen", "Zurich"]);
  });

  it("filters on country (by GAM) and type (here, ignoring case and spaces)", async () => {
    const r = (await geoLookupTool.handler({ search: ["Essen"], country_code: "DE", type: "post town" })) as Result;
    expect(urls().every((u) => u.searchParams.get("filter")!.includes('regionCode = "DE"'))).toBe(true);
    expect(r.results[0]!.items.map((i) => i.id)).toEqual([2]);
  });

  it("a failed lookup is a note on that term, never a thrown tool", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("geo service down"));
    const r = (await geoLookupTool.handler({ search: ["Atlantis"] })) as Result;
    expect(r.results[0]!.items).toEqual([]);
    expect(String(r.results[0]!.note)).toContain("failed");
  });
});

describe("plans: targeted places", () => {
  const li = (...ids: number[]) => ({ targeting: { geoTargeting: { targetedGeos: ids.map((i) => `networks/1111/geoTargets/${i}`) } } });

  it("refuses a place inside another targeted one, and one GAM cannot target", async () => {
    const f = await geoFindings(li(1, 3, 2), "1111");
    expect(f.problems).toHaveLength(2);
    expect(f.problems[0]).toContain("Essen (3) lies inside Hessen (1)");
    expect(f.problems[1]).toContain("Essen (2) cannot be targeted");
  });

  it("lets separate places and no geo targeting through", async () => {
    expect((await geoFindings(li(3, 5), "1111")).problems).toEqual([]);
    expect((await geoFindings({}, "1111")).problems).toEqual([]);
  });
});
