import { restGet, restListAll, restPatch, restPost } from "../gam/rest/client.js";
import { assertSameNetwork, assertWritableNetwork, enabledSuites } from "./config.js";
import { changeReport, createdFields, diff, diffAll, equal, holds, type FieldChange } from "./diff.js";
import {
  ARCHIVED_SUFFIX,
  ENTITIES,
  assertWritableFields,
  hasServed,
  comparableFields,
  withoutNestedOutputOnly,
  hasDisplayName,
  entityFor,
  type EntityDef,
  type Operation,
} from "./resources.js";
import { append, changeForPlan, find, newId, PLAN_TTL_MS, readAll, type LogRecord } from "./store.js";
import { applyBooking, planBookingRemoval } from "./booking.js";
import { comparable, materialize, resolveFiles } from "./assets.js";
import { creativeFindings, geoFindings, lineItemFindings, type Findings } from "./checks.js";
import { outcomeUnknown } from "../gam/queue.js";
import { assertInScope } from "./scope.js";
import { withPlan } from "./audit.js";


/**
 * The write flow. Every write, including a rollback, goes through it:
 *
 *   A  read the current state from GAM           (plan)
 *   B  store that snapshot in the log            (plan)
 *   C  build the draft: the object as it will be (plan)
 *   D  diff snapshot vs draft                    (plan)
 *   E  the user confirms the diff                (apply, via MCP elicitation)
 *   F  re-read; stop if anything moved since B; send only the planned fields
 *   G  read back, compare with the draft, log before/after/verification
 *
 * Rollback = a new plan built from a change's stored "before", run through the
 * same steps. Nothing here deletes: removing means archive or deactivate, with
 * " (archived)" added to the display name so it is obvious in the UI.
 */

type Resource = Record<string, unknown> & { name?: string; displayName?: string };

export interface PlanInput {
  entity: string;
  operation: Operation;
  networkCode: string;
  id?: string;
  fields?: Record<string, unknown>;
  /** set when this plan undoes an earlier change */
  revertOf?: string;
  /** action request options (allowOverbook, skipInventoryCheck, withoutReservation) */
  options?: Record<string, unknown>;
  /**
   * update: object fields (targeting …) are merged into the current value by
   * default, so a partial change never wipes the rest; lists are replaced.
   * true = replace each field as given (what a revert does).
   */
  replace?: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Deep merge: objects merge, lists and scalars replace, null removes the key. */
export function mergeInto(current: unknown, change: unknown): unknown {
  if (!isObj(current) || !isObj(change)) return change;
  const out: Record<string, unknown> = { ...current };
  for (const [k, v] of Object.entries(change)) {
    if (v === null) delete out[k];
    else out[k] = mergeInto(out[k], v);
  }
  return out;
}

interface Call {
  method: "POST" | "PATCH";
  path: string;
  body: unknown;
  updateMask?: string[];
}

export interface Plan {
  id: string;
  entity: string;
  operation: Operation;
  networkCode: string;
  resourceName?: string;
  before?: Resource;
  draft: Resource;
  diff: FieldChange[];
  calls: Call[];
  expiresAt: string;
  revertOf?: string;
  /** shown with the plan and in the confirmation: legal, but probably not meant */
  warnings?: string[];
}

export interface Verification {
  matched: boolean;
  /** planned fields that did not end up as planned */
  mismatches: FieldChange[];
  /** fields that changed although the plan did not touch them */
  unexpected: FieldChange[];
}

/**
 * The collection path. Nested entities (line item creatives) sit under their
 * parent: from the "<parentId>/<id>" id, or from the parent field on create.
 */
function base(networkCode: string, entity: EntityDef, ref?: { id?: string; fields?: Record<string, unknown> }): string {
  if (!entity.parent) return `networks/${networkCode}/${entity.collection}`;
  const fromFields = ref?.fields?.[entity.parent.field];
  if (typeof fromFields === "string") {
    const parent = `networks/${networkCode}/${entity.parent.collection}/`;
    if (!fromFields.startsWith(parent) || !/^\d+$/.test(fromFields.slice(parent.length))) throw new Error(`${entity.parent.field} must be "${parent}<id>", not "${fromFields}".`);
    return `${fromFields}/${entity.collection}`;
  }
  const parentId = ref?.id?.split("/")[0];
  if (!parentId || !ref?.id?.includes("/")) {
    throw new Error(`${entity.label} ids are "<${entity.parent.field} id>/<id>"; on create, set ${entity.parent.field}.`);
  }
  return `networks/${networkCode}/${entity.parent.collection}/${parentId}/${entity.collection}`;
}
const leafId = (id: string) => id.split("/").pop()!;

async function read(resourceName: string, networkCode: string): Promise<Resource> {
  const custom = Object.values(ENTITIES).find((e) => e.read && resourceName.includes(`/${e.collection}/`));
  return (custom ? await custom.read!(resourceName, networkCode) : await restGet(resourceName, networkCode)) as Resource;
}

/** A deleted object may still read for a moment (targeting presets do): wait up to ~10 s for the 404. */
async function goneSoon(resourceName: string, networkCode: string): Promise<boolean> {
  for (let i = 0; i < 6; i++) {
    const gone = await read(resourceName, networkCode).then(() => false, (e: unknown) => /404|NOT_FOUND/.test(String(e)));
    if (gone) return true;
    await new Promise((r) => setTimeout(r, i === 0 ? 500 : 2000));
  }
  return false;
}

/** Batch actions that answer with a long-running operation: wait until it is done, and fail on its error. */
async function settled(res: Record<string, unknown>, networkCode: string): Promise<Record<string, unknown>> {
  let op = res;
  const isOp = (o: Record<string, unknown>) => typeof o.name === "string" && o.name.includes("/operations/");
  for (let i = 0; isOp(op) && op.done !== true; i++) {
    if (i >= 30) throw new Error(`OUTCOME UNKNOWN: ${String(op.name)} was still running after 60 s.`);
    await new Promise((r) => setTimeout(r, 2000));
    op = (await restGet(String(op.name), networkCode)) as Record<string, unknown>;
  }
  if (isOp(op) && op.error) throw new Error(`GAM operation ${String(op.name)} failed: ${JSON.stringify(op.error)}`);
  return op;
}

function pick(obj: Resource, fields: string[]): Resource {
  return Object.fromEntries(fields.filter((f) => obj[f] !== undefined).map((f) => [f, obj[f]]));
}

function withSuffix(displayName: string | undefined): string | undefined {
  if (!displayName || displayName.endsWith(ARCHIVED_SUFFIX)) return displayName;
  return displayName + ARCHIVED_SUFFIX;
}

function withoutSuffix(displayName: string | undefined): string | undefined {
  return displayName?.endsWith(ARCHIVED_SUFFIX) ? displayName.slice(0, -ARCHIVED_SUFFIX.length) : displayName;
}

function updateCall(entity: EntityDef, networkCode: string, resourceName: string, fields: Resource): Call {
  const updateMask = Object.keys(fields);
  if (entity.update === "patch") {
    return { method: "PATCH", path: resourceName, body: { name: resourceName, ...fields }, updateMask };
  }
  return {
    method: "POST",
    path: `${base(networkCode, entity)}:batchUpdate`,
    body: { requests: [{ [entityKeyInBody(entity)]: { name: resourceName, ...fields }, updateMask: updateMask.join(",") }] },
  };
}

function entityKeyInBody(entity: EntityDef): string {
  // CreateOrderRequest / UpdateOrderRequest carry the resource under its singular name
  return entity.collection.replace(/s$/, "");
}

/** "<id>" or "<parent id>/<id>". Nothing else: the id is printed in the confirmation, where a line break could fake a diff. */
export const ID = /^[\w-]+(\/[\w-]+)?$/;

/** A–D: read, snapshot, draft, diff. Nothing is sent to GAM except reads. */
export async function plan(input: PlanInput): Promise<Plan> {
  if (input.id !== undefined && !(typeof input.id === "string" && ID.test(input.id))) throw new Error(`Not an id: ${JSON.stringify(input.id)}.`);
  assertWritableNetwork(input.networkCode);
  assertSameNetwork(input.fields, input.networkCode);
  const entity = entityFor(input.entity, enabledSuites());
  // `{file}` references become name + size + hash markers; bytes are read on apply.
  // A template's asset variables accept only the file types the template allows.
  const template = (input.fields?.templateCreative as { creativeTemplate?: string } | undefined)?.creativeTemplate;
  const mimeTypes: Record<string, string[]> = {};
  if (template) {
    const t = (await restGet(template, input.networkCode)) as { variables?: Array<Record<string, unknown>> };
    const known = new Map<string, boolean>();
    for (const v of t.variables ?? []) {
      const name = String(v.uniqueDisplayName ?? v.uniqueName ?? "");
      const types = (v.assetVariable as { mimeTypes?: string[] } | undefined)?.mimeTypes;
      if (name) known.set(name, v.required === true);
      if (name && types) mimeTypes[name] = types;
    }
    // GAM answers a wrong variable name with a bare "Entity was not found": say which, before sending
    const given = ((input.fields?.templateCreative as { creativeTemplateVariableValues?: Array<{ uniqueName?: string }> }).creativeTemplateVariableValues ?? [])
      .map((v) => String(v.uniqueName ?? ""));
    const unknown = given.filter((g) => !known.has(g));
    const missing = [...known].filter(([n, req]) => req && !given.includes(n)).map(([n]) => n);
    if (unknown.length || missing.length) {
      throw new Error(
        `Template ${template} ${unknown.length ? `has no variable ${unknown.map((u) => `"${u}"`).join(", ")}` : ""}` +
          `${unknown.length && missing.length ? "; " : ""}${missing.length ? `needs ${missing.map((m) => `"${m}"`).join(", ")}` : ""}. ` +
          `Its variables: ${[...known].map(([n, r]) => `${n}${r ? " (required)" : ""}`).join(", ")}.`,
      );
    }
  }
  const fields = (resolveFiles(input.fields ?? {}, "", mimeTypes) ?? {}) as Record<string, unknown>;
  const compare = comparableFields(entity);
  const calls: Call[] = [];
  let before: Resource | undefined;
  let draft: Resource;
  let resourceName: string | undefined;

  if (input.operation === "create" && entity.key === "line_item_creative") {
    // GAM refuses a creative whose size the line item does not expect; say which sizes would fit
    const li = (await restGet(String(fields.lineItem), input.networkCode)) as { creativePlaceholders?: Array<{ size?: { width?: number; height?: number } }> };
    const cr = (await restGet(String(fields.creative), input.networkCode)) as { size?: { width?: number; height?: number } };
    const want = (li.creativePlaceholders ?? []).map((p) => `${p.size?.width}x${p.size?.height}`);
    const have = `${cr.size?.width}x${cr.size?.height}`;
    const overrides = ((fields.sizes as Array<{ width?: number; height?: number }> | undefined) ?? []).map((z) => `${z.width}x${z.height}`);
    if (want.length && !want.includes(have) && !overrides.some((o) => want.includes(o))) {
      throw new Error(`Creative ${fields.creative} is ${have}; line item ${fields.lineItem} expects ${want.join(", ")}. Attach a creative in one of those sizes, or set sizes to override.`);
    }
  }
  if (input.operation === "create" && entity.create === "none") {
    throw new Error(`${entity.label} cannot be created through the API.`);
  }
  if (input.operation === "create") {
    assertWritableFields(entity, fields, "create");
    draft = { ...fields };
    calls.push(
      entity.create === "single"
        ? { method: "POST", path: base(input.networkCode, entity, { fields }), body: fields }
        : {
            method: "POST",
            path: `${base(input.networkCode, entity)}:batchCreate`,
            body: { requests: [{ parent: `networks/${input.networkCode}`, [entityKeyInBody(entity)]: fields }] },
          },
    );
  } else {
    if (!input.id) throw new Error(`${input.operation} needs the ${entity.label} id.`);
    resourceName = `${base(input.networkCode, entity, { id: input.id })}/${leafId(input.id)}`;
    before = withoutNestedOutputOnly(entity, await read(resourceName, input.networkCode)) as Resource; // A
    draft = { ...before };

    if (input.operation === "update") {
      if (entity.update === "none") throw new Error(`${entity.label} cannot be updated through the API; its operations: ${Object.keys(entity.actions).join(", ")}.`);
      if (Object.keys(fields).length === 0) throw new Error("update needs at least one field to change.");
      assertWritableFields(entity, fields, "update");
      for (const [f, v] of Object.entries(fields)) draft[f] = input.replace ? v : mergeInto(before[f], v);
      const changed = pick(draft, Object.keys(fields).filter((f) => !equal(before![f], draft[f])));
      if (Object.keys(changed).length === 0) throw new Error("Nothing to change: every field already has that value.");
      calls.push(updateCall(entity, input.networkCode, resourceName, changed));
    } else {
      const action = entity.actions[input.operation];
      if (input.operation === "delete" && action && hasServed(entity, before)) {
        throw new Error(
          `${resourceName} has delivered impressions; deleting it would erase that history from GAM. Archive it instead (operation archive).`,
        );
      }
      if (!action) {
        throw new Error(`${entity.label} has no "${input.operation}". Available: update, ${Object.keys(entity.actions).join(", ")}.`);
      }
      // removing (archive, or deactivate as the undo of a create) marks the name first:
      // GAM refuses edits to archived objects, so the rename must come before the archive
      const marksName = input.operation === "archive" || (input.operation === entity.removeWith && input.operation !== "delete" && Boolean(input.revertOf));
      const unmarksName =
        input.operation === "unarchive" ||
        (entity.removeWith !== undefined && input.operation === entity.actions[entity.removeWith]?.inverse && Boolean(input.revertOf));
      const renamed = marksName ? withSuffix(before.displayName) : unmarksName ? withoutSuffix(before.displayName) : before.displayName;
      if (renamed !== before.displayName && input.operation !== "unarchive") {
        calls.push(updateCall(entity, input.networkCode, resourceName, { displayName: renamed }));
      }
      if (action.from && !action.from.includes(String(before.status))) {
        throw new Error(`${input.operation} applies to a ${entity.label} in status ${action.from.join(" or ")}; ${resourceName} is ${String(before.status)}.`);
      }
      const { withoutReservation, ...options } = input.options ?? {};
      const unknownOptions = Object.keys(options).filter((o) => !(action.options ?? []).includes(o));
      if (unknownOptions.length) {
        throw new Error(`${input.operation} takes ${action.options?.length ? `the options ${action.options.join(", ")}` : "no options"}${action.withoutReservation ? " and withoutReservation" : ""}; not ${unknownOptions.join(", ")}.`);
      }
      if (withoutReservation && !action.withoutReservation) throw new Error(`${input.operation} has no without-reservation variant.`);
      if (action.build && action.options?.length && !Object.keys(options).length) throw new Error(`${input.operation} needs options: ${action.options.join(", ")}.`);
      calls.push({
        method: "POST",
        path: `${action.collection ? `networks/${input.networkCode}/${action.collection}` : base(input.networkCode, entity, { id: input.id })}:${withoutReservation ? action.withoutReservation : action.method}`,
        body: action.build
          ? action.build(resourceName, options)
          : action.body === "names" ? { names: [resourceName], ...(withoutReservation ? {} : options) } : { requests: [{ name: resourceName }] },
      });
      if (renamed !== before.displayName && input.operation === "unarchive") {
        calls.push(updateCall(entity, input.networkCode, resourceName, { displayName: renamed }));
      }
      Object.assign(
        draft,
        action.expect,
        Object.fromEntries(Object.entries(action.allowed ?? {}).map(([f, v]) => [f, v.includes(String(before![f])) ? before![f] : v[0]])),
        renamed !== undefined ? { displayName: renamed } : {},
      );
    }
  }

  // checks GAM would only make at apply, or never: refuse the impossible, warn about the unlikely
  const findings: Findings = { problems: [], warnings: [] };
  if (input.operation === "create" || input.operation === "update") {
    const subject = input.operation === "update" ? pick(draft, Object.keys(fields)) : fields;
    const f = entity.key === "creative" ? creativeFindings(input.operation === "update" ? { size: draft.size, ...subject } : subject)
      : entity.key === "line_item" ? lineItemFindings(input.operation === "update" ? { lineItemType: draft.lineItemType, costType: draft.costType, ...subject, ...(subject.goal ? { goal: draft.goal } : {}) } : subject)
      : undefined;
    if (f) { findings.problems.push(...f.problems); findings.warnings.push(...f.warnings); }
    if (entity.key === "line_item") findings.problems.push(...(await geoFindings(subject, input.networkCode)).problems);
  }
  // the same creative uploaded twice cannot be undone (creatives are never deleted): point at a likely copy
  if (input.operation === "create" && entity.key === "creative" && typeof fields.advertiser === "string") {
    const size = fields.size as { width?: unknown; height?: unknown } | undefined;
    const url = JSON.stringify(fields).match(/"(?:destinationUrl|clickThroughUrl)":"([^"]+)"/)?.[1];
    const res = (await restGet(`networks/${input.networkCode}/creatives`, input.networkCode, {
      filter: `advertiser = "${fields.advertiser}"`, pageSize: 200,
    }).catch(() => ({}))) as { creatives?: Array<Record<string, unknown> & { name: string }> };
    const twins = (res.creatives ?? []).filter((c) => {
      const s = c.size as { width?: unknown; height?: unknown } | undefined;
      const sameSize = Number(s?.width) === Number(size?.width) && Number(s?.height) === Number(size?.height);
      return sameSize && (c.displayName === fields.displayName || (url !== undefined && JSON.stringify(c).includes(url)));
    });
    if (twins.length) findings.warnings.push(`Possible copy of an existing creative of this advertiser (same size, same name or click-through): ${twins.slice(0, 3).map((c) => `${c.name} (${JSON.stringify(c.displayName ?? "")})`).join(", ")}. Reuse it unless this is a new file.`);
  }
  if (findings.problems.length) throw new Error(`Cannot ${input.operation} ${entity.label}: ${findings.problems.join("; ")}.`);
  // options are no field of the object, so the diff cannot show them (allowOverbook)
  if (input.options && Object.keys(input.options).length) findings.warnings.push(`Sent with options: ${JSON.stringify(input.options)}.`);
  // a delete has no field changes to show: say what goes, and what goes with it
  if (input.operation === "delete" && before) {
    findings.warnings.push(`${resourceName} (${JSON.stringify(before.displayName ?? "")}) will be DELETED for good; it cannot be restored (its last state stays in the write log).`);
    if (entity.key === "order") {
      const { items: lis, exhausted } = await restListAll<{ name: string; displayName?: string }>(`networks/${input.networkCode}/lineItems`, input.networkCode, "lineItems", { filter: `order = "${resourceName}"`, maxItems: 1000 });
      if (lis.length) findings.warnings.push(`Its ${exhausted ? "" : "first "}${lis.length} line item(s) go with it: ${lis.map((l) => `${l.name} (${JSON.stringify(l.displayName ?? "")})`).join(", ")}.`);
    }
  }
  // an update is judged on the merged result: a partial targeting change keeps the sandbox ad unit
  await assertInScope(input.networkCode, entity, input.operation, input.operation === "update" ? pick(draft, Object.keys(fields)) : fields, before);
  const planned: Plan = {
    id: newId("plan"),
    entity: entity.key,
    operation: input.operation,
    networkCode: input.networkCode,
    resourceName,
    before,
    draft,
    // D: a create shows every field it sets, false and 0 included
    diff: before ? diff(before, draft, [...new Set([...compare, ...STATE_FIELDS])]) : createdFields(draft),
    calls,
    expiresAt: new Date(Date.now() + PLAN_TTL_MS).toISOString(),
    ...(input.revertOf ? { revertOf: input.revertOf } : {}),
    ...(findings.warnings.length ? { warnings: findings.warnings } : {}),
  };
  append({ kind: "plan", at: new Date().toISOString(), ...planned }); // B
  return planned;
}

/** Output fields that actions change and plans show: status, archived, reservation, label active. */
const STATE_FIELDS = ["status", "archived", "reservationStatus", "active"];

export type Confirm = (summary: string) => Promise<boolean>;

export function summarize(p: Plan): string {
  const head = `${p.operation.toUpperCase()} ${p.entity} ${p.resourceName ?? "(new)"} on network ${p.networkCode}`;
  const lines = p.diff.map((c) => `  ${c.field}: ${JSON.stringify(c.before) ?? "—"} → ${JSON.stringify(c.after)}`);
  const warn = (p.warnings ?? []).map((w) => `  ⚠ ${w.replace(/\s*\n\s*/g, " ")}`);
  return [head, ...(lines.length ? lines : ["  (no field changes)"]), ...(warn.length ? ["WARNINGS:", ...warn] : []), `${p.calls.length} API call(s). Plan ${p.id}.`, ...(p.entity === "order" && p.operation === "approve" ? ["An approval cannot be undone."] : [])].join("\n");
}

/** E–G: confirm, drift check, send, verify, log. */
export async function apply(planId: string, confirm: Confirm): Promise<LogRecord> {
  return withPlan(planId, () => applyPlan(planId, confirm));
}

async function applyPlan(planId: string, confirm: Confirm): Promise<LogRecord> {
  const p = find("plan", planId) as (LogRecord & Plan) | undefined;
  if (!p) throw new Error(`No plan ${planId}. Plans come from gam_write_plan.`);
  if (changeForPlan(planId)) throw new Error(`Plan ${planId} was already applied. Plan again for a new change.`);
  if (Date.parse(p.expiresAt) < Date.now()) throw new Error(`Plan ${planId} expired at ${p.expiresAt}. Plan again: the snapshot is stale.`);
  assertWritableNetwork(p.networkCode);

  if (p.entity === "batch") return applyBatch(p, confirm);
  // E — the user, not the model, says yes
  if (!(await confirm(summarize(p)))) {
    throw new Error(`Not applied: the change was not confirmed. Plan ${planId} is unchanged and can be confirmed again until ${p.expiresAt}.`);
  }
  if (p.entity === "booking" && p.operation === "create") {
    return applyBooking(p as unknown as LogRecord & { draft: { order: Record<string, unknown>; lineItems: Record<string, unknown>[] } }, planId);
  }
  if (p.entity === "booking" && p.operation === "delete") {
    for (const call of p.calls) await restPost(call.path, p.networkCode, call.body);
    const lineItems = p.diff.filter((d) => d.field.startsWith("lineItems")).map((d) => String(d.before));
    const gone = await read(String(p.resourceName), p.networkCode).then(() => false, (e: unknown) => /404|NOT_FOUND/.test(String(e)));
    const deleted: LogRecord = {
      kind: "change", id: newId("chg"), at: new Date().toISOString(), planId, entity: "booking", operation: "delete",
      networkCode: p.networkCode, resourceName: p.resourceName ?? null, lineItems, before: null, after: null, diff: [],
      report: [
        `${String(p.resourceName)}: ${gone ? "DELETED (reads 404 now)" : "delete sent, but it still reads back"}`,
        ...lineItems.map((li) => `${li}: deleted with the order`),
      ].join("\n"),
      verification: { matched: gone, mismatches: gone ? [] : [{ field: "(order)", before: "deleted", after: "still there" }], unexpected: [] },
      ...(p.revertOf ? { revertOf: p.revertOf } : {}),
    };
    append(deleted);
    return deleted;
  }
  const entity = entityFor(p.entity, enabledSuites());
  const compare = [...new Set([...comparableFields(entity), ...STATE_FIELDS])];
  const allowed = entity.actions[p.operation]?.allowed ?? {};

  // F — drift check: refuse if someone changed the object after the snapshot
  if (p.resourceName && p.before) {
    const now = withoutNestedOutputOnly(entity, await read(p.resourceName, p.networkCode));
    const drift = diff(p.before, now, compare);
    if (drift.length) {
      throw new Error(
        `Not applied: ${p.resourceName} changed after the plan was made (${drift.map((d) => d.field).join(", ")}). Plan again.`,
      );
    }
  }

  let created: Resource | undefined;
  let done = 0;
  try {
    for (const call of p.calls) {
      const res = (call.method === "PATCH"
        ? await restPatch(call.path, p.networkCode, materialize(call.body), call.updateMask ?? [])
        : await settled((await restPost(call.path, p.networkCode, materialize(call.body))) as Record<string, unknown>, p.networkCode)) as Record<string, unknown>;
      done++;
      if (p.operation === "create") {
        const list = res[entity.collection] as Resource[] | undefined;
        created = list?.[0] ?? (res as Resource);
      }
    }
  } catch (error) {
    // A call failed. If an earlier call already changed GAM (e.g. the rename
    // before an archive), the object is half-way: record it, so it can be
    // seen and rolled back, instead of losing the "before" snapshot.
    const reason = error instanceof Error ? error.message : String(error);
    const partial = done > 0;
    // a timeout or 5xx: GAM may have applied it anyway; never call that "nothing changed"
    const unknown = outcomeUnknown(reason);
    const afterPartial = partial && p.resourceName ? await read(p.resourceName, p.networkCode).catch(() => undefined) : undefined;
    const failed: LogRecord = {
      kind: "change",
      id: newId("chg"),
      at: new Date().toISOString(),
      planId,
      entity: p.entity,
      operation: p.operation,
      networkCode: p.networkCode,
      resourceName: p.resourceName ?? null,
      status: unknown ? "unknown" : partial ? "partial" : "failed",
      callsDone: done,
      callsPlanned: p.calls.length,
      error: reason,
      before: p.before ?? null,
      after: afterPartial ?? p.before ?? null,
      diff: afterPartial && p.before ? diff(p.before, afterPartial, compare) : [],
      ...(afterPartial && p.before ? (() => {
        const changes = diffAll(p.before, afterPartial).map((c) => ({ ...c, planned: p.diff.some((d) => d.field === c.field) }));
        return { changes, report: changeReport(String(p.resourceName), changes) };
      })() : {}),
      verification: { matched: false, mismatches: [], unexpected: [] },
      ...(p.revertOf ? { revertOf: p.revertOf } : {}),
    };
    append(failed);
    throw new Error(
      unknown
        ? `OUTCOME UNKNOWN: GAM did not answer (${reason}); the change may have been applied. Logged as ${failed.id}. ` +
            `Check the object in GAM (or gam_change_history) before planning it again; it was not retried, so no duplicate was sent.`
        : partial
        ? `PARTIALLY applied: ${done} of ${p.calls.length} calls went through before GAM refused the next one (${reason}). ` +
            `Logged as ${failed.id}; gam_write_revert ${failed.id} plans the undo of what did change.`
        : `Not applied: GAM refused the change, nothing was changed (${reason}). Logged as ${failed.id}.`,
    );
  }

  // G — read back and compare with the draft
  const resourceName = p.resourceName ?? created?.name;
  if (!resourceName) throw new Error("GAM returned no resource name for the created object; check the change log in the GAM UI.");
  if (p.operation === "delete") {
    const gone = await goneSoon(resourceName, p.networkCode);
    const deleted: LogRecord = {
      kind: "change", id: newId("chg"), at: new Date().toISOString(), planId, entity: p.entity, operation: "delete",
      networkCode: p.networkCode, resourceName, before: p.before ?? null, after: null, diff: [],
      report: `${resourceName}: ${gone ? "DELETED (reads 404 now)" : "delete sent, but it still reads back"}. Its last state is in this change's \`before\`.`,
      verification: { matched: gone, mismatches: gone ? [] : [{ field: "(object)", before: "deleted", after: "still there" }], unexpected: [] },
    };
    append(deleted);
    return deleted;
  }
  // planned fields, plus fields the action may move to one of several values
  const planned = new Set([...p.diff.map((c) => c.field), ...Object.keys(allowed)]);
  const touched = new Set(entity.actions[p.operation]?.touches ?? []);
  let after: Resource;
  try {
    after = withoutNestedOutputOnly(entity, await read(resourceName, p.networkCode)) as Resource;
  } catch (error) {
    // every call went through, but the object cannot be read back (an archived
    // native style reads 404): the change happened, so it is logged, never lost
    const reason = error instanceof Error ? error.message : String(error);
    const changes = p.diff.map((c) => ({ ...c, planned: true }));
    const unverified: LogRecord = {
      kind: "change", id: newId("chg"), at: new Date().toISOString(), planId, entity: p.entity, operation: p.operation,
      networkCode: p.networkCode, resourceName, status: "unverified", before: p.before ?? null, after: null, diff: p.diff,
      changes, report: `${changeReport(resourceName, changes)}\nAPPLIED, NOT VERIFIED: every call went through, but the read-back failed (${reason}). Check it in GAM.`,
      verification: { matched: false, mismatches: [], unexpected: [] },
      ...(p.revertOf ? { revertOf: p.revertOf } : {}),
    };
    append(unverified);
    return unverified;
  }
  const verification: Verification = {
    // planned fields must hold what was sent; GAM may add defaults around them
    mismatches: [...planned]
      .filter((f) => (allowed[f] ? !allowed[f]!.includes(String(after[f])) : !holds(comparable(p.draft[f]), after[f])))
      .map((f) => ({ field: f, before: p.draft[f], after: after[f] })),
    unexpected: p.before ? diff(p.before, after, compare.filter((f) => !planned.has(f) && !touched.has(f))) : [],
    matched: false,
  };
  // resume leaves the status to GAM (READY / DELIVERING …); only "no longer paused" is planned
  if (p.operation === "resume") verification.mismatches = after.status === "PAUSED" ? [{ field: "status", before: "PAUSED", after: after.status }] : [];
  verification.matched = verification.mismatches.length === 0 && verification.unexpected.length === 0;
  // ALL that changed, not just the compared fields: GAM's side effects show too
  const changes = (p.before ? diffAll(p.before, after) : createdFields(after)).map((c) => ({ ...c, planned: planned.has(c.field) || touched.has(c.field) }));

  const change: LogRecord = {
    kind: "change",
    id: newId("chg"),
    at: new Date().toISOString(),
    planId,
    entity: p.entity,
    operation: p.operation,
    networkCode: p.networkCode,
    resourceName,
    before: p.before ?? null,
    after,
    diff: diff(p.before ?? {}, after, compare),
    changes,
    report: changeReport(resourceName, changes),
    verification,
    ...(p.revertOf ? { revertOf: p.revertOf } : {}),
  };
  append(change);
  return change;
}

/**
 * GAM gives list entries new ids when a list is rewritten (pricing subrules):
 * setting back the old entries with their old ids is refused as "not found".
 * Ids no longer in the current object are dropped, so GAM recreates the entry.
 */
async function withoutStaleIds(fields: Record<string, unknown>, c: LogRecord): Promise<Record<string, unknown>> {
  const hasIds = Object.values(fields).some((v) => Array.isArray(v) && v.some((e) => isObj(e) && e.id !== undefined));
  if (!hasIds) return fields;
  const current = await read(String(c.resourceName), c.networkCode as string);
  return Object.fromEntries(
    Object.entries(fields).map(([f, v]) => {
      if (!Array.isArray(v)) return [f, v];
      const live = new Set(((current[f] as Array<{ id?: unknown }> | undefined) ?? []).map((e) => e?.id).filter(Boolean));
      return [f, v.map((e) => (isObj(e) && e.id !== undefined && !live.has(e.id) ? Object.fromEntries(Object.entries(e).filter(([k]) => k !== "id")) : e))];
    }),
  );
}

/** Builds the plan that undoes a change. Apply it like any other plan. */
export async function planRevert(changeId: string): Promise<Plan> {
  const c = find("change", changeId) as (LogRecord & { before: Resource | null; after: Resource; diff: FieldChange[] }) | undefined;
  if (!c) throw new Error(`No change ${changeId} in the write log.`);
  if (c.entity === "batch") {
    const members = ((c.members as string[] | undefined) ?? []).slice().reverse();
    throw new Error(`${changeId} is a batch; revert its writes one by one, newest first: ${members.join(", ") || "(none was applied)"}.`);
  }
  if (c.status === "unknown") {
    throw new Error(`${changeId} has an unknown outcome (GAM did not answer). Find the object in GAM first; if it exists, plan its removal directly.`);
  }
  if (c.entity === "booking") {
    if (String(c.cleanup ?? "").startsWith("CLEANUP FAILED")) throw new Error(`${changeId} may have left objects behind. ${String(c.cleanup)}; plan the removal of what is there directly.`);
    if (c.status === "failed") throw new Error(`${changeId} created nothing that remains (${String(c.cleanup ?? "")}); there is nothing to revert.`);
    if (c.operation === "delete") throw new Error(`${changeId} deleted a booking; deleted objects cannot be restored.`);
    const removal = await planBookingRemoval(c);
    if (!removal.deletable) {
      // it delivered: keep the history, archive the order (with the suffix)
      return plan({ entity: "order", operation: "archive", networkCode: c.networkCode as string, id: removal.order.split("/").pop(), revertOf: changeId });
    }
    const n = c.networkCode as string;
    const planned: Plan = {
      id: newId("plan"), entity: "booking", operation: "delete", networkCode: n, resourceName: removal.order, draft: {},
      diff: [{ field: "order", before: removal.order, after: null }, ...removal.lineItems.map((li, i) => ({ field: `lineItems[${i}]`, before: li, after: null }))],
      calls: [
        ...(removal.lineItems.length ? [{ method: "POST" as const, path: `networks/${n}/lineItems:batchDelete`, body: { names: removal.lineItems } }] : []),
        { method: "POST" as const, path: `networks/${n}/orders:batchDelete`, body: { names: [removal.order] } },
      ],
      expiresAt: new Date(Date.now() + PLAN_TTL_MS).toISOString(), revertOf: changeId,
    };
    append({ kind: "plan", at: new Date().toISOString(), ...planned });
    return planned;
  }
  if (c.status === "failed") throw new Error(`${changeId} changed nothing in GAM (${String(c.error).slice(0, 120)}); there is nothing to revert.`);
  if (c.status === "partial") {
    // undo exactly what landed, field by field, whatever the operation was
    const fields = Object.fromEntries((c.diff ?? []).filter((d) => d.field !== "status" && d.field !== "archived").map((d) => [d.field, d.before ?? null]));
    if (Object.keys(fields).length === 0) throw new Error(`${changeId}: nothing that landed can be set back by an update.`);
    return plan({ entity: c.entity as string, operation: "update", networkCode: c.networkCode as string, id: String(c.resourceName).split("/").pop(), fields, revertOf: changeId, replace: true });
  }
  const entity = entityFor(c.entity as string, enabledSuites());
  const rn = String(c.resourceName).split("/");
  // nested resource names (…/lineItems/{li}/creatives/{c}) map back to "<li>/<c>"
  const id = entity.parent ? `${rn[rn.length - 3]}/${rn[rn.length - 1]}` : rn.pop();
  const op = c.operation as Operation;
  const undo = (operation: Operation, fields?: Record<string, unknown>, replace?: boolean) =>
    plan({ entity: entity.key, operation, networkCode: c.networkCode as string, id, ...(fields ? { fields } : {}), revertOf: changeId, ...(replace ? { replace } : {}) });
  if (op === "create") {
    if (!entity.removeWith && entity.retire) {
      // no name, archive or delete (deals): take it out of use
      return undo("update", entity.retire(), true);
    }
    if (!entity.removeWith && !hasDisplayName(entity)) {
      throw new Error(`${c.resourceName}: the API can neither delete, archive, deactivate nor rename a ${entity.label}; remove it in the GAM UI.`);
    }
    if (!entity.removeWith) {
      // GAM can neither delete nor archive this entity: mark it, and say so
      const current = await read(String(c.resourceName), c.networkCode as string);
      const displayName = withSuffix(current.displayName);
      if (displayName === current.displayName) throw new Error(`${c.resourceName} is already marked${ARCHIVED_SUFFIX}.`);
      return undo("update", { displayName });
    }
    if (entity.actions.delete) {
      const current = await read(String(c.resourceName), c.networkCode as string);
      if (!hasServed(entity, current)) {
        return undo("delete");
      }
    }
    return undo(entity.removeWith);
  }
  if (op === "delete") {
    throw new Error(`${changeId} deleted ${c.resourceName}; a deleted object cannot be restored. Its last state is in the write log (before).`);
  }
  if (op === "update") {
    const fields = Object.fromEntries(c.diff.map((d) => [d.field, d.before ?? null]));
    return undo("update", await withoutStaleIds(fields, c), true);
  }
  const inverse = entity.actions[op]?.inverse;
  if (!inverse) {
    // no action undoes it (enable_target_cpm): set back the writable fields it changed
    const writable = new Set(comparableFields(entity));
    const fields = Object.fromEntries(c.diff.filter((d) => writable.has(d.field)).map((d) => [d.field, d.before ?? null]));
    if (!Object.keys(fields).length) throw new Error(`No inverse for ${op} on ${entity.label}, and it changed no field an update could set back.`);
    return undo("update", await withoutStaleIds(fields, c), true);
  }
  return undo(inverse);
}

/** The whole log, newest first. */
export function recent(): LogRecord[] {
  return readAll().reverse();
}

/**
 * Several writes, one confirmation: each item is planned as usual (every check
 * runs), the user confirms them together, and they are applied in order. The
 * first failure stops the rest; what was applied stays logged per item, so it
 * can be reverted one by one (newest first).
 */
export async function planBatch(items: PlanInput[]): Promise<Plan & { members: Plan[] }> {
  if (!items.length || items.length > 25) throw new Error("A batch takes 1 to 25 items.");
  const members: Plan[] = [];
  for (const [i, item] of items.entries()) {
    try {
      members.push(await plan(item));
    } catch (e) {
      throw new Error(`Batch not planned: item ${i} (${item.operation} ${item.entity}) was refused, nothing is planned: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const group = {
    id: newId("plan"),
    entity: "batch",
    operation: "create" as Operation,
    networkCode: items[0]!.networkCode,
    draft: {},
    diff: members.flatMap((m, i) => m.diff.map((d) => ({ ...d, field: `[${i}] ${m.entity} ${m.resourceName ?? "(new)"} ${d.field}` }))),
    calls: members.flatMap((m) => m.calls),
    expiresAt: members.map((m) => m.expiresAt).sort()[0]!,
    members: members.map((m) => m.id),
    ...(members.some((m) => m.warnings?.length) ? { warnings: members.flatMap((m, i) => (m.warnings ?? []).map((w) => `[${i}] ${w}`)) } : {}),
  };
  append({ kind: "plan", at: new Date().toISOString(), ...group });
  return { ...group, members } as unknown as Plan & { members: Plan[] };
}

async function applyBatch(p: LogRecord & Plan, confirm: Confirm): Promise<LogRecord> {
  const ids = p.members as unknown as string[];
  const plans = ids.map((id) => find("plan", id) as LogRecord & Plan);
  const summary = [`BATCH of ${plans.length} writes on network ${p.networkCode}`, ...plans.map((m, i) => `[${i}] ${summarize(m)}`)].join("\n\n");
  if (!(await confirm(summary))) throw new Error(`Not applied: the batch was not confirmed. Plan ${p.id} can be confirmed again until ${p.expiresAt}.`);
  const done: LogRecord[] = [];
  for (const [i, id] of ids.entries()) {
    try {
      done.push(await applyPlan(id, async () => true)); // confirmed above, as one
    } catch (e) {
      // the item that stopped the batch may have landed in part, or GAM did not answer: then it counts
      const stopped = readAll().find((r) => r.kind === "change" && r.planId === id && (r.status === "partial" || r.status === "unknown"));
      const members = [...done, ...(stopped ? [stopped] : [])].map((d) => d.id);
      const change: LogRecord = {
        kind: "change", id: newId("chg"), at: new Date().toISOString(), planId: p.id, entity: "batch", operation: "create",
        networkCode: p.networkCode, status: members.length ? "partial" : "failed", members,
        report: [...done.map((d) => String(d.report ?? "")), `[${i}] ${stopped ? "STOPPED HERE" : "NOT APPLIED"}: ${e instanceof Error ? e.message : String(e)}`, ...ids.slice(i + 1).map((_, j) => `[${i + 1 + j}] not applied (the batch stopped)`)].join("\n\n"),
        verification: { matched: false, mismatches: [], unexpected: [] },
      };
      append(change);
      return change;
    }
  }
  const change: LogRecord = {
    kind: "change", id: newId("chg"), at: new Date().toISOString(), planId: p.id, entity: "batch", operation: "create",
    networkCode: p.networkCode, members: done.map((d) => d.id), report: done.map((d, i) => `[${i}] ${String(d.report ?? "")}`).join("\n\n"),
    verification: { matched: done.every((d) => (d.verification as Verification).matched), mismatches: [], unexpected: [] },
  };
  append(change);
  return change;
}
