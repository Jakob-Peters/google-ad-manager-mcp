import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/gam/auth.js", () => ({
  getAccessToken: vi.fn(async () => "test-token"),
}));

process.env.GOOGLE_AD_MANAGER_NETWORK_CODE = "1111";

const { companiesTool } = await import("../../src/tools/companies.js");

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

const COMPANY = {
  name: "networks/1111/companies/900",
  displayName: "ACME Media",
  type: "ADVERTISER",
  creditStatus: "ON_HOLD",
  email: "billing@acme.example",
  appliedTeams: ["networks/1111/teams/5"],
  updateTime: "2026-08-01T00:00:00Z",
};

describe("gam_companies", () => {
  beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
  afterEach(() => vi.unstubAllGlobals());

  it("filters by search/type/credit status and shapes rows", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ companies: [COMPANY], totalSize: 1 }));
    const result = (await companiesTool.handler({ search: "acme", type: "ADVERTISER", credit_status: "ON_HOLD" })) as {
      items: Array<Record<string, unknown>>;
    };
    const url = decodeURIComponent(String(vi.mocked(fetch).mock.calls[0]![0])).replace(/\+/g, " ");
    expect(url).toContain('displayName = "*acme*"');
    expect(url).toContain('type = "ADVERTISER"');
    expect(url).toContain('creditStatus = "ON_HOLD"');
    expect(result.items[0]).toMatchObject({
      id: "900",
      name: "ACME Media",
      creditStatus: "ON_HOLD",
      teamIds: ["5"],
    });
    expect(result.items[0]!.contacts).toBeUndefined(); // not requested
  });

  it("joins contacts per company on request; join failure degrades to a note", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({ companies: [COMPANY], totalSize: 1 }))
      .mockResolvedValueOnce(
        jsonResponse({
          contacts: [
            {
              name: "networks/1111/contacts/1",
              company: "networks/1111/companies/900",
              displayName: "Jane Doe",
              email: "jane@acme.example",
              title: "CMO",
              workPhone: "+45 1234",
              status: "USER_ACTIVE",
            },
          ],
        }),
      );
    const result = (await companiesTool.handler({ include_contacts: true })) as { items: Array<Record<string, unknown>> };
    const contactsUrl = decodeURIComponent(String(vi.mocked(fetch).mock.calls[1]![0])).replace(/\+/g, " ");
    expect(contactsUrl).toContain('company = "networks/1111/companies/900"');
    expect(result.items[0]!.contacts).toEqual([
      { name: "Jane Doe", email: "jane@acme.example", title: "CMO", phone: "+45 1234", status: "USER_ACTIVE" },
    ]);

    // failure path
    vi.mocked(fetch)
      .mockResolvedValueOnce(jsonResponse({ companies: [COMPANY], totalSize: 1 }))
      .mockRejectedValueOnce(new Error("contacts down"));
    const failed = (await companiesTool.handler({ include_contacts: true })) as Record<string, unknown>;
    expect((failed.items as unknown[]).length).toBe(1);
    expect(String(failed.contactsNote)).toContain("failed");
  });

  it("token paging never drops a row: pageSize equals limit exactly, token surfaced with truncated", async () => {
    // regression for the systemic limit+1 overfetch bug: the discarded extra row
    // sat BEFORE the returned token, so every page boundary lost one row
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ companies: [COMPANY, { ...COMPANY, name: "networks/1111/companies/901" }], nextPageToken: "tok2", totalSize: 5 }),
    );
    const result = (await companiesTool.handler({ limit: 2 })) as {
      items: unknown[];
      truncated: boolean;
      next_page_token?: string;
    };
    const url = String(vi.mocked(fetch).mock.calls[0]![0]);
    expect(url).toContain("pageSize=2"); // NOT limit+1
    expect(result.items).toHaveLength(2); // every fetched row is shown — none dropped
    expect(result.truncated).toBe(true);
    expect(result.next_page_token).toBe("tok2"); // token sits exactly after the last shown row
  });

  it("fetches specific ids via an OR chain of resource-name equalities (companyId is not filterable since rev 20261210)", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ companies: [COMPANY], totalSize: 1 }));
    await companiesTool.handler({ company_ids: ["900", "901"] });
    const url = decodeURIComponent(String(vi.mocked(fetch).mock.calls[0]![0])).replace(/\+/g, " ");
    expect(url).toContain('(name = "networks/1111/companies/900") OR (name = "networks/1111/companies/901")');
  });

  it("kind=third_party and kind=rich_media switch resource and shape", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ thirdPartyCompanies: [{ name: "networks/1111/thirdPartyCompanies/1", displayName: "ValueClick", type: "AD_NETWORK", status: "ACTIVE" }], totalSize: 728 }),
    );
    const third = (await companiesTool.handler({ kind: "third_party" })) as { items: Array<Record<string, unknown>>; kind: string };
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toContain("/thirdPartyCompanies");
    expect(third.items[0]).toEqual({ id: "1", name: "ValueClick", type: "AD_NETWORK", status: "ACTIVE" });
    expect(third.kind).toBe("third_party");

    vi.mocked(fetch).mockResolvedValueOnce(
      jsonResponse({ richMediaAdsCompanies: [{ name: "networks/1111/richMediaAdsCompanies/2", displayName: "24/7 Media", companyGvlId: "0", gdprStatus: "NOT_COMPLIANT" }], totalSize: 3938 }),
    );
    const rich = (await companiesTool.handler({ kind: "rich_media" })) as { items: Array<Record<string, unknown>> };
    expect(String(vi.mocked(fetch).mock.calls[1]![0])).toContain("/richMediaAdsCompanies");
    expect(rich.items[0]).toMatchObject({ id: "2", name: "24/7 Media", gvlId: "0", gdprStatus: "NOT_COMPLIANT" });
  });
});
