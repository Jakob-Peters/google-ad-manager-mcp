import { moneyFromRest, toNum } from "./shape.js";

/**
 * How a line item is set to deliver, in the GAM UI's terms: goals, limits,
 * schedule, pacing, rotation and roadblocking. One place, so every tool that
 * shows a line item reads these the same way.
 */

interface RawGoal {
  goalType?: string;
  unitType?: string;
  units?: string;
}

interface TimeOfDay {
  hours?: number;
  minutes?: number;
}

/** @gam-schema LineItem */
export interface RestDeliverySettings {
  lineItemType?: string;
  goal?: RawGoal;
  secondaryGoals?: RawGoal[];
  contractedUnitsBought?: string;
  deliveryRateType?: string;
  deliveryForecastSource?: string;
  customPacingCurve?: unknown;
  creativeRotationType?: string;
  roadblockingType?: string;
  companionDeliveryOption?: string;
  repeatedCreativeServingEnabled?: boolean;
  autoExtensionDays?: number;
  targetEndTime?: string;
  frequencyCaps?: unknown[];
  competitiveConstraintScope?: string;
  sponsorshipExclusivityEnabled?: boolean;
  skippableAdType?: string;
  maxVideoCreativeDuration?: string;
  environmentType?: string;
  budget?: unknown;
  discount?: { discountType?: string; discount?: number };
  creativeTargetings?: Array<{ creativeTargetingDisplayName?: string }>;
  targeting?: unknown;
}

/** GAM stores these goals as a PERCENTAGE in `units`: 25 is a quarter of the inventory, not 25 impressions. */
const SHARE_OF: Record<string, string> = {
  SPONSORSHIP: "available impressions",
  NETWORK: "remaining impressions",
  HOUSE: "remaining impressions",
};

export interface GoalBlock {
  type?: string;
  unitType?: string;
  units?: number;
  /** Share of voice, for the types whose goal is a percentage. */
  sharePct?: number;
  shareOf?: string;
}

export function goalBlock(goal: RawGoal | undefined, lineItemType: string | undefined): GoalBlock | undefined {
  if (!goal || goal.goalType === "NONE") return undefined;
  const n = toNum(goal.units);
  const units = n !== undefined && n >= 0 ? n : undefined;
  // over 100 it cannot be a percentage (programmatic guaranteed sponsorships carry a volume)
  const shareOf = units !== undefined && units <= 100 ? SHARE_OF[lineItemType ?? ""] : undefined;
  return { type: goal.goalType, unitType: goal.unitType, ...(shareOf ? { sharePct: units, shareOf } : { units }) };
}

/** The impression (or click) limits a share-of-voice line item carries next to its percentage. */
export function limitsOf(li: RestDeliverySettings): Array<{ type?: string; unitType?: string; units: number }> {
  return (li.secondaryGoals ?? [])
    .map((g) => ({ type: g.goalType, unitType: g.unitType, units: toNum(g.units) ?? -1 }))
    .filter((g) => g.units > 0);
}

const clock = (t: TimeOfDay | undefined) => `${String(t?.hours ?? 0).padStart(2, "0")}:${String(t?.minutes ?? 0).padStart(2, "0")}`;

interface ScheduleTargeting {
  dayPartTargeting?: {
    targetedDayParts?: Array<{ dayOfWeek?: string; startTime?: TimeOfDay; endTime?: TimeOfDay }>;
    daypartingTimeZone?: string;
  };
  dateTimeRangeTargeting?: { targetedRange?: Array<{ startTime?: string; endTime?: string }> };
}

function schedule(li: RestDeliverySettings) {
  const t = (li.targeting ?? {}) as ScheduleTargeting;
  const parts = t.dayPartTargeting?.targetedDayParts ?? [];
  const ranges = t.dateTimeRangeTargeting?.targetedRange ?? [];
  return {
    ...(parts.length
      ? {
          dayParts: parts.map((p) => `${p.dayOfWeek} ${clock(p.startTime)}-${clock(p.endTime)}`),
          dayPartsTimeZone: t.dayPartTargeting?.daypartingTimeZone === "USER" ? "the viewer's" : "the network's",
        }
      : {}),
    ...(ranges.length ? { dateRanges: ranges.map((r) => ({ start: r.startTime, end: r.endTime })) } : {}),
  };
}

/** Values GAM sends on every line item, set or not, are left out: what remains is what someone chose, or what always matters. */
export function deliverySettings(li: RestDeliverySettings): Record<string, unknown> {
  const video = li.environmentType === "VIDEO_PLAYER";
  const limits = limitsOf(li);
  const contracted = toNum(li.contractedUnitsBought) ?? 0;
  return {
    deliveryRate: li.deliveryRateType,
    creativeRotation: li.creativeRotationType,
    displayCreatives: li.roadblockingType,
    ...(limits.length ? { limits } : {}),
    ...(li.frequencyCaps?.length ? { frequencyCaps: li.frequencyCaps } : {}),
    ...schedule(li),
    ...(li.targetEndTime ? { targetEndTime: li.targetEndTime } : {}),
    ...(li.autoExtensionDays ? { autoExtensionDays: li.autoExtensionDays } : {}),
    ...(contracted > 0 ? { contractedUnits: contracted } : {}),
    ...(li.deliveryForecastSource && li.deliveryForecastSource !== "HISTORICAL" ? { pacingSource: li.deliveryForecastSource } : {}),
    ...(li.customPacingCurve ? { customPacingCurve: li.customPacingCurve } : {}),
    ...(li.companionDeliveryOption ? { companionDelivery: li.companionDeliveryOption } : {}),
    ...(li.repeatedCreativeServingEnabled ? { repeatedCreativeServing: true } : {}),
    ...(li.sponsorshipExclusivityEnabled ? { sponsorshipExclusivity: true } : {}),
    ...(li.creativeTargetings?.length ? { creativeTargetings: li.creativeTargetings.map((c) => c.creativeTargetingDisplayName) } : {}),
    ...(video ? { skippable: li.skippableAdType, maxVideoDuration: li.maxVideoCreativeDuration, competitiveScope: li.competitiveConstraintScope } : {}),
    budget: moneyFromRest(li.budget),
    ...(li.discount?.discount ? { discount: li.discount } : {}),
  };
}

/** The settings that can hold delivery back, in words. Empty when nothing restricts it. */
export function deliveryRestrictions(li: RestDeliverySettings): string[] {
  const s = schedule(li);
  const caps = (li.frequencyCaps ?? []) as Array<{ maxImpressions?: string; timeAmount?: string; timeUnit?: string }>;
  return [
    ...caps.map((c) => `frequency cap ${c.maxImpressions} per ${c.timeAmount ?? 1} ${c.timeUnit}`),
    ...limitsOf(li).map((l) => `limit of ${l.units.toLocaleString("en-US")} ${l.unitType} (${l.type})`),
    ...(s.dayParts ? [`serves only ${s.dayParts.join(", ")} (${s.dayPartsTimeZone} time)`] : []),
    ...(s.dateRanges ? [`serves only inside ${s.dateRanges.length} date range(s)`] : []),
    ...(li.roadblockingType === "ALL_ROADBLOCK" || li.roadblockingType === "CREATIVE_SET"
      ? [`display creatives ${li.roadblockingType}: needs every slot on the page at once`]
      : li.roadblockingType === "ONLY_ONE"
        ? ["display creatives ONLY_ONE: at most one per page"]
        : []),
  ];
}
