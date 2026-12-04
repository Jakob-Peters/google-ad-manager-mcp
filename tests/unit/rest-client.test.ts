import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { restGet, restListAll, idFromResourceName } = await import("../../src/gam/rest/client.js");
const { GamError } = await import("../../src/gam/errors.js");

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("REST client", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("GETs with bearer auth and query params", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ displayName: "Test Network" }));
    const result = await restGet("networks/1111", "1111", { filter: 'displayName = "x"', pageSize: 2000 });
    const [url, init] = vi.mocked(fetch).mock.calls[0]!;
    const u = new URL(String(url));
    expect(u.pathname).toBe("/v1/networks/1111");
    expect(u.searchParams.get("filter")).toBe('displayName = "x"');
    expect(u.searchParams.get("pageSize")).toBe("1000"); // coerced to API max
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer test-token" });
    expect(result).toEqual({ displayName: "Test Network" });
  });

  it("translates REST error payloads into GamError with hint", async () => {
    vi.mocked(fetch).mockResolvedValue(
      jsonResponse({ error: { status: "PERMISSION_DENIED", message: "Caller does not have access" } }, 403),
    );
    const call = restGet("networks/1111/lineItems", "1111");
    await expect(call).rejects.toThrowError(GamError);
    await call.catch((e: InstanceType<typeof GamError>) => {
      expect(e.shape.type).toBe("PERMISSION");
      expect(e.shape.message).toContain("403");
    });
  });

  it("pages through list endpoints until maxItems or exhaustion", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({ lineItems: [{ n: 1 }, { n: 2 }], nextPageToken: "t2", totalSize: 3 }))
      .mockResolvedValueOnce(jsonResponse({ lineItems: [{ n: 3 }] }));
    const { items, totalSize, exhausted } = await restListAll("networks/1111/lineItems", "1111", "lineItems", {
      maxItems: 10,
    });
    expect(items).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
    expect(totalSize).toBe(3);
    expect(exhausted).toBe(true);
    // second call must carry the pageToken
    const secondUrl = new URL(String(vi.mocked(fetch).mock.calls[1]![0]));
    expect(secondUrl.searchParams.get("pageToken")).toBe("t2");
  });

  it("stops at maxItems and reports non-exhaustion", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ lineItems: [{ n: 1 }, { n: 2 }], nextPageToken: "more" }),
    );
    const { items, exhausted } = await restListAll("networks/1111/lineItems", "1111", "lineItems", { maxItems: 2 });
    expect(items.length).toBe(2);
    expect(exhausted).toBe(false);
  });

  it("sends skip only on the first page, never alongside a pageToken", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({ lineItems: [{ n: 1 }], nextPageToken: "t2" }))
      .mockResolvedValueOnce(jsonResponse({ lineItems: [{ n: 2 }] }));
    await restListAll("networks/1111/lineItems", "1111", "lineItems", { maxItems: 10, skip: 5 });
    const firstUrl = new URL(String(vi.mocked(fetch).mock.calls[0]![0]));
    const secondUrl = new URL(String(vi.mocked(fetch).mock.calls[1]![0]));
    expect(firstUrl.searchParams.get("skip")).toBe("5");
    expect(secondUrl.searchParams.get("skip")).toBeNull();
    expect(secondUrl.searchParams.get("pageToken")).toBe("t2");
  });

  it("extracts ids from resource names", () => {
    expect(idFromResourceName("networks/1111/adUnits/100003")).toBe("100003");
    expect(idFromResourceName(undefined)).toBeUndefined();
  });
});
