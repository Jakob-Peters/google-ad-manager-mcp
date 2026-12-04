import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { defineRestListTool } = await import("../../src/tools/rest-list.js");
const { cond } = await import("../../src/gam/rest/filter.js");

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

interface RawBrowser { name?: string; displayName?: string; majorVersion?: string }

const tool = defineRestListTool<RawBrowser, { id?: string; name?: string }>({
  name: "test_browsers",
  description: "test",
  resource: "browsers",
  defaultLimit: 50,
  inputSchema: { search: z.string().optional() },
  filter: (ctx) => (ctx.args.search ? cond("displayName", "=", ctx.args.search as string) : undefined),
  row: (raw) => ({ id: raw.name?.split("/").pop(), name: raw.displayName }),
});

describe("defineRestListTool — paging invariant", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("fetches EXACTLY limit (never limit+1) so the page token cannot skip a row", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        browsers: [
          { name: "networks/1111/browsers/1", displayName: "Chrome" },
          { name: "networks/1111/browsers/2", displayName: "Safari" },
        ],
        nextPageToken: "tok2",
        totalSize: 9,
      }),
    );
    const result = (await tool.handler({ limit: 2 })) as {
      items: unknown[]; truncated: boolean; next_page_token?: string; total?: number;
    };
    const url = String(vi.mocked(fetch).mock.calls[0]![0]);
    expect(url).toContain("pageSize=2");
    expect(url).not.toContain("pageSize=3");
    // every fetched row is shown, and the token sits right after the last one
    expect(result.items).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(result.next_page_token).toBe("tok2");
    expect(result.total).toBe(9);
  });

  it("reports completion honestly when upstream is exhausted", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ browsers: [{ name: "networks/1111/browsers/1", displayName: "Chrome" }], totalSize: 1 }),
    );
    const result = (await tool.handler({})) as { truncated: boolean; next_page_token?: string };
    expect(result.truncated).toBe(false);
    expect(result.next_page_token).toBeUndefined();
  });

  it("routes tool filters through the builder (escaped, never interpolated)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ browsers: [], totalSize: 0 }));
    await tool.handler({ search: 'Chr"ome' });
    const url = decodeURIComponent(String(vi.mocked(fetch).mock.calls[0]![0])).replace(/\+/g, " ");
    expect(url).toContain('displayName = "Chr\\"ome"');
  });

  it("client-side filters drop rows without moving the cursor, suppress total, and warn", async () => {
    const filtered = defineRestListTool<RawBrowser, { name?: string }>({
      name: "test_filtered",
      description: "test",
      resource: "browsers",
      postFilter: (row) => row.name === "Chrome",
      postFilterLabel: "browser filter",
      row: (raw) => ({ name: raw.displayName }),
    });
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        browsers: [
          { name: "networks/1111/browsers/1", displayName: "Chrome" },
          { name: "networks/1111/browsers/2", displayName: "Safari" },
        ],
        nextPageToken: "tok2",
        totalSize: 9,
      }),
    );
    const result = (await filtered.handler({ limit: 2 })) as {
      items: unknown[]; total?: number; note?: string; next_page_token?: string;
    };
    expect(result.items).toHaveLength(1);
    expect(result.total).toBeUndefined(); // upstream total describes the unfiltered set
    expect(result.note).toContain("browser filter");
    expect(result.next_page_token).toBe("tok2");
  });

  it("derives the resource per call for kind-style catalog tools", async () => {
    const catalog = defineRestListTool<RawBrowser, { name?: string }>({
      name: "test_catalog",
      description: "test",
      inputSchema: { kind: z.enum(["browsers", "operatingSystems"]) },
      resource: (ctx) => ctx.args.kind as string,
      row: (raw) => ({ name: raw.displayName }),
    });
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ operatingSystems: [{ displayName: "iOS" }], totalSize: 1 }));
    const result = (await catalog.handler({ kind: "operatingSystems" })) as { items: Array<{ name?: string }> };
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain("/operatingSystems");
    expect(result.items[0]!.name).toBe("iOS");
  });

  it("passes page_token upstream — without this, page 2 silently re-returns page 1", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ browsers: [], totalSize: 0 }));
    await tool.handler({ page_token: "tok2" });
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain("pageToken=tok2");
  });

  it("a spec-supplied $fields mask replaces the default (needed for :search verbs with no totalSize)", async () => {
    const masked = defineRestListTool<RawBrowser, { name?: string }>({
      name: "test_masked",
      description: "test",
      resource: "browsers",
      params: () => ({ $fields: "nextPageToken,browsers" }),
      row: (raw) => ({ name: raw.displayName }),
    });
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ browsers: [] }));
    await masked.handler({});
    const url = decodeURIComponent(String(vi.mocked(fetch).mock.calls[0]![0]));
    expect(url).toContain("$fields=nextPageToken,browsers");
    expect(url).not.toContain("totalSize");
  });

  it("accumulates across pages when the first page is short but a token remains", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({ browsers: [{ name: "networks/1111/browsers/1", displayName: "Chrome" }], nextPageToken: "t2" }))
      .mockResolvedValueOnce(jsonResponse({ browsers: [{ name: "networks/1111/browsers/2", displayName: "Safari" }], totalSize: 2 }));
    const result = (await tool.handler({ limit: 2 })) as { items: unknown[]; truncated: boolean };
    expect(result.items).toHaveLength(2);
    // second request asks only for the remainder
    expect(String(vi.mocked(fetch).mock.calls[1]![0])).toContain("pageSize=1");
    expect(result.truncated).toBe(false);
  });

  it("an empty page WITH a token is not exhaustion (AIP-158) — the cursor survives", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ browsers: [], nextPageToken: "t2" }));
    const result = (await tool.handler({ limit: 5 })) as { truncated: boolean; next_page_token?: string };
    expect(result.next_page_token).toBe("t2");
    expect(result.truncated).toBe(true);
  });

  it("says so when an input cannot be honoured instead of answering a different question", async () => {
    const ignoring = defineRestListTool<RawBrowser, { name?: string }>({
      name: "test_ignoring",
      description: "test",
      resource: "browsers",
      inputSchema: { search: z.string().optional() },
      ignoredInputs: (ctx) => (ctx.args.search ? ["search (this resource has no display name)"] : []),
      row: (raw) => ({ name: raw.displayName }),
    });
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ browsers: [{ displayName: "Chrome" }], totalSize: 1 }));
    const result = (await ignoring.handler({ search: "anything" })) as { note?: string };
    expect(result.note).toContain("IGNORED");
  });

  it("extra() can never overwrite the paging envelope", async () => {
    const sneaky = defineRestListTool<RawBrowser, { name?: string }>({
      name: "test_sneaky",
      description: "test",
      resource: "browsers",
      extra: () => ({ truncated: false, items: [], total: 999 }),
      row: (raw) => ({ name: raw.displayName }),
    });
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ browsers: [{ displayName: "Chrome" }], nextPageToken: "t2", totalSize: 7 }),
    );
    const result = (await sneaky.handler({ limit: 1 })) as { truncated: boolean; total?: number; items: unknown[] };
    expect(result.truncated).toBe(true);
    expect(result.total).toBe(7);
    expect(result.items).toHaveLength(1);
  });
});
