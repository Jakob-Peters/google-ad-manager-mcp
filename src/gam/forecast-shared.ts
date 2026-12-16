/** Types, ids and date rules shared by the REST forecast and its SOAP fallback. */

/**
 * GAM global device-category ids — LIVE-VERIFIED 2026-08-24 against
 * networks/{code}/deviceCategories:
 *   30000 Desktop · 30001 Smartphone · 30002 Tablet · 30003 Feature Phone · 30004 Connected TV
 */
export const DEVICE_CATEGORY_IDS: Record<string, number> = {
  DESKTOP: 30000,
  SMARTPHONE: 30001,
  MOBILE: 30001, // alias kept for callers using the old name
  TABLET: 30002,
  FEATURE_PHONE: 30003,
  CONNECTED_TV: 30004,
};

export interface CustomCriteriaInput {
  keyId: number;
  valueIds: number[];
  operator?: "IS" | "IS_NOT";
}

export interface ForecastTargetingInput {
  targetedAdUnitIds?: string[];
  excludedAdUnitIds?: string[];
  targetedPlacementIds?: string[];
  geoTargetedLocationIds?: number[];
  geoExcludedLocationIds?: number[];
  customTargeting?: CustomCriteriaInput[];
  audienceSegmentIds?: string[];
  deviceCategories?: Array<"DESKTOP" | "SMARTPHONE" | "MOBILE" | "TABLET" | "FEATURE_PHONE" | "CONNECTED_TV">;
}

export interface AvailabilityForecastParams {
  /** "YYYY-MM-DD" or "now" — today (in the network TZ) starts a few minutes from now. */
  startDate: string;
  /** "YYYY-MM-DD" (inclusive; ends 23:59:59 network TZ). */
  endDate: string;
  sizes: Array<[number, number]>;
  /** Omit for a max-availability forecast. */
  goalImpressions?: number;
  frequencyCap?: { maxImpressions: number; timeUnit: "HOUR" | "DAY" | "WEEK" | "MONTH" | "LIFETIME"; numTimeUnits?: number };
  targeting: ForecastTargetingInput;
  lineItemType?: "STANDARD" | "SPONSORSHIP";
  /** SPONSORSHIP only: its goal is a daily percentage of the matching impressions. */
  sharePct?: number;
  includeContendingLineItems?: boolean;
  includeTargetingCriteriaBreakdown?: boolean;
  /** Adds a per-size breakdown (one ForecastBreakdownTarget per creative size). */
  perSizeBreakdown?: boolean;
  /** Network (Olson) time zone id, e.g. Europe/Berlin — from gam_network_info. */
  timeZoneId: string;
  networkCode: string;
}

export interface RemovedTargeting {
  kind: "customTargetingValue" | "geoLocation" | "adUnitAncestorConflict" | "audienceSegment";
  detail: string;
}

export interface AvailabilityForecastResult {
  unitType?: string;
  availableUnits?: number;
  deliveredUnits?: number;
  matchedUnits?: number;
  possibleUnits?: number;
  reservedUnits?: number;
  goal?: { requestedImpressions: number; achievable: boolean; shortfall: number };
  /** The same forecast in other units — REST adds VIEWABLE_IMPRESSIONS, which SOAP never returned. */
  alternativeUnitTypes?: Array<{ unitType?: string; availableUnits?: number; matchedUnits?: number; possibleUnits?: number }>;
  contendingLineItems?: { count: number; top: Array<{ lineItemId: number; contendingImpressions: number }> };
  targetingCriteriaBreakdowns?: Array<{
    dimension?: string;
    criteriaId?: number;
    criteriaName?: string;
    excluded?: boolean;
    availableUnits?: number;
    matchedUnits?: number;
  }>;
  sizeBreakdowns?: Array<{ name: string; matched?: number; available?: number; possible?: number }>;
  selfHealed?: { retries: number; removed: RemovedTargeting[] };
  targetingCriteriaBreakdownsTruncated?: { shown: number; total: number };
  note?: string;
}

export interface Ymd {
  year: number;
  month: number;
  day: number;
}

export function todayInTz(timeZoneId: string): Ymd {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timeZoneId, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(
    new Date(),
  );
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get("year"), month: get("month"), day: get("day") };
}

export function parseIsoDate(value: string): Ymd {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) throw new Error(`Invalid date "${value}" — expected YYYY-MM-DD or "now"`);
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

export function isPastDate(startDate: string, timeZoneId: string): boolean {
  if (startDate === "now") return false;
  const s = parseIsoDate(startDate);
  const t = todayInTz(timeZoneId);
  return s.year < t.year || (s.year === t.year && (s.month < t.month || (s.month === t.month && s.day < t.day)));
}

export function isTodayOrNow(startDate: string, timeZoneId: string): boolean {
  if (startDate === "now") return true;
  const s = parseIsoDate(startDate);
  const t = todayInTz(timeZoneId);
  return s.year === t.year && s.month === t.month && s.day === t.day;
}

export const MAX_HEAL_RETRIES = 5;

export interface TrafficSeries {
  startDate?: string;
  endDate?: string;
  /** positional daily values from startDate; null = GAM sent something unparseable */
  values: Array<number | null>;
  total?: number;
  dailyAverage?: number;
  unparsedDays?: number;
}

export interface TrafficDataResult {
  historical?: TrafficSeries;
  forecasted?: TrafficSeries;
  forecastedAssigned?: TrafficSeries;
  overallDateRange?: { startDate?: string; endDate?: string };
  note?: string;
}

/** The totals of a daily series. Unparseable days are null in `values`, and counted. */
export function seriesTotals(values: Array<number | null>): Pick<TrafficSeries, "total" | "dailyAverage" | "unparsedDays"> {
  const usable = values.filter((x): x is number => x !== null);
  const total = usable.reduce((a, b) => a + b, 0);
  const unparsed = values.length - usable.length;
  return {
    // an empty series must not report a confident 0 — that reads as "nothing sold"
    total: usable.length ? total : undefined,
    dailyAverage: usable.length ? Math.round(total / usable.length) : undefined,
    ...(unparsed > 0 ? { unparsedDays: unparsed } : {}),
  };
}
