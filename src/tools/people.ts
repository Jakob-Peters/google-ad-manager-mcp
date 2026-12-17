import { z } from "zod";
import { resolveNetwork } from "../config.js";
import { restGet, restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains, inList, or } from "../gam/rest/filter.js";
import { page } from "../gam/shape.js";
import { GamError } from "../gam/errors.js";
import { defineTool, networkCodeInput } from "./registry.js";
import { defineRestListTool } from "./rest-list.js";

/**
 * I2 gam_teams (REST) · I3 gam_users (REST). Each user carries its
 * team memberships; GAM cannot filter on them, so team_id alone reads every user.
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

export const teamsTool = defineRestListTool({
  name: "gam_teams",
  description:
    "MODE: read-only. UI: **Admin → Access & authorization**. List/search the network's teams: id, name, description, access type, all-companies/" +
    "all-inventory flags, status. OUTPUT: team rows — ids resolve the teamIds on orders (gam_find_orders) and " +
    "companies. Team MEMBERSHIP (which users) lives on gam_users (team_id param). " +
    "WHEN TO USE: resolving team ids→names on orders/advertisers; listing the team structure.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on team name."),
    status: z.enum(["ACTIVE", "INACTIVE"]).optional().describe("Only this status. Default: all."),
  },
  resource: "teams",
  pageTokenDescription: "Continuation token from the previous page's next_page_token.",
  filter: ({ args }) =>
    and(
      args.search ? contains("displayName", args.search as string) : undefined,
      args.status ? cond("status", "=", args.status as string) : undefined,
    ),
  row: (t: RestTeam) => ({
    id: idFromResourceName(t.name),
    name: t.displayName,
    description: t.description,
    accessType: t.accessType,
    allCompaniesAccess: t.allCompaniesAccess ?? false,
    allInventoryAccess: t.allInventoryAccess ?? false,
    status: t.status,
  }),
});

interface RestUser {
  name?: string;
  displayName?: string;
  email?: string;
  role?: string;
  active?: boolean;
  serviceAccount?: boolean;
  teamAssociations?: Array<{ team?: string }>;
}

const teamIdsOf = (u: RestUser) => (u.teamAssociations ?? []).flatMap((t) => idFromResourceName(t.team) ?? []);

async function roleNames(networkCode: string): Promise<Map<string, string>> {
  const { items } = await restListAll<{ name?: string; displayName?: string }>(`networks/${networkCode}/roles`, networkCode, "roles", { maxItems: 500 });
  return new Map(items.map((r) => [idFromResourceName(r.name) ?? "", r.displayName ?? ""]));
}

/**
 * Users by id. users.list (REST and SOAP alike) omits some real users that a
 * direct GET returns — e.g. Google's own "Google Publisher Support" user, which can make
 * changes on a network (live 2026-12-06). So: list by id WITHOUT the caller's
 * filters (so a missing id really is missing from the list, not just filtered),
 * GET each truly-missing id; the caller filters in code. Missing
 * ids are rare, so the GET fallback needs no cap.
 */
export async function fetchUsersByIds(networkCode: string, ids: string[]): Promise<RestUser[]> {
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
  return out;
}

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
    include_teams: z.boolean().optional().describe("Attach each user's team ids."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 50."),
    page_token: z.string().optional().describe("Continue a previous listing."),
    network_code: networkCodeInput,
  },
  handler: async (args) => {
    const networkCode = resolveNetwork(args);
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
    let members: RestUser[] | undefined;
    if (args.team_id) {
      const pool = ids ? await fetchUsersByIds(networkCode, ids) : (await restListAll<RestUser>(users, networkCode, "users", { maxItems: 100_000 })).items;
      members = pool.filter((u) => teamIdsOf(u).includes(args.team_id as string));
      if (members.length === 0) return { networkCode, teamId: args.team_id, ...page([], { limit, total: 0 }), note: ids ? "none of these users is in the team" : "team has no members" };
      ids = members.map((u) => idFromResourceName(u.name)!);
    }

    let raw: RestUser[];
    let envelope: Record<string, unknown>;
    if (ids) {
      // id-set mode: resolve the whole set, no cursor
      const search = (args.search as string | undefined)?.toLowerCase();
      raw = (members ?? (await fetchUsersByIds(networkCode, ids))).filter((u) =>
        (args.include_inactive || u.active === true) &&
        (args.include_service_accounts !== false || u.serviceAccount !== true) &&
        (!search || `${u.displayName ?? ""} ${u.email ?? ""}`.toLowerCase().includes(search)),
      );
      raw.sort((a, b) => (a.displayName ?? "").localeCompare(b.displayName ?? ""));
      const got = new Set(raw.map((u) => idFromResourceName(u.name)));
      // team-derived ids count too: an inactive member dropped by the default filter must be named
      const missing = ids.filter((id) => !got.has(id));
      const total = raw.length;
      raw = raw.slice(0, limit);
      envelope = {
        items: raw,
        total,
        truncated: total > raw.length,
        ...(total > raw.length ? { note: `showing ${raw.length} of ${total} — raise limit (max 500) for the rest; this mode has no cursor` } : {}),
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
    const rows = raw.map((u) => {
      const roleId = idFromResourceName(u.role);
      return {
        id: idFromResourceName(u.name),
        name: u.displayName,
        email: u.email,
        roleId,
        roleName: roleId ? roles.get(roleId) : undefined,
        isActive: u.active === true,
        isServiceAccount: u.serviceAccount === true,
        ...(args.include_teams ? { teamIds: teamIdsOf(u) } : {}),
      };
    });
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
