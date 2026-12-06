import { z } from "zod";
import { idFromResourceName } from "../gam/rest/client.js";
import { cond } from "../gam/rest/filter.js";
import { capped, toNum } from "../gam/shape.js";
import { defineRestListTool } from "./rest-list.js";

/**
 * V2-C2 gam_forecast_adjustments — traffic forecast segments + the manual
 * adjustments applied to them. Answers "is this forecast trusting a manual
 * override?", which no other tool can see.
 * V2-C3 gam_line_item_templates.
 * Both REST since rev 20261203 (were SOAP AdjustmentService / LineItemTemplateService).
 */

type RawDate = { year?: number; month?: number; day?: number };
type RawRange = { startDate?: RawDate; endDate?: RawDate };

const isoDate = (d: RawDate | undefined) =>
  d?.year && d.month && d.day ? `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}` : undefined;
const range = (r: RawRange | undefined) => (r ? { startDate: isoDate(r.startDate), endDate: isoDate(r.endDate) } : undefined);
const longs = (values: string[] | undefined) => (values ?? []).map((v) => toNum(v)).filter((n): n is number => n !== undefined);

interface RawSegmentOrAdjustment {
  name?: string;
  displayName?: string;
  // segment
  forecastAdjustmentCount?: number;
  createTime?: string;
  targeting?: Record<string, unknown>;
  targetedAdUnits?: string[];
  // adjustment
  trafficForecastSegment?: string;
  status?: string;
  volumeType?: string;
  dateRange?: RawRange;
  dailyVolumeSettings?: { adOpportunityCounts?: string[] };
  totalVolumeSettings?: { adOpportunityCount?: string };
  historicalBasisVolumeSettings?: { useParentTrafficForecastSegmentTargeting?: boolean; historicalDateRange?: RawRange; multiplierMilliPercent?: string };
  calculatedDailyAdOpportunityCounts?: string[];
}

export const forecastAdjustmentsTool = defineRestListTool<RawSegmentOrAdjustment, Record<string, unknown>>({
  name: "gam_forecast_adjustments",
  description:
    "MODE: read-only. UI: **Inventory → Traffic forecast → Segments / Adjustments tabs** (Ad Manager 360 only). Traffic forecast SEGMENTS and the manual ADJUSTMENTS applied to them — i.e. whether GAM's " +
    "forecasts for a slice of inventory are being overridden by hand (expected volume set daily, as a total, or " +
    "derived from a historical period with a multiplier). " +
    "kind=segments lists the defined traffic segments (name, active adjustment count, which targeting dimensions define it, " +
    "targeted ad units); kind=adjustments lists the overrides, with date range, status, volume type, the configured volumes " +
    "and the daily volumes GAM calculated from them. " +
    "OUTPUT: segment or adjustment rows. WHEN TO USE: when a forecast looks wrong or suspiciously round — check " +
    "whether an adjustment is driving it; auditing which segments carry manual forecast overrides (use gam_change_history for who changed them). Pairs with gam_traffic_data " +
    "(the resulting numbers) and gam_forecast_availability (the bookable answer).",
  inputSchema: {
    kind: z.enum(["segments", "adjustments"]).optional().describe("Default segments."),
    segment_id: z.string().regex(/^\d+$/).optional().describe("kind=adjustments: only this segment's adjustments."),
  },
  resource: ({ args }) => ((args.kind as string | undefined) === "adjustments" ? "forecastAdjustments" : "trafficForecastSegments"),
  filter: ({ args, networkCode }) =>
    (args.kind as string | undefined) === "adjustments" && args.segment_id
      ? cond("trafficForecastSegment", "=", `networks/${networkCode}/trafficForecastSegments/${args.segment_id as string}`)
      : undefined,
  ignoredInputs: ({ args }) => ((args.kind as string | undefined) !== "adjustments" && args.segment_id ? ["segment_id (only applies to kind=adjustments)"] : []),
  extra: (_rows, { args }) => ({ kind: (args.kind as string | undefined) ?? "segments" }),
  row: (rec, { args }) => {
    if ((args.kind as string | undefined) !== "adjustments") {
      return {
        id: idFromResourceName(rec.name),
        name: rec.displayName,
        activeAdjustmentCount: rec.forecastAdjustmentCount ?? 0,
        created: rec.createTime,
        // presence summary only — the full targeting tree is not useful at list level
        targetingDimensions: Object.keys(rec.targeting ?? {}),
        targetedAdUnitIds: (rec.targetedAdUnits ?? []).map(idFromResourceName),
      };
    }
    const daily = longs(rec.dailyVolumeSettings?.adOpportunityCounts);
    const calculated = longs(rec.calculatedDailyAdOpportunityCounts);
    const hist = rec.historicalBasisVolumeSettings;
    const shownCalc = capped(calculated, 40, "daily counts");
    return {
      id: idFromResourceName(rec.name),
      name: rec.displayName,
      segmentId: idFromResourceName(rec.trafficForecastSegment),
      status: rec.status,
      volumeType: rec.volumeType,
      dateRange: range(rec.dateRange),
      ...(daily.length
        ? { dailyVolume: { days: daily.length, total: daily.reduce((a, b) => a + b, 0), counts: daily.slice(0, 40), ...(daily.length > 40 ? { countsTruncated: true } : {}) } }
        : {}),
      ...(rec.totalVolumeSettings ? { totalVolume: toNum(rec.totalVolumeSettings.adOpportunityCount) } : {}),
      ...(hist
        ? {
            historicalBasis: {
              useSegmentTargeting: hist.useParentTrafficForecastSegmentTargeting === true,
              historicalDateRange: range(hist.historicalDateRange),
              // millipercent → percent (100000 = 100%). An ABSENT multiplier must
              // not render as 0 — that reads as "force this segment to zero".
              ...(toNum(hist.multiplierMilliPercent) !== undefined ? { multiplierPercent: toNum(hist.multiplierMilliPercent)! / 1000 } : {}),
            },
          }
        : {}),
      ...(calculated.length
        ? { calculatedDailyCounts: shownCalc.items, calculatedDailyCountsDays: calculated.length, ...(shownCalc.truncated ? { calculatedDailyCountsTruncated: true } : {}) }
        : {}),
    };
  },
});

interface RawTemplate {
  name?: string;
  displayName?: string;
  defaultTemplate?: boolean;
  lineItemDisplayName?: string;
  lineItemType?: string;
  deliveryRateType?: string;
  roadblockingType?: string;
  creativeRotationType?: string;
  sameAdvertiserExceptionEnabled?: boolean;
  notes?: string;
}

export const lineItemTemplatesTool = defineRestListTool<RawTemplate, Record<string, unknown>>({
  name: "gam_line_item_templates",
  description:
    "MODE: read-only. UI: **Admin → Delivery settings → Line item templates**. The network's line item templates — the presets AdOps traffics new line items from: " +
    "template name, whether it is the default, the line item name pattern, type, delivery rate type, " +
    "roadblocking, creative rotation, same-advertiser-exception flag and notes. " +
    "OUTPUT: template rows. WHEN TO USE: understanding how new line items get their defaults; explaining why " +
    "booked items share settings.",
  resource: "lineItemTemplates",
  row: (rec) => ({
    id: idFromResourceName(rec.name),
    name: rec.displayName,
    isDefault: rec.defaultTemplate === true,
    lineItemNamePattern: rec.lineItemDisplayName,
    lineItemType: rec.lineItemType,
    deliveryRateType: rec.deliveryRateType,
    roadblockingType: rec.roadblockingType,
    creativeRotationType: rec.creativeRotationType,
    sameAdvertiserException: rec.sameAdvertiserExceptionEnabled === true,
    notes: rec.notes || undefined,
  }),
});
