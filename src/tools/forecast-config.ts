import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { soapCall, child, children, num, text, first, soapDateTimeNode } from "../gam/soap/client.js";
import { statementXml, MAX_PAGE_SIZE, type BindValue } from "../gam/soap/statement.js";
import { capped, page } from "../gam/shape.js";
import { defineTool } from "./registry.js";

/**
 * V2-C2 gam_forecast_adjustments — AdjustmentService reads (traffic forecast
 * segments + the adjustments applied to them). Answers "is this forecast
 * trusting a manual override?", which no other tool can see.
 * V2-C3 gam_line_item_templates — LineItemTemplateService.
 * Both SOAP-only; no REST equivalent.
 */

function dateRange(node: Record<string, unknown> | undefined): { startDate?: string; endDate?: string } | undefined {
  if (!node) return undefined;
  const part = (key: string) => {
    const d = first<Record<string, unknown>>(node[key]);
    if (!d) return undefined;
    const y = text(d, "year");
    const m = text(d, "month");
    const day = text(d, "day");
    return y && m && day ? `${y}-${m.padStart(2, "0")}-${day.padStart(2, "0")}` : undefined;
  };
  return { startDate: part("startDate"), endDate: part("endDate") };
}

function longs(node: Record<string, unknown> | undefined, key: string): number[] {
  return children<unknown>(node, key)
    .map((v) => Number(typeof v === "string" ? v : ((v as Record<string, unknown>)?.["_"] ?? NaN)))
    .filter((n) => Number.isFinite(n));
}

export const forecastAdjustmentsTool = defineTool({
  name: "gam_forecast_adjustments",
  description:
    "MODE: read-only. Traffic forecast SEGMENTS and the manual ADJUSTMENTS applied to them — i.e. whether GAM's " +
    "forecasts for a slice of inventory are being overridden by hand (expected volume set daily, as a total, or " +
    "derived from a historical period with a multiplier). " +
    "kind=segments lists the defined traffic segments; kind=adjustments lists the overrides, with date range, " +
    "status, volume type and the configured volumes. " +
    "OUTPUT: segment or adjustment rows. WHEN TO USE: when a forecast looks wrong or suspiciously round — check " +
    "whether an adjustment is driving it; auditing who is shaping forecasts. Pairs with gam_traffic_data " +
    "(the resulting numbers) and gam_forecast_availability (the bookable answer).",
  inputSchema: {
    kind: z.enum(["segments", "adjustments"]).optional().describe("Default segments."),
    segment_id: z.string().regex(/^\d+$/).optional().describe("kind=adjustments: only this segment's adjustments."),
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional().describe("Default 50."),
    offset: z.number().int().min(0).optional(),
    network_code: z.string().optional(),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const kind = (args.kind as string | undefined) ?? "segments";
    const limit = (args.limit as number | undefined) ?? 50;
    const offset = (args.offset as number | undefined) ?? 0;

    const conditions: string[] = [];
    const values: Record<string, BindValue> = {};
    if (kind === "adjustments" && args.segment_id) {
      conditions.push("trafficForecastSegmentId = :segmentId");
      values.segmentId = Number(args.segment_id);
    }

    const method = kind === "adjustments" ? "getForecastAdjustmentsByStatement" : "getTrafficForecastSegmentsByStatement";
    const result = await soapCall({
      service: "AdjustmentService",
      method,
      bodyXml: `<filterStatement>${statementXml({
        where: conditions.join(" AND ") || undefined,
        limit: Math.min(limit + 1, MAX_PAGE_SIZE),
        offset,
        values,
      })}</filterStatement>`,
      networkCode,
    });
    const rval = child(result.response, "rval");
    const total = num(rval, "totalResultSetSize");

    const rows = children(rval, "results").map((r) => {
      const rec = r as Record<string, unknown>;
      if (kind === "segments") {
        const targeting = first<Record<string, unknown>>(rec.targeting);
        return {
          id: num(rec, "id"),
          name: text(rec, "name"),
          activeAdjustmentCount: num(rec, "activeForecastAdjustmentCount") ?? 0,
          created: soapDateTimeNode(first(rec.creationDateTime)),
          // presence summary only — the full targeting tree stays on the SOAP side
          targetingDimensions: targeting ? Object.keys(targeting).filter((k) => k !== "$") : [],
        };
      }
      const volumeType = text(rec, "volumeType");
      const daily = first<Record<string, unknown>>(rec.dailyVolumeSettings);
      const totalVol = first<Record<string, unknown>>(rec.totalVolumeSettings);
      const historical = first<Record<string, unknown>>(rec.historicalBasisVolumeSettings);
      const dailyCounts = daily ? longs(daily, "adOpportunityCounts") : [];
      return {
        id: num(rec, "id"),
        name: text(rec, "name"),
        segmentId: num(rec, "trafficForecastSegmentId"),
        status: text(rec, "status"),
        volumeType,
        dateRange: dateRange(first(rec.dateRange)),
        ...(dailyCounts.length > 0
          ? {
              dailyVolume: {
                days: dailyCounts.length,
                total: dailyCounts.reduce((a, b) => a + b, 0),
                counts: dailyCounts.slice(0, 40),
                ...(dailyCounts.length > 40 ? { countsTruncated: true } : {}),
              },
            }
          : {}),
        ...(totalVol ? { totalVolume: num(totalVol, "adOpportunityCount") } : {}),
        ...(historical
          ? {
              historicalBasis: {
                useSegmentTargeting: text(historical, "useParentTrafficForecastSegmentTargeting") === "true",
                historicalDateRange: dateRange(first(historical.historicalDateRange)),
                // millipercent → percent (100000 = 100%). An ABSENT multiplier must
                // not render as 0 — that reads as "force this segment to zero".
                ...(num(historical, "multiplierMilliPercent") !== undefined
                  ? { multiplierPercent: num(historical, "multiplierMilliPercent")! / 1000 }
                  : {}),
              },
            }
          : {}),
        allowAboveRecommendedLimit: text(rec, "allowAdjustingForecastAboveRecommendedLimit") === "true",
        // the resulting daily volumes GAM computed for this adjustment
        ...(longs(rec, "calculatedDailyAdOpportunityCounts").length > 0
          ? (() => {
              const all = longs(rec, "calculatedDailyAdOpportunityCounts");
              const shown = capped(all, 40, "daily counts");
              return {
                calculatedDailyCounts: shown.items,
                calculatedDailyCountsDays: all.length,
                ...(shown.truncated ? { calculatedDailyCountsTruncated: true } : {}),
              };
            })()
          : {}),
      };
    });

    return { networkCode, kind, ...page(rows, { limit, offset, total }) };
  },
});

export const lineItemTemplatesTool = defineTool({
  name: "gam_line_item_templates",
  description:
    "MODE: read-only. The network's line item templates — the presets AdOps traffics new line items from: " +
    "template name, whether it is the default, the line item name pattern, type, delivery rate type, " +
    "roadblocking, creative rotation, same-advertiser-exception flag and notes. " +
    "OUTPUT: template rows. WHEN TO USE: understanding how new line items get their defaults; explaining why " +
    "booked items share settings. SOAP-only (no REST equivalent).",
  inputSchema: {
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional().describe("Default 50."),
    offset: z.number().int().min(0).optional(),
    network_code: z.string().optional(),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const limit = (args.limit as number | undefined) ?? 50;
    const offset = (args.offset as number | undefined) ?? 0;

    const result = await soapCall({
      service: "LineItemTemplateService",
      method: "getLineItemTemplatesByStatement",
      bodyXml: `<filterStatement>${statementXml({ limit: Math.min(limit + 1, MAX_PAGE_SIZE), offset })}</filterStatement>`,
      networkCode,
    });
    const rval = child(result.response, "rval");
    const total = num(rval, "totalResultSetSize");
    const rows = children(rval, "results").map((r) => {
      const rec = r as Record<string, unknown>;
      return {
        id: num(rec, "id"),
        name: text(rec, "name"),
        isDefault: text(rec, "isDefault") === "true",
        lineItemNamePattern: text(rec, "lineItemName"),
        lineItemType: text(rec, "lineItemType"),
        deliveryRateType: text(rec, "deliveryRateType"),
        roadblockingType: text(rec, "roadblockingType"),
        creativeRotationType: text(rec, "creativeRotationType"),
        sameAdvertiserException: text(rec, "enabledForSameAdvertiserException") === "true",
        notes: text(rec, "notes") || undefined,
      };
    });
    return { networkCode, ...page(rows, { limit, offset, total }) };
  },
});
