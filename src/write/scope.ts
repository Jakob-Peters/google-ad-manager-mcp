import { getNetworkCode } from "../config.js";
import { restGet } from "../gam/rest/client.js";
import type { EntityDef } from "./resources.js";

/**
 * Write guardrails, layer 2: on the production network, writes are confined
 * to a sandbox the user sets up, enforced here rather than left to care.
 *
 *   GAM_WRITE_SCOPE_PREFIX      — every object created must be named with it,
 *                                 and only objects named with it may change
 *   GAM_WRITE_SCOPE_ADVERTISER  — the one advertiser (company id) objects may
 *                                 belong to
 *   GAM_WRITE_SCOPE_AD_UNIT     — the one ad unit (id) that targeting, placements
 *                                 and new ad units may reference, besides ad units
 *                                 named with the prefix. Without it, nothing with
 *                                 targeting or ad units can be written: a floor or
 *                                 yield group named "TEST" would still apply to the
 *                                 whole network if it targeted all of it.
 *
 * Both are required before anything is written to production. Test networks
 * are not scoped.
 */

type Obj = Record<string, unknown>;

function scope() {
  const prefix = process.env.GAM_WRITE_SCOPE_PREFIX?.trim() ? process.env.GAM_WRITE_SCOPE_PREFIX : undefined;
  const advertiser = process.env.GAM_WRITE_SCOPE_ADVERTISER?.trim();
  const adUnit = process.env.GAM_WRITE_SCOPE_AD_UNIT?.trim();
  return { prefix, advertiser, adUnit };
}

/** Every ad unit resource name anywhere in a value. */
function adUnitRefs(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string" && /\/adUnits\/\d+$/.test(value)) out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => adUnitRefs(v, out));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => adUnitRefs(v, out));
  return out;
}

function isProduction(networkCode: string): boolean {
  try {
    return getNetworkCode() === networkCode;
  } catch {
    return false;
  }
}

export async function assertInScope(
  networkCode: string,
  entity: EntityDef,
  operation: string,
  fields: Obj,
  before: Obj | undefined,
): Promise<void> {
  if (!isProduction(networkCode)) return;
  const { prefix, advertiser, adUnit } = scope();
  if (!prefix || !advertiser) {
    throw new Error("Production writes need a sandbox: set GAM_WRITE_SCOPE_PREFIX and GAM_WRITE_SCOPE_ADVERTISER.");
  }
  const advName = `networks/${networkCode}/companies/${advertiser}`;
  const out = (why: string) => new Error(`Outside the production sandbox (${prefix}…, advertiser ${advertiser}): ${why}. Nothing was planned.`);
  const named = (o: Obj | undefined) => typeof o?.displayName === "string" && (o.displayName as string).startsWith(prefix);

  if (entity.key === "line_item_creative") {
    const li = String(fields.lineItem ?? before?.lineItem ?? "");
    const cr = String(fields.creative ?? before?.creative ?? "");
    if (!li || !named((await restGet(li, networkCode)) as Obj)) throw out(`line item ${li || "?"} is not named ${prefix}…`);
    if (!cr || !named((await restGet(cr, networkCode)) as Obj)) throw out(`creative ${cr || "?"} is not named ${prefix}…`);
    return;
  }
  const target = operation === "create" ? fields : before;
  if (!named(target)) throw out(`${entity.label} "${String(target?.displayName ?? "?")}" is not named ${prefix}…`);
  if (operation !== "create" && typeof fields.displayName === "string" && !fields.displayName.startsWith(prefix)) {
    throw out(`renaming it without the ${prefix} prefix would take it out of the sandbox`);
  }
  const owner = fields.advertiser ?? before?.advertiser;
  if (owner !== undefined && owner !== advName) throw out(`advertiser ${String(owner)} is not ${advName}`);
  if (entity.key === "line_item") {
    const order = String(fields.order ?? before?.order ?? "");
    if (!named((await restGet(order, networkCode)) as Obj)) throw out(`its order ${order} is not named ${prefix}…`);
  }
  // inventory: whatever is targeted or parented must stay inside the sandbox ad unit
  const targeting = fields.targeting as Obj | undefined;
  const refs = adUnitRefs(fields);
  if (targeting !== undefined || refs.length) {
    if (!adUnit) throw out("targeting or ad units on production need GAM_WRITE_SCOPE_AD_UNIT");
    const sandboxUnit = `networks/${networkCode}/adUnits/${adUnit}`;
    if (targeting !== undefined && !adUnitRefs(targeting).length) throw out("targeting without ad units would run across the whole network");
    for (const ref of refs) {
      if (ref === sandboxUnit) continue;
      if (!named((await restGet(ref, networkCode)) as Obj)) throw out(`ad unit ${ref} is neither the sandbox ad unit nor named ${prefix}…`);
    }
  }
  if (entity.key === "contact" && (fields.company ?? before?.company) !== advName) {
    throw out(`a contact must belong to ${advName}`);
  }
}
