import { restGet, idFromResourceName } from "./rest/client.js";

/**
 * Cached per-network metadata (timezone, root ad unit) — shared by forecast
 * defaults and date-window filters. GAM networks essentially never change TZ
 * or root unit, so process-lifetime caching is fine.
 */
export interface NetworkMeta {
  timeZoneId: string;
  rootAdUnitId?: string;
}

const cache = new Map<string, NetworkMeta>();

export async function networkMeta(networkCode: string): Promise<NetworkMeta> {
  let meta = cache.get(networkCode);
  if (!meta) {
    const network = (await restGet(`networks/${networkCode}`, networkCode)) as {
      timeZone?: string;
      effectiveRootAdUnit?: string;
    };
    meta = {
      // fallback only fires if the API omits timeZone (never observed live)
      timeZoneId: network.timeZone ?? "Europe/Berlin",
      rootAdUnitId: idFromResourceName(network.effectiveRootAdUnit),
    };
    cache.set(networkCode, meta);
  }
  return meta;
}

/** UTC offset (e.g. "+02:00") of a time zone on a given date — DST-aware. */
export function utcOffsetOn(date: string, timeZoneId: string): string {
  const probe = new Date(`${date}T12:00:00Z`);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timeZoneId, timeZoneName: "longOffset" }).formatToParts(probe);
  const raw = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT+00:00"; // "GMT+02:00"
  const match = /GMT([+-]\d{2}:\d{2})?/.exec(raw);
  return match?.[1] ?? "+00:00";
}

/** RFC3339 bounds of a local calendar day in the given time zone. */
export function dayBounds(date: string, timeZoneId: string): { start: string; end: string } {
  const offset = utcOffsetOn(date, timeZoneId);
  return { start: `${date}T00:00:00${offset}`, end: `${date}T23:59:59${offset}` };
}
