import { z } from "zod";
import { defaultWriteNetwork, enabledSuites, writeNetworks } from "../write/config.js";
import { verifyAuditFile } from "../write/audit.js";
import { listAssets } from "../write/assets.js";
import { apply, plan, planBatch, planRevert, recent, summarize, type Plan } from "../write/engine.js";
import { dryRunBooking, planBooking } from "../write/booking.js";
import { ENTITIES } from "../write/resources.js";
import { defineTool } from "./registry.js";

/**
 * Write tools. Registered only when GAM_WRITE_ENABLED=true (see
 * src/write/config.ts). Every change is plan → user confirms → apply → verify,
 * and every applied change can be rolled back with gam_write_revert.
 */

const OPERATIONS = [
  "create", "update", "pause", "resume", "archive", "unarchive", "activate", "deactivate", "delete",
  "submit", "approve", "disapprove", "retract", "reserve", "release", "reject", "populate", "enable_target_cpm",
  "request_buyer_review", "request_buyer_accept", "redraft", "discard_draft", "terminate", "push_to_order",
  "withdraw", "renegotiate", "resend_invitation", "pause_ads", "refresh_playlists", "block", "allow", "label",
] as const;

/** The user sees every change, not a selection. */
const SHOW_ALL =
  "Show the user `report` in full: every row, before and after, including the rows GAM set by itself (Planned: no). " +
  "Never summarize, shorten or leave out rows, also when several writes ran: give one report per change.";

function shape(p: Plan) {
  return {
    planId: p.id,
    summary: summarize(p),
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
      "Show the user the whole diff (every field, before and after, never shortened)" +
      (p.warnings?.length ? " and every warning; resolve each warning with the user (or say plainly why it is meant) before applying" : "") +
      ", then call gam_write_apply with this planId. " +
      "The user confirms in their client; nothing is sent before that.",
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
    "orders submit/approve/disapprove/retract (draft → pending → approved), pause/resume, archive/unarchive, delete (never served); " +
    "line items activate, reserve/release (inventory), pause/resume, archive/unarchive, delete; creatives, attachments, teams, labels, key-values activate/deactivate. Removing something that never served deletes it; " +
    "anything with delivery is archived (or deactivated) with an ' (archived)' suffix instead. BOOKINGS: entity 'booking' plans an order " +
    "and its line items as one unit and validates all of it first (order name free, every line item checked by GAM through a forecast) " +
    "— a bad booking creates nothing. Field names are the " +
    "REST names (displayName, notes, targeting, goal…); output-only and immutable fields are rejected before anything runs. " +
    `Only networks in GAM_WRITE_NETWORKS (${writeNetworks().join(", ") || "none"}) can be written.`,
  inputSchema: {
    entity: z.enum(["booking", "batch", ...Object.keys(ENTITIES)] as [string, ...string[]]).describe("What to change. 'booking' = an order plus its line items as one unit (create only). 'batch' = several writes under one confirmation: fields.items = [{entity, operation, id?, fields?, options?}, …] (up to 25; e.g. all creatives of a booking, then all attachments)."),
    operation: z.enum(OPERATIONS).describe("What to do."),
    id: z.string().regex(/^\d+(\/\d+)?$/).optional().describe("The object's id (all operations except create). Line item creatives: \"<line item id>/<creative id>\"."),
    fields: z.record(z.unknown()).optional().describe("create: the full new object. update: only the fields that change. booking: {order: {...}, lineItems: [{...}, ...]} (line items without 'order')."),
    options: z.record(z.unknown()).optional().describe("Action options: allowOverbook, skipInventoryCheck (submit, approve, reserve), withoutReservation: true (submit, approve, disapprove, retract without touching reservations). booking: dry_run: true runs every check (GAM's forecast per line item included) and returns problems, warnings and availability without planning anything, also before the advertiser exists."),
    network_code: z.string().optional().describe("Default: the first network in GAM_WRITE_NETWORKS (the test network)."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? defaultWriteNetwork();
    if (args.entity === "batch") {
      const items = ((args.fields as { items?: unknown } | undefined)?.items ?? []) as Array<Record<string, unknown>>;
      if (!Array.isArray(items)) throw new Error("batch needs fields.items: an array of {entity, operation, id?, fields?, options?}.");
      const b = await planBatch(items.map((i) => {
        if (i.entity === "booking" || i.entity === "batch") throw new Error("A batch holds single writes; plan a booking on its own.");
        return { entity: String(i.entity), operation: i.operation as Plan["operation"], networkCode, id: i.id as string | undefined, fields: i.fields as Record<string, unknown> | undefined, options: i.options as Record<string, unknown> | undefined };
      }));
      return { ...shape(b), members: b.members.map((m) => ({ planId: m.id, entity: m.entity, operation: m.operation, resourceName: m.resourceName ?? "(created on apply)" })) };
    }
    if (args.entity === "booking") {
      if (args.operation !== "create") throw new Error("booking supports create; undo a booking with gam_write_revert.");
      const f = (args.fields ?? {}) as { order?: Record<string, unknown>; lineItems?: Array<Record<string, unknown>> };
      if ((args.options as { dry_run?: unknown } | undefined)?.dry_run) {
        return {
          ...(await dryRunBooking({ networkCode: (args.network_code as string | undefined) ?? defaultWriteNetwork(), order: f.order ?? {}, lineItems: f.lineItems ?? [] })),
          next: "Dry run: nothing was planned or stored. Use the checks and warnings in your answer; plan without dry_run to book.",
        };
      }
      const b = await planBooking({
        networkCode: (args.network_code as string | undefined) ?? defaultWriteNetwork(),
        order: f.order ?? {},
        lineItems: f.lineItems ?? [],
      });
      return { ...shape(b as unknown as Plan), checks: b.checks };
    }
    return shape(
      await plan({
        entity: args.entity as string,
        operation: args.operation as Plan["operation"],
        networkCode: (args.network_code as string | undefined) ?? defaultWriteNetwork(),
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
    "diff in their client (MCP elicitation; refused on clients that cannot ask), the object is re-read and the write is " +
    "refused if it changed since the plan, only the planned fields are sent, and the result is read back and compared " +
    "with the plan. Returns `report`: a table of EVERY field that changed, before and after, including what GAM set by " +
    "itself. Show that table to the user whole, every time, never a summary. Also returns the verification and a changeId " +
    "for gam_write_revert. Plans expire after 15 minutes and apply once.",
  inputSchema: {
    plan_id: z.string().describe("The planId from gam_write_plan."),
  },
  handler: async (args, ctx) => {
    const change = await apply(args.plan_id as string, ctx.confirm);
    const v = change.verification as { matched: boolean };
    return {
      changeId: change.id,
      verified: v.matched,
      report: change.report,
      ...change,
      next:
        `${SHOW_ALL} ` +
        (v.matched
          ? change.operation === "delete"
            ? "Deleted and verified gone. A delete cannot be undone; its last state is in `before`."
            : "Applied and verified. To undo, call gam_write_revert with this changeId."
          : change.status === "unverified"
            ? "Applied but NOT verified: the read-back failed. Say so, and check the object in GAM."
            : "Applied, but the read-back does NOT match the plan (see verification). Review it; gam_write_revert plans the undo."),
    };
  },
});

export const writeRevertTool = defineTool({
  name: "gam_write_revert",
  description:
    "MODE: WRITE, plans only — sends nothing. Builds the plan that undoes an applied change, from the 'before' snapshot " +
    "in the write log: an update is set back field by field, pause ↔ resume, archive ↔ unarchive, activate ↔ deactivate, " +
    "and a create is undone by archiving (or deactivating) with an ' (archived)' suffix, since GAM cannot delete it. " +
    "Apply the returned plan with gam_write_apply like any other.",
  inputSchema: {
    change_id: z.string().describe("The changeId from gam_write_apply or gam_write_log."),
  },
  handler: async (args) => shape(await planRevert(args.change_id as string)),
});

export const writeLogTool = defineTool({
  name: "gam_write_log",
  description:
    "MODE: read-only (local log). The write log: every plan and every applied change, newest first, with before/after " +
    "snapshots and verification. Use it to find a changeId to revert, or to audit what this server wrote. GAM's own " +
    "record of the same changes is gam_change_history. verify_audit: checks the hash chain of the audit file " +
    "(GAM_WRITE_AUDIT=file:…) and says where a line was edited, removed or inserted.",
  inputSchema: {
    limit: z.number().int().min(1).max(200).optional().describe("Default 20."),
    kind: z.enum(["plan", "change"]).optional().describe("Only plans or only applied changes."),
    verify_audit: z.boolean().optional().describe("Check the audit file's hash chain instead of listing the log."),
  },
  handler: async (args) => {
    if (args.verify_audit) {
      const file = (process.env.GAM_WRITE_AUDIT ?? "").split(",").map((s) => s.trim()).find((s) => s.startsWith("file:"));
      if (!file) return { note: "No audit file: GAM_WRITE_AUDIT has no file:<path> sink (an https sink is checked on the receiving side)." };
      return { file: file.slice(5), ...verifyAuditFile(file.slice(5)) };
    }
    const kind = args.kind as "plan" | "change" | undefined;
    const rows = recent(1000).filter((r) => !kind || r.kind === kind).slice(0, (args.limit as number | undefined) ?? 20);
    return { items: rows, total: rows.length };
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
