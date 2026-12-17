import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({ getAccessToken: vi.fn(async () => "test-token") }));
process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { changeHistoryTool } = await import("../../src/tools/change-history.js");

const N = "networks/1111";
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const EVENTS = [
  { name: `${N}/changeEvents/chg2`, changeTime: "2026-08-24T08:00:00.123Z", resourceType: "LINE_ITEM", entityId: "555", operationType: "UPDATE", user: `${N}/users/9` },
  { name: `${N}/changeEvents/chg1`, changeTime: "2026-08-23T07:00:00Z", resourceType: "ORDER", entityId: "777", operationType: "CREATE", user: `${N}/users/9` },
];
type Result = { changes: Array<Record<string, unknown>>; truncated: boolean; nextBeforeId?: string; note?: string };

describe("gam_change_history", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  function route(events: unknown, names = true) {
    vi.mocked(fetch).mockImplementation(async (input) => {
      const u = new URL(String(input));
      if (u.pathname.endsWith("/changeEvents")) return json(events);
      if (!/\/(users|lineItems|orders)/.test(u.pathname)) return json({ networkCode: "1111", timeZone: "Europe/Berlin" });
      if (!names) return new Response("{}", { status: 400 });
      if (u.pathname.endsWith("/users")) return json({ users: [{ name: `${N}/users/9`, displayName: "Alice" }] });
      if (u.pathname.endsWith("/lineItems")) return json({ lineItems: [{ name: `${N}/lineItems/555`, displayName: "Sky RON" }] });
      return json({ orders: [] });
    });
  }
  const query = () => new URL(vi.mocked(fetch).mock.calls.map(([u]) => String(u)).find((u) => u.includes("/changeEvents"))!).searchParams;

  it("asks for whole local days and older events only, and answers with names and network time", async () => {
    route({ changeEvents: EVENTS });
    const r = (await changeHistoryTool.handler({ start_date: "2026-08-20", end_date: "2026-08-24", entity_type: "LINE_ITEM", entity_id: "555", user_id: "9", before_id: "chg9" })) as Result;
    const filter = query().get("filter")!;
    for (const part of [
      'changeTime >= "2026-08-20T00:00:00+02:00"', 'changeTime <= "2026-08-24T23:59:59+02:00"', 'resourceType = "LINE_ITEM"',
      'entityId = "555"', `user = "${N}/users/9"`, `name < "${N}/changeEvents/chg9"`,
    ]) expect(filter).toContain(part);
    expect(r.changes[0]).toEqual({
      id: "chg2", changeTime: "2026-08-24T10:00:00 Europe/Berlin", entityType: "LINE_ITEM", entityId: "555", entityName: "Sky RON", operation: "UPDATE", userId: "9", userName: "Alice",
    });
    expect(r.changes[1]!.entityName).toBeUndefined(); // deleted: GAM names it no more
    expect(r.truncated).toBe(false);
  });

  it("a full page hands back nextBeforeId; names that cannot be read never fail the listing", async () => {
    route({ changeEvents: EVENTS.slice(0, 1), nextPageToken: "more" }, false);
    const r = (await changeHistoryTool.handler({ start_date: "2026-08-20", end_date: "2026-08-24", limit: 1 })) as Result;
    expect(r).toMatchObject({ truncated: true, nextBeforeId: "chg2" });
    expect(r.changes[0]).toMatchObject({ entityId: "555", userId: "9" });
    expect(r.changes[0]!.userName).toBeUndefined();
  });

  it("an empty log says what it does not cover", async () => {
    route({});
    expect(((await changeHistoryTool.handler({ start_date: "2026-08-20", end_date: "2026-08-24" })) as Result).note).toMatch(/nothing logged in GAM/);
  });

  it("validates the date window", async () => {
    await expect(changeHistoryTool.handler({ start_date: "2026-08-24", end_date: "2026-08-20" })).rejects.toThrow(/end_date/);
  });
});
