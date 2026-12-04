import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { restListAll, idFromResourceName } from "../gam/rest/client.js";
import { and, cond, contains } from "../gam/rest/filter.js";
import { page } from "../gam/shape.js";
import { soapCall, child, children, num, text } from "../gam/soap/client.js";
import { statementXml, MAX_PAGE_SIZE } from "../gam/soap/statement.js";
import { defineTool } from "./registry.js";

/**
 * I2 gam_teams (REST) · I3 gam_users (SOAP — REST users has NO list method and
 * no team memberships; UserService + UserTeamAssociationService fill the gap).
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
    "MODE: read-only. UI: **Admin → Access & authorisation**. List/search the network's teams: id, name, description, access type, all-companies/" +
    "all-inventory flags, status. OUTPUT: team rows — ids resolve the teamIds on orders (gam_find_orders) and " +
    "companies. Team MEMBERSHIP (which users) lives on gam_users (team_id param). " +
    "WHEN TO USE: resolving team ids→names on orders/advertisers; listing the team structure.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on team name."),
    status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
    limit: z.number().int().min(1).max(500).optional().describe("Default 50."),
    page_token: z.string().optional(),
    network_code: z.string().optional(),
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

interface SoapUserRow {
  id?: number;
  name?: string;
  email?: string;
  roleId?: number;
  roleName?: string;
  isActive?: boolean;
  isServiceAccount?: boolean;
  teamIds?: number[];
}

async function fetchTeamUserIds(networkCode: string, teamId: number): Promise<number[]> {
  const result = await soapCall({
    service: "UserTeamAssociationService",
    method: "getUserTeamAssociationsByStatement",
    bodyXml: `<filterStatement>${statementXml({ where: "teamId = :teamId", limit: MAX_PAGE_SIZE, values: { teamId } })}</filterStatement>`,
    networkCode,
  });
  const rval = child(result.response, "rval");
  return children(rval, "results")
    .map((r) => num(r as Record<string, unknown>, "userId"))
    .filter((id): id is number => id !== undefined);
}

async function fetchTeamsForUsers(networkCode: string, userIds: number[]): Promise<Map<number, number[]>> {
  const byUser = new Map<number, number[]>();
  if (userIds.length === 0) return byUser;
  const idList = userIds.map((id) => Math.floor(id)).join(", ");
  const result = await soapCall({
    service: "UserTeamAssociationService",
    method: "getUserTeamAssociationsByStatement",
    bodyXml: `<filterStatement>${statementXml({ where: `userId IN (${idList})`, limit: MAX_PAGE_SIZE })}</filterStatement>`,
    networkCode,
  });
  const rval = child(result.response, "rval");
  for (const row of children(rval, "results")) {
    const userId = num(row as Record<string, unknown>, "userId");
    const teamId = num(row as Record<string, unknown>, "teamId");
    if (userId === undefined || teamId === undefined) continue;
    const list = byUser.get(userId) ?? [];
    list.push(teamId);
    byUser.set(userId, list);
  }
  return byUser;
}

export const usersTool = defineTool({
  name: "gam_users",
  description:
    "MODE: read-only. UI: **Admin → Access & authorisation**. List/search the network's users: id, name, email, role, active + service-account flags — " +
    "and optionally their team memberships (include_teams) or only the members of one team (team_id). " +
    "OUTPUT: user rows; ids resolve trafficker/salesperson on orders. " +
    "WHEN TO USE: 'who is on team X', resolving trafficker ids→names, finding a colleague's user id.",
  inputSchema: {
    search: z.string().optional().describe("Substring match on user name OR email."),
    team_id: z.string().regex(/^-?\d+$/).optional().describe("Only members of this team (gam_teams for ids; built-in teams have negative ids like -1)."),
    user_ids: z.array(z.string().regex(/^-?\d+$/)).max(50).optional().describe("Fetch specific users by id."),
    include_inactive: z.boolean().optional().describe("Default false."),
    include_service_accounts: z.boolean().optional().describe("Default true (service accounts are flagged)."),
    include_teams: z.boolean().optional().describe("Attach each user's team ids (one extra lookup)."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 50."),
    offset: z.number().int().min(0).optional(),
    network_code: z.string().optional(),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 50;
    const offset = (args.offset as number | undefined) ?? 0;

    const conditions: string[] = [];
    const values: Record<string, string | number | boolean> = {};
    if (args.search) {
      conditions.push("(name LIKE :search OR email LIKE :search)");
      values.search = `%${args.search as string}%`;
    }
    if (args.team_id) {
      const memberIds = await fetchTeamUserIds(networkCode, Number(args.team_id));
      if (memberIds.length === 0) {
        return { networkCode, teamId: args.team_id, items: [], total: 0, offset: 0, truncated: false, note: "team has no members" };
      }
      conditions.push(`id IN (${memberIds.map((id) => Math.floor(id)).join(", ")})`);
    }
    if (args.user_ids) {
      conditions.push(`id IN (${(args.user_ids as string[]).map(Number).map(Math.floor).join(", ")})`);
    }

    const result = await soapCall({
      service: "UserService",
      method: "getUsersByStatement",
      bodyXml: `<filterStatement>${statementXml({
        where: conditions.join(" AND ") || undefined,
        orderBy: "name ASC",
        limit: Math.min(limit + 1, MAX_PAGE_SIZE),
        offset,
        values,
      })}</filterStatement>`,
      networkCode,
    });
    const rval = child(result.response, "rval");
    const total = num(rval, "totalResultSetSize");
    let rows: SoapUserRow[] = children(rval, "results").map((u) => {
      const record = u as Record<string, unknown>;
      return {
        id: num(record, "id"),
        name: text(record, "name"),
        email: text(record, "email"),
        roleId: num(record, "roleId"),
        roleName: text(record, "roleName"),
        isActive: text(record, "isActive") === "true",
        isServiceAccount: text(record, "isServiceAccount") === "true",
      };
    });

    // These filters run CLIENT-side, after GAM has already told us how many
    // rows MATCHED. Handing that server total to page() alongside a shortened
    // array makes the gap look like paging: gam_users(user_ids=[3 ids]) returned
    // total 3 / items 2 / nextOffset 2, and following that cursor yields nothing.
    // The dropped user owned a preferred deal flighted to 2030 — a real
    // governance finding, hidden behind what looked like a paging artefact.
    // A filtered-out row is REPORTED, never silently subtracted.
    const filteredOut: Array<{ id?: number; name?: string; reason: string }> = [];
    if (!args.include_inactive) {
      for (const u of rows.filter((u) => !u.isActive)) {
        filteredOut.push({ id: u.id, name: u.name, reason: "inactive (pass include_inactive=true to include)" });
      }
      rows = rows.filter((u) => u.isActive);
    }
    if (args.include_service_accounts === false) {
      for (const u of rows.filter((u) => u.isServiceAccount)) {
        filteredOut.push({ id: u.id, name: u.name, reason: "service account (include_service_accounts=false)" });
      }
      rows = rows.filter((u) => !u.isServiceAccount);
    }
    // the total must describe what the caller can actually page through
    const filteredTotal = total !== undefined ? Math.max(0, total - filteredOut.length) : undefined;

    if (args.include_teams && rows.length > 0) {
      const teams = await fetchTeamsForUsers(
        networkCode,
        rows.map((u) => u.id).filter((id): id is number => id !== undefined),
      );
      rows = rows.map((u) => ({ ...u, teamIds: u.id !== undefined ? (teams.get(u.id) ?? []) : [] }));
    }

    return {
      networkCode,
      ...page(rows, { limit, offset, total: filteredTotal }),
      ...(filteredOut.length > 0
        ? {
            filteredOut,
            note:
              `${filteredOut.length} matching user(s) were filtered out client-side and are NOT reachable by paging — ` +
              `see filteredOut for which and why`,
          }
        : {}),
    };
  },
});
