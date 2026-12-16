import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode } from "../config.js";
import { networkMeta } from "../gam/network-meta.js";
import { getTrafficData } from "../gam/rest/forecast.js";
import type { ForecastTargetingInput } from "../gam/forecast-shared.js";
import { defineTool } from "./registry.js";

/**
 * V2-C1 gam_traffic_data — ForecastService.getTrafficData. Historical AND
 * forecasted daily traffic for a targeting segment, plus the share already
 * assigned to reservations. This is the UI's "Traffic explorer / Traffic
 * forecast" surface; there is no REST equivalent. GAM 360 only.
 */

const customTargetingSchema = z
  .array(
    z.strictObject({
      key_id: z.number().int().positive().describe("Custom targeting key id (gam_targeting_keys)."),
      value_ids: z.array(z.number().int().positive()).min(1),
      operator: z.enum(["IS", "IS_NOT"]).optional(),
    }),
  )
  .describe("Key-value targeting.");

export const trafficDataTool = defineTool({
  name: "gam_traffic_data",
  description:
    "MODE: read-only compute (forecast quota). UI: **Traffic explorer / Traffic forecast**. Historical AND " +
    "forecasted DAILY traffic for a segment of inventory, plus the portion already assigned to reservations — " +
    "the sell-through / planning view: 'how much of this inventory do we have, how much is already sold, and " +
    "what is coming?' Targeting is the same shape as gam_forecast_availability (ad units, placements, geo, " +
    "key-values, audience segments, device categories); with no targeting it falls back to run-of-network and " +
    "says so in defaults_applied. " +
    "OUTPUT: three daily series of AD OPPORTUNITY counts (historical, forecasted, forecastedAssigned = future volume " +
    "forecast to be sold to reservations), each with values[], total and daily average, plus overallDateRange, which " +
    "may be narrower than requested when GAM lacks data. " +
    "WHEN TO USE: inventory planning, sell-through checks, 'do we have room in November', trend questions that " +
    "need BOTH past and future. For a specific bookable answer (can we sell X impressions) use " +
    "gam_forecast_availability; for a booked line item use gam_forecast_existing_line_item.",
  inputSchema: {
    start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("YYYY-MM-DD. May be in the past — that is what returns history."),
    end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("YYYY-MM-DD, inclusive."),
    targeted_ad_unit_ids: z.array(z.string()).optional().describe("Ad unit ids (descendants included)."),
    excluded_ad_unit_ids: z.array(z.string()).optional().describe("GAM ad unit ids to exclude (descendants included)."),
    targeted_placement_ids: z.array(z.string()).optional().describe("GAM placement ids."),
    geo_targeted_location_ids: z.array(z.number().int()).optional().describe("Geo ids (gam_geo_lookup)."),
    geo_excluded_location_ids: z.array(z.number().int()).optional().describe("Geo criteria ids to exclude (gam_geo_lookup)."),
    custom_targeting: customTargetingSchema.optional(),
    audience_segment_ids: z.array(z.string()).optional().describe("Audience segment ids (gam_audience_segments)."),
    device_categories: z.array(z.enum(["DESKTOP", "SMARTPHONE", "MOBILE", "TABLET", "FEATURE_PHONE", "CONNECTED_TV"])).optional().describe("Device categories to target. MOBILE is an alias for SMARTPHONE (tablets are TABLET). Forecasts with this set run over SOAP, because REST ignores device targeting."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const startDate = args.start_date as string;
    const endDate = args.end_date as string;
    if (endDate < startDate) throw new Error("end_date must not be before start_date");
    const meta = await networkMeta(networkCode);

    const targeting: ForecastTargetingInput = {
      targetedAdUnitIds: args.targeted_ad_unit_ids as string[] | undefined,
      excludedAdUnitIds: args.excluded_ad_unit_ids as string[] | undefined,
      targetedPlacementIds: args.targeted_placement_ids as string[] | undefined,
      geoTargetedLocationIds: args.geo_targeted_location_ids as number[] | undefined,
      geoExcludedLocationIds: args.geo_excluded_location_ids as number[] | undefined,
      customTargeting: (
        args.custom_targeting as Array<{ key_id: number; value_ids: number[]; operator?: "IS" | "IS_NOT" }> | undefined
      )?.map((c) => ({ keyId: c.key_id, valueIds: c.value_ids, operator: c.operator })),
      audienceSegmentIds: args.audience_segment_ids as string[] | undefined,
      deviceCategories: args.device_categories as ForecastTargetingInput["deviceCategories"],
    };

    // same loud run-of-network fallback as gam_forecast_availability (A9)
    const defaultsApplied: string[] = [];
    // REST requires inventory targeting ("lineItem.targeting.inventoryTargeting: Required value is
    // missing", live 2026-12-06) where SOAP implied the whole network. Same meaning, made explicit.
    if (!targeting.targetedAdUnitIds?.length && !targeting.targetedPlacementIds?.length) {
      if (!meta.rootAdUnitId) throw new Error("No ad units/placements given and the network root ad unit could not be resolved.");
      const anyOther = Boolean(
        targeting.geoTargetedLocationIds?.length || targeting.customTargeting?.length || targeting.audienceSegmentIds?.length || targeting.deviceCategories?.length,
      );
      targeting.targetedAdUnitIds = [meta.rootAdUnitId];
      defaultsApplied.push(
        anyOther
          ? `no ad units/placements given → inventory = the network root ad unit ${meta.rootAdUnitId} (whole network), narrowed by the other targeting you gave`
          : `no targeting given → targeted the network root ad unit ${meta.rootAdUnitId} (run-of-network)`,
      );
    }

    const traffic = await getTrafficData({ targeting, startDate, endDate, networkCode });
    return {
      networkCode,
      timeZoneId: meta.timeZoneId,
      requestedDateRange: { startDate, endDate },
      ...(defaultsApplied.length > 0 ? { defaults_applied: defaultsApplied } : {}),
      traffic,
      note: "values[] are daily totals in series order from the series startDate; forecastedAssigned is the part already committed to reservations",
    };
  },
});
