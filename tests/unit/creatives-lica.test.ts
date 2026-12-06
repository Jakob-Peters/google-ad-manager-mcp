import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { lineItemCreativesTool } = await import("../../src/tools/creatives-lica.js");

// REST (rev 20261203): networks/{n}/lineItems/{li}/creatives + networks/{n}/creatives + {lica}:preview
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const LICAS = {
  lineItemCreativeAssociations: [
    {
      name: "networks/1111/lineItems/42/creatives/100",
      creative: "networks/1111/creatives/100",
      status: "ACTIVE",
      sizes: [{ width: 970, height: 250, sizeType: "PIXEL" }],
      stats: { impressionsDelivered: "1000", clicksDelivered: "5", viewableImpressionsDelivered: "600" },
    },
    { name: "networks/1111/lineItems/42/creatives/200", creative: "networks/1111/creatives/200", status: "INACTIVE" },
  ],
};
const CREATIVES = {
  creatives: [
    {
      name: "networks/1111/creatives/100",
      displayName: "Banner A",
      advertiser: "networks/1111/companies/55",
      size: { width: 970, height: 250, sizeType: "PIXEL" },
      previewUrl: "https://preview/100",
      html5Creative: { destinationUrl: "https://dest" },
    },
    { name: "networks/1111/creatives/200", displayName: "Tag B", advertiser: "networks/1111/companies/55", thirdPartyCreative: { snippet: "<x>" } },
  ],
};

function route(preview: () => Response) {
  vi.mocked(fetch).mockImplementation(async (url) => {
    const u = String(url);
    if (u.includes(":preview")) return preview();
    if (u.includes("/lineItems/42/creatives")) return json(LICAS);
    if (u.includes("/creatives")) return json(CREATIVES);
    throw new Error(`unexpected ${u}`);
  });
}

describe("gam_line_item_creatives", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("joins LICAs with creative details (type from the populated *Creative detail field)", async () => {
    route(() => json({}));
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
      destinationUrl: "https://dest",
      delivered: { impressions: 1000, clicks: 5, viewableImpressions: 600 },
    });
    expect(result.creatives[1]).toMatchObject({ creativeId: 200, type: "ThirdPartyCreative", associationStatus: "INACTIVE" });
    // creative lookup is a name-OR join, not one call per creative
    const creativeCall = new URL(String(vi.mocked(fetch).mock.calls.map((c) => String(c[0])).find((u) => u.includes("/1111/creatives?"))!)).searchParams.get("filter")!;
    expect(creativeCall).toContain('name = "networks/1111/creatives/100"');
    expect(creativeCall).toContain('name = "networks/1111/creatives/200"');
  });

  it("fetches preview-on-page only for ACTIVE creatives when a site URL is given", async () => {
    route(() => json({ previews: [{ previewType: "STANDARD", onSitePreviewUrl: "https://www.example.com?google_preview=abc&lineItemId=42" }] }));
    const result = (await lineItemCreativesTool.handler({ line_item_id: "42", preview_site_url: "https://www.example.com" })) as {
      creatives: Array<{ previewOnPage?: string }>;
    };
    expect(result.creatives[0]!.previewOnPage).toContain("google_preview=abc");
    expect(result.creatives[1]!.previewOnPage).toBeUndefined(); // INACTIVE → no preview call
    const previews = vi.mocked(fetch).mock.calls.filter((c) => String(c[0]).includes(":preview"));
    expect(previews.length).toBe(1);
    expect(String(previews[0]![0])).toContain("networks/1111/lineItems/42/creatives/100:preview");
    expect(JSON.parse(String((previews[0]![1] as RequestInit).body))).toEqual({ siteUrl: "https://www.example.com" });
  });

  it("a failing preview call never fails the listing — and is reported", async () => {
    route(() => new Response("boom", { status: 400 }));
    const result = (await lineItemCreativesTool.handler({ line_item_id: "42", preview_site_url: "https://www.example.com" })) as {
      creatives: Array<{ previewOnPage?: string }>;
      note?: string;
    };
    expect(result.creatives.length).toBe(2);
    expect(result.creatives[0]!.previewOnPage).toBeUndefined();
    expect(result.note).toContain("preview-on-page lookup(s) failed");
  });
});
