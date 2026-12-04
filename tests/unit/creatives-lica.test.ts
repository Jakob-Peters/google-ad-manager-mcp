import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { lineItemCreativesTool } = await import("../../src/tools/creatives-lica.js");

function soap(method: string, inner: string): string {
  return `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${method}Response xmlns="ns"><rval>${inner}</rval></${method}Response></soap:Body></soap:Envelope>`;
}

const LICAS = soap(
  "getLineItemCreativeAssociationsByStatement",
  "<totalResultSetSize>2</totalResultSetSize>" +
    "<results><lineItemId>42</lineItemId><creativeId>100</creativeId><status>ACTIVE</status><sizes><width>970</width><height>250</height></sizes></results>" +
    "<results><lineItemId>42</lineItemId><creativeId>200</creativeId><status>INACTIVE</status></results>",
);
const CREATIVES = soap(
  "getCreativesByStatement",
  "<totalResultSetSize>2</totalResultSetSize>" +
    '<results xsi:type="Html5Creative" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><id>100</id><name>Banner A</name><advertiserId>55</advertiserId><size><width>970</width><height>250</height></size><previewUrl>https://preview/100</previewUrl></results>' +
    '<results xsi:type="ThirdPartyCreative" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><id>200</id><name>Tag B</name><advertiserId>55</advertiserId></results>',
);
const PREVIEW = soap("getPreviewUrl", "https://www.example.com?google_preview=abc&#38;lineItemId=42");

describe("gam_line_item_creatives", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("joins LICAs with creative details (type from xsi:type attribute)", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(LICAS, { status: 200 }))
      .mockResolvedValueOnce(new Response(CREATIVES, { status: 200 }));
    const result = (await lineItemCreativesTool.handler({ line_item_id: "42" })) as {
      associationCount: number;
      creatives: Array<Record<string, unknown>>;
    };
    expect(result.associationCount).toBe(2);
    expect(result.creatives[0]).toMatchObject({
      creativeId: 100,
      name: "Banner A",
      type: "Html5Creative",
      creativeSize: "970x250",
      associationStatus: "ACTIVE",
      sizeOverrides: ["970x250"],
      previewUrl: "https://preview/100",
    });
    expect(result.creatives[1]).toMatchObject({ creativeId: 200, type: "ThirdPartyCreative", associationStatus: "INACTIVE" });
    // creative lookup used a numeric IN join
    const creativeQuery = String((vi.mocked(fetch).mock.calls[1]![1] as RequestInit).body);
    expect(creativeQuery).toContain("id IN (100, 200)");
  });

  it("fetches preview-on-page only for ACTIVE creatives when a site URL is given", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(LICAS, { status: 200 }))
      .mockResolvedValueOnce(new Response(CREATIVES, { status: 200 }))
      .mockResolvedValueOnce(new Response(PREVIEW, { status: 200 }));
    const result = (await lineItemCreativesTool.handler({ line_item_id: "42", preview_site_url: "https://www.example.com" })) as {
      creatives: Array<{ previewOnPage?: string }>;
    };
    expect(result.creatives[0]!.previewOnPage).toContain("google_preview=abc");
    expect(result.creatives[1]!.previewOnPage).toBeUndefined(); // INACTIVE → no preview call
    expect(vi.mocked(fetch).mock.calls.length).toBe(3); // exactly one preview call
    const previewBody = String((vi.mocked(fetch).mock.calls[2]![1] as RequestInit).body);
    expect(previewBody).toContain("<lineItemId>42</lineItemId><creativeId>100</creativeId><siteUrl>https://www.example.com</siteUrl>");
  });

  it("a failing preview call never fails the listing", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(LICAS, { status: 200 }))
      .mockResolvedValueOnce(new Response(CREATIVES, { status: 200 }))
      .mockResolvedValueOnce(new Response("boom", { status: 400 }));
    const result = (await lineItemCreativesTool.handler({ line_item_id: "42", preview_site_url: "https://www.example.com" })) as {
      creatives: Array<{ previewOnPage?: string }>;
    };
    expect(result.creatives.length).toBe(2);
    expect(result.creatives[0]!.previewOnPage).toBeUndefined();
  });
});
