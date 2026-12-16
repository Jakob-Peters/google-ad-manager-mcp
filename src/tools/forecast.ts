import { z } from "zod";
import { assertAllowedNetwork, getNetworkCode, getTestNetworkCode } from "../config.js";
import {
  getAvailabilityForecast,
  getAvailabilityForecastById,
  getDeliveryForecastByIds,
  isPastDate,
  type ForecastTargetingInput,
} from "../gam/rest/forecast.js";
import type { AvailabilityForecastResult } from "../gam/rest/forecast.js";
import { networkMeta } from "../gam/network-meta.js";
import { restGet } from "../gam/rest/client.js";
import { defineTool } from "./registry.js";

/** Test networks answer forecasts with made-up figures (delivered on line items that never ran): say so. */
const sandbox = (networkCode: string) =>
  networkCode === getTestNetworkCode()
    ? { testNetwork: "This is a test network: GAM returns synthetic forecast figures here (e.g. delivered impressions on line items that never ran). Use them to check the flow, not the numbers." }
    : {};

/**
 * C1 gam_forecast_availability + C2 gam_forecast_existing_line_item.
 *
 * A9 contract: targeting must be explicit. When NO inventory/geo/custom/segment
 * targeting is given, the tool falls back to the network's live root ad unit
 * (run-of-network) + flags `defaults_applied` loudly in the response.
 */

const sizeSchema = z
  .array(z.tuple([z.number().int().positive(), z.number().int().positive()]))
  .min(1)
  .describe("Creative sizes as [width, height] pairs, e.g. [[970, 250],[300,250]].");

const customTargetingSchema = z
  .array(
    z.strictObject({
      key_id: z.number().int().positive().describe("Custom targeting key id (from gam_targeting_keys)."),
      value_ids: z.array(z.number().int().positive()).min(1).describe("Value ids under that key (from gam_targeting_values)."),
      operator: z.enum(["IS", "IS_NOT"]).optional().describe("Default IS."),
    }),
  )
  .describe("Key-value targeting criteria (ANDed with the other criteria).");

/** For a share goal GAM puts the percentage in reservedUnits; say what it is, and what the share comes to. */
function shareForecast({ reservedUnits: _pct, ...forecast }: AvailabilityForecastResult, sharePct: number) {
  const impressions = forecast.matchedUnits === undefined ? undefined : Math.round((forecast.matchedUnits * sharePct) / 100);
  return {
    ...forecast,
    share: {
      sharePct,
      impressions,
      ...(impressions !== undefined && forecast.availableUnits !== undefined ? { achievable: impressions > 0 && forecast.availableUnits >= impressions } : {}),
      note: "impressions = share of matchedUnits. Other sponsorships on the same inventory are not added up: check that their shares leave room",
    },
  };
}

export const forecastAvailabilityTool = defineTool({
  name: "gam_forecast_availability",
  description:
    "MODE: read-only compute (creates no entities). UI: **Delivery → Line items → Forecasting (Check inventory)**. Availability forecast for a PROSPECTIVE booking: how many " +
    "impressions are available/matched/possible for given dates, sizes and targeting — the pre-booking inventory " +
    "check. Targeting SHOULD be explicit (ad units and/or placements; optional geo, key-values, audience segments, " +
    "device categories). If no ad units/placements are given, inventory falls back to the network root ad unit " +
    "(whole network, narrowed by any other targeting) and the response carries `defaults_applied`. Simulates a CPM line item with a LIFETIME impressions goal, or a share-of-voice sponsorship with share_pct. Self-heals invalid targeting ids (stale " +
    "key-values, untargetable geo) by removing them, retrying, and reporting what was removed under `selfHealed`. " +
    "OUTPUT: available/matched/possible/delivered/reserved units, goal achievability when goal_impressions is set, " +
    "the same forecast in VIEWABLE impressions (alternativeUnitTypes), optional contending line items, per-criteria and per-size breakdowns. " +
    "NOT the same as gam_forecast_existing_line_item (that one forecasts an EXISTING line item by id).",
  inputSchema: {
    start_date: z.string().describe('"YYYY-MM-DD" or "now" (today starts immediately).'),
    end_date: z.string().describe('"YYYY-MM-DD", inclusive (ends 23:59:59 network time).'),
    sizes: sizeSchema,
    goal_impressions: z.number().int().positive().optional().describe("Booking goal. Omit for max-availability."),
    share_pct: z.number().int().min(1).max(100).optional().describe("Share of voice in percent: forecasts a SPONSORSHIP (25 = a quarter of the matching impressions). Use instead of goal_impressions."),
    targeted_ad_unit_ids: z.array(z.string()).optional().describe("GAM ad unit ids to target (descendants included)."),
    excluded_ad_unit_ids: z.array(z.string()).optional().describe("GAM ad unit ids to exclude (descendants included)."),
    targeted_placement_ids: z.array(z.string()).optional().describe("GAM placement ids."),
    geo_targeted_location_ids: z.array(z.number().int()).optional().describe("Geo criteria ids (gam_geo_lookup)."),
    geo_excluded_location_ids: z.array(z.number().int()).optional().describe("Geo criteria ids to exclude (gam_geo_lookup)."),
    custom_targeting: customTargetingSchema.optional(),
    audience_segment_ids: z.array(z.string()).optional().describe("Audience segment ids (gam_audience_segments; third-party ones may end in ~direct or ~global)."),
    device_categories: z.array(z.enum(["DESKTOP", "SMARTPHONE", "MOBILE", "TABLET", "FEATURE_PHONE", "CONNECTED_TV"])).optional().describe("Device categories to target. MOBILE is an alias for SMARTPHONE (tablets are TABLET). Forecasts with this set run over SOAP, because REST ignores device targeting."),
    frequency_cap: z
      .strictObject({
        max_impressions: z.number().int().positive(),
        time_unit: z.enum(["HOUR", "DAY", "WEEK", "MONTH", "LIFETIME"]),
        num_time_units: z.number().int().positive().optional(),
      })
      .optional()
      .describe("Frequency cap: at most max_impressions per user per num_time_units (default 1) × time_unit."),
    line_item_type: z.enum(["STANDARD", "SPONSORSHIP"]).optional().describe("Default STANDARD, or SPONSORSHIP when share_pct is given. A SPONSORSHIP takes share_pct (default 100), never goal_impressions."),
    include_contending_line_items: z.boolean().optional().describe("List line items competing for this inventory."),
    include_targeting_breakdown: z.boolean().optional().describe("Per-criteria available/matched breakdown."),
    per_size_breakdown: z.boolean().optional().describe("Per-creative-size availability breakdown."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const meta = await networkMeta(networkCode);

    // Guards before any SOAP call
    const sponsorship = args.line_item_type === "SPONSORSHIP" || (args.share_pct !== undefined && args.line_item_type === undefined);
    if (args.share_pct !== undefined && !sponsorship) throw new Error("share_pct is for a SPONSORSHIP; a STANDARD line item takes goal_impressions.");
    if (sponsorship && args.goal_impressions !== undefined) throw new Error("a SPONSORSHIP is sold as a share: pass share_pct (1-100) instead of goal_impressions.");
    const sharePct = sponsorship ? ((args.share_pct as number | undefined) ?? 100) : undefined;
    const startDate = args.start_date as string;
    if (isPastDate(startDate, meta.timeZoneId)) {
      throw new Error(`start_date ${startDate} is in the past (network time zone ${meta.timeZoneId}). Use "now" or a future date.`);
    }
    const segmentIds = (args.audience_segment_ids as string[] | undefined) ?? [];
    const badSegments = segmentIds.filter((id) => !/^\d{8,}$/.test(id));
    if (badSegments.length > 0) {
      throw new Error(
        `Invalid audience segment id(s): ${badSegments.join(", ")} — real GAM segment ids are 8+ digits. Look them up first instead of guessing.`,
      );
    }

    const targeting: ForecastTargetingInput = {
      targetedAdUnitIds: args.targeted_ad_unit_ids as string[] | undefined,
      excludedAdUnitIds: args.excluded_ad_unit_ids as string[] | undefined,
      targetedPlacementIds: args.targeted_placement_ids as string[] | undefined,
      geoTargetedLocationIds: args.geo_targeted_location_ids as number[] | undefined,
      geoExcludedLocationIds: args.geo_excluded_location_ids as number[] | undefined,
      customTargeting: (args.custom_targeting as Array<{ key_id: number; value_ids: number[]; operator?: "IS" | "IS_NOT" }> | undefined)?.map(
        (c) => ({ keyId: c.key_id, valueIds: c.value_ids, operator: c.operator }),
      ),
      audienceSegmentIds: segmentIds.length > 0 ? segmentIds : undefined,
      deviceCategories: args.device_categories as ForecastTargetingInput["deviceCategories"],
    };

    // A9: no targeting at all → loud run-of-network fallback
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

    const cap = args.frequency_cap as { max_impressions: number; time_unit: "HOUR" | "DAY" | "WEEK" | "MONTH" | "LIFETIME"; num_time_units?: number } | undefined;

    const forecast = await getAvailabilityForecast({
      startDate,
      endDate: args.end_date as string,
      sizes: args.sizes as Array<[number, number]>,
      goalImpressions: args.goal_impressions as number | undefined,
      frequencyCap: cap ? { maxImpressions: cap.max_impressions, timeUnit: cap.time_unit, numTimeUnits: cap.num_time_units } : undefined,
      targeting,
      lineItemType: sponsorship ? "SPONSORSHIP" : "STANDARD",
      sharePct,
      includeContendingLineItems: args.include_contending_line_items as boolean | undefined,
      includeTargetingCriteriaBreakdown: args.include_targeting_breakdown as boolean | undefined,
      perSizeBreakdown: args.per_size_breakdown as boolean | undefined,
      timeZoneId: meta.timeZoneId,
      networkCode,
    });

    return {
      networkCode,
      ...sandbox(networkCode),
      timeZoneId: meta.timeZoneId,
      ...(defaultsApplied.length > 0 ? { defaults_applied: defaultsApplied } : {}),
      forecast: sharePct === undefined ? forecast : shareForecast(forecast, sharePct),
    };
  },
});

/** Types Google documents this forecast as supporting. */
const FORECASTABLE_LINE_ITEM_TYPES = new Set(["STANDARD", "SPONSORSHIP"]);

export const forecastExistingLineItemTool = defineTool({
  name: "gam_forecast_existing_line_item",
  description:
    "MODE: read-only compute. UI: **Delivery → Line items → (line item) → Forecast tab**. Availability forecast for an EXISTING line item by id — can it (still) reach its " +
    "goal, and what contends with it? GAM supports this for SPONSORSHIP and STANDARD line items only. " +
    "OUTPUT: available/matched/possible/delivered/reserved units, the same in VIEWABLE impressions (alternativeUnitTypes), " +
    "and contending line items (on by default). " +
    "NOT the same as gam_forecast_availability (that one forecasts a hypothetical new booking).",
  inputSchema: {
    line_item_id: z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]).describe("The GAM line item id (number or string)."),
    include_contending_line_items: z.boolean().optional().describe("Default true."),
    include_targeting_breakdown: z.boolean().optional().describe("Per-criteria breakdown (default false)."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    // G7: this tool DOCUMENTS a type restriction, so it has to check it. It was
    // observed returning a full forecast for a PREFERRED_DEAL without comment —
    // and a caller could not tell whether the doc was stale or GAM had coerced
    // the request into something it did not ask for. Neither is acceptable
    // silently. We do not block: GAM accepted it, and refusing would remove an
    // answer. We say what happened.
    let lineItemType: string | undefined;
    try {
      const li = (await restGet(
        `networks/${networkCode}/lineItems/${Number(args.line_item_id)}`,
        networkCode,
      )) as { lineItemType?: string };
      lineItemType = li.lineItemType;
    } catch {
      lineItemType = undefined; // never fail the forecast over a label lookup
    }

    const forecast = await getAvailabilityForecastById(Number(args.line_item_id), networkCode, {
      includeContendingLineItems: (args.include_contending_line_items as boolean | undefined) ?? true,
      includeTargetingCriteriaBreakdown: args.include_targeting_breakdown as boolean | undefined,
    });

    const valueNotes: string[] = [];
    if (lineItemType && !FORECASTABLE_LINE_ITEM_TYPES.has(lineItemType)) {
      valueNotes.push(
        `line item type is ${lineItemType}; Google documents this forecast for ` +
          `${[...FORECASTABLE_LINE_ITEM_TYPES].join("/")} only. GAM ACCEPTED the request and the numbers below are ` +
          `what it returned, but they describe reservable inventory — which is not how a ${lineItemType} line item ` +
          `competes for impressions. Treat the figures as indicative, not as a delivery prediction; ` +
          `gam_check_pacing and gam_forecast_delivery describe actual delivery.`,
      );
    }
    if (lineItemType === "SPONSORSHIP" && forecast.reservedUnits !== undefined && forecast.reservedUnits <= 100) {
      valueNotes.push(`reservedUnits is this sponsorship's share of voice in percent (${forecast.reservedUnits}%), not impressions`);
    }
    return {
      networkCode,
      ...sandbox(networkCode),
      ...(lineItemType ? { lineItemType } : {}),
      forecast,
      ...(valueNotes.length > 0 ? { valueNotes } : {}),
    };
  },
});

export const forecastDeliveryTool = defineTool({
  name: "gam_forecast_delivery",
  description:
    "MODE: read-only compute. Delivery forecast for EXISTING line items simulated TOGETHER: for each id, the " +
    "predicted delivery units given contention from the others (and the rest of the network), plus delivered so " +
    "far and total matched inventory. predictedDeliveryUnits and matchedUnits cover the REST of the flight only (from " +
    "now to the end date); they do not include deliveredUnits. Projected final delivery = deliveredUnits + " +
    "predictedDeliveryUnits. Optionally ignore specific line items from the simulation. " +
    "OUTPUT: per-line-item {predictedDeliveryUnits, deliveredUnits, matchedUnits, predictedShareOfMatched}. " +
    "WHEN TO USE: 'will these campaigns starve each other', 'how much will LI X actually deliver by flight end'. " +
    "NOT the same as gam_check_pacing (past delivery vs expectation) or gam_forecast_availability (a NEW booking).",
  inputSchema: {
    line_item_ids: z.array(z.string().regex(/^\d+$/)).min(1).max(20).describe("Existing line item ids to simulate together."),
    ignored_line_item_ids: z.array(z.string().regex(/^\d+$/)).optional().describe("Line items to EXCLUDE from contention."),
    network_code: z.string().optional().describe("Default: GOOGLE_AD_MANAGER_NETWORK_CODE. GAM_TEST_NETWORK_CODE is also allowed."),
  },
  handler: async (args) => {
    const networkCode = (args.network_code as string | undefined) ?? getNetworkCode();
    assertAllowedNetwork(networkCode);
    const ids = (args.line_item_ids as string[]).map(Number);
    const ignored = ((args.ignored_line_item_ids as string[] | undefined) ?? []).map(Number);
    if ([...ids, ...ignored].some((id) => !Number.isSafeInteger(id))) throw new Error("a line item id exceeds the safe integer range");
    const { forecasts } = await getDeliveryForecastByIds(ids, networkCode, ignored);

    // D8: a goal-less line item (AdX fill, house, most programmatic) has no
    // delivery to predict, and GAM says so with a plain 0. Rendered as
    // `predictedDeliveryUnits: 0` beside a line item serving 120k/day, that
    // reads as "will deliver nothing" — the opposite of the truth. Label it.
    const annotated = await Promise.all(
      forecasts.map(async (f) => {
        if (f.predictedDeliveryUnits !== 0) return f;
        let goalType: string | undefined;
        try {
          const li = (await restGet(`networks/${networkCode}/lineItems/${f.lineItemId}`, networkCode)) as {
            goal?: { goalType?: string };
          };
          goalType = li.goal?.goalType;
        } catch {
          return f; // a label lookup must never cost the forecast
        }
        if (goalType && goalType !== "NONE") return f; // a real zero prediction
        return {
          ...f,
          predictedDeliveryUnits: undefined,
          notApplicable:
            "this line item carries no delivery goal, so there is nothing to predict — the 0 GAM returns is " +
            "'not applicable', NOT 'will not deliver'. Use gam_check_pacing for what it is actually serving.",
        };
      }),
    );
    const anyNotApplicable = annotated.some((f) => "notApplicable" in f);
    return {
      networkCode,
      ...sandbox(networkCode),
      forecasts: annotated,
      ...(anyNotApplicable
        ? { valueNotes: ["one or more line items have no delivery goal — see notApplicable on those rows"] }
        : {}),
    };
  },
});
