import { escapeXml } from "./statement.js";
import { soapCall, child, children, num, text, first } from "./client.js";
import { log } from "../../log.js";

/**
 * ForecastService client — availability forecasts for prospective bookings.
 *
 * Element order follows catalog/wsdl/ForecastService.md (XSD sequence) exactly.
 * Notably: LineItemSummary → startDateTime(Type), endDateTime, frequencyCaps,
 * lineItemType, costType, creativePlaceholders, primaryGoal — then the LineItem
 * extension's targeting. Inside Targeting: geo → inventory → TECHNOLOGY → custom
 * (v202605 places technologyTargeting BEFORE customTargeting).
 *
 * Self-healing: GAM faults naming invalid targeting
 * (stale key-values, untargetable geo, ancestor-conflicting ad units) are parsed,
 * the offending targeting is surgically removed, and the forecast retries —
 * reporting exactly what was dropped.
 */

/**
 * GAM global device-category criteria ids.
 *
 * LIVE-VERIFIED 2026-08-24 against networks/{code}/deviceCategories. An earlier map
 * was WRONG for two values: it sent CONNECTED_TV as
 * 30002 (which is Tablet) and CONNECTED_DEVICE as 30003 (Feature Phone), so
 * those forecasts silently described the wrong audience. Real ids:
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
  /** "YYYY-MM-DD" or "now" — today (in the network TZ) is sent as IMMEDIATELY. */
  startDate: string;
  /** "YYYY-MM-DD" (inclusive; sent as 23:59:59 network TZ). */
  endDate: string;
  sizes: Array<[number, number]>;
  /** Omit for a max-availability forecast. */
  goalImpressions?: number;
  frequencyCap?: { maxImpressions: number; timeUnit: "HOUR" | "DAY" | "WEEK" | "MONTH" | "LIFETIME"; numTimeUnits?: number };
  targeting: ForecastTargetingInput;
  lineItemType?: "STANDARD" | "SPONSORSHIP";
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
  requestId?: string;
}

// ---------- date handling ----------

function todayInTz(timeZoneId: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timeZoneId,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { year: get("year"), month: get("month"), day: get("day") };
}

function parseIsoDate(value: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) throw new Error(`Invalid date "${value}" — expected YYYY-MM-DD or "now"`);
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function dateTimeXml(tag: string, d: { year: number; month: number; day: number }, time: { h: number; m: number; s: number }, tz: string): string {
  return (
    `<${tag}><date><year>${d.year}</year><month>${d.month}</month><day>${d.day}</day></date>` +
    `<hour>${time.h}</hour><minute>${time.m}</minute><second>${time.s}</second>` +
    `<timeZoneId>${escapeXml(tz)}</timeZoneId></${tag}>`
  );
}

/** Exposed for the tool layer's past-date guard. */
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

// ---------- envelope ----------

function targetingXml(t: ForecastTargetingInput): string {
  const parts: string[] = [];

  // 1. geoTargeting (Location = <id> ONLY, one element per location)
  if (t.geoTargetedLocationIds?.length || t.geoExcludedLocationIds?.length) {
    const targeted = (t.geoTargetedLocationIds ?? []).map((id) => `<targetedLocations><id>${id}</id></targetedLocations>`).join("");
    const excluded = (t.geoExcludedLocationIds ?? []).map((id) => `<excludedLocations><id>${id}</id></excludedLocations>`).join("");
    parts.push(`<geoTargeting>${targeted}${excluded}</geoTargeting>`);
  }

  // 2. inventoryTargeting (targetedAdUnits → excludedAdUnits → targetedPlacementIds)
  const targetedUnits = (t.targetedAdUnitIds ?? [])
    .map((id) => `<targetedAdUnits><adUnitId>${escapeXml(id)}</adUnitId><includeDescendants>true</includeDescendants></targetedAdUnits>`)
    .join("");
  const excludedUnits = (t.excludedAdUnitIds ?? [])
    .map((id) => `<excludedAdUnits><adUnitId>${escapeXml(id)}</adUnitId><includeDescendants>true</includeDescendants></excludedAdUnits>`)
    .join("");
  const placements = (t.targetedPlacementIds ?? []).map((id) => `<targetedPlacementIds>${escapeXml(id)}</targetedPlacementIds>`).join("");
  if (targetedUnits || excludedUnits || placements) {
    parts.push(`<inventoryTargeting>${targetedUnits}${excludedUnits}${placements}</inventoryTargeting>`);
  }

  // 3. technologyTargeting — BEFORE customTargeting in v202605
  if (t.deviceCategories?.length) {
    const targeted = t.deviceCategories
      .map((c) => DEVICE_CATEGORY_IDS[c])
      .filter((id): id is number => id !== undefined)
      .map((id) => `<targetedDeviceCategories><id>${id}</id></targetedDeviceCategories>`)
      .join("");
    parts.push(`<technologyTargeting><deviceCategoryTargeting>${targeted}</deviceCategoryTargeting></technologyTargeting>`);
  }

  // 4. customTargeting: CustomCriteriaSet(logicalOperator, children*)
  const criteriaChildren: string[] = [];
  for (const segmentId of t.audienceSegmentIds ?? []) {
    criteriaChildren.push(
      `<children xsi:type="AudienceSegmentCriteria"><operator>IS</operator><audienceSegmentIds>${escapeXml(segmentId)}</audienceSegmentIds></children>`,
    );
  }
  for (const c of t.customTargeting ?? []) {
    const valueIds = c.valueIds.map((v) => `<valueIds>${v}</valueIds>`).join("");
    criteriaChildren.push(
      `<children xsi:type="CustomCriteria"><keyId>${c.keyId}</keyId>${valueIds}<operator>${c.operator ?? "IS"}</operator></children>`,
    );
  }
  if (criteriaChildren.length > 0) {
    const op = criteriaChildren.length > 1 ? "AND" : "OR";
    parts.push(`<customTargeting><logicalOperator>${op}</logicalOperator>${criteriaChildren.join("")}</customTargeting>`);
  }

  return `<targeting>${parts.join("")}</targeting>`;
}

export function buildAvailabilityForecastXml(params: AvailabilityForecastParams): string {
  const startsNow = isTodayOrNow(params.startDate, params.timeZoneId);
  const startXml = startsNow
    ? `<startDateTimeType>IMMEDIATELY</startDateTimeType>`
    : dateTimeXml("startDateTime", parseIsoDate(params.startDate), { h: 0, m: 0, s: 0 }, params.timeZoneId) +
      `<startDateTimeType>USE_START_DATE_TIME</startDateTimeType>`;
  const endXml = dateTimeXml("endDateTime", parseIsoDate(params.endDate), { h: 23, m: 59, s: 59 }, params.timeZoneId);

  const freqXml = params.frequencyCap
    ? `<frequencyCaps><maxImpressions>${params.frequencyCap.maxImpressions}</maxImpressions>` +
      `<numTimeUnits>${params.frequencyCap.numTimeUnits ?? 1}</numTimeUnits>` +
      `<timeUnit>${params.frequencyCap.timeUnit}</timeUnit></frequencyCaps>`
    : "";

  const placeholders = params.sizes
    .map(([w, h]) => `<creativePlaceholders><size><width>${w}</width><height>${h}</height><isAspectRatio>false</isAspectRatio></size></creativePlaceholders>`)
    .join("");

  const goalXml =
    `<primaryGoal><goalType>LIFETIME</goalType><unitType>IMPRESSIONS</unitType>` +
    (params.goalImpressions ? `<units>${params.goalImpressions}</units>` : "") +
    `</primaryGoal>`;

  // LineItemSummary sequence order: start*, end, frequencyCaps, lineItemType, costType, creativePlaceholders, primaryGoal — then extension: targeting
  const lineItemXml =
    `<lineItem><lineItem>` +
    startXml +
    endXml +
    freqXml +
    `<lineItemType>${params.lineItemType ?? "STANDARD"}</lineItemType>` +
    `<costType>CPM</costType>` +
    placeholders +
    goalXml +
    targetingXml(params.targeting) +
    `</lineItem></lineItem>`;

  const breakdownXml = params.perSizeBreakdown
    ? `<breakdown><targets>` +
      params.sizes
        .map(
          ([w, h]) =>
            `<name>${w}x${h}</name><creative><size><width>${w}</width><height>${h}</height><isAspectRatio>false</isAspectRatio></size></creative>`,
        )
        .join("</targets><targets>") +
      `</targets></breakdown>`
    : "";

  // AvailabilityForecastOptions order: includeTargetingCriteriaBreakdown, includeContendingLineItems, breakdown
  const optionsXml =
    `<forecastOptions xsi:type="AvailabilityForecastOptions">` +
    `<includeTargetingCriteriaBreakdown>${params.includeTargetingCriteriaBreakdown ?? false}</includeTargetingCriteriaBreakdown>` +
    `<includeContendingLineItems>${params.includeContendingLineItems ?? false}</includeContendingLineItems>` +
    breakdownXml +
    `</forecastOptions>`;

  return lineItemXml + optionsXml;
}

// ---------- self-healing fault parsing ----------

function parseInvalidCustomTargeting(message: string): { valueId: number; keyId: number } | undefined {
  const match = /CustomTargetingValueId\{valueId=(\d+),\s*keyId=(\d+)\}/.exec(message);
  return match ? { valueId: Number(match[1]), keyId: Number(match[2]) } : undefined;
}

function parseUntargetableLocation(message: string): number | undefined {
  const match = /Location\{id=(\d+)\}/.exec(message);
  return match ? Number(match[1]) : undefined;
}

/** Mutates a COPY of targeting per the fault; returns what was removed, or undefined if unrecoverable. */
export function healTargeting(
  targeting: ForecastTargetingInput,
  faultMessage: string,
): { healed: ForecastTargetingInput; removed: RemovedTargeting } | undefined {
  if (/CustomTargetingError|INVALID_VALUE_FOR_KEY/i.test(faultMessage)) {
    const invalid = parseInvalidCustomTargeting(faultMessage);
    if (invalid && targeting.customTargeting?.length) {
      const healedCriteria = targeting.customTargeting
        .map((c) => (c.keyId === invalid.keyId ? { ...c, valueIds: c.valueIds.filter((v) => v !== invalid.valueId) } : c))
        .filter((c) => c.valueIds.length > 0);
      return {
        healed: { ...targeting, customTargeting: healedCriteria },
        removed: { kind: "customTargetingValue", detail: `keyId=${invalid.keyId} valueId=${invalid.valueId}` },
      };
    }
    // unidentifiable value → drop all custom targeting rather than loop forever
    if (targeting.customTargeting?.length) {
      return {
        healed: { ...targeting, customTargeting: [] },
        removed: { kind: "customTargetingValue", detail: "all custom targeting (fault did not name the value)" },
      };
    }
  }

  if (/GeoTargetingError|UNTARGETABLE_LOCATION/i.test(faultMessage)) {
    const locationId = parseUntargetableLocation(faultMessage);
    const targeted = targeting.geoTargetedLocationIds ?? [];
    if (targeted.length > 0) {
      const removeId = locationId && targeted.includes(locationId) ? locationId : targeted[0]!;
      return {
        healed: { ...targeting, geoTargetedLocationIds: targeted.filter((id) => id !== removeId) },
        removed: { kind: "geoLocation", detail: `locationId=${removeId}${locationId ? "" : " (first targeted; fault did not name the id)"}` },
      };
    }
  }

  if (/INVENTORY_UNIT_CANNOT_BE_TARGETED_IF_ANCESTOR_IS_TARGETED/i.test(faultMessage)) {
    const units = targeting.targetedAdUnitIds ?? [];
    if (units.length > 1) {
      return {
        healed: { ...targeting, targetedAdUnitIds: [units[0]!] },
        removed: { kind: "adUnitAncestorConflict", detail: `kept ${units[0]}, dropped ${units.length - 1} descendant unit(s)` },
      };
    }
  }

  if (/AudienceSegmentError/i.test(faultMessage) && targeting.audienceSegmentIds?.length) {
    return {
      healed: { ...targeting, audienceSegmentIds: [] },
      removed: { kind: "audienceSegment", detail: "all audience segments (segment fault)" },
    };
  }

  return undefined;
}

// ---------- result parsing ----------

function parseForecastRval(rval: Record<string, unknown> | undefined, goalImpressions?: number): AvailabilityForecastResult {
  const result: AvailabilityForecastResult = {
    unitType: text(rval, "unitType"),
    availableUnits: num(rval, "availableUnits"),
    deliveredUnits: num(rval, "deliveredUnits"),
    matchedUnits: num(rval, "matchedUnits"),
    possibleUnits: num(rval, "possibleUnits"),
    reservedUnits: num(rval, "reservedUnits"),
  };

  if (goalImpressions !== undefined && result.availableUnits !== undefined) {
    result.goal = {
      requestedImpressions: goalImpressions,
      achievable: result.availableUnits >= goalImpressions,
      shortfall: Math.max(0, goalImpressions - result.availableUnits),
    };
  }

  const contending = children(rval, "contendingLineItems");
  if (contending.length > 0) {
    const rows = contending
      .map((c) => ({ lineItemId: num(c, "lineItemId") ?? 0, contendingImpressions: num(c, "contendingImpressions") ?? 0 }))
      .sort((a, b) => b.contendingImpressions - a.contendingImpressions);
    result.contendingLineItems = { count: rows.length, top: rows.slice(0, 10) };
  }

  const criteria = children(rval, "targetingCriteriaBreakdowns");
  if (criteria.length > 0) {
    result.targetingCriteriaBreakdowns = criteria.slice(0, 50).map((c) => ({
      dimension: text(c, "targetingDimension"),
      criteriaId: num(c, "targetingCriteriaId"),
      criteriaName: text(c, "targetingCriteriaName"),
      excluded: text(c, "excluded") === "true",
      availableUnits: num(c, "availableUnits"),
      matchedUnits: num(c, "matchedUnits"),
    }));
  }

  const breakdowns = children(rval, "breakdowns");
  if (breakdowns.length > 0) {
    const bySize = new Map<string, { name: string; matched: number; available: number; possible: number }>();
    for (const window of breakdowns) {
      for (const entry of children(window, "breakdownEntries")) {
        const name = text(entry, "name") ?? "?";
        const forecast = child(entry, "forecast");
        const row = bySize.get(name) ?? { name, matched: 0, available: 0, possible: 0 };
        row.matched += num(forecast, "matched") ?? 0;
        row.available += num(forecast, "available") ?? 0;
        row.possible += num(forecast, "possible") ?? 0;
        bySize.set(name, row);
      }
    }
    result.sizeBreakdowns = [...bySize.values()];
  }

  return result;
}

// ---------- public API ----------

const MAX_HEAL_RETRIES = 5;

export async function getAvailabilityForecast(params: AvailabilityForecastParams): Promise<AvailabilityForecastResult> {
  let targeting = params.targeting;
  const removed: RemovedTargeting[] = [];

  for (let attempt = 0; ; attempt++) {
    try {
      const result = await soapCall({
        service: "ForecastService",
        method: "getAvailabilityForecast",
        bodyXml: buildAvailabilityForecastXml({ ...params, targeting }),
        networkCode: params.networkCode,
        queue: "forecast",
      });
      const rval = child(result.response, "rval");
      const parsed = parseForecastRval(rval, params.goalImpressions);
      parsed.requestId = result.requestId;
      if (removed.length > 0) parsed.selfHealed = { retries: attempt, removed };
      return parsed;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= MAX_HEAL_RETRIES) throw error;
      const healing = healTargeting(targeting, message);
      if (!healing) throw error;
      removed.push(healing.removed);
      targeting = healing.healed;
      log.warn("forecast", `self-heal retry ${attempt + 1}: removed ${healing.removed.kind} (${healing.removed.detail})`);
    }
  }
}

export async function getAvailabilityForecastById(
  lineItemId: number,
  networkCode: string,
  options: { includeContendingLineItems?: boolean; includeTargetingCriteriaBreakdown?: boolean } = {},
): Promise<AvailabilityForecastResult & { lineItemId?: number; orderId?: number }> {
  const optionsXml =
    `<forecastOptions>` +
    `<includeTargetingCriteriaBreakdown>${options.includeTargetingCriteriaBreakdown ?? false}</includeTargetingCriteriaBreakdown>` +
    `<includeContendingLineItems>${options.includeContendingLineItems ?? true}</includeContendingLineItems>` +
    `</forecastOptions>`;
  const result = await soapCall({
    service: "ForecastService",
    method: "getAvailabilityForecastById",
    bodyXml: `<lineItemId>${Math.floor(lineItemId)}</lineItemId>` + optionsXml,
    networkCode,
    queue: "forecast",
  });
  const rval = child(result.response, "rval");
  const parsed = parseForecastRval(rval) as AvailabilityForecastResult & { lineItemId?: number; orderId?: number };
  parsed.lineItemId = num(rval, "lineItemId");
  parsed.orderId = num(rval, "orderId");
  parsed.requestId = result.requestId;
  return parsed;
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
): Promise<{ forecasts: LineItemDeliveryForecast[]; requestId?: string }> {
  const idsXml = lineItemIds.map((id) => `<lineItemIds>${Math.floor(id)}</lineItemIds>`).join("");
  const ignoredXml = ignoredLineItemIds.map((id) => `<ignoredLineItemIds>${Math.floor(id)}</ignoredLineItemIds>`).join("");
  const result = await soapCall({
    service: "ForecastService",
    method: "getDeliveryForecastByIds",
    bodyXml: idsXml + `<forecastOptions>${ignoredXml}</forecastOptions>`,
    networkCode,
    queue: "forecast",
  });
  const rval = child(result.response, "rval");
  const forecasts = children(rval, "lineItemDeliveryForecasts").map((f) => {
    const predicted = num(f as Record<string, unknown>, "predictedDeliveryUnits");
    const matched = num(f as Record<string, unknown>, "matchedUnits");
    return {
      lineItemId: num(f as Record<string, unknown>, "lineItemId"),
      orderId: num(f as Record<string, unknown>, "orderId"),
      unitType: text(f as Record<string, unknown>, "unitType"),
      predictedDeliveryUnits: predicted,
      deliveredUnits: num(f as Record<string, unknown>, "deliveredUnits"),
      matchedUnits: matched,
      predictedShareOfMatched:
        predicted !== undefined && matched !== undefined && matched > 0 ? Math.round((predicted / matched) * 1000) / 1000 : undefined,
    };
  });
  return { forecasts, requestId: result.requestId };
}

// ---------- traffic data (getTrafficData) ----------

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
  requestId?: string;
}

function dateXml(tag: string, iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!m) throw new Error(`Invalid date "${iso}" — expected YYYY-MM-DD`);
  return `<${tag}><year>${Number(m[1])}</year><month>${Number(m[2])}</month><day>${Number(m[3])}</day></${tag}>`;
}

function dateFromNode(node: Record<string, unknown> | undefined): string | undefined {
  if (!node) return undefined;
  const y = text(node, "year");
  const mo = text(node, "month");
  const d = text(node, "day");
  if (!y || !mo || !d) return undefined;
  return `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
}

function seriesFromNode(node: Record<string, unknown> | undefined): TrafficSeries | undefined {
  if (!node) return undefined;
  const range = first<Record<string, unknown>>(node.timeSeriesDateRange);
  // values[] is positional (day N from startDate) — never drop an unparseable
  // entry or every later day shifts; emit null and flag it instead.
  const raw = children<unknown>(node, "values").map((v) =>
    Number(typeof v === "string" ? v : ((v as Record<string, unknown>)?.["_"] ?? NaN)),
  );
  const values = raw.map((n) => (Number.isFinite(n) ? n : null));
  const usable = values.filter((n): n is number => n !== null);
  const unparsed = values.length - usable.length;
  const total = usable.reduce((a, b) => a + b, 0);
  return {
    startDate: dateFromNode(first(range?.startDate)),
    endDate: dateFromNode(first(range?.endDate)),
    values,
    // an empty series must not report a confident 0 — that reads as "nothing sold"
    total: usable.length ? total : undefined,
    dailyAverage: usable.length ? Math.round(total / usable.length) : undefined,
    ...(unparsed > 0 ? { unparsedDays: unparsed } : {}),
  };
}

/**
 * ForecastService.getTrafficData — historical AND forecasted daily traffic for
 * a targeting segment, plus the portion already assigned to reservations.
 * GAM 360 only (per the WSDL); rides the metered forecast queue.
 * XSD sequence: targeting → requestedDateRange.
 */
export async function getTrafficData(params: {
  targeting: ForecastTargetingInput;
  startDate: string;
  endDate: string;
  networkCode: string;
}): Promise<TrafficDataResult> {
  const bodyXml =
    `<trafficDataRequest>` +
    // targetingXml() emits its own <targeting> wrapper (live-verified: wrapping it again
    // fails XSD validation with "expected geoTargeting|inventoryTargeting|...")
    targetingXml(params.targeting) +
    `<requestedDateRange>${dateXml("startDate", params.startDate)}${dateXml("endDate", params.endDate)}</requestedDateRange>` +
    `</trafficDataRequest>`;
  const result = await soapCall({ service: "ForecastService", method: "getTrafficData", bodyXml, networkCode: params.networkCode });
  const rval = child(result.response, "rval");
  const overall = first<Record<string, unknown>>(rval?.overallDateRange);
  return {
    historical: seriesFromNode(first(rval?.historicalTimeSeries)),
    forecasted: seriesFromNode(first(rval?.forecastedTimeSeries)),
    forecastedAssigned: seriesFromNode(first(rval?.forecastedAssignedTimeSeries)),
    overallDateRange: overall
      ? { startDate: dateFromNode(first(overall.startDate)), endDate: dateFromNode(first(overall.endDate)) }
      : undefined,
    requestId: result.requestId,
  };
}
