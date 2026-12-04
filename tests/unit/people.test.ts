import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { teamsTool, usersTool } = await import("../../src/tools/people.js");

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

function soapUsers(inner: string): Response {
  return new Response(
    `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><getUsersByStatementResponse xmlns="ns"><rval>${inner}</rval></getUsersByStatementResponse></soap:Body></soap:Envelope>`,
    { status: 200 },
  );
}

function soapUta(inner: string): Response {
  return new Response(
    `<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><getUserTeamAssociationsByStatementResponse xmlns="ns"><rval>${inner}</rval></getUserTeamAssociationsByStatementResponse></soap:Body></soap:Envelope>`,
    { status: 200 },
  );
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

  const USER_XML =
    "<totalResultSetSize>2</totalResultSetSize>" +
    "<results><id>9</id><name>Alice</name><email>a@x.example</email><roleId>-1</roleId><roleName>Administrator</roleName><isActive>true</isActive><isServiceAccount>false</isServiceAccount></results>" +
    "<results><id>10</id><name>SA Bot</name><email>sa@x.iam</email><roleId>2</roleId><roleName>Trafficker</roleName><isActive>true</isActive><isServiceAccount>true</isServiceAccount></results>";

  it("searches by name/email via LIKE bind variable and shapes rows", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(soapUsers(USER_XML));
    const result = (await usersTool.handler({ search: "ali" })) as { items: Array<Record<string, unknown>> };
    const sent = String((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body);
    expect(sent).toContain("name LIKE :search OR email LIKE :search");
    expect(sent).toContain("<value>%ali%</value>"); // bound, not interpolated
    expect(result.items[0]).toMatchObject({ id: 9, name: "Alice", roleName: "Administrator", isServiceAccount: false });
  });

  it("filters service accounts out on request", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(soapUsers(USER_XML));
    const result = (await usersTool.handler({ include_service_accounts: false })) as { items: Array<Record<string, unknown>> };
    expect(result.items.length).toBe(1);
    expect(result.items[0]!.name).toBe("Alice");
  });

  // A client-side filter must never masquerade as pagination. Live repro:
  // user_ids=[3 ids] returned total 3 / items 2 / nextOffset 2, and following
  // that cursor yields nothing — the third user was inactive, not on page 2.
  const MIXED_XML =
    "<totalResultSetSize>3</totalResultSetSize>" +
    "<results><id>9</id><name>Alice</name><isActive>true</isActive><isServiceAccount>false</isServiceAccount></results>" +
    "<results><id>10</id><name>SA Bot</name><isActive>true</isActive><isServiceAccount>true</isServiceAccount></results>" +
    "<results><id>11</id><name>Gone Person</name><isActive>false</isActive><isServiceAccount>false</isServiceAccount></results>";

  it("reports a client-side filter as filtering, never as truncation", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(soapUsers(MIXED_XML));
    const result = (await usersTool.handler({ user_ids: ["9", "10", "11"] })) as {
      items: unknown[];
      total: number;
      truncated: boolean;
      nextOffset?: number;
      filteredOut?: Array<{ id: number; reason: string }>;
      note?: string;
    };
    expect(result.items.length).toBe(2);
    expect(result.total).toBe(2); // the total describes what is pageable
    expect(result.truncated).toBe(false);
    expect(result.nextOffset).toBeUndefined(); // no phantom cursor
    expect(result.filteredOut).toEqual([{ id: 11, name: "Gone Person", reason: expect.stringContaining("inactive") }]);
    expect(result.note).toContain("NOT reachable by paging");
  });

  it("names every filter that dropped a row, not just the first", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(soapUsers(MIXED_XML));
    const result = (await usersTool.handler({ user_ids: ["9", "10", "11"], include_service_accounts: false })) as {
      items: unknown[];
      total: number;
      filteredOut?: Array<{ id: number; reason: string }>;
    };
    expect(result.items.length).toBe(1);
    expect(result.total).toBe(1);
    expect(result.filteredOut?.map((f) => f.id).sort()).toEqual([10, 11]);
  });

  it("team_id (incl. -1) resolves members via UTA then fetches those users", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(soapUta("<totalResultSetSize>2</totalResultSetSize><results><userId>9</userId><teamId>-1</teamId></results><results><userId>10</userId><teamId>-1</teamId></results>"))
      .mockResolvedValueOnce(soapUsers(USER_XML));
    const result = (await usersTool.handler({ team_id: "-1" })) as { items: unknown[] };
    expect(result.items.length).toBe(2);
    const userQuery = String((vi.mocked(fetch).mock.calls[1]![1] as RequestInit).body);
    expect(userQuery).toContain("id IN (9, 10)");
  });

  it("include_teams attaches team ids via one batched UTA lookup", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(soapUsers(USER_XML))
      .mockResolvedValueOnce(soapUta("<results><userId>9</userId><teamId>-1</teamId></results><results><userId>9</userId><teamId>5</teamId></results>"));
    const result = (await usersTool.handler({ include_teams: true })) as { items: Array<Record<string, unknown>> };
    expect(result.items[0]!.teamIds).toEqual([-1, 5]);
    expect(result.items[1]!.teamIds).toEqual([]);
  });

  it("empty team returns an honest empty result without a user query", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(soapUta("<totalResultSetSize>0</totalResultSetSize>"));
    const result = (await usersTool.handler({ team_id: "42" })) as { items: unknown[]; note?: string };
    expect(result.items).toEqual([]);
    expect(result.note).toContain("no members");
    expect(vi.mocked(fetch).mock.calls.length).toBe(1);
  });
});
