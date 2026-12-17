import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
  // the ads.txt tool downloads GAM's export server-side; default to a failure
  // so the URL-only degradation path is what the existing assertions cover
  downloadGamExport: vi.fn(async () => ({ error: "download disabled in unit tests" })),
  exportApiUrl: (u: string) => u,
}));
vi.mock("../../src/gam/network-meta.js", async (original) => ({
  ...(await original<typeof import("../../src/gam/network-meta.js")>()),
  networkMeta: vi.fn(async () => ({ timeZoneId: "Europe/Berlin" })),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { adsTxtDiagnosticsTool, creativeTemplatesTool } = await import("../../src/tools/misc-inventory.js");
const { diagnoseOrderTool } = await import("../../src/tools/diagnose.js");

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

function soapResponse(method: string, inner: string): Response {
  return new Response(
    `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${method}Response xmlns="ns"><rval>${inner}</rval></${method}Response></soap:Body></soap:Envelope>`,
    { status: 200 },
  );
}

describe("gam_ads_txt_diagnostics", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("returns the download URL from the single-op service", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      soapResponse("getMcmSupplyChainDiagnosticsDownloadUrl", "https://storage.googleapis.com/x.csv"),
    );
    const result = (await adsTxtDiagnosticsTool.handler({})) as Record<string, unknown>;
    expect(result.downloadUrl).toBe("https://storage.googleapis.com/x.csv");
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain("AdsTxtService");
  });
});

describe("gam_creative_templates", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("lists templates with variable kinds; single get includes the snippet", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({
        creativeTemplates: [
          {
            name: "networks/1111/creativeTemplates/12345",
            displayName: "Takeover",
            type: "CUSTOM",
            status: "ACTIVE",
            variables: [
              { uniqueDisplayName: "ClickUrl", required: true, urlVariable: {} },
              { uniqueDisplayName: "Asset", assetVariable: {} },
            ],
          },
        ],
        totalSize: 1,
      }),
    );
    const list = (await creativeTemplatesTool.handler({ type: "CUSTOM" })) as { items: Array<Record<string, unknown>> };
    expect(list.items[0]).toMatchObject({ id: "12345", name: "Takeover", type: "CUSTOM" });
    expect(list.items[0]!.variables).toEqual([
      { uniqueName: "ClickUrl", label: undefined, kind: "URL", required: true },
      { uniqueName: "Asset", label: undefined, kind: "ASSET", required: false },
    ]);
    expect(list.items[0]!.snippet).toBeUndefined();

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ name: "networks/1111/creativeTemplates/12345", displayName: "Takeover", snippet: "<div>%%CLICK%%</div>", variables: [] }),
    );
    const one = (await creativeTemplatesTool.handler({ template_id: "12345" })) as { template: Record<string, unknown> };
    expect(one.template.snippet).toBe("<div>%%CLICK%%</div>");
  });
});

describe("gam_diagnose_order", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  const LI = (name: string, indicator?: { expectedDeliveryPercentage: number; actualDeliveryPercentage: number }, missing = false) => ({
    name: `networks/1111/lineItems/${name}`,
    displayName: name,
    status: "DELIVERING",
    goal: { goalType: "LIFETIME", unitType: "IMPRESSIONS", units: "1000" },
    stats: { impressionsDelivered: "100" },
    deliveryIndicator: indicator,
    missingCreatives: missing,
  });

  it("summarizes pacing verdicts, surfaces problem items, resolves change users", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({ displayName: "Campaign X", status: "APPROVED" })) // order
      .mockResolvedValueOnce(
        jsonResponse({
          lineItems: [
            LI("li-ok", { expectedDeliveryPercentage: 50, actualDeliveryPercentage: 50 }),
            LI("li-risk", { expectedDeliveryPercentage: 50, actualDeliveryPercentage: 10 }, true),
          ],
          totalSize: 2,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ changeEvents: [{ name: "networks/1111/changeEvents/c1", changeTime: "2026-08-24T07:00:00Z", operationType: "UPDATE", user: "networks/1111/users/9" }] }),
      )
      .mockResolvedValueOnce(jsonResponse({ users: [{ name: "networks/1111/users/9", displayName: "Alice" }] }));

    const result = (await diagnoseOrderTool.handler({ order_id: "4001" })) as {
      verdict: string;
      likely_causes: string[];
      problemLineItems?: Array<Record<string, unknown>>;
      checks: Array<{ check: string; status: string; detail: string }>;
    };
    expect(result.verdict).toBe("IMPAIRED"); // AT_RISK item + missing creatives = warnings, not broken
    expect(result.likely_causes.some((c) => c.includes("AT_RISK") || c.includes("BEHIND"))).toBe(true);
    expect(result.problemLineItems![0]).toMatchObject({ name: "li-risk", verdict: "AT_RISK", missingCreatives: true });
    expect(result.checks.find((c) => c.check === "recent_changes")?.detail).toContain("Alice at 2026-08-24T09:00:00 Europe/Berlin");
  });

  it("names running line items behind pace next to ones that finished short", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({ displayName: "Campaign X", status: "APPROVED" }))
      .mockResolvedValueOnce(
        jsonResponse({
          lineItems: [LI("li-risk", { expectedDeliveryPercentage: 50, actualDeliveryPercentage: 10 }), { ...LI("li-short"), status: "COMPLETED" }],
          totalSize: 2,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({}));
    const result = (await diagnoseOrderTool.handler({ order_id: "4001" })) as { likely_causes: string[] };
    expect(result.likely_causes[0]).toBe("of 2 line item(s): 1 BEHIND or AT_RISK, 1 finished BELOW goal (UNDER_DELIVERED)");
  });

  it("all line items blocked (paused/draft) → IMPAIRED, never HEALTHY", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({ displayName: "Campaign X", status: "APPROVED" }))
      .mockResolvedValueOnce(
        jsonResponse({
          lineItems: [
            { name: "networks/1111/lineItems/a", displayName: "a", status: "PAUSED", goal: { goalType: "LIFETIME", unitType: "IMPRESSIONS", units: "10" } },
            { name: "networks/1111/lineItems/b", displayName: "b", status: "DRAFT", goal: { goalType: "LIFETIME", unitType: "IMPRESSIONS", units: "10" } },
          ],
          totalSize: 2,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({}));
    const result = (await diagnoseOrderTool.handler({ order_id: "4001" })) as { verdict: string; likely_causes: string[] };
    expect(result.verdict).toBe("IMPAIRED");
    expect(result.likely_causes[0]).toContain("blocked states");
  });

  it("archived line items are excluded from pacing analysis", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({ displayName: "Campaign X", status: "APPROVED" }))
      .mockResolvedValueOnce(
        jsonResponse({
          lineItems: [
            { name: "networks/1111/lineItems/live", displayName: "live", status: "DELIVERING", goal: { goalType: "LIFETIME", unitType: "IMPRESSIONS", units: "1000" }, stats: { impressionsDelivered: "500" }, deliveryIndicator: { expectedDeliveryPercentage: 50, actualDeliveryPercentage: 50 } },
            { name: "networks/1111/lineItems/old", displayName: "old", status: "PAUSED", archived: true, missingCreatives: true },
          ],
          totalSize: 2,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({}));
    const result = (await diagnoseOrderTool.handler({ order_id: "4001" })) as {
      verdict: string;
      problemLineItems?: unknown[];
      checks: Array<{ check: string; detail: string }>;
    };
    expect(result.verdict).toBe("HEALTHY"); // the archived paused item must not poison the verdict
    expect(result.problemLineItems).toBeUndefined();
    expect(result.checks.some((c) => c.detail.includes("archived line item"))).toBe(true);
  });

  it("paused order → BROKEN regardless of line items", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({ displayName: "Campaign X", status: "PAUSED" }))
      .mockResolvedValueOnce(jsonResponse({ lineItems: [], totalSize: 0 }))
      .mockResolvedValueOnce(jsonResponse({}));
    const result = (await diagnoseOrderTool.handler({ order_id: "4001" })) as { verdict: string; likely_causes: string[] };
    expect(result.verdict).toBe("BROKEN");
    expect(result.likely_causes[0]).toContain("paused");
  });
});
