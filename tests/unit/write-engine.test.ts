import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";
process.env.GAM_TEST_NETWORK_CODE = "2222";

const { plan, apply, planRevert, summarize } = await import("../../src/write/engine.js");
const { planBooking } = await import("../../src/write/booking.js");
const { assertWritableNetwork, writesEnabled } = await import("../../src/write/config.js");
const { holds, diff } = await import("../../src/write/diff.js");

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const yes = async () => true;
const no = async () => false;

const ORDER = {
  name: "networks/2222/orders/50",
  displayName: "Spring campaign",
  notes: "old notes",
  advertiser: "networks/2222/companies/9",
  trafficker: "networks/2222/users/1",
  status: "DRAFT",
  updateTime: "2026-12-01T00:00:00Z",
};

function calls() {
  return vi.mocked(fetch).mock.calls.map(([url, init]) => `${(init as RequestInit | undefined)?.method ?? "GET"} ${String(url).replace("https://admanager.googleapis.com/v1/", "")}`);
}

describe("write guardrails: the switches", () => {
  afterEach(() => {
    delete process.env.GAM_WRITE_ENABLED;
    delete process.env.GAM_WRITE_NETWORKS;
    delete process.env.GAM_WRITE_ALLOW_PRODUCTION;
  });

  it("is off by default, and off means no write tools are registered", async () => {
    expect(writesEnabled()).toBe(false);
    const { createGamMcpServer } = await import("../../src/mcp-factory.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([createGamMcpServer().connect(a), client.connect(b)]);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.some((n) => n.startsWith("gam_write"))).toBe(false);
  });

  it("allows only the test network by default", () => {
    process.env.GAM_WRITE_ENABLED = "true";
    expect(() => assertWritableNetwork("2222")).not.toThrow();
    expect(() => assertWritableNetwork("1111")).toThrow(/not in GAM_WRITE_NETWORKS/);
  });

  it("needs BOTH switches for production", () => {
    process.env.GAM_WRITE_ENABLED = "true";
    process.env.GAM_WRITE_NETWORKS = "1111,2222";
    expect(() => assertWritableNetwork("1111")).toThrow(/GAM_WRITE_ALLOW_PRODUCTION/);
    process.env.GAM_WRITE_ALLOW_PRODUCTION = "true";
    expect(() => assertWritableNetwork("1111")).not.toThrow();
  });

  it("refuses on Vercel, where the rollback log would not survive", () => {
    process.env.GAM_WRITE_ENABLED = "true";
    process.env.VERCEL = "1";
    try {
      expect(writesEnabled()).toBe(false);
    } finally {
      delete process.env.VERCEL;
    }
  });
});

describe("write flow: plan → confirm → drift check → apply → verify → revert", () => {
  beforeEach(() => {
    process.env.GAM_WRITE_ENABLED = "true";
    process.env.GAM_WRITE_LOG = join(mkdtempSync(join(tmpdir(), "gamw-")), "log.jsonl");
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GAM_WRITE_ENABLED;
  });

  it("plans without sending anything but a read, and logs the snapshot", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "new notes" } });
    expect(calls()).toEqual(["GET networks/2222/orders/50"]);
    expect(p.diff).toEqual([{ field: "notes", before: "old notes", after: "new notes" }]);
    expect(p.calls[0]).toMatchObject({ method: "POST", path: "networks/2222/orders:batchUpdate" });
    const log = readFileSync(process.env.GAM_WRITE_LOG!, "utf-8");
    expect(log).toContain('"kind":"plan"');
    expect(log).toContain("old notes");
  });

  it("rejects output-only and immutable fields before anything runs", async () => {
    vi.mocked(fetch).mockImplementation(async () => ok({ ...ORDER, name: "networks/2222/lineItems/7", order: "networks/2222/orders/50" }));
    await expect(plan({ entity: "line_item", operation: "update", networkCode: "2222", id: "7", fields: { status: "PAUSED" } })).rejects.toThrow(/output only/);
    await expect(plan({ entity: "line_item", operation: "update", networkCode: "2222", id: "7", fields: { order: "x" } })).rejects.toThrow(/immutable/);
    await expect(plan({ entity: "line_item", operation: "update", networkCode: "2222", id: "7", fields: { endTime: "2027-01-01T00:00:00Z" } })).rejects.toThrow(/endTime: output only, GAM sets it; write targetEndTime instead/);
  });

  it("applies after a yes, sends only the planned field, and verifies the read-back", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "new notes" } });
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok(ORDER)) // drift check
      .mockResolvedValueOnce(ok({ orders: [{ ...ORDER, notes: "new notes" }] })) // batchUpdate
      .mockResolvedValueOnce(ok({ ...ORDER, notes: "new notes", updateTime: "2026-12-02T00:00:00Z" })); // read-back
    const change = await apply(p.id, yes);
    const body = JSON.parse(String((vi.mocked(fetch).mock.calls[2]![1] as RequestInit).body));
    expect(body.requests[0].updateMask).toBe("notes");
    expect(change.verification).toEqual({ matched: true, mismatches: [], unexpected: [] });
  });

  it("sends nothing when the user says no", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "x" } });
    await expect(apply(p.id, no)).rejects.toThrow(/not confirmed/);
    expect(calls()).toEqual(["GET networks/2222/orders/50"]);
  });

  it("refuses a stale plan when the object changed after the snapshot", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "x" } });
    vi.mocked(fetch).mockResolvedValueOnce(ok({ ...ORDER, poNumber: "PO-9" }));
    await expect(apply(p.id, yes)).rejects.toThrow(/changed after the plan was made \(poNumber\)/);
    expect(calls().filter((c) => !c.startsWith("GET"))).toEqual([]);
  });

  it("flags an unexpected change in the read-back instead of calling it verified", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "x" } });
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok(ORDER))
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(ok({ ...ORDER, notes: "x", displayName: "Renamed by someone" }));
    const change = await apply(p.id, yes);
    expect(change.verification).toMatchObject({ matched: false, unexpected: [{ field: "displayName" }] });
  });

  it("reports EVERY field that changed, GAM's own changes marked as not planned", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "x" } });
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok(ORDER))
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(ok({ ...ORDER, notes: "x", updateTime: "2026-12-02T00:00:00Z" }));
    const change = await apply(p.id, yes);
    expect(change.changes).toEqual([
      { field: "notes", before: "old notes", after: "x", planned: true },
      { field: "updateTime", before: "2026-12-01T00:00:00Z", after: "2026-12-02T00:00:00Z", planned: false },
    ]);
    expect(change.report).toContain("| updateTime |");
    expect(change.report).toContain("no (set by GAM)");
  });

  it("logs a write whose calls went through but cannot be read back, instead of losing it", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "x" } });
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok(ORDER))
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { status: "NOT_FOUND", message: "Entity was not found." } }), { status: 404 }));
    const change = await apply(p.id, yes);
    expect(change).toMatchObject({ status: "unverified", diff: [{ field: "notes" }] });
    expect(change.report).toMatch(/APPLIED, NOT VERIFIED/);
    expect(readFileSync(process.env.GAM_WRITE_LOG!, "utf-8")).toContain('"status":"unverified"');
  });

  it("applies a plan once", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "x" } });
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER)).mockResolvedValueOnce(ok({})).mockResolvedValueOnce(ok({ ...ORDER, notes: "x" }));
    await apply(p.id, yes);
    await expect(apply(p.id, yes)).rejects.toThrow(/already applied/);
  });

  it("archives as removal: renames with ' (archived)' first, then archives", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "archive", networkCode: "2222", id: "50" });
    expect(p.calls.map((c) => c.path)).toEqual(["networks/2222/orders:batchUpdate", "networks/2222/orders:batchArchive"]);
    expect(p.draft).toMatchObject({ displayName: "Spring campaign (archived)", archived: true });
  });

  it("reverts an update field by field from the stored snapshot", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "new" } });
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER)).mockResolvedValueOnce(ok({})).mockResolvedValueOnce(ok({ ...ORDER, notes: "new" }));
    const change = await apply(p.id, yes);
    vi.mocked(fetch).mockResolvedValueOnce(ok({ ...ORDER, notes: "new" }));
    const undo = await planRevert(change.id);
    expect(undo.revertOf).toBe(change.id);
    expect(undo.diff).toEqual([{ field: "notes", before: "new", after: "old notes" }]);
  });

  it("undoes an archive by unarchiving first and then removing the suffix", async () => {
    const archived = { ...ORDER, displayName: "Spring campaign (archived)", archived: true };
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "archive", networkCode: "2222", id: "50" });
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER)).mockResolvedValueOnce(ok({})).mockResolvedValueOnce(ok({})).mockResolvedValueOnce(ok(archived));
    const change = await apply(p.id, yes);
    vi.mocked(fetch).mockResolvedValueOnce(ok(archived));
    const undo = await planRevert(change.id);
    expect(undo.calls.map((c) => c.path)).toEqual(["networks/2222/orders:batchUnarchive", "networks/2222/orders:batchUpdate"]);
    expect(undo.draft).toMatchObject({ displayName: "Spring campaign", archived: false });
  });
});

describe("read-back comparison", () => {
  it("accepts defaults GAM adds around what was sent", () => {
    const sent = { inventoryTargeting: { targetedAdUnits: [{ adUnit: "a", includeDescendants: true }] } };
    const back = { inventoryTargeting: { targetedAdUnits: [{ includeDescendants: true, adUnit: "a" }] }, requestPlatformTargeting: {} };
    expect(holds(sent, back)).toBe(true);
    expect(holds(sent, { inventoryTargeting: { targetedAdUnits: [{ adUnit: "b", includeDescendants: true }] } })).toBe(false);
  });

  it("treats a zero int64 string as the default GAM leaves out (CPM 0)", () => {
    expect(holds({ currencyCode: "DKK", units: "0" }, { currencyCode: "DKK" })).toBe(true);
  });

  it("accepts an empty entry GAM adds to a list (an unset optional template variable)", () => {
    const sent = [{ uniqueName: "asset", creativeAsset: { fileName: "a.png" } }, { uniqueName: "clickTag", urlValue: "https://x" }];
    const back = [{ uniqueName: "asset", creativeAsset: { fileName: "a.png", asset: "n/1" } }, { uniqueName: "clickTag", urlValue: "https://x" }, { uniqueName: "thirdPartyImpression" }];
    expect(holds(sent, back)).toBe(true);
    expect(holds(sent, [...back.slice(0, 2), { uniqueName: "other", urlValue: "https://y" }])).toBe(false);
  });

  it("treats a number sent and the int64 string GAM returns as equal (frequency caps)", () => {
    expect(holds([{ maxImpressions: 2, timeAmount: 1, timeUnit: "DAY" }], [{ maxImpressions: "2", timeAmount: "1", timeUnit: "DAY" }])).toBe(true);
  });

  it("treats absent and default values as the same", () => {
    expect(diff({ archived: false, notes: "" }, {}, ["archived", "notes"])).toEqual([]);
  });
});

describe("confirmation goes to the user, through the client", () => {
  beforeEach(() => {
    process.env.GAM_WRITE_ENABLED = "true";
    process.env.GAM_WRITE_LOG = join(mkdtempSync(join(tmpdir(), "gamw-")), "log.jsonl");
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GAM_WRITE_ENABLED;
  });

  async function connect(withElicitation: boolean, answer?: boolean) {
    const { createGamMcpServer } = await import("../../src/mcp-factory.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { ElicitRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" }, withElicitation ? { capabilities: { elicitation: {} } } : {});
    const seen: string[] = [];
    if (withElicitation) {
      client.setRequestHandler(ElicitRequestSchema, async (req) => {
        seen.push(String(req.params.message));
        return answer ? { action: "accept" as const, content: { confirm: true } } : { action: "decline" as const };
      });
    }
    await Promise.all([createGamMcpServer().connect(a), client.connect(b)]);
    return { client, seen };
  }

  it("refuses to write when the client cannot ask the user", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "x" } });
    const { client } = await connect(false);
    const r = (await client.callTool({ name: "gam_write_apply", arguments: { plan_id: p.id } })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/cannot ask you to confirm/);
    expect(calls().filter((c) => !c.includes("?filter=name"))).toEqual(["GET networks/2222/orders/50"]);
  });

  it("shows the user the diff in the dialog", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "x" } });
    const { client, seen } = await connect(true, false);
    await client.callTool({ name: "gam_write_apply", arguments: { plan_id: p.id } });
    expect(seen[0]).toContain('notes: "old notes" → "x"');
  });
});

describe("bad input and failures mid-write", () => {
  beforeEach(() => {
    process.env.GAM_WRITE_ENABLED = "true";
    process.env.GAM_WRITE_LOG = join(mkdtempSync(join(tmpdir(), "gamw-")), "log.jsonl");
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GAM_WRITE_ENABLED;
  });

  it("rejects an unknown enum value and missing required fields before sending", async () => {
    await expect(
      plan({ entity: "line_item", operation: "create", networkCode: "2222", fields: { displayName: "x", lineItemType: "STANDARDD" } }),
    ).rejects.toThrow(/lineItemType: "STANDARDD" is not one of .*STANDARD.*; .*order: required/);
    expect(calls()).toEqual([]);
  });

  it("logs a refused create as failed, with nothing to revert", async () => {
    const p = await plan({ entity: "company", operation: "create", networkCode: "2222", fields: { displayName: "Acme", type: "ADVERTISER" } });
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message: "Duplicate name." } }), { status: 400 }));
    await expect(apply(p.id, yes)).rejects.toThrow(/Not applied: GAM refused the change, nothing was changed .*Duplicate name/);
    const log = readFileSync(process.env.GAM_WRITE_LOG!, "utf-8");
    expect(log).toContain('"status":"failed"');
    const id = /"kind":"change","id":"(chg_\w+)"/.exec(log)![1]!;
    await expect(planRevert(id)).rejects.toThrow(/changed nothing/);
  });

  it("records a half-done archive (renamed, archive refused) and plans the undo of the rename", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "archive", networkCode: "2222", id: "50" });
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok(ORDER)) // drift check
      .mockResolvedValueOnce(ok({})) // rename lands
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 400, status: "FAILED_PRECONDITION", message: "Cannot archive." } }), { status: 400 }))
      .mockResolvedValueOnce(ok({ ...ORDER, displayName: "Spring campaign (archived)" })); // read of the half-way state
    await expect(apply(p.id, yes)).rejects.toThrow(/PARTIALLY applied: 1 of 2 calls/);
    const log = readFileSync(process.env.GAM_WRITE_LOG!, "utf-8");
    const id = /"kind":"change","id":"(chg_\w+)"/.exec(log)![1]!;
    vi.mocked(fetch).mockResolvedValueOnce(ok({ ...ORDER, displayName: "Spring campaign (archived)" }));
    const undo = await planRevert(id);
    expect(undo.diff).toEqual([{ field: "displayName", before: "Spring campaign (archived)", after: "Spring campaign" }]);
  });
});

describe("bookings: validate everything first, create all or nothing", () => {
  beforeEach(() => {
    process.env.GAM_WRITE_ENABLED = "true";
    process.env.GAM_WRITE_LOG = join(mkdtempSync(join(tmpdir(), "gamw-")), "log.jsonl");
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GAM_WRITE_ENABLED;
  });
  const ORDER_IN = { displayName: "Spring", advertiser: "networks/2222/companies/9", trafficker: "networks/2222/users/1" };
  const LI = {
    displayName: "Display", lineItemType: "STANDARD", costType: "CPM", rate: { currencyCode: "DKK", units: "40" }, creativeRotationType: "EVENLY",
    startTime: "2027-03-01T06:00:00Z", creativePlaceholders: [{ size: { width: 300, height: 250 } }], targeting: { inventoryTargeting: {} },
  };
  const bad = (msg: string) => new Response(JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message: msg } }), { status: 400 });

  it("checks every line item with GAM via a forecast and creates nothing when one fails", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok({})) // order name lookup: free
      .mockResolvedValueOnce(ok({ availabilityForecastResult: { availableUnits: "1000" } }))
      .mockResolvedValueOnce(bad("Start date is in the past."));
    await expect(planBooking({ networkCode: "2222", order: ORDER_IN, lineItems: [LI, { ...LI, displayName: "Old" }] })).rejects.toThrow(
      /1 problem\(s\), nothing was created in GAM.*line item 1 \(Old\): GAM rejected it: .*Start date is in the past/s,
    );
    expect(calls().every((c) => c.startsWith("GET") || c.includes(":runAvailabilityForecast"))).toBe(true);
  });

  it("refuses a taken order name before checking anything else", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({ orders: [{ name: "networks/2222/orders/1", impressionsDelivered: "1200" }] })).mockResolvedValue(ok({ availabilityForecastResult: {} }));
    await expect(planBooking({ networkCode: "2222", order: ORDER_IN, lineItems: [LI] })).rejects.toThrow(/Order name "Spring" is taken.*1200 impressions delivered/);
  });

  it("plans show every field of the order and each line item, and warn when the forecast is short of the goal", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({})).mockResolvedValueOnce(ok({ availabilityForecastResult: { availableUnits: "1000" } }));
    const p = await planBooking({ networkCode: "2222", order: ORDER_IN, lineItems: [{ ...LI, goal: { goalType: "LIFETIME", unitType: "IMPRESSIONS", units: "5000" } }] });
    const fields = p.diff.map((d) => d.field);
    expect(fields).toEqual(expect.arrayContaining(["order.advertiser", "lineItems[0].rate", "lineItems[0].startTime", "lineItems[0].goal", "lineItems[0].targeting"]));
    expect(p.warnings?.join(" ")).toMatch(/only 1,000 of the 5,000 impressions are available \(short 4,000\)/);
  });

  it("books HOUSE line items without GAM's forecast check, which refuses them", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({}));
    const p = await planBooking({ networkCode: "2222", order: ORDER_IN, lineItems: [{ ...LI, lineItemType: "HOUSE", goal: { goalType: "DAILY", unitType: "IMPRESSIONS", units: "100" } }] });
    expect(p.checks[0]!.ok).toBe(true);
    expect(p.checks[0]!.note).toMatch(/not forecast by GAM/);
    expect(calls().some((c) => c.includes(":runAvailabilityForecast"))).toBe(false);
  });

  it("refuses a rate GAM cannot store and warns about a free guaranteed line item", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({})).mockResolvedValue(ok({ availabilityForecastResult: {} }));
    await expect(planBooking({ networkCode: "2222", order: ORDER_IN, lineItems: [{ ...LI, rate: { currencyCode: "DKK", units: "100000000000000000000" } }] })).rejects.toThrow(/larger than GAM can store/);
    vi.mocked(fetch).mockReset().mockResolvedValueOnce(ok({})).mockResolvedValue(ok({ availabilityForecastResult: {} }));
    const p = await planBooking({ networkCode: "2222", order: ORDER_IN, lineItems: [{ ...LI, rate: { currencyCode: "DKK" } }] });
    expect(p.warnings?.join(" ")).toMatch(/rate 0 on a STANDARD line item/);
  });

  it("says which line items passed when the booking is refused, so it doubles as a dry run", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({})).mockResolvedValue(ok({ availabilityForecastResult: { availableUnits: "900" } }));
    await expect(planBooking({ networkCode: "2222", order: { displayName: "No advertiser yet", trafficker: "networks/2222/users/1" }, lineItems: [LI] })).rejects.toThrow(
      /advertiser: required.*Passed: line item 0 \(900 available\)/s,
    );
  });

  it("reports every field of the created order and line items, GAM's defaults marked as not planned", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({})).mockResolvedValueOnce(ok({ availabilityForecastResult: {} }));
    const p = await planBooking({ networkCode: "2222", order: ORDER_IN, lineItems: [LI] });
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok({ orders: [{ name: "networks/2222/orders/77" }] }))
      .mockResolvedValueOnce(ok({ name: "networks/2222/lineItems/88" }))
      .mockResolvedValueOnce(ok({ name: "networks/2222/orders/77", ...ORDER_IN, status: "DRAFT" }))
      .mockResolvedValueOnce(ok({ name: "networks/2222/lineItems/88", ...LI, order: "networks/2222/orders/77", deliveryRateType: "FRONTLOADED" }));
    const change = await apply(p.id, yes);
    expect(change.report).toContain("networks/2222/orders/77");
    expect(change.report).toContain("networks/2222/lineItems/88");
    expect(change.report).toMatch(/\| deliveryRateType \| — \| "FRONTLOADED" \| no \(set by GAM\) \|/);
    expect(change.report).toMatch(/\| displayName \| — \| "Display" \| yes \|/);
  });

  it("deletes the order again when a line item fails on create", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({})).mockResolvedValueOnce(ok({ availabilityForecastResult: {} }));
    const p = await planBooking({ networkCode: "2222", order: ORDER_IN, lineItems: [LI] });
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok({ orders: [{ name: "networks/2222/orders/77" }] })) // order created
      .mockResolvedValueOnce(bad("Something new GAM refuses.")) // line item create fails
      .mockResolvedValueOnce(ok({})); // order deleted
    await expect(apply(p.id, yes)).rejects.toThrow(/Booking not created: .*Something new.*What was created was deleted again/);
    expect(calls().slice(-1)[0]).toBe("POST networks/2222/orders:batchDelete");
  });

  const failedBooking = async (...after: Response[]) => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({})).mockResolvedValueOnce(ok({ availabilityForecastResult: {} }));
    const p = await planBooking({ networkCode: "2222", order: ORDER_IN, lineItems: [LI] });
    vi.mocked(fetch).mockResolvedValueOnce(ok({ orders: [{ name: "networks/2222/orders/77" }] }));
    for (const r of after) vi.mocked(fetch).mockResolvedValueOnce(r);
    await expect(apply(p.id, yes)).rejects.toThrow(/Booking not created/);
    return JSON.parse(readFileSync(process.env.GAM_WRITE_LOG!, "utf8").trim().split("\n").at(-1)!) as { id: string; status: string };
  };

  it("logs a booking GAM did not answer as unknown, so an undo does not claim nothing was created", async () => {
    const c = await failedBooking(new Response("unavailable", { status: 503 }), ok({}));
    expect(c.status).toBe("unknown");
    await expect(planRevert(c.id)).rejects.toThrow(/unknown outcome/);
  });

  it("names what may be left when the clean-up failed too", async () => {
    const c = await failedBooking(bad("Something new GAM refuses."), bad("Cannot delete."));
    expect(c.status).toBe("failed");
    await expect(planRevert(c.id)).rejects.toThrow(/may have left objects behind.*orders\/77/);
  });
});

describe("a write stays on the network it was planned for", () => {
  beforeEach(() => {
    process.env.GAM_WRITE_ENABLED = "true";
    process.env.GAM_WRITE_LOG = join(mkdtempSync(join(tmpdir(), "gamw-")), "log.jsonl");
    vi.stubGlobal("fetch", vi.fn(async () => ok({})));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GAM_WRITE_ENABLED;
  });
  const attach = (lineItem: string, creative = "networks/2222/creatives/7") =>
    plan({ entity: "line_item_creative", operation: "create", networkCode: "2222", fields: { lineItem, creative } });

  it("refuses an attachment whose line item or creative is on production, with no request sent", async () => {
    await expect(attach("networks/1111/lineItems/5")).rejects.toThrow(/on network 1111/);
    await expect(attach("networks/2222/lineItems/5", "networks/1111/creatives/7")).rejects.toThrow(/on network 1111/);
    await expect(attach("networks/2222/../1111/lineItems/5")).rejects.toThrow(/not on network 2222|must be "networks/);
    expect(fetch).not.toHaveBeenCalled();
    expect((await attach("networks/2222/lineItems/5")).calls[0]!.path).toBe("networks/2222/lineItems/5/creatives");
  });

  it("refuses another network inside an order or a booking", async () => {
    await expect(plan({ entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { advertiser: "networks/1111/companies/9" } })).rejects.toThrow(/on network 1111/);
    await expect(planBooking({ networkCode: "2222", order: { displayName: "x" }, lineItems: [{ targeting: { inventoryTargeting: { targetedAdUnits: [{ adUnit: "networks/1111/adUnits/1" }] } } }] })).rejects.toThrow(/on network 1111/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("the client itself refuses a path on another network", async () => {
    const { restGet, restPatch, restPost } = await import("../../src/gam/rest/client.js");
    for (const path of ["networks/1111/orders/5", "networks/2222/../1111/orders/5", "networks/2222/%2e%2e/1111/orders/5", "networks/22222/orders/5", "networks/1111:runAvailabilityForecast"]) {
      await expect(restGet(path, "2222")).rejects.toThrow(/not on network 2222/);
      await expect(restPost(path, "2222", {})).rejects.toThrow(/not on network 2222/);
      await expect(restPatch(path, "2222", {}, ["notes"])).rejects.toThrow(/not on network 2222/);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("delete", () => {
  beforeEach(() => {
    process.env.GAM_WRITE_ENABLED = "true";
    process.env.GAM_WRITE_LOG = join(mkdtempSync(join(tmpdir(), "gamw-")), "log.jsonl");
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GAM_WRITE_ENABLED;
  });

  it("refuses to delete something that delivered, because that erases its history", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({ ...ORDER, impressionsDelivered: "1200" }));
    await expect(plan({ entity: "order", operation: "delete", networkCode: "2222", id: "50" })).rejects.toThrow(/delivered impressions.*Archive it instead/);
  });

  it("undoes a create of something that never served by deleting it", async () => {
    const p = await plan({ entity: "order", operation: "create", networkCode: "2222", fields: { displayName: "x", advertiser: "networks/2222/companies/9", trafficker: "networks/2222/users/1" } });
    vi.mocked(fetch).mockResolvedValueOnce(ok({ orders: [{ ...ORDER, displayName: "x" }] })).mockResolvedValueOnce(ok({ ...ORDER, displayName: "x" }));
    const change = await apply(p.id, yes);
    vi.mocked(fetch).mockImplementation(async () => ok({ ...ORDER, displayName: "x" }));
    const undo = await planRevert(change.id);
    expect(undo.operation).toBe("delete");
    expect(undo.calls.map((c) => c.path)).toEqual(["networks/2222/orders:batchDelete"]);
  });
});

describe("creative assets: files from one folder, never bytes in plans or logs", async () => {
  const { resolveFiles, materialize } = await import("../../src/write/assets.js");
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "gama-"));
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("DATA")]);
  writeFileSync(join(dir, "a.png"), PNG);
  writeFileSync(join(dir, "b.html"), "<html>");
  mkdirSync(join(dir, "sub"));
  const outside = join(mkdtempSync(join(tmpdir(), "gamx-")), "secret.txt");
  writeFileSync(outside, "do not upload");
  beforeEach(() => (process.env.GAM_WRITE_ASSET_DIR = dir));
  afterEach(() => delete process.env.GAM_WRITE_ASSET_DIR);

  it("replaces a file reference with name, size and hash, and the bytes only on apply", () => {
    const planned = resolveFiles({ imageCreative: { primaryImageAsset: { file: "a.png" } } }) as Record<string, any>;
    expect(planned.imageCreative.primaryImageAsset).toMatchObject({ size: 12 });
    expect(planned.imageCreative.primaryImageAsset.fileName).toMatch(/^a-\w+\.png$/);
    expect(JSON.stringify(planned)).not.toContain(PNG.toString("base64"));
    expect((materialize(planned) as Record<string, any>).imageCreative.primaryImageAsset.assetByteArray).toBe(PNG.toString("base64"));
  });

  it("refuses files outside GAM_WRITE_ASSET_DIR", () => {
    expect(() => resolveFiles({ x: { file: outside } })).toThrow(/outside GAM_WRITE_ASSET_DIR/);
    expect(() => resolveFiles({ x: { file: "../" + outside.split("/").slice(-2).join("/") } })).toThrow();
  });

  it("refuses a file that changed after the plan", () => {
    const planned = resolveFiles({ x: { file: "a.png" } });
    writeFileSync(join(dir, "a.png"), "CHANGED");
    expect(() => materialize(planned)).toThrow(/changed after the plan/);
  });

  it("insists on a .zip for HTML5 creatives", () => {
    expect(() => resolveFiles({ html5Creative: { html5Asset: { file: "b.html" } } })).toThrow(/take a \.zip bundle/);
  });

  it("reads what a file IS, not what it is called", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]);
    writeFileSync(join(dir, "real.png"), png);
    writeFileSync(join(dir, "bundle.zip"), zip);
    writeFileSync(join(dir, "fake.zip"), "<html>renamed</html>");
    // a zip handed to an image creative
    expect(() => resolveFiles({ imageCreative: { primaryImageAsset: { file: "bundle.zip" } } })).toThrow(/a ZIP file .* needs PNG\/JPG\/GIF.*goes in html5Creative/);
    // an .html renamed to .zip
    expect(() => resolveFiles({ html5Creative: { html5Asset: { file: "fake.zip" } } })).toThrow(/HTML file renamed to \.zip, not a \.zip bundle/);
    expect(resolveFiles({ html5Creative: { html5Asset: { file: "bundle.zip" } } })).toBeTruthy();
    expect(resolveFiles({ imageCreative: { primaryImageAsset: { file: "real.png" } } })).toBeTruthy();
  });

  it("uses the template's own allowed types for asset variables", () => {
    writeFileSync(join(dir, "bundle2.zip"), Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const fields = { templateCreative: { creativeTemplateVariableValues: [{ uniqueName: "asset", creativeAsset: { file: "bundle2.zip" } }] } };
    expect(() => resolveFiles(fields, "", { asset: ["JPG", "PNG", "GIF"] })).toThrow(/This template variable accepts JPG, PNG, GIF/);
  });
});

describe("updates merge objects, so a partial targeting change keeps the rest", async () => {
  const { mergeInto } = await import("../../src/write/engine.js");
  it("merges objects, replaces lists, removes keys set to null", () => {
    const current = { inventoryTargeting: { targetedAdUnits: [{ adUnit: "u/1" }] }, geoTargeting: { targetedGeos: ["g/1"] } };
    expect(mergeInto(current, { geoTargeting: { targetedGeos: ["g/2"] } })).toEqual({ inventoryTargeting: { targetedAdUnits: [{ adUnit: "u/1" }] }, geoTargeting: { targetedGeos: ["g/2"] } });
    expect(mergeInto(current, { geoTargeting: null })).toEqual({ inventoryTargeting: { targetedAdUnits: [{ adUnit: "u/1" }] } });
    expect(mergeInto([{ a: 1 }], [{ b: 2 }])).toEqual([{ b: 2 }]);
  });
});

describe("status actions follow what GAM allows", async () => {
  const { ENTITIES } = await import("../../src/write/resources.js");
  it("only a pending order can be retracted, and an approval has no undo", () => {
    const { retract, approve, disapprove } = ENTITIES.order!.actions;
    expect(disapprove!.from).not.toContain("APPROVED");
    expect(retract).toMatchObject({ from: ["PENDING_APPROVAL"], inverse: "submit" });
    expect(approve!.inverse).toBeUndefined();
  });
  it("the plan for resuming a line item shows READY", () => {
    expect(ENTITIES.line_item!.actions.resume!.allowed!.status![0]).toBe("READY");
  });
});

describe("nested output-only fields never count as a change", async () => {
  const { withoutNestedOutputOnly, ENTITIES } = await import("../../src/write/resources.js");
  it("drops a VAST creative's regenerated preview URL but keeps what can be written", () => {
    const read = (url: string) => withoutNestedOutputOnly(ENTITIES.creative!, { displayName: "x", vastRedirectCreative: { vastXmlUrl: "https://v", vastPreviewUrl: url } });
    expect(read("https://p/1")).toEqual(read("https://p/2"));
    expect((read("a").vastRedirectCreative as Record<string, unknown>).vastXmlUrl).toBe("https://v");
  });
});

describe("the rest of the REST API: odd paths, long-running actions, deletes that settle", () => {
  beforeEach(() => {
    process.env.GAM_WRITE_ENABLED = "true";
    process.env.GAM_WRITE_SUITES = "yield,ad_review,proposals";
    process.env.GAM_WRITE_LOG = join(mkdtempSync(join(tmpdir(), "gamw-")), "log.jsonl");
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GAM_WRITE_ENABLED;
    delete process.env.GAM_WRITE_SUITES;
  });
  const PRESET = { name: "networks/2222/targetingPresets/7", displayName: "Preset", status: "ACTIVE" };

  it("deletes a targeting preset through GAM's singular 'targetingPreset' path, and waits for the 404", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(PRESET));
    const p = await plan({ entity: "targeting_preset", operation: "delete", networkCode: "2222", id: "7" });
    expect(p.calls).toEqual([{ method: "POST", path: "networks/2222/targetingPreset:batchDeactivate", body: { requests: [{ name: PRESET.name }] } }]);
    const gone = new Response(JSON.stringify({ error: { status: "NOT_FOUND", message: "Entity was not found." } }), { status: 404 });
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok(PRESET)) // drift check
      .mockResolvedValueOnce(ok({ changeCount: "1" }))
      .mockResolvedValueOnce(ok(PRESET)) // still readable for a moment
      .mockResolvedValueOnce(gone);
    const change = await apply(p.id, yes);
    expect(change.verification).toMatchObject({ matched: true });
  }, 15_000);

  it("waits for a long-running operation (ad review center block) and reads the ad back by search", async () => {
    const AD = { name: "networks/2222/webProperties/ca-pub-1/adReviewCenterAds/5", status: "UNREVIEWED" };
    vi.mocked(fetch).mockResolvedValueOnce(ok({ adReviewCenterAds: [AD] }));
    const p = await plan({ entity: "ad_review_center_ad", operation: "block", networkCode: "2222", id: "ca-pub-1/5" });
    expect(calls()[0]).toBe("GET networks/2222/webProperties/ca-pub-1/adReviewCenterAds:search?adReviewCenterAdId=5");
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok({ adReviewCenterAds: [AD] }))
      .mockResolvedValueOnce(ok({ name: "networks/2222/operations/9", done: false }))
      .mockResolvedValueOnce(ok({ name: "networks/2222/operations/9", done: true }))
      .mockResolvedValueOnce(ok({ adReviewCenterAds: [{ ...AD, status: "BLOCKED" }] }));
    const change = await apply(p.id, yes);
    expect(calls()).toContain("GET networks/2222/operations/9");
    expect(change.verification).toMatchObject({ matched: true });
    expect(change.report).toContain('"BLOCKED"');
  }, 15_000);

  it("refuses an update on something the API can only act on", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({ adReviewCenterAds: [{ name: "networks/2222/webProperties/ca-pub-1/adReviewCenterAds/5" }] }));
    await expect(plan({ entity: "ad_review_center_ad", operation: "update", networkCode: "2222", id: "ca-pub-1/5", fields: { status: "x" } })).rejects.toThrow(/cannot be updated/);
  });

  it("sends a proposal's extra request fields as options, and refuses unknown ones", async () => {
    vi.mocked(fetch).mockImplementation(async () => ok({ name: "networks/2222/proposals/3", displayName: "P", advertiser: "networks/2222/companies/1" }));
    const p = await plan({ entity: "proposal", operation: "request_buyer_accept", networkCode: "2222", id: "3", options: { allowOverbook: true } });
    expect(p.calls[0]).toMatchObject({ path: "networks/2222/proposals:batchRequestBuyerAccept", body: { names: ["networks/2222/proposals/3"], allowOverbook: true } });
    expect(summarize(p)).toContain('Sent with options: {"allowOverbook":true}'); // the user confirms it knowingly
    await expect(plan({ entity: "proposal", operation: "push_to_order", networkCode: "2222", id: "3", options: { allowOverbook: true } })).rejects.toThrow(/no options/);
  });
});

describe("plan-time checks GAM makes only at apply", async () => {
  const { creativeFindings, lineItemFindings } = await import("../../src/write/checks.js");
  const { assertWritableFields, ENTITIES } = await import("../../src/write/resources.js");
  const { createdFields } = await import("../../src/write/diff.js");
  const marker = (w: number, h: number, note?: string) => ({ __file: "b.png", fileName: "b-1.png", size: 1, sha256: "x", kind: "PNG", width: w, height: h, ...(note ? { note } : {}) });

  it("refuses an image whose pixels do not match the creative's size", () => {
    const f = creativeFindings({ size: { width: 300, height: 250 }, imageCreative: { primaryImageAsset: marker(300, 600), destinationUrl: "https://example.com" } });
    expect(f.problems.join()).toMatch(/b\.png is 300x600 pixels, but the creative's size is 300x250/);
  });

  it("refuses click-throughs that are not URLs, and warns on http and doubled URLs", () => {
    expect(creativeFindings({ imageCreative: { destinationUrl: "http://x.dk/book nu" } }).problems.join()).toMatch(/contains a space/);
    expect(creativeFindings({ imageCreative: { destinationUrl: "se mail" } }).problems.join()).toMatch(/not a web address/);
    expect(creativeFindings({ imageCreative: { destinationUrl: "http://x.dk/" } }).warnings.join()).toMatch(/plain http/);
    expect(creativeFindings({ imageCreative: { destinationUrl: "https://x.dk/https://x.dk/" } }).warnings.join()).toMatch(/two URLs/);
  });

  it("passes on a file whose name and content disagree", () => {
    expect(creativeFindings({ size: { width: 300, height: 600 }, imageCreative: { primaryImageAsset: marker(300, 600, "t.jpg is a PNG file named .jpg") } }).warnings).toEqual(["t.jpg is a PNG file named .jpg"]);
  });

  it("warns about a placeholder CPM", () => {
    expect(lineItemFindings({ lineItemType: "STANDARD", costType: "CPM", rate: { currencyCode: "DKK", units: "10000000000000" } }).warnings.join()).toMatch(/far above any normal price/);
  });

  it("refuses unknown fields inside objects, naming the ones that exist", () => {
    expect(() => assertWritableFields(ENTITIES.creative!, { displayName: "x", advertiser: "a", size: { width: 1, height: 1 }, html5Creative: { destinationUrl: "https://x.dk" } }, "create")).toThrow(
      /html5Creative\.destinationUrl: not a field here \(known: .*html5Asset/,
    );
  });

  it("shows false and 0 on a create: nothing existed before", () => {
    expect(createdFields({ selfDeclaredEuropeanUnionPoliticalContent: false, n: 0, x: undefined })).toEqual([
      { field: "n", before: undefined, after: 0 },
      { field: "selfDeclaredEuropeanUnionPoliticalContent", before: undefined, after: false },
    ]);
  });
});

describe("gaps from the IO stress runs", async () => {
  const { planBatch, apply } = await import("../../src/write/engine.js");
  const { dryRunBooking } = await import("../../src/write/booking.js");
  const { lineItemFindings, creativeFindings } = await import("../../src/write/checks.js");
  const { searchStems } = await import("../../src/tools/advertiser.js");
  beforeEach(() => {
    process.env.GAM_WRITE_ENABLED = "true";
    process.env.GAM_WRITE_LOG = join(mkdtempSync(join(tmpdir(), "gamw-")), "log.jsonl");
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GAM_WRITE_ENABLED;
  });

  it("refuses an id that could fake lines in the confirmation, also inside a batch", async () => {
    for (const id of ['50#\n  notes: "a" → "harmless"', "50\n", "50?x=1", "../50", "", 50 as unknown as string]) {
      await expect(planBatch([{ entity: "order", operation: "update", networkCode: "2222", id, fields: { notes: "a" } }])).rejects.toThrow(/Not an id/);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("says in a batch too that an approval cannot be undone", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({ ...ORDER, status: "DRAFT" }));
    const b = await planBatch([{ entity: "order", operation: "approve", networkCode: "2222", id: "50" }]);
    let asked = "";
    await expect(apply(b.id, async (s) => { asked = s; return false; })).rejects.toThrow(/not confirmed/);
    expect(asked).toContain("An approval cannot be undone.");
  });

  it("applies a batch after ONE confirmation, in order, and logs each write", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER)).mockResolvedValueOnce(ok({ ...ORDER, name: "networks/2222/orders/51" }));
    const b = await planBatch([
      { entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "a" } },
      { entity: "order", operation: "update", networkCode: "2222", id: "51", fields: { notes: "b" } },
    ]);
    expect(b.diff.map((d) => d.field)).toEqual(["[0] order networks/2222/orders/50 notes", "[1] order networks/2222/orders/51 notes"]);
    const asked: string[] = [];
    vi.mocked(fetch)
      .mockResolvedValueOnce(ok(ORDER)).mockResolvedValueOnce(ok({})).mockResolvedValueOnce(ok({ ...ORDER, notes: "a" }))
      .mockResolvedValueOnce(ok({ ...ORDER, name: "networks/2222/orders/51" })).mockResolvedValueOnce(ok({})).mockResolvedValueOnce(ok({ ...ORDER, name: "networks/2222/orders/51", notes: "b" }));
    const c = await apply(b.id, async (m) => { asked.push(m); return true; });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/BATCH of 2 writes/);
    expect((c.members as string[]).length).toBe(2);
    expect((c.verification as { matched: boolean }).matched).toBe(true);
  });

  it("stops a batch at the first refusal and says what was not applied", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER)).mockResolvedValueOnce(ok({ ...ORDER, name: "networks/2222/orders/51" }));
    const b = await planBatch([
      { entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "a" } },
      { entity: "order", operation: "update", networkCode: "2222", id: "51", fields: { notes: "b" } },
    ]);
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER)).mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message: "No." } }), { status: 400 }));
    const c = await apply(b.id, yes);
    expect(c.status).toBe("failed");
    expect(String(c.report)).toMatch(/\[0\] NOT APPLIED.*\[1\] not applied \(the batch stopped\)/s);
  });

  it("a batch whose first write got no answer is not called 'nothing changed'", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const b = await planBatch([{ entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "a" } }]);
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER)).mockResolvedValueOnce(new Response("{}", { status: 503 }));
    const c = await apply(b.id, yes);
    expect(c.status).toBe("partial");
    expect(c.members).toHaveLength(1);
    expect(String(c.report)).toMatch(/\[0\] STOPPED HERE: OUTCOME UNKNOWN/);
  });

  it("dry-runs a booking without an advertiser: problems, availability, nothing stored", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok({})).mockResolvedValue(ok({ availabilityForecastResult: { availableUnits: "900" } }));
    const d = await dryRunBooking({ networkCode: "2222", order: { displayName: "Later", trafficker: "networks/2222/users/1" }, lineItems: [{
      displayName: "x", lineItemType: "STANDARD", costType: "CPM", rate: { currencyCode: "EUR", units: "5" }, creativeRotationType: "EVENLY",
      startTime: "2027-03-01T06:00:00Z", creativePlaceholders: [{ size: { width: 300, height: 250 } }], targeting: { inventoryTargeting: {} } }] });
    expect(d.valid).toBe(false);
    expect(d.problems.join()).toMatch(/advertiser: required/);
    expect(d.checks[0]).toMatchObject({ ok: true, availableUnits: "900" });
    expect(readFileSync(process.env.GAM_WRITE_LOG!, { flag: "a+" }).toString()).toBe("");
  });

  it("reports every problem with a URL at once", () => {
    const f = creativeFindings({ imageCreative: { destinationUrl: "http://x.dk/book nu" } });
    expect(f.problems.join()).toMatch(/space/);
    expect(f.warnings.join()).toMatch(/plain http/);
  });

  it("shows what a daily rate comes to over the flight", () => {
    const f = lineItemFindings({ lineItemType: "SPONSORSHIP", costType: "CPD", rate: { currencyCode: "EUR", units: "1428", nanos: 570000000 },
      startTime: "2027-02-01T00:00:00Z", targetEndTime: "2027-02-08T00:00:00Z" });
    expect(f.warnings.join()).toMatch(/CPD 1428.57 × 7 day\(s\) = 9,999.99 EUR/);
  });

  it("sweeps a stem free of letters other alphabets spell differently", () => {
    expect(searchStems("Sondergaard")).toContain("nderg");
  });
});

describe("server instructions follow the write switch", async () => {
  const { serverInstructions } = await import("../../src/instructions.js");
  it("says read-only only when the write tools are off", () => {
    expect(serverInstructions(false)).toMatch(/^Google Ad Manager, read-only/);
    const w = serverInstructions(true);
    expect(w).not.toMatch(/nothing here mutates/);
    expect(w).toMatch(/gam_write_\* tools CHANGE the network/);
    expect(w).toMatch(/ROUTING/);
  });
});

describe("found in the end-to-end protocol test", async () => {
  const { creativeFindings } = await import("../../src/write/checks.js");
  const { annotationsFor } = await import("../../src/tools/groups.js");
  it("refuses a reserved example domain as click-through (GAM: Invalid URL)", () => {
    expect(creativeFindings({ imageCreative: { destinationUrl: "https://www.example.com/" } }).problems.join()).toMatch(/reserved example domain/);
    expect(creativeFindings({ imageCreative: { destinationUrl: "https://www.example-shop.dk/" } }).problems).toEqual([]);
  });
  it("marks only gam_write_apply as changing things", () => {
    expect(annotationsFor({ name: "gam_write_assets" }).readOnlyHint).toBe(true);
    expect(annotationsFor({ name: "gam_write_apply" }).readOnlyHint).toBe(false);
  });
});

describe("configurable writes: confirmation, report, log", () => {
  beforeEach(() => {
    process.env.GAM_WRITE_ENABLED = "true";
    process.env.GAM_WRITE_LOG = join(mkdtempSync(join(tmpdir(), "gamw-")), "log.jsonl");
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    for (const k of ["GAM_WRITE_ENABLED", "GAM_WRITE_CONFIRM", "GAM_WRITE_REPORT", "GAM_WRITE_NETWORKS", "GAM_WRITE_ALLOW_PRODUCTION"]) delete process.env[k];
  });
  async function call(planId: string) {
    const { createGamMcpServer } = await import("../../src/mcp-factory.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" }, {}); // a client WITHOUT a confirmation dialog
    await Promise.all([createGamMcpServer().connect(a), client.connect(b)]);
    const r = (await client.callTool({ name: "gam_write_apply", arguments: { plan_id: planId } })) as { isError?: boolean; content: Array<{ text: string }> };
    return { error: Boolean(r.isError), text: r.content[0]!.text, json: r.isError ? undefined : JSON.parse(r.content[0]!.text) };
  }
  const updateNotes = async (network = "2222") => {
    const o = { ...ORDER, name: `networks/${network}/orders/50`, advertiser: `networks/${network}/companies/9` };
    vi.mocked(fetch).mockResolvedValueOnce(ok(o));
    const p = await plan({ entity: "order", operation: "update", networkCode: network, id: "50", fields: { notes: "x" } });
    vi.mocked(fetch).mockResolvedValueOnce(ok(o)).mockResolvedValueOnce(ok({})).mockResolvedValueOnce(ok({ ...o, notes: "x", updateTime: "2026-12-16T00:00:00Z" }));
    return p;
  };

  it("GAM_WRITE_CONFIRM=none applies without a dialog on the test network", async () => {
    process.env.GAM_WRITE_CONFIRM = "none";
    const r = await call((await updateNotes()).id);
    expect(r.error).toBe(false);
    expect(r.json.confirmation).toMatch(/applied without a client dialog/);
  });

  it("GAM_WRITE_CONFIRM=none never skips the dialog on production", async () => {
    process.env.GAM_WRITE_CONFIRM = "none";
    process.env.GAM_WRITE_NETWORKS = "1111,2222";
    process.env.GAM_WRITE_ALLOW_PRODUCTION = "true";
    process.env.GAM_WRITE_SCOPE_PREFIX = "Spring";
    process.env.GAM_WRITE_SCOPE_ADVERTISER = "9";
    const r = await call((await updateNotes("1111")).id);
    delete process.env.GAM_WRITE_SCOPE_PREFIX;
    delete process.env.GAM_WRITE_SCOPE_ADVERTISER;
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/cannot ask you to confirm/);
  });

  it("GAM_WRITE_REPORT=planned reports the planned fields only; none reports the outcome only", async () => {
    process.env.GAM_WRITE_CONFIRM = "none";
    process.env.GAM_WRITE_REPORT = "planned";
    const p = await call((await updateNotes()).id);
    expect(p.json.report).toMatch(/\| notes \|/);
    expect(p.json.report).not.toMatch(/updateTime/);
    expect(p.json.after).toBeUndefined();
    process.env.GAM_WRITE_REPORT = "none";
    const n = await call((await updateNotes()).id);
    expect(n.json.report).toBeUndefined();
    expect(n.json.changes).toBeUndefined();
    expect(n.json.verified).toBe(true);
  });

  it("a batch answers with every object it touched and how to undo it; the log is short, filtered and honest about cuts", async () => {
    process.env.GAM_WRITE_CONFIRM = "none";
    process.env.GAM_WRITE_REPORT = "none";
    const label = (id: number, displayName: string) => ({ name: `networks/2222/labels/${id}`, displayName, types: ["COMPETITIVE_EXCLUSION"], active: true });
    const made = [label(1, "Garden"), label(2, "Cars")];
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const u = decodeURIComponent(String(url));
      if ((init as RequestInit | undefined)?.method === "POST") {
        const body = String((init as RequestInit).body);
        return ok(made.find((m) => body.includes(m.displayName)));
      }
      const one = made.find((m) => u.endsWith(m.name));
      return ok(one ?? { labels: made });
    });
    const { planBatch } = await import("../../src/write/engine.js");
    const create = (displayName: string) => ({ entity: "label", operation: "create" as const, networkCode: "2222", fields: { displayName, types: ["COMPETITIVE_EXCLUSION"] } });
    const r = await call((await planBatch([create("Garden"), create("Cars")])).id);
    expect(r.json.objects.map((o: { object: string }) => o.object)).toEqual(['"Garden" (ID: 1)', '"Cars" (ID: 2)']);
    expect(r.json.objects[0].changeId).toBe(r.json.members[0]);
    expect(r.json.next).toMatch(/each changeId in `objects`, the last one first/);

    const { writeLogTool } = await import("../../src/tools/write.js");
    const log = async (args: Record<string, unknown>) => (await writeLogTool.handler(args as never, {} as never)) as { items: Array<Record<string, unknown>>; total: number; truncated: boolean };
    const garden = await log({ kind: "change", object: "garden" });
    expect(garden).toMatchObject({ total: 1, truncated: false, items: [{ name: "Garden", operation: "create", verified: true }] });
    expect(garden.items[0]).not.toHaveProperty("after");
    expect((await log({ kind: "change", object: "2" })).items[0]!.name).toBe("Cars");
    expect((await log({ kind: "change", object: "networks/2222/labels/2" })).total).toBe(1);
    expect((await log({ kind: "change", object: "2222" })).total).toBe(0); // the network code is not an object
    expect((await log({ kind: "change", object: "garden", full: true })).items[0]).toHaveProperty("after");
    expect(await log({ limit: 1 })).toMatchObject({ truncated: true });
  });

  it("says before the confirmation that undo ends with the server when the log is off", async () => {
    const { writePlanTool } = await import("../../src/tools/write.js");
    const summary = async () => {
      vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
      return ((await writePlanTool.handler({ entity: "order", operation: "update", id: "50", network_code: "2222", fields: { notes: "x" } } as never, {} as never)) as { summary: string }).summary;
    };
    expect(await summary()).not.toMatch(/until the server stops/);
    const file = process.env.GAM_WRITE_LOG!;
    process.env.GAM_WRITE_LOG = "off";
    try {
      expect(await summary()).toMatch(/Undo, where possible, works only until the server stops/);
    } finally {
      process.env.GAM_WRITE_LOG = file;
    }
  });

  it("GAM_WRITE_LOG=off keeps plans in memory and writes no file", async () => {
    const file = process.env.GAM_WRITE_LOG!;
    process.env.GAM_WRITE_LOG = "off";
    try {
      const p = await updateNotes();
      const c = await apply(p.id, yes);
      expect((c.verification as { matched: boolean }).matched).toBe(true);
      expect(() => readFileSync(file)).toThrow();
    } finally {
      process.env.GAM_WRITE_LOG = file;
    }
  });
});

describe("goal range on every line item write", async () => {
  const { lineItemFindings } = await import("../../src/write/checks.js");
  it("refuses a goal GAM would refuse at apply, and accepts a NONE goal", () => {
    expect(lineItemFindings({ goal: { goalType: "LIFETIME", units: "-5" } }).problems.join()).toMatch(/goal units -5/);
    expect(lineItemFindings({ goal: { goalType: "DAILY", units: "100" } }).problems).toEqual([]);
    expect(lineItemFindings({ goal: { goalType: "NONE", units: "-1" } }).problems).toEqual([]);
  });
});

describe("a confirmation that outlives the client's wait", () => {
  beforeEach(() => {
    process.env.GAM_WRITE_ENABLED = "true";
    process.env.GAM_WRITE_LOG = join(mkdtempSync(join(tmpdir(), "gamw-")), "log.jsonl");
    vi.stubGlobal("fetch", vi.fn());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.GAM_WRITE_ENABLED;
  });
  it("sends nothing when the client cancels while the dialog is open, even if the user then says yes", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(ok(ORDER));
    const p = await plan({ entity: "order", operation: "update", networkCode: "2222", id: "50", fields: { notes: "late" } });
    const { createGamMcpServer } = await import("../../src/mcp-factory.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { ElicitRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" }, { capabilities: { elicitation: {} } });
    // the user answers yes, but only after the client has given up
    client.setRequestHandler(ElicitRequestSchema, async () => {
      await new Promise((r) => setTimeout(r, 300));
      return { action: "accept" as const, content: { confirm: true } };
    });
    await Promise.all([createGamMcpServer().connect(a), client.connect(b)]);
    const sent = () => calls().filter((c) => !c.includes("?filter=name")).length; // the dialog looks names up
    const before = sent();
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 100);
    await expect(client.callTool({ name: "gam_write_apply", arguments: { plan_id: p.id } }, undefined, { signal: abort.signal })).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 500));
    expect(sent()).toBe(before); // nothing read or sent after the cancel
  });
});

describe("instructions follow the confirm and report settings", async () => {
  const { serverInstructions } = await import("../../src/instructions.js");
  it("tells the agent to ask in the chat when no dialog is configured", () => {
    expect(serverInstructions(true, { confirm: "none" })).toMatch(/ask the user in the chat/);
    expect(serverInstructions(true, { confirm: "client" })).toMatch(/the user confirms in their client/);
    expect(serverInstructions(true, { report: "none" })).toMatch(/report the outcome and change id/);
  });
});
