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
      timeZoneId: network.timeZone ?? "UTC",
      rootAdUnitId: idFromResourceName(network.effectiveRootAdUnit),
    };
    cache.set(networkCode, meta);
  }
  return meta;
}

/** UTC offset (e.g. "+02:00") of a time zone on a given date — DST-aware. */
export function utcOffsetOn(date: string, timeZoneId: string, atUtcTime = "12:00:00"): string {
  const probe = new Date(`${date}T${atUtcTime}Z`);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timeZoneId, timeZoneName: "longOffset" }).formatToParts(probe);
  const raw = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT+00:00"; // "GMT+02:00"
  const match = /GMT([+-]\d{2}:\d{2})?/.exec(raw);
  return match?.[1] ?? "+00:00";
}

/** RFC3339 bounds of a local calendar day in the given time zone. */
export function dayBounds(date: string, timeZoneId: string): { start: string; end: string } {
  // separate offsets for each end: on a DST-change day 00:00 and 23:59 local differ by an hour.
  // Probing 00:00Z / 23:59:59Z of the date lands on the same side of the switch as local midnight /
  // end of day for European and American zones (switches happen at night, local time).
  const startOffset = utcOffsetOn(date, timeZoneId, "00:00:00");
  const endOffset = utcOffsetOn(date, timeZoneId, "23:59:59");
  return { start: `${date}T00:00:00${startOffset}`, end: `${date}T23:59:59${endOffset}` };
}
