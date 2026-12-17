import { z } from "zod";
import { confirmMode, defaultWriteNetwork, enabledSuites, isProductionNetwork, reportMode, writeLogOff, writeNetworks } from "../write/config.js";
import { changeReport, type FieldChange } from "../write/diff.js";
import { find, type LogRecord } from "../write/store.js";
import { verifyAuditFile } from "../write/audit.js";
import { listAssets } from "../write/assets.js";
import { ID, apply, plan, planBatch, planRevert, recent, summarize, type Plan } from "../write/engine.js";
import { label, namesIn, rewrite, withNames } from "../write/names.js";
import { dryRunBooking, planBooking } from "../write/booking.js";
import { ENTITIES, OPERATIONS } from "../write/resources.js";
import { defineTool } from "./registry.js";

/**
 * Write tools. Registered only when GAM_WRITE_ENABLED=true (see
 * src/write/config.ts). Every change is plan → user confirms → apply → verify,
 * and every applied change can be rolled back with gam_write_revert.
 */

/** The user sees every change, not a selection. */
const SHOW_ALL =
  "Show the user `report` in full: every row, before and after, including the rows GAM set by itself (Planned: no). " +
  "Never summarize, shorten or leave out rows, also when several writes ran: give one report per change.";

/** What the user confirms and sees: names next to ids, and how long an undo is possible when nothing is kept on disk. */
async function forUser(summary: string, networkCode: string, operation: unknown): Promise<string> {
  const undo = writeLogOff() && operation !== "delete" && !summary.endsWith("cannot be undone.") ? "\nUndo, where possible, works only until the server stops (GAM_WRITE_LOG=off)." : "";
  return (await withNames(summary, networkCode)) + undo;
}

async function shape(p: Plan) {
  return {
    planId: p.id,
    summary: await forUser(summarize(p), p.networkCode, p.operation),
    entity: p.entity,
    operation: p.operation,
    networkCode: p.networkCode,
    resourceName: p.resourceName ?? "(created on apply)",
    diff: p.diff,
    calls: p.calls.map((c) => `${c.method} ${c.path}${c.updateMask ? ` (updateMask: ${c.updateMask.join(",")})` : ""}`),
    expiresAt: p.expiresAt,
    ...(p.revertOf ? { revertOf: p.revertOf } : {}),
    ...(p.warnings?.length ? { warnings: p.warnings } : {}),
    next:
      "Show the user the whole diff as `summary` gives it, names and ids (every field, before and after, never shortened)" +
      (p.warnings?.length ? " and every warning; resolve each warning with the user (or say plainly why it is meant) before applying" : "") +
      ", then call gam_write_apply with this planId. " +
      (confirmMode() === "none" && !isProductionNetwork(p.networkCode)
        ? "No confirmation dialog is configured (GAM_WRITE_CONFIRM=none): ask the user in the chat and apply only after a clear yes to this plan."
        : "The user confirms in their client; nothing is sent before that."),
  };
}

export const writePlanTool = defineTool({
  name: "gam_write_plan",
  description:
    "MODE: WRITE, step 1 of 2 — sends NOTHING to GAM except reads. Plans a change: reads the current object, stores " +
    "that snapshot, builds the object as it will be, and returns a field-by-field diff plus a planId. Show the diff " +
    "to the user; gam_write_apply executes it after the user confirms. " +
    `ENTITIES (enabled suites: ${enabledSuites().join(", ")}): ${Object.values(ENTITIES).map((e) => `${e.key} (${e.suite})`).join(", ")}. ` +
    "OPERATIONS: create (fields = the new object), update (fields = only what changes; objects such as targeting are MERGED into the current value, " +
    "null removes a key, lists such as frequencyCaps or targetedAdUnits are replaced whole — the diff shows the full result), and per entity: " +
    "orders submit/approve/disapprove/retract (draft → pending → approved; retract only from pending, an approval cannot be undone), pause/resume, archive/unarchive, delete (never served); " +
    "line items activate, reserve/release (inventory), pause/resume, archive/unarchive, delete; creatives, attachments, teams, labels, key-values activate/deactivate. Removing something that never served deletes it; " +
    "anything with delivery is archived (or deactivated) with an ' (archived)' suffix instead. BOOKINGS: entity 'booking' plans an order " +
    "and its line items as one unit and validates all of it first (order name free, every line item checked by GAM through a forecast) " +
    "— a bad booking creates nothing; options.dry_run runs those checks without planning. BATCHES: entity 'batch' plans several writes for one confirmation. " +
    "Plans carry `warnings` (a forecast short of the goal, a free guaranteed line item, a likely duplicate creative…): settle them with the user before applying. Field names are the " +
    "REST names (displayName, notes, targeting, goal…); output-only and immutable fields are rejected before anything runs. " +
    `Only networks in GAM_WRITE_NETWORKS (${writeNetworks().join(", ") || "none"}) can be written.`,
  inputSchema: {
    entity: z.enum(["booking", "batch", ...Object.keys(ENTITIES)] as [string, ...string[]]).describe("What to change. 'booking' = an order plus its line items as one unit (create only). 'batch' = several writes under one confirmation: fields.items = [{entity, operation, id?, fields?, options?}, …] (up to 25; e.g. all creatives of a booking, then all attachments)."),
    operation: z.enum(OPERATIONS).describe("What to do."),
    id: z.string().regex(ID).optional().describe("The object's id (all operations except create). Line item creatives: \"<line item id>/<creative id>\"; ad review center ads: \"<ca-pub code>/<ad id>\"."),
    fields: z.record(z.string(), z.unknown()).optional().describe("create: the full new object. update: only the fields that change. booking: {order: {...}, lineItems: [{...}, ...]} (line items without 'order')."),
    options: z.record(z.string(), z.unknown()).optional().describe("Action options: allowOverbook (submit, approve, reserve), skipInventoryCheck (submit, approve), withoutReservation: true (submit, approve, disapprove, retract without touching reservations). booking: dry_run: true runs every check (GAM's forecast per line item included) and returns problems, warnings and availability without planning anything, also before the advertiser exists."),
    network_code: z.string().optional().describe("Default: the first network in GAM_WRITE_NETWORKS (the test network)."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? defaultWriteNetwork();
    if (args.entity === "batch") {
      const items = ((args.fields as { items?: unknown } | undefined)?.items ?? []) as Array<Record<string, unknown>>;
      if (!Array.isArray(items)) throw new Error("batch needs fields.items: an array of {entity, operation, id?, fields?, options?}.");
      const b = await planBatch(items.map((i) => {
        if (i.entity === "booking" || i.entity === "batch") throw new Error("A batch holds single writes; plan a booking on its own.");
        if (i.network_code !== undefined) throw new Error("Batch items have no network_code of their own; set it on the batch.");
        return { entity: String(i.entity), operation: i.operation as Plan["operation"], networkCode, id: i.id as string | undefined, fields: i.fields as Record<string, unknown> | undefined, options: i.options as Record<string, unknown> | undefined };
      }));
      return { ...(await shape(b)), members: b.members.map((m) => ({ planId: m.id, entity: m.entity, operation: m.operation, resourceName: m.resourceName ?? "(created on apply)" })) };
    }
    if (args.entity === "booking") {
      if (args.operation !== "create") throw new Error("booking supports create; undo a booking with gam_write_revert.");
      const f = (args.fields ?? {}) as { order?: Record<string, unknown>; lineItems?: Array<Record<string, unknown>> };
      if ((args.options as { dry_run?: unknown } | undefined)?.dry_run) {
        return {
          ...(await dryRunBooking({ networkCode, order: f.order ?? {}, lineItems: f.lineItems ?? [] })),
          next: "Dry run: nothing was planned or stored. Use the checks and warnings in your answer; plan without dry_run to book.",
        };
      }
      const b = await planBooking({
        networkCode,
        order: f.order ?? {},
        lineItems: f.lineItems ?? [],
      });
      return { ...(await shape(b as unknown as Plan)), checks: b.checks };
    }
    return shape(
      await plan({
        entity: args.entity as string,
        operation: args.operation as Plan["operation"],
        networkCode,
        id: args.id as string | undefined,
        fields: args.fields as Record<string, unknown> | undefined,
        options: args.options as Record<string, unknown> | undefined,
      }),
    );
  },
});

export const writeApplyTool = defineTool({
  name: "gam_write_apply",
  description:
    "MODE: WRITE, step 2 of 2 — CHANGES GOOGLE AD MANAGER. Executes a plan from gam_write_plan: the user confirms the " +
    "diff in their client (MCP elicitation; refused on clients that cannot ask, unless GAM_WRITE_CONFIRM=none, which never applies to production), the object is re-read and the write is " +
    "refused if it changed since the plan, only the planned fields are sent, and the result is read back and compared " +
    "with the plan. The dialog waits up to 5 minutes; an answer that comes after the client stopped waiting is refused. " +
    "Returns `report`: by default a table of EVERY field that changed, before and after, including what GAM set by itself " +
    "(GAM_WRITE_REPORT=planned shows only the planned fields, none only the outcome; failed, partial and unverified writes " +
    "are always reported in full). Show what it returns whole, never a summary. Also returns the verification, a changeId " +
    "for gam_write_revert, and `objects`: each object touched, with its name, id and own changeId (after a batch, undo with these). Plans expire after 15 minutes and apply once.",
  inputSchema: {
    plan_id: z.string().describe("The planId from gam_write_plan."),
  },
  handler: async (args, ctx) => {
    // GAM_WRITE_CONFIRM=none skips the client's dialog, never on production
    const planned = find("plan", args.plan_id as string) as (LogRecord & { networkCode?: string }) | undefined;
    const noDialog = confirmMode() === "none" && planned !== undefined && !isProductionNetwork(String(planned.networkCode));
    const change = await apply(args.plan_id as string, noDialog ? async () => true : async (summary) => ctx.confirm(await forUser(summary, String(planned?.networkCode), planned?.operation)));
    const v = change.verification as { matched: boolean };
    const mode = reportMode();
    // a write that failed, partly applied or could not be checked is always reported in full
    const clean = v.matched && !change.status;
    const report = !clean || mode === "full" ? change.report : mode === "planned" ? plannedReport(change) : undefined;
    const rows = touched(change);
    const names = await namesIn([...rows.map((r) => r.resourceName), report ?? ""].join("\n"), String(change.networkCode));
    const objects = rows.map((r) => ({ ...r, object: label(r.resourceName, names) }));
    const { before, after, changes, diff, report: _full, ...rest } = change;
    return {
      changeId: change.id,
      verified: v.matched,
      ...(report !== undefined ? { report: rewrite(String(report), names) } : {}),
      ...(objects.length ? { objects } : {}),
      ...rest,
      ...(!clean || mode === "full" ? { before, after, changes, diff } : { reportMode: mode }),
      ...(noDialog ? { confirmation: "none (GAM_WRITE_CONFIRM=none): applied without a client dialog" } : {}),
      ...(writeLogOff() ? { writeLog: "off (GAM_WRITE_LOG=off): this change can be undone only until the server stops" } : {}),
      next:
        (!clean || mode === "full" ? `${SHOW_ALL} ` : mode === "planned" ? "Show the user `report` (the planned fields, before and after) in full. " : "Report the outcome in one line with the changeId (GAM_WRITE_REPORT=none). ") +
        (change.status === "failed"
          ? "NOT APPLIED: the first write was refused, so nothing changed (see report). Fix it and plan again."
          : change.status === "partial"
            ? "PARTIALLY APPLIED (see report): undo what went through with gam_write_revert and each changeId in `objects`, the last one first, or fix the rest and plan it. If the report says OUTCOME UNKNOWN, look in GAM first."
            : v.matched
          ? change.operation === "delete"
            ? "Deleted and verified gone. A delete cannot be undone; its last state is in the write log (gam_write_log, this changeId)."
            : change.entity === "order" && change.operation === "approve"
              ? "Applied and verified. An approval cannot be undone: GAM can neither retract nor disapprove an approved order."
            : change.entity === "batch"
              ? "Applied and verified. To undo, call gam_write_revert with each changeId in `objects`, the last one first (a batch id cannot be reverted, and a delete cannot be undone)."
              : "Applied and verified. To undo, call gam_write_revert with this changeId."
          : change.status === "unverified"
            ? "Applied but NOT verified: the read-back failed. Say so, and check the object in GAM."
            : "Applied, but the read-back does NOT match the plan (see verification). Review it; gam_write_revert plans the undo."),
    };
  },
});

/** Resource names a log entry is about: one, or a booking's order and line items. */
const resourcesOf = (r: LogRecord) => [r.resourceName, ...((r.lineItems as unknown[] | undefined) ?? [])].filter((n): n is string => typeof n === "string");

/** Every object a change created or changed, one row each, so ids never have to be looked up in the log. */
function touched(change: LogRecord) {
  const members = (change.members as string[] | undefined) ?? [];
  const records = change.entity === "batch" ? recent().filter((r) => r.kind === "change" && members.includes(r.id)).reverse() : [change];
  return records.flatMap((r) => resourcesOf(r).map((resourceName) => ({
    changeId: r.id, entity: r.entity !== "booking" ? r.entity : resourceName.includes("/lineItems/") ? "line_item" : "order", operation: r.operation, resourceName,
  })));
}

/** GAM_WRITE_REPORT=planned: only the fields the plan set, per object. */
function plannedReport(change: LogRecord): string | undefined {
  if (change.entity === "batch") {
    return ((change.members as string[] | undefined) ?? [])
      .map((id, i) => {
        const m = find("change", id);
        return m ? `[${i}] ${plannedReport(m) ?? ""}` : `[${i}] ${id}`;
      })
      .join("\n\n");
  }
  const changes = change.changes as Array<FieldChange & { planned?: boolean }> | Array<{ name: string; changes: Array<FieldChange & { planned?: boolean }> }> | undefined;
  if (!Array.isArray(changes)) return change.report as string | undefined;
  const objects = changes.length && "name" in changes[0]! && "changes" in changes[0]!
    ? (changes as Array<{ name: string; changes: Array<FieldChange & { planned?: boolean }> }>)
    : [{ name: String(change.resourceName ?? ""), changes: changes as Array<FieldChange & { planned?: boolean }> }];
  return objects.map((o) => changeReport(o.name, o.changes.filter((c) => c.planned !== false))).join("\n\n");
}

export const writeRevertTool = defineTool({
  name: "gam_write_revert",
  description:
    "MODE: WRITE, plans only — sends nothing. Builds the plan that undoes an applied change, from the 'before' snapshot " +
    "in the write log: an update is set back field by field, pause ↔ resume, archive ↔ unarchive, activate ↔ deactivate, " +
    "and a create is deleted when it never served (a booking: its line items, then the order), otherwise archived or " +
    "deactivated with an ' (archived)' suffix; a delete cannot be undone. A batch is undone one write at a time, newest first. " +
    "Apply the returned plan with gam_write_apply like any other.",
  inputSchema: {
    change_id: z.string().describe("The changeId from gam_write_apply or gam_write_log."),
  },
  handler: async (args) => shape(await planRevert(args.change_id as string)),
});

type Named = { displayName?: unknown; order?: { displayName?: unknown }; lineItems?: Array<{ displayName?: unknown }> };

/** The names an entry's object had or has; a booking has its order's and its line items'. */
function objectNames(r: LogRecord): string[] {
  return [r.before, r.after, r.draft].flatMap((v) => {
    const o = (v ?? {}) as Named;
    return [o.displayName, o.order?.displayName, ...(o.lineItems ?? []).map((l) => l.displayName)];
  }).filter((n): n is string => typeof n === "string");
}

function isAbout(r: LogRecord, object: string): boolean {
  if (object.startsWith("networks/")) return resourcesOf(r).includes(object);
  // 123, or an attachment's "<line item id>/<creative id>"
  if (/^\d+(\/\d+)?$/.test(object)) return resourcesOf(r).some((n) => object.split("/").every((id) => n.split("/").slice(2).includes(id)));
  return objectNames(r).some((n) => n.toLowerCase().includes(object.toLowerCase()));
}

function shortRow(r: LogRecord) {
  const { kind, id, at, planId, entity, operation, networkCode, resourceName, lineItems, members, status, error, revertOf } = r;
  const diff = (r.diff as FieldChange[] | undefined) ?? [];
  return {
    kind, id, at, planId, entity, operation, networkCode, resourceName, name: objectNames(r)[0], lineItems, members, status, error, revertOf,
    // an update is short and is what an undo is about; a create or a batch would repeat whole objects
    ...(diff.length ? (operation === "create" ? { fields: diff.map((d) => d.field) } : { diff }) : {}),
    ...(kind === "change" ? { verified: (r.verification as { matched?: boolean } | undefined)?.matched } : {}),
  };
}

export const writeLogTool = defineTool({
  name: "gam_write_log",
  description:
    "MODE: read-only (local log). The write log: every plan and every applied change, newest first (with GAM_WRITE_LOG=off it " +
    "lives in memory and is gone when the server stops). Each row says what was done to which object and what changed (for a create, only the names of the fields); " +
    "full: true adds the whole snapshots, reports, warnings and calls. Use it to find a changeId to revert (`object` narrows it to one object), or to audit " +
    "what this server wrote. `truncated` says when older rows were left out. GAM's own record of the same changes is gam_change_history. " +
    "verify_audit: checks the hash chain of the audit file (GAM_WRITE_AUDIT=file:…) and says where a line was edited, removed or inserted.",
  inputSchema: {
    limit: z.number().int().min(1).max(200).optional().describe("Default 20."),
    kind: z.enum(["plan", "change"]).optional().describe("Only plans or only applied changes."),
    object: z.string().min(1).optional().describe("Only entries about this object: its id (an attachment: \"<line item id>/<creative id>\"), resource name, or part of its name. A create has no id until it is applied."),
    full: z.boolean().optional().describe("Whole records, with before/after snapshots (long). Default false."),
    verify_audit: z.boolean().optional().describe("Check the audit file's hash chain instead of listing the log."),
  },
  handler: async (args) => {
    if (args.verify_audit) {
      const file = (process.env.GAM_WRITE_AUDIT ?? "").split(",").map((s) => s.trim()).find((s) => s.startsWith("file:"));
      if (!file) return { note: "No audit file: GAM_WRITE_AUDIT has no file:<path> sink (an https sink is checked on the receiving side)." };
      return { file: file.slice(5), ...verifyAuditFile(file.slice(5)) };
    }
    const kind = args.kind as "plan" | "change" | undefined;
    const object = args.object as string | undefined;
    const matching = recent().filter((r) => (!kind || r.kind === kind) && (!object || isAbout(r, object)));
    const rows = matching.slice(0, (args.limit as number | undefined) ?? 20);
    return {
      items: args.full ? rows : rows.map(shortRow), total: matching.length, truncated: rows.length < matching.length,
      ...(writeLogOff() ? { note: "GAM_WRITE_LOG=off: only what was done since the server started. Earlier changes are in gam_change_history." } : {}),
    };
  },
});

export const writeAssetsTool = defineTool({
  name: "gam_write_assets",
  description:
    "MODE: read-only (local folder). The creative files write plans can use (GAM_WRITE_ASSET_DIR): name, bytes, what each " +
    "file really is by its content (PNG, JPG, GIF, ZIP), pixel size for images, and a note when the name and the content " +
    "disagree. Check here before planning a creative: a missing file, a wrong size or an HTML file renamed to .zip shows at once.",
  inputSchema: {},
  handler: async () => ({ files: listAssets() }),
});

export const WRITE_TOOLS = [writePlanTool, writeApplyTool, writeRevertTool, writeLogTool, writeAssetsTool];
