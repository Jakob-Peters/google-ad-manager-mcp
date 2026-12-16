import { restGet, restPost } from "../gam/rest/client.js";
import { assertSameNetwork, assertWritableNetwork, enabledSuites } from "./config.js";
import { changeReport, createdFields, holds } from "./diff.js";
import { geoFindings, lineItemFindings, type GeoReads } from "./checks.js";
import { outcomeUnknown } from "../gam/queue.js";
import { assertInScope } from "./scope.js";
import { assertWritableFields, entityFor } from "./resources.js";
import { append, newId, PLAN_TTL_MS, type LogRecord } from "./store.js";

/**
 * A booking = one order and its line items, planned and created as one unit.
 *
 * Everything is checked BEFORE anything exists in GAM, so a bad booking leaves
 * no trace (GAM keeps archived objects forever):
 *   - field rules from the discovery doc (unknown, output-only, enum values, required)
 *   - the order name is free (GAM order names are unique per network)
 *   - every line item passes GAM's own validation, via an availability
 *     forecast of exactly that line item — it returns the same errors a create
 *     would (past start, missing video settings, bad targeting, rate too low…)
 *     and creates nothing
 * Apply creates the order, then the line items; if one still fails, what was
 * created is deleted again, so a half booking never stays behind.
 */

type Fields = Record<string, unknown>;

export interface BookingInput {
  networkCode: string;
  order: Fields;
  lineItems: Fields[];
}

export interface BookingCheck {
  lineItem: number;
  displayName?: unknown;
  ok: boolean;
  problem?: string;
  availableUnits?: string;
  /** why GAM's forecast check did not run (HOUSE line items cannot be forecast) */
  note?: string;
}

/** Line item types GAM's availability forecast refuses: field checks only. */
const NOT_FORECAST = new Set(["HOUSE"]);

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export interface BookingDryRun {
  dryRun: true;
  valid: boolean;
  problems: string[];
  warnings: string[];
  checks: BookingCheck[];
  diff: Array<{ field: string; before: unknown; after: unknown }>;
}

/** Every check of a booking plan, nothing stored and nothing refused: for line items whose advertiser does not exist yet. */
export async function dryRunBooking(input: BookingInput): Promise<BookingDryRun> {
  try {
    const p = await planBooking(input, true);
    return { dryRun: true, valid: true, problems: [], warnings: p.warnings ?? [], checks: p.checks, diff: p.diff };
  } catch (e) {
    const d = (e as { dryRun?: BookingDryRun }).dryRun;
    if (d) return d;
    throw e;
  }
}

export async function planBooking(input: BookingInput, dryRun = false) {
  assertWritableNetwork(input.networkCode);
  assertSameNetwork([input.order, input.lineItems], input.networkCode);
  const suites = enabledSuites();
  const order = entityFor("order", suites);
  const lineItem = entityFor("line_item", suites);
  if (!input.lineItems.length) throw new Error("A booking needs at least one line item.");
  await assertInScope(input.networkCode, order, "create", input.order, undefined);
  const problems: string[] = [];

  try {
    assertWritableFields(order, input.order, "create");
  } catch (e) {
    problems.push(message(e));
  }
  const name = input.order.displayName;
  if (typeof name === "string") {
    const existing = (await restGet(`networks/${input.networkCode}/orders`, input.networkCode, {
      filter: `displayName = "${name.replace(/"/g, '\\"')}"`,
      pageSize: 1,
    })) as { orders?: Array<Record<string, unknown> & { name: string }> };
    const o = existing.orders?.[0];
    if (o) {
      // enough to tell "the same IO again" from "another campaign with the same name" without more reads
      const day = (v: unknown) => (typeof v === "string" ? v.slice(0, 10) : "?");
      problems.push(
        `Order name "${name}" is taken by ${o.name}: advertiser ${String(o.advertiser ?? "?")}, status ${String(o.status ?? "?")}, ` +
          `${day(o.startTime)} to ${day(o.endTime)}, ${String(o.impressionsDelivered ?? 0)} impressions delivered. ` +
          `GAM order names are unique: if it is this same IO, do not book it again; otherwise choose another name.`,
      );
    }
  }

  const geoReads: GeoReads = new Map();
  const checks: BookingCheck[] = [];
  const warnings: string[] = [];
  for (const [i, li] of input.lineItems.entries()) {
    const check: BookingCheck = { lineItem: i, displayName: li.displayName, ok: false };
    checks.push(check);
    try {
      // "order" is filled in on apply; give the field check a stand-in
      assertWritableFields(lineItem, { ...li, order: "(this booking)" }, "create");
    } catch (e) {
      check.problem = message(e);
      continue;
    }
    // the forecast accepts a negative goal that create then refuses: check the range here
    const units = Number((li.goal as { units?: unknown } | undefined)?.units ?? 1);
    if (!(units >= 1 && units <= 2147483647)) {
      check.problem = `goal units ${String((li.goal as { units?: unknown }).units)} must be between 1 and 2,147,483,647`;
      continue;
    }
    const label = `line item ${i} (${String(li.displayName ?? "unnamed")})`;
    const f = lineItemFindings(li, label);
    f.problems.push(...(await geoFindings(li, input.networkCode, label, geoReads)).problems);
    warnings.push(...f.warnings);
    const startsAt = Date.parse(String(li.startTime ?? ""));
    if (startsAt && startsAt - Date.now() < 24 * 3600e3) warnings.push(`${label}: starts within 24 hours; the new order is a draft and delivers only once approved`);
    if (f.problems.length) {
      check.problem = f.problems.map((x) => x.replace(`${label}: `, "")).join("; "); // the problem list names the line item already
      continue;
    }
    if (NOT_FORECAST.has(String(li.lineItemType))) {
      check.ok = true;
      check.note = `${String(li.lineItemType)} line items are not forecast by GAM: fields checked, GAM's own check runs at apply`;
      continue;
    }
    try {
      const res = (await restPost(`networks/${input.networkCode}:runAvailabilityForecast`, input.networkCode, {
        forecastingLineItem: { lineItem: li },
      })) as { availabilityForecastResult?: { availableUnits?: string } };
      check.ok = true;
      check.availableUnits = res.availabilityForecastResult?.availableUnits;
      // a lifetime impression goal the forecast cannot fill: legal, but the user must decide
      const goal = li.goal as { goalType?: string; unitType?: string; units?: unknown } | undefined;
      const available = Number(check.availableUnits ?? NaN);
      if (goal?.goalType === "LIFETIME" && (goal.unitType ?? "IMPRESSIONS") === "IMPRESSIONS" && available < units) {
        warnings.push(`${label}: only ${available.toLocaleString("en")} of the ${units.toLocaleString("en")} impressions are available (short ${(units - available).toLocaleString("en")}); cut the goal, widen the targeting or dates, or accept under-delivery`);
      }
    } catch (e) {
      check.problem = `GAM rejected it: ${message(e)}`;
    }
  }
  for (const c of checks) if (!c.ok) problems.push(`line item ${c.lineItem} (${String(c.displayName ?? "unnamed")}): ${c.problem}`);

  const planned = {
    id: newId("plan"),
    entity: "booking",
    operation: "create" as const,
    networkCode: input.networkCode,
    draft: { order: input.order, lineItems: input.lineItems },
    checks,
    // every field of the order and of each line item: the user confirms what will be created, not names
    diff: [
      ...createdFields(input.order).map((c) => ({ ...c, field: `order.${c.field}` })),
      ...input.lineItems.flatMap((li, i) => createdFields(li).map((c) => ({ ...c, field: `lineItems[${i}].${c.field}` }))),
    ],
    calls: [
      { method: "POST" as const, path: `networks/${input.networkCode}/orders:batchCreate`, body: null },
      ...input.lineItems.map(() => ({ method: "POST" as const, path: `networks/${input.networkCode}/lineItems`, body: null })),
    ],
    expiresAt: new Date(Date.now() + PLAN_TTL_MS).toISOString(),
    valid: problems.length === 0,
    problems,
    ...(warnings.length ? { warnings } : {}),
  };
  if (dryRun && problems.length) {
    throw Object.assign(new Error("dry run"), { dryRun: { dryRun: true, valid: false, problems, warnings, checks, diff: planned.diff } });
  }
  if (!dryRun) append({ kind: "plan", at: new Date().toISOString(), ...planned });
  if (problems.length) {
    throw Object.assign(
      new Error(
        `Booking not planned: ${problems.length} problem(s), nothing was created in GAM.\n- ${problems.join("\n- ")}` +
          // the line items that did pass are worth knowing too (a dry run before the advertiser exists)
          (checks.some((c) => c.ok) ? `\nPassed: ${checks.filter((c) => c.ok).map((c) => `line item ${c.lineItem}${c.availableUnits !== undefined ? ` (${c.availableUnits} available)` : ""}`).join(", ")}.` : "") +
          (warnings.length ? `\nWarnings:\n- ${warnings.join("\n- ")}` : ""),
      ),
      { checks },
    );
  }
  return planned;
}

async function del(networkCode: string, collection: string, names: string[]): Promise<void> {
  if (names.length) await restPost(`networks/${networkCode}/${collection}:batchDelete`, networkCode, { names });
}

/** Creates the order, then its line items; deletes what was made if any step fails. */
export async function applyBooking(p: LogRecord & { draft: { order: Fields; lineItems: Fields[] } }, planId: string): Promise<LogRecord> {
  const n = p.networkCode as string;
  const createdLineItems: string[] = [];
  let orderName: string | undefined;
  try {
    const res = (await restPost(`networks/${n}/orders:batchCreate`, n, {
      requests: [{ parent: `networks/${n}`, order: p.draft.order }],
    })) as { orders?: Array<{ name: string }> };
    orderName = res.orders?.[0]?.name;
    if (!orderName) throw new Error("GAM returned no order name.");
    for (const li of p.draft.lineItems) {
      const made = (await restPost(`networks/${n}/lineItems`, n, { ...li, order: orderName })) as { name: string };
      createdLineItems.push(made.name);
    }
  } catch (e) {
    // all or nothing: remove what this booking created, so no empty order stays behind
    let cleanup = "deleted again";
    try {
      await del(n, "lineItems", createdLineItems);
      if (orderName) await del(n, "orders", [orderName]);
    } catch (c) {
      cleanup = `CLEANUP FAILED (${message(c)}): check ${[orderName, ...createdLineItems].filter(Boolean).join(", ")} in GAM`;
    }
    const failed: LogRecord = {
      kind: "change", id: newId("chg"), at: new Date().toISOString(), planId, entity: "booking", operation: "create",
      networkCode: n, status: outcomeUnknown(message(e)) ? "unknown" : "failed", error: message(e), created: [orderName, ...createdLineItems].filter(Boolean), cleanup,
      verification: { matched: false, mismatches: [], unexpected: [] },
    };
    append(failed);
    throw new Error(`Booking not created${failed.status === "unknown" ? " (GAM did not answer the last call; check GAM for a stray object)" : ""}: ${message(e)}. ${orderName ? `What was created was ${cleanup}.` : "Nothing was created."} Logged as ${failed.id}.`);
  }

  // read back and compare every planned field
  const order = (await restGet(orderName, n)) as Fields;
  const lineItems = (await Promise.all(createdLineItems.map((li) => restGet(li, n)))) as Fields[];
  const mismatches = [
    ...Object.keys(p.draft.order).filter((f) => !holds(p.draft.order[f], order[f])).map((f) => ({ field: `order.${f}`, before: p.draft.order[f], after: order[f] })),
    ...p.draft.lineItems.flatMap((li, i) =>
      Object.keys(li).filter((f) => !holds(li[f], lineItems[i]![f])).map((f) => ({ field: `lineItems[${i}].${f}`, before: li[f], after: lineItems[i]![f] })),
    ),
  ];
  // every field of every created object, GAM's defaults (delivery pacing …) marked as not planned
  const tag = (planned: Fields) => (c: { field: string; before: unknown; after: unknown }) => ({ ...c, planned: c.field in planned });
  const objects = [
    { name: orderName, changes: createdFields(order).map(tag(p.draft.order)) },
    ...lineItems.map((li, i) => ({ name: createdLineItems[i]!, changes: createdFields(li).map(tag(p.draft.lineItems[i]!)) })),
  ];
  const change: LogRecord = {
    kind: "change", id: newId("chg"), at: new Date().toISOString(), planId, entity: "booking", operation: "create",
    networkCode: n, resourceName: orderName, lineItems: createdLineItems, before: null, after: { order, lineItems },
    diff: [], changes: objects, report: objects.map((o) => changeReport(o.name, o.changes)).join("\n\n"),
    verification: { matched: mismatches.length === 0, mismatches, unexpected: [] },
  };
  append(change);
  return change;
}

/** Undo a booking: delete it if nothing served, otherwise the caller archives. */
export async function planBookingRemoval(c: LogRecord): Promise<{ deletable: boolean; order: string; lineItems: string[] }> {
  const n = c.networkCode as string;
  const order = (await restGet(String(c.resourceName), n)) as Fields;
  return { deletable: Number(order.impressionsDelivered ?? 0) === 0, order: String(c.resourceName), lineItems: (c.lineItems as string[]) ?? [] };
}
