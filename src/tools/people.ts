import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restGet, restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains, inList, or } from "../gam/rest/filter.js";
import { page } from "../gam/shape.js";
import { GamError } from "../gam/errors.js";
import { soapCall, child, children, text } from "../gam/soap/client.js";
import { statementXml, MAX_PAGE_SIZE } from "../gam/soap/statement.js";
import { defineTool } from "./registry.js";

/**
 * I2 gam_teams (REST) · I3 gam_users (REST users.list since rev 20261203; team
 * MEMBERSHIP has no REST equivalent, so that one lookup stays on SOAP
 * UserTeamAssociationService).
 */

interface RestTeam {
  name?: string;
  displayName?: string;
  description?: string;
  accessType?: string;
  allCompaniesAccess?: boolean;
  allInventoryAccess?: boolean;
  status?: string;
}

export const teamsTool = defineTool({
  name: "gam_teams",
  description:
    "MODE: read-only. UI: **Admin → Access & authorization**. List/search the network's teams: id, name, description, access type, all-companies/" +
    "all-inventory flags, status. OUTPUT: team rows — ids resolve the teamIds on orders (gam_find_orders) and " +
    "companies. Team MEMBERSHIP (which users) lives on gam_users (team_id param). " +
    "WHEN TO USE: resolving team ids→names on orders/advertisers; listing the team structure.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on team name."),
    status: z.enum(["ACTIVE", "INACTIVE"]).optional().describe("Only this status. Default: all."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 50."),
    page_token: z.string().optional().describe("Continuation token from the previous page's next_page_token."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 50;
    const filter = and(
      (args.search as string | undefined) ? contains("displayName", args.search as string) : undefined,
      (args.status as string | undefined) ? cond("status", "=", args.status as string) : undefined,
    );
    const { items, totalSize, exhausted, nextPageToken } = await restListAll<RestTeam>(
      `networks/${networkCode}/teams`,
      networkCode,
      "teams",
      { filter: filter || undefined, maxItems: limit, pageToken: args.page_token as string | undefined },
    );
    const rows = items.map((t) => ({
      id: idFromResourceName(t.name),
      name: t.displayName,
      description: t.description,
      accessType: t.accessType,
      allCompaniesAccess: t.allCompaniesAccess ?? false,
      allInventoryAccess: t.allInventoryAccess ?? false,
      status: t.status,
    }));
    return { networkCode, ...page(rows, { limit, total: totalSize, hasMore: !exhausted }), ...(nextPageToken ? { next_page_token: nextPageToken } : {}) };
  },
});

interface RestUser {
  name?: string;
  displayName?: string;
  email?: string;
  role?: string;
  active?: boolean;
  serviceAccount?: boolean;
}

interface UserRow {
  id?: string;
  name?: string;
  email?: string;
  roleId?: string;
  roleName?: string;
  isActive: boolean;
  isServiceAccount: boolean;
  teamIds?: string[];
}

async function fetchTeamUserIds(networkCode: string, teamId: string): Promise<string[] & { truncated?: boolean }> {
  const result = await soapCall({
    service: "UserTeamAssociationService",
    method: "getUserTeamAssociationsByStatement",
    bodyXml: `<filterStatement>${statementXml({ where: "teamId = :teamId", limit: MAX_PAGE_SIZE, values: { teamId: Number(teamId) } })}</filterStatement>`,
    networkCode,
  });
  const rval = child(result.response, "rval");
  const ids: string[] & { truncated?: boolean } = children(rval, "results")
    .map((r) => text(r as Record<string, unknown>, "userId"))
    .filter((id): id is string => id !== undefined);
  if (Number(text(rval, "totalResultSetSize") ?? 0) > ids.length) ids.truncated = true; // one SOAP page = 500 rows
  return ids;
}

async function fetchTeamsForUsers(networkCode: string, userIds: string[]): Promise<Map<string, string[]> & { truncated?: boolean }> {
  const byUser: Map<string, string[]> & { truncated?: boolean } = new Map<string, string[]>();
  const ids = userIds.filter((id) => /^-?\d+$/.test(id));
  if (ids.length === 0) return byUser;
  const result = await soapCall({
    service: "UserTeamAssociationService",
    method: "getUserTeamAssociationsByStatement",
    bodyXml: `<filterStatement>${statementXml({ where: `userId IN (${ids.join(", ")})`, limit: MAX_PAGE_SIZE })}</filterStatement>`,
    networkCode,
  });
  const rval = child(result.response, "rval");
  if (Number(text(rval, "totalResultSetSize") ?? 0) > children(rval, "results").length) byUser.truncated = true;
  for (const row of children(rval, "results")) {
    const userId = text(row as Record<string, unknown>, "userId");
    const teamId = text(row as Record<string, unknown>, "teamId");
    if (userId === undefined || teamId === undefined) continue;
    byUser.set(userId, [...(byUser.get(userId) ?? []), teamId]);
  }
  return byUser;
}

async function roleNames(networkCode: string): Promise<Map<string, string>> {
  const { items } = await restListAll<{ name?: string; displayName?: string }>(`networks/${networkCode}/roles`, networkCode, "roles", { maxItems: 500 });
  return new Map(items.map((r) => [idFromResourceName(r.name) ?? "", r.displayName ?? ""]));
}

/**
 * Users by id. users.list (REST and SOAP alike) omits some real users that a
 * direct GET returns — e.g. Google's own "Google Publisher Support" user, which can make
 * changes on a network (live 2026-12-06). So: list by id WITHOUT the caller's
 * filters (so a missing id really is missing from the list, not just filtered),
 * GET each truly-missing id, then apply `keep` to everything in code. Missing
 * ids are rare, so the GET fallback needs no cap.
 */
export async function fetchUsersByIds(networkCode: string, ids: string[], keep: (u: RestUser) => boolean = () => true): Promise<RestUser[]> {
  const users = `networks/${networkCode}/users`;
  const unique = [...new Set(ids.filter((id) => /^-?\d+$/.test(id)))];
  const out: RestUser[] = [];
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    const { items } = await restListAll<RestUser>(users, networkCode, "users", {
      filter: inList("name", chunk.map((id) => `${users}/${id}`)),
      maxItems: chunk.length,
    });
    out.push(...items);
  }
  const got = new Set(out.map((u) => idFromResourceName(u.name)));
  for (const id of unique.filter((id) => !got.has(id))) {
    try {
      out.push((await restGet(`${users}/${id}`, networkCode)) as RestUser);
    } catch (error) {
      // only a definite NOT_FOUND means absent (or id 0 = "system"); a quota/5xx/auth error must not
      // be reported as "not on this network"
      if (!(error instanceof GamError && error.shape.type === "NOT_FOUND")) throw error;
    }
  }
  return out.filter(keep);
}

const ID_SET_MAX = 500;

export const usersTool = defineTool({
  name: "gam_users",
  description:
    "MODE: read-only. UI: **Admin → Access & authorization**. List/search the network's users: id, name, email, role (id + name), active + service-account flags — " +
    "and optionally their team memberships (include_teams) or only the members of one team (team_id). Sorted by name. " +
    "OUTPUT: user rows; ids resolve trafficker/salesperson on orders and proposals. Ids you asked for that did not come back are " +
    "listed under notReturned, never silently dropped. " +
    "WHEN TO USE: 'who is on team X', resolving trafficker ids→names, finding a colleague's user id.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on user name OR email."),
    team_id: z.string().regex(/^-?\d+$/).optional().describe("Only members of this team (gam_teams for ids; built-in teams have negative ids like -1)."),
    user_ids: z.array(z.string().regex(/^-?\d+$/)).max(50).optional().describe("Fetch specific users by id."),
    include_inactive: z.boolean().optional().describe("Default false."),
    include_service_accounts: z.boolean().optional().describe("Default true (service accounts are flagged)."),
    include_teams: z.boolean().optional().describe("Attach each user's team ids (one extra lookup)."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 50."),
    page_token: z.string().optional().describe("Continue a previous listing."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 50;
    const users = `networks/${networkCode}/users`;

    // every filter runs SERVER-side, so totals describe exactly what can be paged
    const search = args.search as string | undefined;
    const base = and(
      search ? or(contains("displayName", search), contains("email", search)) : undefined,
      args.include_inactive ? undefined : cond("active", "=", true),
      args.include_service_accounts === false ? cond("serviceAccount", "=", false) : undefined,
    );

    let ids: string[] | undefined = args.user_ids as string[] | undefined;
    let teamTruncated = false;
    if (args.team_id) {
      const members = await fetchTeamUserIds(networkCode, args.team_id as string);
      if (members.length === 0) return { networkCode, teamId: args.team_id, ...page([], { limit, total: 0 }), note: "team has no members" };
      teamTruncated = members.truncated === true;
      ids = ids ? ids.filter((id) => members.includes(id)) : members;
    }

    let raw: RestUser[];
    let envelope: Record<string, unknown>;
    if (ids) {
      // id-set mode: resolve the whole set, no cursor
      const search = (args.search as string | undefined)?.toLowerCase();
      raw = await fetchUsersByIds(networkCode, ids.slice(0, ID_SET_MAX), (u) =>
        (args.include_inactive || u.active === true) &&
        (args.include_service_accounts !== false || u.serviceAccount !== true) &&
        (!search || `${u.displayName ?? ""} ${u.email ?? ""}`.toLowerCase().includes(search)),
      );
      raw.sort((a, b) => (a.displayName ?? "").localeCompare(b.displayName ?? ""));
      const got = new Set(raw.map((u) => idFromResourceName(u.name)));
      // team-derived ids count too: an inactive member dropped by the default filter must be named
      const missing = ids.slice(0, ID_SET_MAX).filter((id) => !got.has(id));
      const total = raw.length;
      raw = raw.slice(0, limit);
      const notes = [
        ...(ids.length > ID_SET_MAX ? [`team has ${ids.length} members — first ${ID_SET_MAX} resolved`] : []),
        ...(total > raw.length ? [`showing ${raw.length} of ${total} — raise limit (max 500) for the rest; this mode has no cursor`] : []),
      ];
      envelope = {
        items: raw,
        total,
        truncated: total > raw.length,
        ...(notes.length ? { note: notes.join("; ") } : {}),
        ...(missing.length
          ? {
              notReturned: missing,
              notReturnedReason: "not on this network, or excluded by the active/service-account filters (include_inactive / include_service_accounts)",
            }
          : {}),
      };
    } else {
      const listed = await restListAll<RestUser>(users, networkCode, "users", {
        filter: base || undefined,
        orderBy: "displayName",
        maxItems: limit,
        pageToken: args.page_token as string | undefined,
      });
      raw = listed.items;
      envelope = {
        ...page(raw, { limit, total: listed.totalSize, hasMore: !listed.exhausted }),
        ...(listed.nextPageToken ? { next_page_token: listed.nextPageToken } : {}),
      };
    }

    const roles = raw.length ? await roleNames(networkCode) : new Map<string, string>();
    let rows: UserRow[] = raw.map((u) => {
      const roleId = idFromResourceName(u.role);
      return {
        id: idFromResourceName(u.name),
        name: u.displayName,
        email: u.email,
        roleId,
        roleName: roleId ? roles.get(roleId) : undefined,
        isActive: u.active === true,
        isServiceAccount: u.serviceAccount === true,
      };
    });
    if (args.include_teams && rows.length > 0) {
      const teams = await fetchTeamsForUsers(networkCode, rows.map((u) => u.id).filter((id): id is string => id !== undefined));
      rows = rows.map((u) => ({ ...u, teamIds: u.id !== undefined ? (teams.get(u.id) ?? []) : [] }));
      if (teams.truncated) envelope.teamIdsTruncated = "more than 500 team memberships across these users — some teamIds lists are incomplete (an empty list may not mean 'no teams')";
    }
    if (teamTruncated) envelope.teamMembersTruncated = "team has more than 500 member rows — only the first 500 were resolved";
    const defaults = [
      ...(args.include_inactive ? [] : ["include_inactive not set → active users only"]),
    ];
    return {
      networkCode,
      ...(args.team_id ? { teamId: args.team_id } : {}),
      ...envelope,
      ...(defaults.length ? { defaults_applied: defaults } : {}),
      items: rows,
    };
  },
});
