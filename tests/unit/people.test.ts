import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { teamsTool, usersTool } = await import("../../src/tools/people.js");

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

describe("gam_teams", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("shapes team rows incl. the built-in negative-id team", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ teams: [{ name: "networks/1111/teams/-1", displayName: "All entities", accessType: "READ_WRITE", allCompaniesAccess: true, status: "ACTIVE" }], totalSize: 1 }),
    );
    const result = (await teamsTool.handler({})) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]).toMatchObject({ id: "-1", name: "All entities", allCompaniesAccess: true });
  });
});

describe("gam_users", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  const ALICE = { name: "networks/1111/users/9", displayName: "Alice", email: "a@x.example", role: "networks/1111/roles/-1", active: true, serviceAccount: false };
  const BOT = { name: "networks/1111/users/10", displayName: "SA Bot", email: "sa@x.iam", role: "networks/1111/roles/2", active: true, serviceAccount: true };
  const ROLES = { roles: [{ name: "networks/1111/roles/-1", displayName: "Administrator" }, { name: "networks/1111/roles/2", displayName: "Trafficker" }] };

  /** Routes users and roles by URL; `users` decides what the users endpoint returns. */
  function route(users: (url: URL) => unknown, single: Record<string, unknown> = {}) {
    vi.mocked(fetch).mockImplementation(async (input) => {
      const u = String(input);
      if (u.includes("/roles")) return jsonResponse(ROLES);
      // direct GET networks/{n}/users/{id} — the fallback for ids users.list omits
      const one = /\/users\/(-?\d+)(\?|$)/.exec(u);
      if (one) {
        const hit = single[one[1]!];
        return hit
          ? jsonResponse(hit)
          : new Response(JSON.stringify({ error: { code: 404, message: "not found", status: "NOT_FOUND" } }), { status: 404 });
      }
      if (u.includes("/users")) return jsonResponse(users(new URL(u)));
      throw new Error(`unexpected ${u}`);
    });
  }
  const userCalls = () =>
    vi.mocked(fetch).mock.calls.map(([u]) => String(u)).filter((u) => /\/users(\?|$)/.test(u)).map((u) => new URL(u));

  it("searches by name OR email server-side (escaped, not interpolated) and resolves role names", async () => {
    route(() => ({ users: [ALICE], totalSize: 1 }));
    const result = (await usersTool.handler({ search: "ali" })) as { items: Array<Record<string, unknown>> };
    const q = userCalls()[0]!;
    expect(q.searchParams.get("filter")).toBe('((displayName = "*ali*") OR (email = "*ali*")) AND (active = true)');
    expect(q.searchParams.get("orderBy")).toBe("displayName");
    expect(result.items[0]).toMatchObject({ id: "9", name: "Alice", roleId: "-1", roleName: "Administrator", isServiceAccount: false });
  });

  it("filters service accounts out SERVER-side on request, so the total stays pageable", async () => {
    route(() => ({ users: [ALICE], totalSize: 1 }));
    const result = (await usersTool.handler({ include_service_accounts: false })) as { items: Array<Record<string, unknown>>; total: number };
    expect(userCalls()[0]!.searchParams.get("filter")).toBe("(active = true) AND (serviceAccount = false)");
    expect(result.items.length).toBe(1);
    expect(result.total).toBe(1);
  });

  // Regression this guarded (SOAP era): a client-side filter masqueraded as
  // pagination — user_ids=[3 ids] returned total 3 / items 2 / nextOffset 2, and
  // the hidden user owned a deal to 2030. REST filters server-side now; the
  // remaining risk is a requested id silently vanishing, so it must be NAMED.
  it("names requested ids that did not come back, never as truncation", async () => {
    route(() => ({ users: [ALICE, BOT], totalSize: 2 }));
    const result = (await usersTool.handler({ user_ids: ["9", "10", "11"] })) as {
      items: unknown[];
      total: number;
      truncated: boolean;
      nextOffset?: number;
      notReturned?: string[];
      notReturnedReason?: string;
    };
    expect(result.items.length).toBe(2);
    expect(result.total).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.nextOffset).toBeUndefined(); // no phantom cursor
    expect(result.notReturned).toEqual(["11"]);
    expect(result.notReturnedReason).toContain("include_inactive");
  });

  it("id lookups query by id only and apply the active/service-account filters in code (so a filtered user is never mistaken for a missing one)", async () => {
    const SA = { name: "networks/1111/users/10", displayName: "SA Bot", active: true, serviceAccount: true };
    route(() => ({ users: [ALICE, SA] }));
    const result = (await usersTool.handler({ user_ids: ["9", "10", "11"], include_service_accounts: false })) as {
      items: Array<Record<string, unknown>>;
      notReturned?: string[];
    };
    expect(userCalls()[0]!.searchParams.get("filter")).toBe(
      '(name = "networks/1111/users/9") OR (name = "networks/1111/users/10") OR (name = "networks/1111/users/11")',
    );
    expect(result.items.map((u) => u.id)).toEqual(["9"]);
    // 10 was filtered (service account), 11 is absent — both are named, never silently dropped
    expect(result.notReturned).toEqual(["10", "11"]);
  });

  it("an id users.list omits is resolved by a direct GET; an id absent from both lands in notReturned", async () => {
    // live: users.list omits some real users that GET returns ("Google Publisher Support")
    const SUPPORT = { name: "networks/1111/users/160001", displayName: "Google Publisher Support", active: true, serviceAccount: false };
    route(() => ({ users: [ALICE] }), { "160001": SUPPORT });
    const result = (await usersTool.handler({ user_ids: ["9", "160001", "11"] })) as {
      items: Array<Record<string, unknown>>;
      notReturned?: string[];
    };
    expect(result.items.map((u) => u.id).sort()).toEqual(["160001", "9"]);
    expect(result.notReturned).toEqual(["11"]);
  });

  const inTeams = (u: object, ...ids: string[]) => ({ ...u, teamAssociations: ids.map((id) => ({ team: `networks/1111/teams/${id}` })) });

  it("team_id (incl. -1) keeps the members, narrows by user_ids, and names an inactive member", async () => {
    const all = [inTeams(BOT, "-1"), inTeams(ALICE, "-1", "5"), inTeams({ ...ALICE, name: "networks/1111/users/12", active: false }, "-1"), { ...ALICE, name: "networks/1111/users/13" }] as Array<{ name: string }>;
    route((url) => ({ users: all.filter((u) => (url.searchParams.get("filter") ?? u.name).includes(u.name)) }));
    const ids = async (args: object) => {
      const r = (await usersTool.handler(args)) as { items: Array<{ id: string }>; notReturned?: string[] };
      return [r.items.map((u) => u.id), r.notReturned];
    };
    expect(await ids({ team_id: "-1" })).toEqual([["9", "10"], ["12"]]);
    expect(await ids({ team_id: "5" })).toEqual([["9"], undefined]);
    expect(await ids({ team_id: "-1", user_ids: ["10", "13"] })).toEqual([["10"], undefined]);
  });

  it("include_teams lists each user's team ids without another lookup", async () => {
    route(() => ({ users: [inTeams(ALICE, "-1", "5"), BOT], totalSize: 2 }));
    const result = (await usersTool.handler({ include_teams: true })) as { items: Array<Record<string, unknown>> };
    expect(result.items.map((u) => u.teamIds)).toEqual([["-1", "5"], []]);
    expect(userCalls()).toHaveLength(1);
  });

  it("an empty team says so", async () => {
    route(() => ({ users: [ALICE] }));
    const result = (await usersTool.handler({ team_id: "42" })) as { items: unknown[]; note?: string };
    expect(result.items).toEqual([]);
    expect(result.note).toContain("no members");
  });
});
