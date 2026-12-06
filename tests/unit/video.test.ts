import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { videoContentTool, cmsMetadataTool, adRulesTool, taxonomyCategoriesTool } = await import("../../src/tools/video.js");

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const url = (i = 0) => decodeURIComponent(String(vi.mocked(fetch).mock.calls[i]![0])).replace(/\+/g, " ");

describe("gam_video_content", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("shapes content with ingest status, CMS source and attached bundle/metadata ids", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        content: [
          {
            name: "networks/1111/content/339",
            displayName: "Sample news clip",
            status: "ACTIVE",
            contentStatusSource: "CMS",
            duration: "87s",
            hlsIngestStatus: "SUCCESS",
            cmsSources: [{ cmsContentId: "abc", contentSourceDisplayName: "News site" }],
            contentBundles: ["networks/1111/contentBundles/7"],
            cmsMetadataValues: ["networks/1111/cmsMetadataValues/110001"],
          },
        ],
        totalSize: 38809,
      }),
    );
    const result = (await videoContentTool.handler({ status: "ACTIVE" })) as { items: Array<Record<string, unknown>>; total?: number };
    expect(url()).toContain('status = "ACTIVE"');
    expect(result.items[0]).toMatchObject({
      id: "339",
      name: "Sample news clip",
      duration: "87s",
      cmsSources: ["News site"],
      contentBundleIds: ["7"],
      cmsMetadataValueIds: ["110001"],
    });
    expect(result.total).toBe(38809);
  });

  it("switches resource per kind and drops the status filter for labels", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ contentLabels: [{ name: "networks/1111/contentLabels/3", displayName: "Sensitive" }] }));
    const result = (await videoContentTool.handler({ kind: "labels", status: "ACTIVE" })) as { items: Array<Record<string, unknown>>; kind: string };
    expect(url()).toContain("/contentLabels");
    expect(url()).not.toContain("status =");
    expect(result.items[0]).toMatchObject({ id: "3", name: "Sensitive" });
    expect(result.kind).toBe("labels");
  });
});

describe("gam_cms_metadata", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("filters values by parent key resource name", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ cmsMetadataValues: [{ name: "networks/1111/cmsMetadataValues/9", displayName: "news", status: "ACTIVE", key: "networks/1111/cmsMetadataKeys/120001" }] }),
    );
    const result = (await cmsMetadataTool.handler({ kind: "values", key_id: "120001" })) as { items: Array<Record<string, unknown>> };
    expect(url()).toContain('key = "networks/1111/cmsMetadataKeys/120001"');
    expect(result.items[0]).toMatchObject({ id: "9", name: "news", keyId: "120001" });
  });
});

describe("gam_ad_rules", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("summarizes break positions and unlimited flights on rules", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        adRules: [
          {
            name: "networks/1111/adRules/130001",
            displayName: "DEFAULT_AD_RULE",
            status: "ACTIVE",
            priority: 6,
            startTime: "2021-03-09T19:57:52Z",
            endTimeUnlimited: true,
            frequencyCapBehavior: "TURN_OFF",
            preroll: { slotBehavior: "ALWAYS_SHOW" },
            midrolls: [{ slotBehavior: "ALWAYS_SHOW" }, { slotBehavior: "DEFER" }],
            postroll: { slotBehavior: "NEVER_SHOW" },
          },
        ],
        totalSize: 9,
      }),
    );
    const result = (await adRulesTool.handler({})) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]).toMatchObject({
      id: "130001",
      priority: 6,
      endTimeUnlimited: true,
      breaks: { preroll: "ALWAYS_SHOW", midrolls: ["ALWAYS_SHOW", "DEFER"], postroll: "NEVER_SHOW" },
    });
    expect(result.items[0]!.endTime).toBeUndefined();
  });

  it("shapes ad spots with duration bounds and allowed line item types", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({ adSpots: [{ name: "networks/1111/adSpots/4", displayName: "Preroll pod", maxAds: 3, maxDuration: "90s", minAdDuration: "5s", maxAdDuration: "30s", flexible: true, allowedLineItemTypes: ["STANDARD"] }] }),
    );
    const result = (await adRulesTool.handler({ kind: "spots" })) as { items: Array<Record<string, unknown>> };
    expect(url()).toContain("/adSpots");
    expect(result.items[0]).toMatchObject({ maxAds: 3, adDuration: { min: "5s", max: "30s" }, flexible: true, allowedLineItemTypes: ["STANDARD"] });
  });
});

describe("gam_taxonomy_categories", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("renders the full ancestor path", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      json({
        taxonomyCategories: [
          {
            name: "networks/1111/taxonomyCategories/1000496",
            taxonomyCategoryId: "1000496",
            displayName: "Business News Radio",
            parentTaxonomyCategoryId: "1000495",
            ancestorNames: ["Interest", "Music and Audio", "Talk Radio"],
            taxonomyType: "TAXONOMY_IAB_AUDIENCE_1_1",
          },
        ],
        totalSize: 23,
      }),
    );
    const result = (await taxonomyCategoriesTool.handler({ search: "News" })) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]).toMatchObject({
      id: "1000496",
      path: "Interest > Music and Audio > Talk Radio > Business News Radio",
      groupingOnly: false,
    });
  });
});
