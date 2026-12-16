import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { networkMeta } from "../gam/network-meta.js";
import { pqlSelect, type PqlValue } from "../gam/soap/pql.js";
import { soapCall, child, children, num, text } from "../gam/soap/client.js";
import { statementXml, MAX_PAGE_SIZE, type BindValue } from "../gam/soap/statement.js";
import { nearestNames } from "../gam/report-vocabulary.js";
import { idFromResourceName, restGet } from "../gam/rest/client.js";
import { fetchUsersByIds } from "./people.js";
import { defineTool } from "./registry.js";

/**
 * A2 gam_pql_query — raw PQL SELECT (SOAP PublisherQueryLanguageService).
 * J2 gam_change_history — the Change_History table with its special rules
 * (both ChangeDateTime bounds required, no OFFSET, page by Id < :id).
 */

const IDENT = /^[A-Za-z][A-Za-z0-9_]*$/;

// WSDL v202605 ChangeHistoryEntityType (UNKNOWN omitted — not queryable)
const CHANGE_ENTITY_TYPES = [
  "BASE_RATE",
  "COMPANY",
  "CONTACT",
  "CREATIVE",
  "CREATIVE_SET",
  "CUSTOM_FIELD",
  "CUSTOM_KEY",
  "CUSTOM_VALUE",
  "PLACEMENT",
  "AD_UNIT",
  "LABEL",
  "LINE_ITEM",
  "NETWORK",
  "ORDER",
  "PROPOSAL",
  "PROPOSAL_LINK",
  "PROPOSAL_LINE_ITEM",
  "PACKAGE",
  "ROLE",
  "TEAM",
  "USER",
] as const;


/**
 * The valid PQL columns for a table.
 *
 * GAM ships no PQL schema — no discovery doc, no WSDL type, nothing. What it
 * DOES do is answer an unknown column with the full valid set:
 *
 *   "Unknown mapping for column 'X'. Possibilities: [Id, Name, Status, …]"
 *
 * so a probe with a name that cannot exist returns the schema. This is only
 * reasonable because the alternative — the state before this existed — was the
 * caller guessing column names one failed round trip at a time.
 */
async function describeTableColumns(networkCode: string, table: string): Promise<string[]> {
  const PROBE = "ZzUnknownColumnProbe";
  try {
    await pqlSelect({
      selectText: `SELECT ${PROBE} FROM ${table}`,
      statement: { limit: 1 },
      networkCode,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const list = /Possibilities:\s*\[([^\]]*)\]/.exec(message);
    if (list) {
      return [...new Set(list[1]!.split(",").map((c) => c.trim()).filter(Boolean))].sort((a, b) =>
        a.localeCompare(b),
      );
    }
    if (/trigger:'/.test(message) && !/Possibilities/.test(message)) {
      // GAM echoes the offending TABLE name when the table itself is unknown
      const trigger = /trigger:'([^']+)'/.exec(message)?.[1];
      if (trigger === table) throw new Error(`PQL table "${table}" does not exist.`);
    }
    return []; // table exists, but GAM disclosed no column list — caller is told
  }
  // the probe somehow succeeded — that means the column exists, which it must not
  throw new Error(`could not describe PQL table "${table}": the probe column unexpectedly resolved`);
}

/**
 * Columns this server has itself executed successfully against a table, used
 * when GAM refuses to disclose the list. VERIFIED, not documented — every one
 * appears in a query this codebase actually runs. Deliberately partial: a
 * short honest list beats a long guessed one.
 */
const VERIFIED_PQL_COLUMNS: Record<string, string[]> = {
  Line_Item: ["Id", "Name", "Targeting"],
  Change_History: ["Id", "ChangeDateTime", "EntityType", "EntityId", "Operation", "UserId"],
  Placement: ["Id", "Name"],
  User: ["Id", "Name", "Email", "RoleId", "RoleName"],
  Geo_Target: ["Id", "Name", "CanonicalParentId", "ParentIds", "CountryCode", "Type", "Targetable"],
  Programmatic_Buyer: ["BuyerAccountId", "Name", "ParentId", "PartnerClientId"],
  Audience_Segment: ["Id", "Name", "CategoryIds"],
  Audience_Segment_Category: ["Id", "Name", "ParentId"],
  Browser: ["Id", "BrowserName", "MajorVersion", "MinorVersion"],
  Device_Category: ["Id", "DeviceCategoryName"],
  Mobile_Device: ["Id", "MobileDeviceName", "MobileDeviceManufacturerId"],
  Device_Manufacturer: ["Id", "MobileDeviceManufacturerName"],
  Operating_System: ["Id", "OperatingSystemName"],
  Time_Zone: ["Id", "StandardGmtOffset"],
  Child_Publisher: ["Id", "Name", "ChildNetworkCode", "SellerId", "ApprovalStatus"],
  Content_Label: ["Id", "Label"],
};


/**
 * Turn "Unknown column: [costperunit]" into something a caller can act on.
 *
 * GAM's own message names the offending column and, on SOME tables, lists the
 * valid ones. On the rest it says nothing useful at all, which costs a round
 * trip and teaches nothing. Where GAM stays silent we go and ask — the same
 * probe describe=true uses — and offer the nearest names ourselves.
 *
 * Best-effort by construction: if the probe fails, the ORIGINAL error is
 * rethrown untouched. An error message must never be replaced by a worse one.
 */
async function teachUnknownColumn(error: unknown, networkCode: string, table: string): Promise<unknown> {
  const message = error instanceof Error ? error.message : String(error);
  const bad =
    /Unknown column:\s*\[([^\]]+)\]/i.exec(message)?.[1] ??
    /Unknown mapping for column '([^']+)'/i.exec(message)?.[1];
  // GAM already listed the possibilities — nothing to add
  if (!bad || /Possibilities:/i.test(message)) return error;

  try {
    const probed = await describeTableColumns(networkCode, table);
    const complete = probed.length > 0;
    const pool = complete ? probed : (VERIFIED_PQL_COLUMNS[table] ?? []);
    if (pool.length === 0) return error;
    const near = nearestNames(bad, pool, 5);
    // A partial list stated as "valid columns" reads as exhaustive, and an
    // agent would conclude Line_Item has three columns. Say which it is.
    const scope = complete
      ? `Valid columns for ${table}: ${pool.join(", ")}.`
      : `GAM does not disclose ${table}'s column list. Columns this server has verified on it: ${pool.join(", ")} — ` +
        `this is NOT the full schema, there are many more; consult Google's PQL reference.`;
    const suffix = near.length > 0 ? ` Did you mean ${near.map((n) => `"${n}"`).join(", ")}? ${scope}` : ` ${scope}`;
    return new Error(`${message}${suffix} PQL column names are case-sensitive and are NOT the REST field names.`);
  } catch {
    return error;
  }
}

export const pqlQueryTool = defineTool({
  name: "gam_pql_query",
  description:
    "MODE: read-only. Run a PQL SELECT against GAM's Publisher Query Language tables (Line_Item incl. its full " +
    "Targeting column for reverse targeting lookups, Ad_Unit, User, Geo_Target, Programmatic_Buyer, Audience_Segment, " +
    "Audience_Segment_Category, Browser, Device_Category, Mobile_Device, Time_Zone, Child_Publisher, MCM_Earnings, Content_Label, Taxonomy_Category, …). describe=true lists a table's columns, but GAM only discloses them for a few (Ad_Unit); for the rest you get the columns known to work, which is not the full set. " +
    "Column/table names are identifier-validated; literal VALUES must go in the `values` map (bind variables — " +
    "quotes in `where` are rejected). OUTPUT: columns + row arrays; int64s beyond 2^53 stay strings. " +
    "WHEN TO USE: data the 'find' tools don't expose, e.g. 'which line items target key X' " +
    "(SELECT Id, Name, Targeting FROM Line_Item WHERE OrderId = :o, then inspect the returned Targeting JSON for the key id; Line_Item has no CustomTargeting column); struct columns like Targeting " +
    "return as JSON. LIMITS: DateTime columns can't be filtered here (binds are text/number/boolean only); " +
    "for paging beyond one page pass order_by — PQL row order is unstable without it. " +
    "NOT for Change_History — use gam_change_history (it handles that table's special pagination rules).",
  inputSchema: {
    table: z.string().regex(IDENT).describe("PQL table, e.g. Line_Item, Ad_Unit, Placement."),
    columns: z
      .array(z.string().regex(IDENT))
      .min(1)
      .max(30)
      .optional()
      .describe("Columns to select, e.g. ['Id','Name']. Omit only with describe=true."),
    describe: z
      .boolean()
      .optional()
      .describe(
        "DISCOVERY MODE: return the known COLUMN NAMES for `table` instead of running a query (`source: partial` = not all of them). Do this first — " +
        "PQL column names are not the REST field names and cannot be guessed. Costs one cheap API call.",
      ),
    where: z
      .string()
      .optional()
      .describe("WHERE clause without the keyword; NO quoted literals — reference binds like `status = :s`."),
    values: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .optional()
      .describe("Bind variables referenced in `where` (LIKE patterns include % here, e.g. '%key=123%')."),
    order_by: z.string().optional().describe("e.g. 'Id ASC'."),
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional().describe("Default 100, max 500."),
    offset: z.number().int().min(0).optional().describe("Rows to skip, from the previous page's nextOffset. Default 0."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    // defense-in-depth: re-assert identifiers in the handler — zod is not the
    // only thing allowed to stand between raw input and the query string
    const table = args.table as string;
    if (!IDENT.test(table)) throw new Error(`Invalid table name: ${table}`);

    // DISCOVERY: GAM publishes no PQL schema anywhere — but it answers an
    // unknown column with the complete valid set for that table. So the error
    // IS the schema: probe with a name that cannot exist and read the list
    // back. Beats guessing, which is what callers had to do before.
    if (args.describe) {
      const columnNames = await describeTableColumns(networkCode, table);
      if (columnNames.length > 0) {
        return {
          networkCode,
          table,
          source: "probed" as const,
          columnCount: columnNames.length,
          columns: columnNames,
          note:
            "COMPLETE list, reported by GAM itself. PQL column names are case-sensitive and differ from REST field " +
            "names (e.g. Ad_Unit has RootToLeafPath, not parentPath).",
        };
      }
      const verified = VERIFIED_PQL_COLUMNS[table];
      return {
        networkCode,
        table,
        source: "partial" as const,
        columns: verified ?? [],
        note:
          `GAM does NOT disclose the column list for ${table} — it answers an unknown column with an empty ` +
          `UNEXECUTABLE error, unlike tables such as Ad_Unit which return the full set. ` +
          (verified
            ? `The columns above are ones this server has executed successfully against ${table}; there are MORE, this is not the full schema. `
            : `No verified column list is available for this table. `) +
          `Consult Google's PQL reference for the rest. A wrong column name fails fast with a clear error, so ` +
          `trying a candidate is cheap. Tables that DO disclose a complete list when probed include Ad_Unit ` +
          `(44 columns) — entity/targeting tables generally answer, while Line_Item, Audience_Segment and ` +
          `Programmatic_Buyer do not.`,
      };
    }

    const columns = args.columns as string[] | undefined;
    if (!columns || columns.length === 0) {
      throw new Error(
        `columns is required unless describe=true. Run gam_pql_query({table:"${table}", describe:true}) first to see the valid column names.`,
      );
    }
    for (const column of columns) {
      if (!IDENT.test(column)) throw new Error(`Invalid column name: ${column}`);
    }
    if (table.toLowerCase() === "change_history") {
      throw new Error(
        "Change_History has special pagination rules (required date bounds, no OFFSET) — use gam_change_history instead.",
      );
    }
    const limit = (args.limit as number | undefined) ?? 100;
    const fetchLimit = Math.min(limit + 1, MAX_PAGE_SIZE);

    let outColumns: string[];
    let rows: unknown[][];
    try {
      const result = await pqlSelect({
        selectText: `SELECT ${columns.join(", ")} FROM ${table}`,
        statement: {
          where: args.where as string | undefined,
          values: args.values as Record<string, string | number | boolean> | undefined,
          orderBy: args.order_by as string | undefined,
          limit: fetchLimit,
          offset: args.offset as number | undefined,
        },
        networkCode,
      });
      outColumns = result.columns;
      rows = result.rows;
    } catch (error) {
      throw await teachUnknownColumn(error, networkCode, table);
    }
    // at the 500 cap the overfetch collapses — a full page then means "assume more"
    const hasMore = rows.length >= fetchLimit;
    const visible = rows.slice(0, limit);
    return {
      networkCode,
      table,
      columns: outColumns,
      rowCount: visible.length,
      truncated: hasMore,
      ...(hasMore
        ? {
            note:
              `more rows exist — repeat with offset ${((args.offset as number | undefined) ?? 0) + visible.length}` +
              (args.order_by ? "" : "; pass order_by for stable paging (PQL row order is undefined without it)"),
          }
        : {}),
      rows: visible,
    };
  },
});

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

function scalarText(value: PqlValue | undefined): string | undefined {
  if (value === null || value === undefined || Array.isArray(value)) return undefined;
  return String(value);
}

// int64 ids stay digit strings end-to-end — Number() would corrupt ids beyond 2^53
const DIGITS = /^-?\d+$/;

export async function resolveUserNames(networkCode: string, userIds: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const u of await fetchUsersByIds(networkCode, userIds.filter((id) => DIGITS.test(id)))) {
    const id = idFromResourceName(u.name);
    if (id && u.displayName) names.set(id, u.displayName);
  }
  return names;
}

// entity types whose names resolve via a PQL table with Id + Name columns.
// PQL has no Placement table, so placements resolve over REST instead.
const ENTITY_NAME_TABLES: Record<string, string> = {
  LINE_ITEM: "Line_Item",
  AD_UNIT: "Ad_Unit",
  PLACEMENT: "",
};
const MAX_REST_NAME_LOOKUPS = 50;

async function resolveEntityNames(
  networkCode: string,
  byType: Map<string, Set<string>>,
): Promise<Map<string, string>> {
  const names = new Map<string, string>(); // "TYPE:id" → name
  for (const [entityType, idSet] of byType) {
    const table = ENTITY_NAME_TABLES[entityType];
    const ids = [...idSet].filter((id) => DIGITS.test(id));
    if (ids.length === 0) continue;
    if (entityType === "PLACEMENT") {
      await Promise.all(
        ids.slice(0, MAX_REST_NAME_LOOKUPS).map(async (id) => {
          try {
            const p = (await restGet(`networks/${networkCode}/placements/${id}`, networkCode)) as { displayName?: string };
            if (p.displayName) names.set(`PLACEMENT:${id}`, p.displayName);
          } catch {
            // best-effort, like the PQL lookups below
          }
        }),
      );
      continue;
    }
    if (!table) continue;
    try {
      const { rows } = await pqlSelect({
        selectText: `SELECT Id, Name FROM ${table}`,
        statement: {
          where: `Id IN (${ids.join(", ")})`,
          limit: MAX_PAGE_SIZE,
        },
        networkCode,
      });
      for (const row of rows) {
        const id = scalarText(row[0]);
        const name = scalarText(row[1]);
        if (id && name) names.set(`${entityType}:${id}`, name);
      }
    } catch {
      // name resolution is best-effort — ids alone are still a valid answer
    }
  }
  return names;
}

export const changeHistoryTool = defineTool({
  name: "gam_change_history",
  description:
    "MODE: read-only. UI: **Admin → Change history**. Who changed what, when: GAM's change log (PQL Change_History) — entity type/id, " +
    "CREATE/UPDATE/DELETE, timestamp, user. Both date bounds are REQUIRED (the table refuses open-ended scans). " +
    "Newest first; page with before_id (no offset support in this table). User names resolved when available; entity " +
    "names resolved for LINE_ITEM/AD_UNIT/PLACEMENT (other types return ids — look them up with their find/get " +
    "tools). OUTPUT: change rows. WHEN TO USE: 'who paused this line item', 'what changed on order X this week', " +
    "audit questions. NOTE: the log records THAT an entity changed, not field-level diffs, and only changes made IN GAM: " +
    "a tag, wrapper, CMP or site change never shows here, so an empty result does not mean nothing was changed.",
  inputSchema: {
    start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Inclusive, network TZ (required)."),
    end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Inclusive, network TZ (required)."),
    entity_type: z.enum(CHANGE_ENTITY_TYPES).optional().describe("Only changes to this entity type."),
    entity_id: z.string().regex(/^-?\d+$/).optional().describe("Only changes to this entity (pair with entity_type)."),
    user_id: z.string().regex(/^-?\d+$/).optional().describe("Only changes made by this user (gam_users for ids)."),
    before_id: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional()
      .describe("Pagination: the `nextBeforeId` from the previous page (returns strictly older changes)."),
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional().describe("Default 50, max 500."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const startDate = args.start_date as string;
    const endDate = args.end_date as string;
    if (endDate < startDate) throw new Error("end_date must not be before start_date");
    const limit = (args.limit as number | undefined) ?? 50;
    const { timeZoneId } = await networkMeta(networkCode);

    const conditions = ["ChangeDateTime >= :startTime", "ChangeDateTime <= :endTime"];
    const values: Record<string, BindValue> = {
      startTime: { dateTime: `${startDate}T00:00:00`, timeZoneId },
      endTime: { dateTime: `${endDate}T23:59:59`, timeZoneId },
    };
    if (args.entity_type) {
      conditions.push("EntityType = :entityType");
      values.entityType = args.entity_type as string;
    }
    if (args.entity_id) {
      if (!Number.isSafeInteger(Number(args.entity_id))) throw new Error("entity_id exceeds the safe integer range");
      conditions.push("EntityId = :entityId");
      values.entityId = Number(args.entity_id);
    }
    if (args.user_id) {
      if (!Number.isSafeInteger(Number(args.user_id))) throw new Error("user_id exceeds the safe integer range");
      conditions.push("UserId = :userId");
      values.userId = Number(args.user_id);
    }
    if (args.before_id) {
      conditions.push("Id < :beforeId");
      values.beforeId = args.before_id as string;
    }

    const fetchLimit = Math.min(limit + 1, MAX_PAGE_SIZE);
    const { rows } = await pqlSelect({
      selectText: "SELECT Id, ChangeDateTime, EntityType, EntityId, Operation, UserId FROM Change_History",
      statement: {
        where: conditions.join(" AND "),
        values,
        // Google's documented Change_History contract: sort by ChangeDateTime,
        // keyset-page by Id. ORDER BY Id is refused by the live table
        // (PublisherQueryLanguageSyntaxError.UNPARSABLE, verified 2026-08-24),
        // so GAM itself must keep tie order Id-consistent across pages.
        orderBy: "ChangeDateTime DESC",
        limit: fetchLimit,
      },
      networkCode,
    });
    // at the 500 cap the overfetch collapses — a full page then means "assume more"
    const hasMore = rows.length >= fetchLimit;
    const visible = rows.slice(0, limit);

    let changes: ChangeRow[] = visible.map((row) => ({
      id: scalarText(row[0]),
      changeTime: scalarText(row[1]),
      entityType: scalarText(row[2]),
      entityId: scalarText(row[3]),
      operation: scalarText(row[4]),
      userId: scalarText(row[5]),
    }));

    // name resolution: users via UserService; entities via PQL where a table exists
    const userIds = [...new Set(changes.map((c) => c.userId).filter((id): id is string => Boolean(id)))];
    const entityIdsByType = new Map<string, Set<string>>();
    for (const c of changes) {
      if (!c.entityType || !c.entityId || !(c.entityType in ENTITY_NAME_TABLES)) continue;
      const set = entityIdsByType.get(c.entityType) ?? new Set<string>();
      set.add(c.entityId);
      entityIdsByType.set(c.entityType, set);
    }
    // name resolution is best-effort — BOTH lookups must be failure-proof here,
    // not just via resolveEntityNames' internal per-type try/catch
    const [userNames, entityNames] = await Promise.all([
      resolveUserNames(networkCode, userIds).catch(() => new Map<string, string>()),
      resolveEntityNames(networkCode, entityIdsByType).catch(() => new Map<string, string>()),
    ]);
    changes = changes.map((c) => ({
      ...c,
      ...(c.userId && userNames.has(c.userId) ? { userName: userNames.get(c.userId) } : {}),
      ...(c.entityType && c.entityId && entityNames.has(`${c.entityType}:${c.entityId}`)
        ? { entityName: entityNames.get(`${c.entityType}:${c.entityId}`) }
        : {}),
    }));

    const lastId = changes.at(-1)?.id;
    return {
      networkCode,
      dateRange: { start: startDate, end: endDate, timeZoneId },
      changeCount: changes.length,
      truncated: hasMore,
      ...(hasMore && lastId ? { nextBeforeId: lastId } : {}),
      ...(hasMore && !lastId ? { note: "more changes exist but the last row carried no Id — narrow the date window to continue" } : {}),
      changes,
      ...(changes.length === 0
        ? { note: "nothing logged in GAM. Changes on the site, in the tag or in a header-bidding wrapper are not in this log: ask the user to check their own change log for these dates" }
        : {}),
    };
  },
});
