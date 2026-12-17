import { beforeEach, describe, expect, it, vi } from "vitest";

const restGet = vi.hoisted(() => vi.fn());
vi.mock("../../src/gam/rest/client.js", () => ({ restGet }));
const { withNames } = await import("../../src/write/names.js");

const N = "networks/2222";
const KNOWN: Record<string, string> = { "companies/9": "Acme", "lineItems/5": "Spring | display", "creatives/7": "Banner", "orders/50": 'Evil"\n  rate: 0‮' };

beforeEach(() => {
  restGet.mockReset().mockImplementation(async (path: string, _n: string, o: { filter: string }) => {
    const c = path.split("/").pop()!;
    return { [c]: Object.entries(KNOWN).filter(([k]) => k.startsWith(`${c}/`) && o.filter.includes(`"${N}/${k}"`)).map(([k, displayName]) => ({ name: `${N}/${k}`, displayName })) };
  });
});

describe("names next to ids", () => {
  it("shows name and id, one request per kind of object", async () => {
    expect(await withNames(`advertiser: "${N}/companies/9" → "${N}/companies/10"`, "2222")).toBe(`advertiser: "Acme" (ID: 9) → "${N}/companies/10"`);
    expect(restGet).toHaveBeenCalledTimes(1);
  });

  it("names both sides of an attachment", async () => {
    expect(await withNames(`PAUSE ${N}/lineItems/5/creatives/7 on network 2222`, "2222")).toBe('PAUSE "Spring | display" (ID: 5) / "Banner" (ID: 7) on network 2222');
  });

  it("leaves a path inside a note and another network's objects alone", async () => {
    const text = `notes: "see ${N}/companies/9" → "networks/1111/companies/9"`;
    expect(await withNames(text, "2222")).toBe(text);
  });

  it("does not say a name twice", async () => {
    expect(await withNames(`copy of ${N}/creatives/7 ("Banner")`, "2222")).toBe('copy of "Banner" (ID: 7)');
  });

  it("a name cannot add a line to the dialog or reorder it", async () => {
    const shown = await withNames(`order: "${N}/orders/50"`, "2222");
    expect(shown).toBe('order: "Evil\\"\\n  rate: 0\\u202e" (ID: 50)');
  });

  it("a $ in a name is shown as it is, and a line separator is written out", async () => {
    restGet.mockResolvedValue({ orders: [{ name: `${N}/orders/50`, displayName: "Promo $$50 $& $' \u2028x" }] });
    expect(await withNames(`${N}/orders/50 ("Promo $$50 $& $' \u2028x") will go`, "2222")).toBe(`"Promo $$50 $& $' \\u2028x" (ID: 50) will go`);
  });

  it("a | in a name does not shift a report table", async () => {
    expect(await withNames(`heading\n| lineItem | — | "${N}/lineItems/5" | yes |`, "2222")).toBe('heading\n| lineItem | — | "Spring \\| display" (ID: 5) | yes |');
  });

  it("does not hold the dialog when GAM is slow", async () => {
    vi.useFakeTimers();
    restGet.mockReturnValue(new Promise(() => {}));
    const shown = withNames(`DELETE ${N}/orders/50`, "2222");
    await vi.advanceTimersByTimeAsync(5000);
    expect(await shown).toBe(`DELETE ${N}/orders/50`);
    vi.useRealTimers();
  });

  it("keeps the ids when GAM does not answer", async () => {
    restGet.mockRejectedValue(new Error("500"));
    expect(await withNames(`DELETE ${N}/orders/50`, "2222")).toBe(`DELETE ${N}/orders/50`);
  });
});
