import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains, inList } from "../gam/rest/filter.js";
import { capped, page } from "../gam/shape.js";
import { defineTool } from "./registry.js";

/**
 * I1 gam_companies — advertisers/agencies/house accounts (REST), with credit
 * status, teams, and optional contact join.
 */

interface RestCompany {
  name?: string;
  displayName?: string;
  type?: string;
  creditStatus?: string;
  email?: string;
  phone?: string;
  externalId?: string;
  thirdPartyCompanyId?: string;
  comment?: string;
  primaryContact?: string;
  appliedTeams?: string[];
  appliedLabels?: Array<{ label?: string; negated?: boolean }>;
  updateTime?: string;
}

interface RestThirdPartyCompany { name?: string; displayName?: string; type?: string; status?: string }
interface RestRichMediaAdsCompany { name?: string; displayName?: string; companyGvlId?: string; policyUrl?: string; gdprStatus?: string }

interface RestContact {
  name?: string;
  company?: string;
  displayName?: string;
  email?: string;
  title?: string;
  workPhone?: string;
  cellPhone?: string;
  status?: string;
}

const COMPANY_TYPES = ["ADVERTISER", "HOUSE_ADVERTISER", "AGENCY", "HOUSE_AGENCY", "AD_NETWORK"] as const;
const CREDIT_STATUSES = ["ACTIVE", "INACTIVE", "ON_HOLD", "STOP", "BLOCKED"] as const;

async function fetchContacts(
  networkCode: string,
  companyResourceNames: string[],
): Promise<{ byCompany: Map<string, RestContact[]>; exhausted: boolean }> {
  const byCompany = new Map<string, RestContact[]>();
  if (companyResourceNames.length === 0) return { byCompany, exhausted: true };
  const { items, exhausted } = await restListAll<RestContact>(`networks/${networkCode}/contacts`, networkCode, "contacts", {
    filter: inList("company", companyResourceNames),
    maxItems: 500,
  });
  for (const contact of items) {
    if (!contact.company) continue;
    const list = byCompany.get(contact.company) ?? [];
    list.push(contact);
    byCompany.set(contact.company, list);
  }
  return { byCompany, exhausted };
}

export const companiesTool = defineTool({
  name: "gam_companies",
  description:
    "MODE: read-only. UI: **Admin → Companies**. List/search the network's companies. kind=companies (default) " +
    "id, name, type, CREDIT STATUS (ACTIVE; INACTIVE/ON_HOLD/STOP block activating new line items; BLOCKED stops all serving immediately), " +
    "email/phone, external ids, teams. include_contacts joins each company's contact people (one extra call). " +
    "OUTPUT: company rows — ids resolve the advertiser on orders (gam_find_orders advertiser_id). " +
    "kind=third_party lists ad-technology/third-party companies (vendor type + status); kind=rich_media lists " +
    "rich-media ads companies with their GVL id, GDPR status and policy URL (TCF/consent questions). " +
    "WHEN TO USE: 'find advertiser X', credit-status checks before booking, agency lookups, contact info, " +
    "resolving ad-tech vendor names, consent/GVL vendor questions.",
  inputSchema: {
    kind: z.enum(["companies", "third_party", "rich_media"]).optional().describe("Default companies."),
    search: z.string().optional().describe("Substring match on company name."),
    type: z.enum(COMPANY_TYPES).optional().describe("kind=companies only."),
    credit_status: z.enum(CREDIT_STATUSES).optional().describe("Only companies with this credit status: ACTIVE (can serve); INACTIVE, ON_HOLD, STOP (new line items cannot be activated, running ones continue); BLOCKED (all line items stop serving at once)."),
    company_ids: z.array(z.string().regex(/^\d+$/)).max(50).optional().describe("Fetch specific companies by id."),
    include_contacts: z.boolean().optional().describe("Join contact people per company (default false; first 50 companies)."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 50."),
    page_token: z.string().optional().describe("Continuation token from the previous page's next_page_token."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 50;
    const kind = (args.kind as string | undefined) ?? "companies";

    if (kind !== "companies") {
      const resource = kind === "rich_media" ? "richMediaAdsCompanies" : "thirdPartyCompanies";
      const { items, totalSize, exhausted, nextPageToken } = await restListAll<RestThirdPartyCompany & RestRichMediaAdsCompany>(
        `networks/${networkCode}/${resource}`,
        networkCode,
        resource,
        {
          filter: (args.search as string | undefined) ? contains("displayName", args.search as string) : undefined,
          maxItems: limit,
          pageToken: args.page_token as string | undefined,
        },
      );
      const rows = items.map((c) =>
        kind === "rich_media"
          ? {
              id: idFromResourceName(c.name),
              name: c.displayName,
              gvlId: c.companyGvlId || undefined,
              gdprStatus: c.gdprStatus,
              policyUrl: c.policyUrl || undefined,
            }
          : { id: idFromResourceName(c.name), name: c.displayName, type: c.type, status: c.status },
      );
      const ignored = ["company_ids", "type", "credit_status", "include_contacts"].filter((k) => args[k] !== undefined);
      return {
        networkCode,
        kind,
        ...page(rows, { limit, total: totalSize, hasMore: !exhausted }),
        ...(nextPageToken ? { next_page_token: nextPageToken } : {}),
        ...(ignored.length ? { note: `kind=${kind} supports only search — ${ignored.join(", ")} was IGNORED, results are unfiltered by it` } : {}),
      };
    }

    const ids = args.company_ids as string[] | undefined;
    const filter = and(
      (args.search as string | undefined) ? contains("displayName", args.search as string) : undefined,
      (args.type as string | undefined) ? cond("type", "=", args.type as string) : undefined,
      (args.credit_status as string | undefined) ? cond("creditStatus", "=", args.credit_status as string) : undefined,
      // rev 20261210 removed companyId as a filter field ("not supported for filtering"); the resource name works
      ids && ids.length > 0 ? inList("name", ids.map((id) => `networks/${networkCode}/companies/${id}`)) : undefined,
    );
    const { items, totalSize, exhausted, nextPageToken } = await restListAll<RestCompany>(
      `networks/${networkCode}/companies`,
      networkCode,
      "companies",
      { filter: filter || undefined, maxItems: limit, pageToken: args.page_token as string | undefined },
    );
    const visible = items; // maxItems == limit — restListAll never over-fetches past the token

    let contactsByCompany = new Map<string, RestContact[]>();
    // caveats accumulate: a cap and a failure are independently true, and the
    // reader needs both — the last one written must not silence the first
    const contactNotes: string[] = [];
    if (args.include_contacts) {
      const contactScope = capped(visible, 50, "companies");
      const companyNames = contactScope.items
        .map((c) => c.name)
        .filter((n): n is string => Boolean(n));
      if (contactScope.truncated) {
        contactNotes.push(
          `contacts looked up for the first 50 of ${visible.length} companies — the remainder report no contacts because they were not queried, not because they have none`,
        );
      }
      try {
        const contacts = await fetchContacts(networkCode, companyNames);
        contactsByCompany = contacts.byCompany;
        if (!contacts.exhausted) {
          contactNotes.push("contact join hit its 500-contact cap — some companies' contact lists may be incomplete (empty ≠ none)");
        }
      } catch (error) {
        contactNotes.push(`contact join failed (${error instanceof Error ? error.message : "error"})`);
      }
    }
    const contactsNote = contactNotes.length > 0 ? contactNotes.join("; ") : undefined;

    const rows = visible.map((c) => ({
      id: idFromResourceName(c.name),
      name: c.displayName,
      type: c.type,
      creditStatus: c.creditStatus,
      email: c.email || undefined,
      phone: c.phone || undefined,
      externalId: c.externalId || undefined,
      thirdPartyCompanyId: c.thirdPartyCompanyId || undefined,
      comment: c.comment || undefined,
      teamIds: (c.appliedTeams ?? []).map((t) => idFromResourceName(t)),
      updateTime: c.updateTime,
      ...(args.include_contacts && c.name
        ? {
            contacts: (contactsByCompany.get(c.name) ?? []).map((ct) => ({
              name: ct.displayName,
              email: ct.email || undefined,
              title: ct.title || undefined,
              phone: ct.workPhone || ct.cellPhone || undefined,
              status: ct.status,
            })),
          }
        : {}),
    }));
    return {
      networkCode,
      kind,
      ...page(rows, { limit, total: totalSize, hasMore: !exhausted }),
      ...(nextPageToken ? { next_page_token: nextPageToken } : {}),
      ...(contactsNote ? { contactsNote } : {}),
    };
  },
});
