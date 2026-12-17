import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));
// stubbed so tests don't depend on module-level cache warm-up order
vi.mock("../../src/gam/network-meta.js", async (original) => ({
  ...(await original<typeof import("../../src/gam/network-meta.js")>()),
  networkMeta: vi.fn(async () => ({ timeZoneId: "Europe/Berlin" })),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { diagnoseLineItemTool, checkCreatives, summarizeTargeting, licaFlightEnded } = await import(
  "../../src/tools/diagnose.js"
);

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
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

// LICAs + creatives are REST since rev 20261203; the change log too since 20261215.
const ACTIVE_LICA = {
  lineItemCreativeAssociations: [
    { name: "networks/1111/lineItems/42/creatives/77", creative: "networks/1111/creatives/77", status: "ACTIVE", sizes: [{ width: 300, height: 250, sizeType: "PIXEL" }] },
  ],
};
const CREATIVE_77 = {
  creatives: [{ name: "networks/1111/creatives/77", displayName: "Banner", size: { width: 300, height: 250, sizeType: "PIXEL" }, imageCreative: {} }],
};

type Reply = unknown | Error;
/** Routes by URL so the mock never depends on queue/enqueue order. An Error value rejects. */
function route(r: { li: Reply; order: Reply; licas: Reply; creatives: Reply; changes: Reply }) {
  vi.mocked(fetch).mockImplementation(async (input) => {
    const u = String(input);
    const pick = (v: Reply) => (v instanceof Error ? Promise.reject(v) : Promise.resolve(v instanceof Response ? v : jsonResponse(v)));
    if (u.includes("/changeEvents")) return pick(r.changes);
    if (u.includes("/lineItems/42/creatives")) return pick(r.licas);
    if (u.includes("/1111/creatives")) return pick(r.creatives);
    if (u.includes("/orders/7")) return pick(r.order);
    if (u.includes("/lineItems/42")) return pick(r.li);
    throw new Error(`unexpected ${u}`);
  });
}

describe("gam_diagnose_line_item", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("healthy delivering item → HEALTHY with all core checks OK", async () => {
    route({ li: HEALTHY_LI, order: { displayName: "Test Order", status: "APPROVED" }, licas: ACTIVE_LICA, creatives: CREATIVE_77, changes: {} });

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
    route({
      li: { ...HEALTHY_LI, status: "PAUSED", missingCreatives: true, targeting: undefined },
      order: { displayName: "Test Order", status: "PAUSED" },
      licas: { lineItemCreativeAssociations: [{ creative: "networks/1111/creatives/77", status: "INACTIVE" }] },
      creatives: CREATIVE_77,
      changes: {},
    });

    const result = (await diagnoseLineItemTool.handler({ line_item_id: "42" })) as {
      verdict: string;
      likely_causes: string[];
    };
    expect(result.verdict).toBe("BROKEN");
    // FAILs (lifecycle PAUSED, order, creatives) must come before the WARN (no targeting)
    expect(result.likely_causes[0]).toContain("PAUSED");
    expect(result.likely_causes.some((c) => c.includes("order"))).toBe(true);
    expect(result.likely_causes.some((c) => c.includes("inactive"))).toBe(true);
    expect(result.likely_causes.at(-1)).toContain("no targeting"); // the WARN is last
  });

  it("a flight that has not started yet is HEALTHY when nothing else is wrong", async () => {
    route({
      li: { ...HEALTHY_LI, status: "READY", startTime: "2998-01-01T00:00:00+01:00", stats: {}, deliveryIndicator: undefined },
      order: { displayName: "Test Order", status: "APPROVED" },
      licas: ACTIVE_LICA,
      creatives: CREATIVE_77,
      changes: {},
    });

    const result = (await diagnoseLineItemTool.handler({ line_item_id: "42" })) as {
      verdict: string;
      likely_causes: string[];
      checks: Array<{ check: string; status: string; detail: string }>;
    };
    expect(result.verdict).toBe("HEALTHY");
    expect(result.likely_causes).toEqual([]);
    expect(result.checks.find((c) => c.check === "flight_window")).toMatchObject({
      status: "INFO",
      detail: "flight has not started yet — starts 2998-01-01", // the day in network time
    });
  });

  it("COMPLETED item with a past flight is NOT broken (but is flagged if it finished short)", async () => {
    route({
      li: { ...HEALTHY_LI, status: "COMPLETED", endTime: "2020-02-01T00:00:00+01:00", deliveryIndicator: undefined },
      order: { displayName: "Test Order", status: "APPROVED" },
      licas: ACTIVE_LICA,
      creatives: CREATIVE_77,
      changes: {},
    });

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
    route({
      li: HEALTHY_LI,
      order: { displayName: "Test Order", status: "APPROVED" },
      licas: ACTIVE_LICA,
      creatives: new Error("creative service down"), // creative join fails
      changes: new Error("change log down"), // change log fails
    });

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
