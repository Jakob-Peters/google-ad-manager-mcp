import { z } from "zod";
import { resolveNetwork } from "../config.js";
import { dayBounds, networkMeta } from "../gam/network-meta.js";
import { idFromResourceName, restListAll } from "../gam/rest/client.js";
import { and, cond } from "../gam/rest/filter.js";
import { listNamed } from "../gam/rest/names.js";
import { fetchUsersByIds } from "./people.js";
import { defineTool, networkCodeInput } from "./registry.js";

/**
 * J2 gam_change_history — networks.changeEvents. Newest first, and that order
 * cannot be changed. A filter on changeTime is required (GAM refuses a list
 * without one); `name <` gives strictly older events, which is the paging.
 */

/** Entity type → REST collection its names come from; undefined = ids only. */
const COLLECTIONS = {
  BASE_RATE: undefined,
  COMPANY: "companies",
  CONTACT: "contacts",
  CREATIVE: "creatives",
  CREATIVE_SET: "creativeSets",
  CUSTOM_FIELD: "customFields",
  CUSTOM_KEY: "customTargetingKeys",
  CUSTOM_VALUE: "customTargetingValues",
  PLACEMENT: "placements",
  AD_UNIT: "adUnits",
  LABEL: "labels",
  LINE_ITEM: "lineItems",
  NETWORK: undefined,
  ORDER: "orders",
  PROPOSAL: "proposals",
  PROPOSAL_LINK: undefined,
  PROPOSAL_LINE_ITEM: "proposalLineItems",
  PACKAGE: undefined,
  ROLE: "roles",
  TEAM: "teams",
  USER: "users",
} as const;
type EntityType = keyof typeof COLLECTIONS;

interface ChangeEvent {
  name?: string;
  changeTime?: string;
  resourceType?: string;
  entityId?: string;
  operationType?: string;
  user?: string;
}

interface ChangeRow {
  id?: string;
  changeTime?: string;
  entityType?: string;
  entityId?: string;
  entityName?: string;
  operation?: string;
  userId?: string;
  userName?: string;
}

/** "2026-12-15T14:08:42 Europe/Berlin" */
const localTime = (time: string, timeZoneId: string) => `${new Date(time).toLocaleString("sv-SE", { timeZone: timeZoneId }).replace(" ", "T")} ${timeZoneId}`;

/** GAM's change log between two local days, newest first, with user names where they can be read. */
export async function listChanges(
  networkCode: string,
  q: { startDate: string; endDate: string; timeZoneId: string; entityType?: string; entityId?: string; userId?: string; beforeId?: string; limit: number },
): Promise<{ changes: ChangeRow[]; hasMore: boolean }> {
  const { items, exhausted } = await restListAll<ChangeEvent>(`networks/${networkCode}/changeEvents`, networkCode, "changeEvents", {
    filter: and(
      cond("changeTime", ">=", dayBounds(q.startDate, q.timeZoneId).start),
      cond("changeTime", "<=", dayBounds(q.endDate, q.timeZoneId).end),
      q.entityType ? cond("resourceType", "=", q.entityType) : undefined,
      q.entityId ? cond("entityId", "=", q.entityId) : undefined,
      q.userId ? cond("user", "=", `networks/${networkCode}/users/${q.userId}`) : undefined,
      q.beforeId ? cond("name", "<", `networks/${networkCode}/changeEvents/${q.beforeId}`) : undefined,
    ),
    maxItems: q.limit,
  });
  const rows = items.map((e): ChangeRow => ({
    id: idFromResourceName(e.name),
    changeTime: e.changeTime && localTime(e.changeTime, q.timeZoneId),
    entityType: e.resourceType,
    entityId: e.entityId,
    operation: e.operationType,
    userId: idFromResourceName(e.user),
  }));
  const users = await fetchUsersByIds(networkCode, rows.flatMap((c) => c.userId ?? [])).catch(() => []); // names are a courtesy
  const userNames = new Map(users.map((u) => [idFromResourceName(u.name), u.displayName]));
  return { changes: rows.map((c) => ({ ...c, userName: userNames.get(c.userId) || undefined })), hasMore: !exhausted };
}

/** "TYPE:id" → name. */
async function entityNames(networkCode: string, changes: ChangeRow[]): Promise<Map<string, string>> {
  const wanted = new Map<EntityType, Set<string>>();
  for (const c of changes) {
    const type = c.entityType as EntityType;
    if (c.entityId && COLLECTIONS[type]) wanted.set(type, (wanted.get(type) ?? new Set()).add(c.entityId));
  }
  const found = await Promise.all([...wanted].map(async ([type, ids]) => {
    const collection = COLLECTIONS[type]!;
    const named = await listNamed(networkCode, collection, [...ids].map((id) => `networks/${networkCode}/${collection}/${id}`));
    return named.flatMap((n) => (n.displayName || n.adTagName ? [[`${type}:${idFromResourceName(n.name)}`, (n.displayName || n.adTagName)!] as const] : []));
  }));
  return new Map(found.flat());
}

export const changeHistoryTool = defineTool({
  name: "gam_change_history",
  description:
    "MODE: read-only. UI: **Admin → Change history**. Who changed what, when: GAM's change log — entity type/id, " +
    "CREATE/UPDATE/DELETE, timestamp, user. Both date bounds are REQUIRED (the log refuses open-ended scans). " +
    "Newest first; page with before_id. User and entity names are resolved where GAM can name them (a deleted object keeps its id only). " +
    "OUTPUT: change rows. WHEN TO USE: 'who paused this line item', 'what changed on order X this week', " +
    "audit questions. NOTE: the log records THAT an entity changed, not field-level diffs, and only changes made IN GAM: " +
    "a tag, wrapper, CMP or site change never shows here, so an empty result does not mean nothing was changed.",
  inputSchema: {
    start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Inclusive, network TZ (required)."),
    end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Inclusive, network TZ (required)."),
    entity_type: z.enum(Object.keys(COLLECTIONS) as [EntityType, ...EntityType[]]).optional().describe("Only changes to this entity type."),
    entity_id: z.string().regex(/^-?\d+$/).optional().describe("Only changes to this entity (pair with entity_type)."),
    user_id: z.string().regex(/^-?\d+$/).optional().describe("Only changes made by this user (gam_users for ids)."),
    before_id: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional()
      .describe("Pagination: the `nextBeforeId` from the previous page (returns strictly older changes)."),
    limit: z.number().int().min(1).max(500).optional().describe("Default 50, max 500."),
    network_code: networkCodeInput,
  },
  handler: async (args) => {
    const networkCode = resolveNetwork(args);
    const startDate = args.start_date as string;
    const endDate = args.end_date as string;
    if (endDate < startDate) throw new Error("end_date must not be before start_date");
    const { timeZoneId } = await networkMeta(networkCode);
    const { changes, hasMore } = await listChanges(networkCode, {
      startDate, endDate, timeZoneId,
      entityType: args.entity_type as string | undefined,
      entityId: args.entity_id as string | undefined,
      userId: args.user_id as string | undefined,
      beforeId: args.before_id as string | undefined,
      limit: (args.limit as number | undefined) ?? 50,
    });
    const names = await entityNames(networkCode, changes);
    return {
      networkCode,
      dateRange: { start: startDate, end: endDate, timeZoneId },
      changeCount: changes.length,
      truncated: hasMore,
      ...(hasMore ? { nextBeforeId: changes.at(-1)?.id } : {}),
      changes: changes.map((c) => ({ ...c, entityName: names.get(`${c.entityType}:${c.entityId}`) })),
      ...(changes.length === 0
        ? { note: "nothing logged in GAM. Changes on the site, in the tag or in a header-bidding wrapper are not in this log: ask the user to check their own change log for these dates" }
        : {}),
    };
  },
});
