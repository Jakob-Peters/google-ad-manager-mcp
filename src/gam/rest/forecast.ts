import { restGet, restPost } from "./client.js";
import { GamError } from "../errors.js";
import { log } from "../../log.js";
import * as soapForecast from "../soap/forecast.js";

/**
 * Forecasting over REST (discovery rev 20261203): networks:runAvailabilityForecast,
 * :runDeliveryForecast, :runTrafficData. Replaces the SOAP ForecastService port;
 * the public shapes are unchanged so the tools did not have to change.
 *
 * All three ride the forecast queue (own GAM quota) — routed in client.ts by path.
 *
 * Self-healing (kept from the SOAP port, rebuilt for REST errors): GAM rejects a
 * forecast whose targeting names a stale key-value, an untargetable geo or an
 * unknown audience segment. REST says WHERE (a field path such as
 * `lineItem.targeting.geoTargeting.targetedGeos[0]`) but — unlike SOAP — not
 * WHICH id for key-values and segments. So on a NOT_FOUND under a targeting
 * field we look each referenced id up (cheap GETs, general queue), drop exactly
 * the ones that 404, retry, and report what was dropped under `selfHealed`.
 *
 * DEVICE CATEGORIES → SOAP. Live-verified 2026-12-06 (rev 20261203): the REST
 * prospective availability forecast and runTrafficData both IGNORE
 * deviceCategoryTargeting — identical numbers with and without it, in every
 * shape, including one copied from a real line item (browser targeting
 * on the same request does apply). SOAP applies it (970x250 smartphone: SOAP
 * matched a fraction of what REST returned, which equalled run-of-network). Until Google fixes it,
 * requests carrying device categories go to SOAP; tests/integration has the
 * canary that fails once REST starts honouring it.
 */

/**
 * GAM global device-category ids — LIVE-VERIFIED 2026-08-24 against
 * networks/{code}/deviceCategories:
 *   30000 Desktop · 30001 Smartphone · 30002 Tablet · 30003 Feature Phone · 30004 Connected TV
 */
const DEVICE_CATEGORY_IDS: Record<string, number> = {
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

// ---------- dates ----------

interface Ymd {
  year: number;
  month: number;
  day: number;
}

function todayInTz(timeZoneId: string): Ymd {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: timeZoneId, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(
    new Date(),
  );
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get("year"), month: get("month"), day: get("day") };
}

function parseIsoDate(value: string): Ymd {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) throw new Error(`Invalid date "${value}" — expected YYYY-MM-DD or "now"`);
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

/** Wall-clock time in `timeZoneId` → RFC 3339 UTC. Two passes settle DST edges. */
export function zonedToUtc(d: Ymd, h: number, m: number, s: number, timeZoneId: string): string {
  const wall = Date.UTC(d.year, d.month - 1, d.day, h, m, s);
  const offsetAt = (utc: number) => {
    const p = new Intl.DateTimeFormat("en-US", {
      timeZone: timeZoneId,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(new Date(utc));
    const g = (t: string) => Number(p.find((x) => x.type === t)?.value ?? 0);
    return Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second")) - utc;
  };
  let utc = wall - offsetAt(wall);
  utc = wall - offsetAt(utc);
  return new Date(utc).toISOString().replace(".000Z", "Z");
}

export function isPastDate(startDate: string, timeZoneId: string): boolean {
  if (startDate === "now") return false;
  const s = parseIsoDate(startDate);
  const t = todayInTz(timeZoneId);
  return s.year < t.year || (s.year === t.year && (s.month < t.month || (s.month === t.month && s.day < t.day)));
}

function isTodayOrNow(startDate: string, timeZoneId: string): boolean {
  if (startDate === "now") return true;
  const s = parseIsoDate(startDate);
  const t = todayInTz(timeZoneId);
  return s.year === t.year && s.month === t.month && s.day === t.day;
}

/** REST has no IMMEDIATELY start type; a start a few minutes ahead is what the UI sends. */
const IMMEDIATE_LEAD_MS = 5 * 60_000;

// ---------- request body ----------

export function targetingBody(t: ForecastTargetingInput, networkCode: string): Record<string, unknown> {
  const n = `networks/${networkCode}`;
  const out: Record<string, unknown> = {};

  if (t.geoTargetedLocationIds?.length || t.geoExcludedLocationIds?.length) {
    out.geoTargeting = {
      ...(t.geoTargetedLocationIds?.length ? { targetedGeos: t.geoTargetedLocationIds.map((id) => `${n}/geoTargets/${id}`) } : {}),
      ...(t.geoExcludedLocationIds?.length ? { excludedGeos: t.geoExcludedLocationIds.map((id) => `${n}/geoTargets/${id}`) } : {}),
    };
  }

  const unit = (id: string) => ({ adUnit: `${n}/adUnits/${id}`, includeDescendants: true });
  if (t.targetedAdUnitIds?.length || t.excludedAdUnitIds?.length || t.targetedPlacementIds?.length) {
    out.inventoryTargeting = {
      ...(t.targetedAdUnitIds?.length ? { targetedAdUnits: t.targetedAdUnitIds.map(unit) } : {}),
      ...(t.excludedAdUnitIds?.length ? { excludedAdUnits: t.excludedAdUnitIds.map(unit) } : {}),
      ...(t.targetedPlacementIds?.length ? { targetedPlacements: t.targetedPlacementIds.map((id) => `${n}/placements/${id}`) } : {}),
    };
  }

  const categories = (t.deviceCategories ?? []).map((c) => DEVICE_CATEGORY_IDS[c]).filter((id): id is number => id !== undefined);
  if (categories.length) {
    out.technologyTargeting = { deviceCategoryTargeting: { targetedCategories: [...new Set(categories)].map((id) => `${n}/deviceCategories/${id}`) } };
  }

  // REST: clauses are ORed, everything inside ONE clause is ANDed — so every
  // criterion goes into a single clause, matching the SOAP port's top-level AND.
  const literals = (t.customTargeting ?? []).map((c) => ({
    customTargetingKey: `${n}/customTargetingKeys/${c.keyId}`,
    customTargetingValues: c.valueIds.map((v) => `${n}/customTargetingValues/${v}`),
    ...(c.operator === "IS_NOT" ? { negative: true } : {}),
  }));
  const segments = t.audienceSegmentIds?.length ? [{ audienceSegments: t.audienceSegmentIds.map((id) => `${n}/audienceSegments/${id}`) }] : [];
  if (literals.length || segments.length) {
    out.customTargeting = {
      customTargetingClauses: [
        { ...(literals.length ? { customTargetingLiterals: literals } : {}), ...(segments.length ? { audienceSegmentTargetings: segments } : {}) },
      ],
    };
  }
  return out;
}

const pixel = ([width, height]: [number, number]) => ({ width, height, sizeType: "PIXEL" });

export function buildAvailabilityForecastBody(params: AvailabilityForecastParams, now = Date.now()): Record<string, unknown> {
  const startTime = isTodayOrNow(params.startDate, params.timeZoneId)
    ? new Date(now + IMMEDIATE_LEAD_MS).toISOString()
    : zonedToUtc(parseIsoDate(params.startDate), 0, 0, 0, params.timeZoneId);
  const lineItem: Record<string, unknown> = {
    lineItemType: params.lineItemType ?? "STANDARD",
    costType: "CPM",
    startTime,
    // endTime is OUTPUT-only on REST; a request carrying it fails "Required value is missing"
    targetEndTime: zonedToUtc(parseIsoDate(params.endDate), 23, 59, 59, params.timeZoneId),
    creativePlaceholders: params.sizes.map((s) => ({ size: pixel(s) })),
    goal:
      params.sharePct !== undefined
        ? { goalType: "DAILY", unitType: "IMPRESSIONS", units: String(params.sharePct) }
        : { goalType: "LIFETIME", unitType: "IMPRESSIONS", ...(params.goalImpressions ? { units: String(params.goalImpressions) } : {}) },
    targeting: targetingBody(params.targeting, params.networkCode),
  };
  if (params.frequencyCap) {
    lineItem.frequencyCaps = [
      {
        maxImpressions: String(params.frequencyCap.maxImpressions),
        timeAmount: String(params.frequencyCap.numTimeUnits ?? 1),
        timeUnit: params.frequencyCap.timeUnit,
      },
    ];
  }
  return {
    forecastingLineItem: { lineItem },
    availabilityForecastOptions: {
      contendingLineItemsIncluded: params.includeContendingLineItems ?? false,
      targetingCriteriaBreakdownIncluded: params.includeTargetingCriteriaBreakdown ?? false,
      ...(params.perSizeBreakdown
        ? { breakdown: { targets: params.sizes.map((s) => ({ displayName: `${s[0]}x${s[1]}`, creativePlaceholder: { size: pixel(s) } })) } }
        : {}),
    },
  };
}

// ---------- self-healing ----------

const idOf = (name: string | undefined) => (name ? Number(name.split("/").pop()) : NaN);

const isInternal = (e: unknown) => e instanceof GamError && /^500\b/.test(e.message);

async function exists(path: string, networkCode: string): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      // geoTargets carry `targetable`; an untargetable geo is as unusable as a missing one
      const got = (await restGet(path, networkCode)) as { targetable?: boolean };
      return got.targetable !== false;
    } catch (error) {
      if (error instanceof GamError && error.shape.type === "NOT_FOUND") return false;
      // GAM answers a GET for a nonexistent GEO with 500 INTERNAL, not 404 (live 2026-12-06).
      // Two in a row = missing; one could be transient and must not drop real targeting.
      if (isInternal(error) && attempt === 0) continue;
      if (isInternal(error)) return false;
      throw error; // anything else must not silently drop targeting
    }
  }
}

/**
 * Returns healed targeting + what was removed, or undefined when the error is
 * not one we can repair (the caller rethrows).
 */
export async function healTargeting(
  targeting: ForecastTargetingInput,
  error: unknown,
  networkCode: string,
): Promise<{ healed: ForecastTargetingInput; removed: RemovedTargeting[] } | undefined> {
  if (!(error instanceof GamError)) return undefined;
  const fields = (error.shape.violations ?? []).map((v) => `${v.field ?? ""} ${v.reason ?? ""}`).join(" ") + " " + error.message;
  // A bad geo inside a multi-geo list comes back as a bare 500 INTERNAL (live 2026-12-06),
  // so an internal error with targeting present gets the same existence checks.
  const internal = /^500\b/.test(error.message); // message starts with the HTTP status (client.ts restError)
  const notFound = /NOT_FOUND|not found/i.test(fields) || internal;

  if (/ANCESTOR_IS_TARGETED/.test(fields)) {
    const units = targeting.targetedAdUnitIds ?? [];
    if (units.length > 1) {
      return {
        healed: { ...targeting, targetedAdUnitIds: [units[0]!] },
        removed: [{ kind: "adUnitAncestorConflict", detail: `kept ${units[0]}, dropped ${units.length - 1} other targeted unit(s)` }],
      };
    }
  }

  if (notFound && (internal || /geoTargeting/.test(fields)) && (targeting.geoTargetedLocationIds?.length || targeting.geoExcludedLocationIds?.length)) {
    const all = [...(targeting.geoTargetedLocationIds ?? []), ...(targeting.geoExcludedLocationIds ?? [])];
    const stale = new Set<number>();
    for (const id of all) if (!(await exists(`networks/${networkCode}/geoTargets/${id}`, networkCode))) stale.add(id);
    // REST rejects some REAL geos as untargetable with the same NOT_FOUND — then the field index is the only pointer
    if (stale.size === 0) {
      const m = /geoTargeting\.(targetedGeos|excludedGeos)\[(\d+)\]/.exec(fields);
      const list = m?.[1] === "excludedGeos" ? targeting.geoExcludedLocationIds : targeting.geoTargetedLocationIds;
      const id = m ? list?.[Number(m[2])] : undefined;
      if (id !== undefined) stale.add(id);
    }
    if (stale.size > 0) {
      return {
        healed: {
          ...targeting,
          geoTargetedLocationIds: targeting.geoTargetedLocationIds?.filter((id) => !stale.has(id)),
          geoExcludedLocationIds: targeting.geoExcludedLocationIds?.filter((id) => !stale.has(id)),
        },
        removed: [...stale].map((id) => ({ kind: "geoLocation" as const, detail: `locationId=${id}` })),
      };
    }
  }

  if (notFound && (internal || /customTargetingLiterals/.test(fields)) && targeting.customTargeting?.length) {
    const removed: RemovedTargeting[] = [];
    const healed: CustomCriteriaInput[] = [];
    for (const c of targeting.customTargeting) {
      const keep: number[] = [];
      for (const v of c.valueIds) {
        if (await exists(`networks/${networkCode}/customTargetingValues/${v}`, networkCode)) keep.push(v);
        else removed.push({ kind: "customTargetingValue", detail: `keyId=${c.keyId} valueId=${v}` });
      }
      if (keep.length) healed.push({ ...c, valueIds: keep });
    }
    if (removed.length) return { healed: { ...targeting, customTargeting: healed }, removed };
  }

  if (notFound && (internal || /audienceSegmentTargetings/.test(fields)) && targeting.audienceSegmentIds?.length) {
    const keep: string[] = [];
    const removed: RemovedTargeting[] = [];
    for (const id of targeting.audienceSegmentIds) {
      if (await exists(`networks/${networkCode}/audienceSegments/${id}`, networkCode)) keep.push(id);
      else removed.push({ kind: "audienceSegment", detail: `segmentId=${id}` });
    }
    if (removed.length) return { healed: { ...targeting, audienceSegmentIds: keep }, removed };
  }

  return undefined;
}

// ---------- result parsing ----------

const n = (v: unknown): number | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  const x = Number(v);
  return Number.isFinite(x) ? x : undefined;
};

interface RawAvailability {
  unitType?: string;
  availableUnits?: string;
  deliveredUnits?: string;
  matchedUnits?: string;
  possibleUnits?: string;
  reservedUnits?: string;
  lineItem?: string;
  order?: string;
  alternativeUnitTypeForecasts?: Array<{ unitType?: string; availableUnits?: string; matchedUnits?: string; possibleUnits?: string }>;
  contendingLineItems?: Array<{ lineItem?: string; contendingUnits?: string }>;
  targetingCriteriaBreakdowns?: Array<{
    targetingDimension?: string;
    targetingCriteriaId?: string;
    targetingCriteria?: string;
    excluded?: boolean;
    availableUnits?: string;
    matchedUnits?: string;
  }>;
  breakdowns?: Array<{ namedEntries?: Array<{ displayName?: string; forecast?: { matched?: string; available?: string; possible?: string } }> }>;
}

export function parseAvailability(raw: RawAvailability | undefined, goalImpressions?: number): AvailabilityForecastResult {
  const r = raw ?? {};
  const result: AvailabilityForecastResult = {
    unitType: r.unitType,
    availableUnits: n(r.availableUnits),
    deliveredUnits: n(r.deliveredUnits),
    matchedUnits: n(r.matchedUnits),
    possibleUnits: n(r.possibleUnits),
    reservedUnits: n(r.reservedUnits),
  };
  if (goalImpressions !== undefined && result.availableUnits !== undefined) {
    result.goal = {
      requestedImpressions: goalImpressions,
      achievable: result.availableUnits >= goalImpressions,
      shortfall: Math.max(0, goalImpressions - result.availableUnits),
    };
  }
  const alternatives = (r.alternativeUnitTypeForecasts ?? []).filter((a) => a.unitType !== r.unitType);
  if (alternatives.length) {
    result.alternativeUnitTypes = alternatives.map((a) => ({
      unitType: a.unitType,
      availableUnits: n(a.availableUnits),
      matchedUnits: n(a.matchedUnits),
      possibleUnits: n(a.possibleUnits),
    }));
  }
  if (r.contendingLineItems?.length) {
    const rows = r.contendingLineItems
      .map((c) => ({ lineItemId: idOf(c.lineItem), contendingImpressions: n(c.contendingUnits) ?? 0 }))
      .filter((c) => Number.isFinite(c.lineItemId))
      .sort((a, b) => b.contendingImpressions - a.contendingImpressions);
    result.contendingLineItems = { count: rows.length, top: rows.slice(0, 10) };
  }
  if (r.targetingCriteriaBreakdowns?.length) {
    if (r.targetingCriteriaBreakdowns.length > 50) {
      result.targetingCriteriaBreakdownsTruncated = { shown: 50, total: r.targetingCriteriaBreakdowns.length };
    }
    result.targetingCriteriaBreakdowns = r.targetingCriteriaBreakdowns.slice(0, 50).map((c) => ({
      dimension: c.targetingDimension,
      criteriaId: n(c.targetingCriteriaId),
      criteriaName: c.targetingCriteria,
      excluded: c.excluded === true,
      availableUnits: n(c.availableUnits),
      matchedUnits: n(c.matchedUnits),
    }));
  }
  if (r.breakdowns?.length) {
    const bySize = new Map<string, { name: string; matched: number; available: number; possible: number }>();
    for (const window of r.breakdowns) {
      for (const entry of window.namedEntries ?? []) {
        const name = entry.displayName ?? "?";
        const row = bySize.get(name) ?? { name, matched: 0, available: 0, possible: 0 };
        row.matched += n(entry.forecast?.matched) ?? 0;
        row.available += n(entry.forecast?.available) ?? 0;
        row.possible += n(entry.forecast?.possible) ?? 0;
        bySize.set(name, row);
      }
    }
    result.sizeBreakdowns = [...bySize.values()];
  }
  return result;
}

// ---------- public API ----------

const MAX_HEAL_RETRIES = 5;

const SOAP_NOTE =
  "device categories were targeted, so this ran on the SOAP forecast (the REST forecast ignores device targeting) — no viewable-impressions alternative is available on that path";

export async function getAvailabilityForecast(params: AvailabilityForecastParams): Promise<AvailabilityForecastResult> {
  if (params.targeting.deviceCategories?.length) {
    const { requestId: _requestId, ...viaSoap } = await soapForecast.getAvailabilityForecast(params);
    return { ...viaSoap, note: SOAP_NOTE };
  }
  let targeting = params.targeting;
  const removed: RemovedTargeting[] = [];
  for (let attempt = 0; ; attempt++) {
    try {
      const response = (await restPost(
        `networks/${params.networkCode}:runAvailabilityForecast`,
        params.networkCode,
        buildAvailabilityForecastBody({ ...params, targeting }),
      )) as { availabilityForecastResult?: RawAvailability };
      const parsed = parseAvailability(response.availabilityForecastResult, params.goalImpressions);
      if (removed.length > 0) parsed.selfHealed = { retries: attempt, removed };
      return parsed;
    } catch (error) {
      if (attempt >= MAX_HEAL_RETRIES) throw error;
      const healing = await healTargeting(targeting, error, params.networkCode);
      if (!healing) throw error;
      removed.push(...healing.removed);
      targeting = healing.healed;
      log.warn("forecast", `self-heal retry ${attempt + 1}: removed ${healing.removed.map((r) => `${r.kind} (${r.detail})`).join(", ")}`);
    }
  }
}

export async function getAvailabilityForecastById(
  lineItemId: number,
  networkCode: string,
  options: { includeContendingLineItems?: boolean; includeTargetingCriteriaBreakdown?: boolean } = {},
): Promise<AvailabilityForecastResult & { lineItemId?: number; orderId?: number }> {
  const response = (await restPost(`networks/${networkCode}:runAvailabilityForecast`, networkCode, {
    existingLineItem: `networks/${networkCode}/lineItems/${Math.floor(lineItemId)}`,
    availabilityForecastOptions: {
      contendingLineItemsIncluded: options.includeContendingLineItems ?? true,
      targetingCriteriaBreakdownIncluded: options.includeTargetingCriteriaBreakdown ?? false,
    },
  })) as { availabilityForecastResult?: RawAvailability };
  const raw = response.availabilityForecastResult;
  return { ...parseAvailability(raw), lineItemId: n(idOf(raw?.lineItem)), orderId: n(idOf(raw?.order)) };
}

export interface LineItemDeliveryForecast {
  lineItemId?: number;
  orderId?: number;
  unitType?: string;
  predictedDeliveryUnits?: number;
  deliveredUnits?: number;
  matchedUnits?: number;
  /** predicted/matched — how much of the matching inventory this item is expected to win. */
  predictedShareOfMatched?: number;
}

export async function getDeliveryForecastByIds(
  lineItemIds: number[],
  networkCode: string,
  ignoredLineItemIds: number[] = [],
): Promise<{ forecasts: LineItemDeliveryForecast[] }> {
  const li = (id: number) => `networks/${networkCode}/lineItems/${Math.floor(id)}`;
  const response = (await restPost(`networks/${networkCode}:runDeliveryForecast`, networkCode, {
    existingLineItems: { lineItems: lineItemIds.map(li) },
    deliveryForecastOptions: ignoredLineItemIds.length ? { ignoredLineItems: ignoredLineItemIds.map(li) } : {},
  })) as {
    deliveryForecastResult?: {
      lineItemDeliveryForecasts?: Array<{
        lineItem?: string;
        order?: string;
        unitType?: string;
        predictedDeliveryUnits?: string;
        deliveredUnits?: string;
        matchedUnits?: string;
      }>;
    };
  };
  const forecasts = (response.deliveryForecastResult?.lineItemDeliveryForecasts ?? []).map((f) => {
    const predicted = n(f.predictedDeliveryUnits);
    const matched = n(f.matchedUnits);
    return {
      lineItemId: n(idOf(f.lineItem)),
      orderId: n(idOf(f.order)),
      unitType: f.unitType,
      predictedDeliveryUnits: predicted,
      deliveredUnits: n(f.deliveredUnits),
      matchedUnits: matched,
      predictedShareOfMatched:
        predicted !== undefined && matched !== undefined && matched > 0 ? Math.round((predicted / matched) * 1000) / 1000 : undefined,
    };
  });
  return { forecasts };
}

// ---------- traffic data ----------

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

type RawDate = { year?: number; month?: number; day?: number } | undefined;
type RawRange = { startDate?: RawDate; endDate?: RawDate } | undefined;

const isoDate = (d: RawDate) =>
  d?.year && d.month && d.day ? `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}` : undefined;

const restDate = (iso: string) => {
  const d = parseIsoDate(iso);
  return { year: d.year, month: d.month, day: d.day };
};

export function parseSeries(raw: { timeSeriesDateRange?: RawRange; values?: string[] } | undefined): TrafficSeries | undefined {
  if (!raw) return undefined;
  // values[] is positional (day N from startDate) — never drop an unparseable
  // entry or every later day shifts; emit null and flag it instead.
  const values = (raw.values ?? []).map((v) => n(v) ?? null);
  const usable = values.filter((x): x is number => x !== null);
  const total = usable.reduce((a, b) => a + b, 0);
  const unparsed = values.length - usable.length;
  return {
    startDate: isoDate(raw.timeSeriesDateRange?.startDate),
    endDate: isoDate(raw.timeSeriesDateRange?.endDate),
    values,
    // an empty series must not report a confident 0 — that reads as "nothing sold"
    total: usable.length ? total : undefined,
    dailyAverage: usable.length ? Math.round(total / usable.length) : undefined,
    ...(unparsed > 0 ? { unparsedDays: unparsed } : {}),
  };
}

/** Historical AND forecasted daily traffic for a segment + the part already assigned. GAM 360 only. */
export async function getTrafficData(params: {
  targeting: ForecastTargetingInput;
  startDate: string;
  endDate: string;
  networkCode: string;
}): Promise<TrafficDataResult> {
  if (params.targeting.deviceCategories?.length) {
    const { requestId: _requestId, ...viaSoap } = await soapForecast.getTrafficData(params);
    return { ...viaSoap, note: "device categories were targeted, so this ran on SOAP (REST traffic data ignores device targeting)" };
  }
  const response = (await restPost(`networks/${params.networkCode}:runTrafficData`, params.networkCode, {
    targeting: targetingBody(params.targeting, params.networkCode),
    requestedDateRange: { startDate: restDate(params.startDate), endDate: restDate(params.endDate) },
  })) as {
    historicalTimeSeries?: { timeSeriesDateRange?: RawRange; values?: string[] };
    forecastedTimeSeries?: { timeSeriesDateRange?: RawRange; values?: string[] };
    forecastedAssignedTimeSeries?: { timeSeriesDateRange?: RawRange; values?: string[] };
    overallDateRange?: RawRange;
  };
  return {
    historical: parseSeries(response.historicalTimeSeries),
    forecasted: parseSeries(response.forecastedTimeSeries),
    forecastedAssigned: parseSeries(response.forecastedAssignedTimeSeries),
    overallDateRange: response.overallDateRange
      ? { startDate: isoDate(response.overallDateRange.startDate), endDate: isoDate(response.overallDateRange.endDate) }
      : undefined,
  };
}
