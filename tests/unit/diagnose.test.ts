import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));
// stubbed so tests don't depend on module-level cache warm-up order
vi.mock("../../src/gam/network-meta.js", () => ({
  networkMeta: vi.fn(async () => ({ timeZoneId: "Europe/Berlin" })),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { diagnoseLineItemTool, checkCreatives, summarizeTargeting, licaFlightEnded } = await import(
  "../../src/tools/diagnose.js"
);

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

function soapResponse(method: string, inner: string): Response {
  return new Response(
    `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${method}Response xmlns="ns"><rval>${inner}</rval></${method}Response></soap:Body></soap:Envelope>`,
    { status: 200 },
  );
}

const HEALTHY_LI = {
  name: "networks/1111/lineItems/42",
  displayName: "Test LI",
  order: "networks/1111/orders/7",
  orderDisplayName: "Test Order",
  lineItemType: "STANDARD",
  status: "DELIVERING",
  costType: "CPM",
  startTime: "2020-01-01T00:00:00+01:00",
  endTime: "2999-01-01T00:00:00+01:00",
  creativePlaceholders: [{ size: { width: 300, height: 250, sizeType: "PIXEL" } }],
  goal: { goalType: "LIFETIME", unitType: "IMPRESSIONS", units: "1000" },
  stats: { impressionsDelivered: "500" },
  deliveryIndicator: { expectedDeliveryPercentage: 50, actualDeliveryPercentage: 50 },
  targeting: { inventoryTargeting: { targetedAdUnits: [{ adUnit: "networks/1111/adUnits/9" }] } },
};

const ACTIVE_LICA =
  "<results><creativeId>77</creativeId><status>ACTIVE</status><sizes><width>300</width><height>250</height></sizes></results>";
const CREATIVE_77 = '<results xsi:type="ns:ImageCreative"><id>77</id><name>Banner</name><size><width>300</width><height>250</height></size></results>';

// fetch order is deterministic: restGet + soapCall both enqueue synchronously on
// the FIFO gamQueue (concurrency 1) → LI, order, LICAs, creatives, change-PQL
describe("gam_diagnose_line_item", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("healthy delivering item → HEALTHY with all core checks OK", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(HEALTHY_LI))
      .mockResolvedValueOnce(jsonResponse({ displayName: "Test Order", status: "APPROVED" }))
      .mockResolvedValueOnce(soapResponse("getLineItemCreativeAssociationsByStatement", ACTIVE_LICA))
      .mockResolvedValueOnce(soapResponse("getCreativesByStatement", CREATIVE_77))
      .mockResolvedValueOnce(soapResponse("select", "<columnTypes><labelName>Id</labelName></columnTypes>"));

    const result = (await diagnoseLineItemTool.handler({ line_item_id: "42" })) as {
      verdict: string;
      likely_causes: string[];
      checks_skipped?: string[];
      checks: Array<{ check: string; status: string; detail: string }>;
    };
    expect(result.verdict).toBe("HEALTHY");
    expect(result.likely_causes).toEqual([]);
    expect(result.checks_skipped).toBeUndefined(); // unrequested forecast is not lost confidence
    const byName = Object.fromEntries(result.checks.map((c) => [c.check, c.status]));
    expect(byName).toMatchObject({
      lifecycle: "OK",
      flight_window: "OK",
      order_state: "OK",
      creatives: "OK",
      creative_size_fit: "OK",
      targeting: "OK",
      pacing: "OK",
      recent_changes: "INFO",
      inventory_contention: "SKIPPED",
    });
  });

  it("paused item on a paused order with dead creatives → BROKEN, FAILs ordered before WARNs", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        jsonResponse({ ...HEALTHY_LI, status: "PAUSED", missingCreatives: true, startTime: "2999-06-01T00:00:00+01:00" }),
      )
      .mockResolvedValueOnce(jsonResponse({ displayName: "Test Order", status: "PAUSED" }))
      .mockResolvedValueOnce(
        soapResponse(
          "getLineItemCreativeAssociationsByStatement",
          "<results><creativeId>77</creativeId><status>INACTIVE</status></results>",
        ),
      )
      .mockResolvedValueOnce(soapResponse("getCreativesByStatement", CREATIVE_77))
      .mockResolvedValueOnce(soapResponse("select", ""));

    const result = (await diagnoseLineItemTool.handler({ line_item_id: "42" })) as {
      verdict: string;
      likely_causes: string[];
    };
    expect(result.verdict).toBe("BROKEN");
    // FAILs (lifecycle PAUSED, order, creatives) must come before the WARN (future start)
    expect(result.likely_causes[0]).toContain("PAUSED");
    expect(result.likely_causes.some((c) => c.includes("order"))).toBe(true);
    expect(result.likely_causes.some((c) => c.includes("inactive"))).toBe(true);
    expect(result.likely_causes.at(-1)).toContain("not started"); // the WARN is last
  });

  it("COMPLETED item with a past flight is NOT broken (but is flagged if it finished short)", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        jsonResponse({
          ...HEALTHY_LI,
          status: "COMPLETED",
          endTime: "2020-02-01T00:00:00+01:00",
          deliveryIndicator: undefined,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ displayName: "Test Order", status: "APPROVED" }))
      .mockResolvedValueOnce(soapResponse("getLineItemCreativeAssociationsByStatement", ACTIVE_LICA))
      .mockResolvedValueOnce(soapResponse("getCreativesByStatement", CREATIVE_77))
      .mockResolvedValueOnce(soapResponse("select", ""));

    const result = (await diagnoseLineItemTool.handler({ line_item_id: "42" })) as {
      verdict: string;
      checks: Array<{ check: string; status: string }>;
    };
    // the fixture completed at 50% of its goal: never BROKEN (nothing can be
    // fixed after the flight ends) but never silently healthy either
    expect(result.verdict).toBe("IMPAIRED");
    expect(result.checks.find((c) => c.check === "flight_window")?.status).toBe("INFO");
    expect(result.checks.find((c) => c.check === "pacing")?.status).toBe("WARN");
  });

  it("sub-fetch failures degrade to SKIPPED and surface in checks_skipped, never failing the diagnosis", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse(HEALTHY_LI))
      .mockResolvedValueOnce(jsonResponse({ displayName: "Test Order", status: "APPROVED" }))
      .mockResolvedValueOnce(soapResponse("getLineItemCreativeAssociationsByStatement", ACTIVE_LICA))
      .mockRejectedValueOnce(new Error("creative service down")) // creative join fails
      .mockRejectedValueOnce(new Error("pql down")); // change log fails

    const result = (await diagnoseLineItemTool.handler({ line_item_id: "42" })) as {
      verdict: string;
      checks_skipped?: string[];
      note?: string;
      checks: Array<{ check: string; status: string }>;
    };
    expect(result.verdict).toBe("HEALTHY");
    // join failure must NOT fabricate a size-fit FAIL — it's honestly unknown
    expect(result.checks.find((c) => c.check === "creative_size_fit")?.status).toBe("SKIPPED");
    expect(result.checks.find((c) => c.check === "recent_changes")?.status).toBe("SKIPPED");
    expect(result.checks_skipped).toEqual(["creative_size_fit", "recent_changes"]);
    expect(result.note).toContain("could not run");
  });
});

describe("checkCreatives", () => {
  it("flags expected sizes with no active creative; non-PIXEL size types never size-match", () => {
    const checks = checkCreatives(
      {
        creativePlaceholders: [
          { size: { width: 300, height: 250, sizeType: "PIXEL" } },
          { size: { width: 970, height: 250, sizeType: "PIXEL" } },
          { size: { width: 4, height: 1, sizeType: "ASPECT_RATIO" } },
          { size: { width: 1, height: 1, sizeType: "NATIVE" } },
        ],
      },
      [
        { status: "ACTIVE", effectiveSizes: ["300x250"] },
        { status: "INACTIVE", effectiveSizes: ["970x250"] },
      ],
    );
    const fit = checks.find((c) => c.check === "creative_size_fit")!;
    expect(fit.status).toBe("WARN");
    expect(fit.detail).toContain("970x250");
    expect(fit.detail).not.toContain("4x1");
    expect(fit.detail).not.toContain("1x1");
  });

  it("FAIL denominator counts only size-matched placeholders", () => {
    const checks = checkCreatives(
      {
        creativePlaceholders: [
          { size: { width: 300, height: 250, sizeType: "PIXEL" } },
          { size: { width: 1, height: 1, sizeType: "NATIVE" } }, // skipped — must not dilute the FAIL
        ],
      },
      [{ status: "ACTIVE", effectiveSizes: ["970x250"] }],
    );
    expect(checks.find((c) => c.check === "creative_size_fit")!.status).toBe("FAIL");
  });

  it("zero associations: INFO normally (programmatic/AdX), FAIL only when GAM flags missing creatives", () => {
    expect(checkCreatives({ missingCreatives: false }, [])[0]).toMatchObject({ check: "creatives", status: "INFO" });
    expect(checkCreatives({ missingCreatives: true }, [])[0]).toMatchObject({ check: "creatives", status: "FAIL" });
  });

  it("an ACTIVE association whose flight override ended does not count as servable", () => {
    const checks = checkCreatives(
      { creativePlaceholders: [{ size: { width: 300, height: 250, sizeType: "PIXEL" } }] },
      [{ status: "ACTIVE", effectiveSizes: ["300x250"], flightEnded: true }],
    );
    expect(checks[0]).toMatchObject({ check: "creatives", status: "FAIL" });
    expect(checks[0]!.detail).toContain("ENDED flight override");
  });

  it("size-fit is SKIPPED when the creative join failed instead of fabricating a FAIL", () => {
    const checks = checkCreatives(
      { creativePlaceholders: [{ size: { width: 300, height: 250, sizeType: "PIXEL" } }] },
      [{ status: "ACTIVE", effectiveSizes: [] }],
      { sizesKnown: false },
    );
    expect(checks.find((c) => c.check === "creative_size_fit")!.status).toBe("SKIPPED");
  });
});

describe("licaFlightEnded", () => {
  const now = new Date("2026-08-24T12:00:00Z");
  it("requires 24h past-due slack so timezone offsets can't mislabel live associations", () => {
    expect(licaFlightEnded("2026-08-20T10:00:00 Europe/Berlin", now)).toBe(true);
    expect(licaFlightEnded("2026-08-24T01:00:00 Europe/Berlin", now)).toBe(false); // within slack
    expect(licaFlightEnded(undefined, now)).toBe(false);
  });
});

describe("summarizeTargeting", () => {
  it("collapses arrays to counts without interpreting them", () => {
    expect(
      summarizeTargeting({
        inventoryTargeting: { targetedAdUnits: [{}, {}], excludedAdUnits: [] },
        geoTargeting: { targetedGeos: [{}] },
        frequencyCap: null,
      }),
    ).toEqual({
      inventoryTargeting: { targetedAdUnits: 2, excludedAdUnits: 0 },
      geoTargeting: { targetedGeos: 1 },
      frequencyCap: null,
    });
  });
});
