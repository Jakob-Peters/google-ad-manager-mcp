import { idFromResourceName, restGet } from "../gam/rest/client.js";
import { filesIn } from "./assets.js";

/**
 * Checks GAM itself would only make at apply (or never): they run at plan, so
 * the user sees the problem before confirming anything.
 *   problems: the plan is refused
 *   warnings: the plan stands, and the user is told before confirming
 */
export interface Findings {
  problems: string[];
  warnings: string[];
}

type Obj = Record<string, unknown>;

const URL_KEYS = new Set(["destinationUrl", "clickThroughUrl", "vastXmlUrl", "thirdPartyClickTrackingUrl"]);

function urls(value: unknown, path: string, out: Findings): void {
  if (Array.isArray(value)) return value.forEach((v, i) => urls(v, `${path}[${i}]`, out));
  if (!value || typeof value !== "object") return;
  for (const [k, v] of Object.entries(value as Obj)) {
    const at = path ? `${path}.${k}` : k;
    if (URL_KEYS.has(k) && typeof v === "string") {
      // every problem with a URL at once, so one fix settles it
      if (!/^https?:\/\/[^/\s]+\.[^/\s]+/i.test(v)) { out.problems.push(`${at}: "${v}" is not a web address (http(s)://domain…)`); continue; }
      // GAM refuses reserved example domains ("Invalid URL") at apply
      const host = v.replace(/^https?:\/\//i, "").split(/[/?#:]/)[0]!.toLowerCase();
      if (/(^|\.)example\.(com|net|org)$|\.(example|test|invalid|localhost)$|^localhost$/.test(host)) out.problems.push(`${at}: "${v}" is a reserved example domain; GAM refuses it as a click-through`);
      if (/\s/.test(v)) out.problems.push(`${at}: "${v}" contains a space; encode it (%20) or ask for the right URL`);
      if (/^https?:\/\/.*[^=%]https?:\/\//i.test(v)) out.warnings.push(`${at}: "${v}" holds two URLs one after the other`);
      if (/^http:\/\//i.test(v)) out.warnings.push(`${at}: "${v}" is plain http, not https`);
    } else urls(v, at, out);
  }
}

/** A creative: files fit their declared size, names match content, URLs are URLs. */
export function creativeFindings(fields: Obj): Findings {
  const out: Findings = { problems: [], warnings: [] };
  const size = fields.size as { width?: number; height?: number } | undefined;
  for (const { where, marker } of filesIn(fields)) {
    if (marker.note) out.warnings.push(marker.note);
    const isMainImage = /^(imageCreative\.primaryImageAsset|imageRedirectCreative|aspectRatioImageCreative)/.test(where);
    if (isMainImage && size?.width && marker.width && (marker.width !== Number(size.width) || marker.height !== Number(size.height))) {
      out.problems.push(`${marker.__file} is ${marker.width}x${marker.height} pixels, but the creative's size is ${size.width}x${size.height}`);
    }
  }
  urls(fields, "", out);
  return out;
}

const INT64 = 9223372036854775807n;

/** A line item's price and goal: what is legal but almost certainly not meant. */
export function lineItemFindings(li: Obj, label = "line item"): Findings {
  const out: Findings = { problems: [], warnings: [] };
  // GAM refuses a goal outside 1 … 2^31-1 at apply (a forecast accepts it); NONE goals carry no units
  const goal = li.goal as { goalType?: string; units?: unknown } | undefined;
  if (goal?.units !== undefined && goal.goalType !== "NONE") {
    const n = Number(goal.units);
    if (!(Number.isInteger(n) && n >= 1 && n <= 2147483647)) out.problems.push(`${label}: goal units ${String(goal.units)} must be a whole number between 1 and 2,147,483,647`);
  }
  if (["SPONSORSHIP", "NETWORK", "HOUSE"].includes(String(li.lineItemType)) && Number(goal?.units) > 100) {
    out.problems.push(`${label}: goal ${String(goal!.units)} on a ${String(li.lineItemType)} line item is a PERCENTAGE of the inventory, not impressions; use 1-100 (an impression limit goes in secondaryGoals)`);
  }
  if (li.costType === "CPD" && (li.secondaryGoals as unknown[] | undefined)?.length) {
    out.problems.push(`${label}: GAM takes no limit (secondaryGoals) on a CPD line item; book it as CPM with the limit, or CPD without one`);
  }
  if (Number(li.autoExtensionDays) > 7) out.problems.push(`${label}: autoExtensionDays ${String(li.autoExtensionDays)} is over GAM's maximum of 7`);
  const rate = li.rate as { units?: unknown; nanos?: unknown; currencyCode?: string } | undefined;
  const type = String(li.lineItemType ?? "");
  const cost = String(li.costType ?? "");
  if (rate) {
    let units: bigint | undefined;
    try { units = BigInt(String(rate.units ?? "0")); } catch { out.problems.push(`${label}: rate.units "${String(rate.units)}" is not a whole number`); }
    const value = Number(units ?? 0n) + Number(rate.nanos ?? 0) / 1e9;
    if (units !== undefined && units > INT64) out.problems.push(`${label}: rate ${String(rate.units)} is larger than GAM can store`);
    else if (cost === "CPM" && value > 2000) out.warnings.push(`${label}: CPM ${value} ${rate.currencyCode ?? ""} is far above any normal price; check it is not a placeholder`);
    else if (cost === "CPC" && value > 200) out.warnings.push(`${label}: CPC ${value} ${rate.currencyCode ?? ""} is far above any normal price`);
    // a fixed price turned into a daily rate rarely divides evenly: show the total it comes to
    const start = Date.parse(String(li.startTime ?? "")), end = Date.parse(String(li.targetEndTime ?? ""));
    if (cost === "CPD" && value > 0 && start && end > start) {
      const days = Math.round((end - start) / 864e5);
      out.warnings.push(`${label}: CPD ${value} × ${days} day(s) = ${(Math.round(value * days * 100) / 100).toLocaleString("en")} ${rate.currencyCode ?? ""}; check it matches the agreed price`);
    }
    if (value === 0 && ["STANDARD", "SPONSORSHIP"].includes(type)) {
      out.warnings.push(`${label}: rate 0 on a ${type} line item: it takes guaranteed inventory for free. Confirm it is meant (non-paid), or use HOUSE`);
    }
  }
  return out;
}

type GeoPlace = { displayName?: string; parentNames?: string[]; targetable?: boolean };
/** Places already read in this planning run: the line items of a booking mostly share them. */
export type GeoReads = Map<string, Promise<GeoPlace | undefined>>;

/** GAM silently drops a targeted place that lies inside another targeted one: say so before the write, not as a mismatch after it. */
export async function geoFindings(li: Obj, networkCode: string, label = "line item", seen: GeoReads = new Map()): Promise<Findings> {
  const out: Findings = { problems: [], warnings: [] };
  const geo = (li.targeting as { geoTargeting?: { targetedGeos?: string[] } } | undefined)?.geoTargeting;
  const ids = [...new Set((geo?.targetedGeos ?? []).map((g) => idFromResourceName(String(g))))].filter((id): id is string => !!id);
  if (!ids.length) return out;
  const places: Array<{ id: string; name: string; parents: string[]; targetable: boolean }> = [];
  for (let i = 0; i < ids.length; i += 10) {
    places.push(...(await Promise.all(ids.slice(i, i + 10).map(async (id) => {
      if (!seen.has(id)) seen.set(id, restGet(`networks/${networkCode}/geoTargets/${id}`, networkCode).catch(() => undefined) as Promise<GeoPlace | undefined>);
      const g = await seen.get(id);
      // unreadable: GAM judges it
      return { id, name: g?.displayName ?? id, parents: (g?.parentNames ?? []).map((p) => idFromResourceName(p) ?? ""), targetable: g ? (g.targetable ?? false) : true };
    }))));
  }
  for (const p of places) {
    const within = places.find((o) => o.id !== p.id && p.parents.includes(o.id));
    if (within) out.problems.push(`${label}: ${p.name} (${p.id}) lies inside ${within.name} (${within.id}), which is targeted too; GAM drops it. Leave out the one you do not mean`);
    else if (!p.targetable) out.problems.push(`${label}: ${p.name} (${p.id}) cannot be targeted in GAM; use a place that contains it`);
  }
  return out;
}
