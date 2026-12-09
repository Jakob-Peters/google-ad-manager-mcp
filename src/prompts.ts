import { z } from "zod";

/**
 * MCP prompts — the starting points an end user picks in the client, so they
 * do not need to know any tool names. Each expands into a short brief that
 * routes the model through the right tools with the right caveats.
 *
 * Neutral by design: no publisher-specific naming schemes or
 * commercial rules — layer those on top in your own skill.
 */

export interface GamPrompt {
  name: string;
  title: string;
  description: string;
  argsSchema: z.ZodRawShape;
  build: (args: Record<string, string | undefined>) => string;
}

export const PROMPTS: GamPrompt[] = [
  {
    name: "setup",
    title: "Set up my GAM profile",
    description: "Detect how this network is used, ask a few questions, and produce a GAM profile (focus, scope, targets, exclusions) to paste into your project instructions.",
    argsSchema: {},
    build: () =>
      `Build a GAM profile for this network. Read-only: change nothing in GAM.\n\n` +
      `1. DETECT with cheap reads, using small pages (limit 5-20) and the total field, because full listings flood the context on large networks: gam_network_info (code, name, currency, time zone); gam_ad_unit_tree (ACTIVE level-1 units under the root); gam_sites (count, own vs child); ` +
      `gam_mobile_apps (app inventory); gam_ad_unit_sizes environment VIDEO_PLAYER and gam_ad_rules (video); gam_child_publishers (MCM parent); gam_yield_groups (Open Bidding / mediation); ` +
      `gam_private_auctions and gam_find_proposals (deals); gam_pricing_rules (floors). Then at most two reports over the last 30 complete days: ` +
      `(a) DEMAND_CHANNEL_NAME x LINE_ITEM_TYPE_NAME with IMPRESSIONS, REVENUE, giving the revenue share by channel and type; ` +
      `(b) INVENTORY_TYPE_NAME with AD_REQUESTS, IMPRESSIONS, REVENUE, FILL_RATE, ACTIVE_VIEW_VIEWABLE_IMPRESSIONS, ACTIVE_VIEW_MEASURABLE_IMPRESSIONS, giving current levels. ` +
      `Price priority and Bulk line items can be header bidding or direct remnant and GAM cannot tell which: ask before proposing a focus. ` +
      `Propose level-1 units named like sandbox, test, demo or pixel as exclusion candidates, with ids; apply them only once the user confirms.\n\n` +
      `2. ASK, pre-filled with what you detected, in at most four short rounds: ` +
      `(1) focus (open market, direct sold or mixed), priorities, and what Price priority and Bulk line items are; (2) inventory in scope (web display, app, video, other), demand in use, how a site maps to inventory; ` +
      `(3) targets and alert levels: viewability target or band, fill floor per unit class, eCPM and volume drop alerts, outage drop, pacing tolerance, minimum filler rate, showing the current level next to each and allowing "use my own history"; ` +
      `(4) week start, default comparison, revenue lens, audience (internal, management, publisher facing), language, and ad units, orders or advertisers to exclude (store ids).\n\n` +
      `3. OUTPUT one markdown code block titled "# GAM profile" with sections Focus, Inventory in scope, Demand in use, Targets and alert levels (blank = judge against own history), Reporting, Exclusions, Notes, ` +
      `plus network_code and today's date. Do not invent targets. Tell the user to paste it into their project instructions so every GAM answer applies it; with file access, offer to save it as gam-profile.md.`,
  },
  {
    name: "diagnose-delivery",
    title: "Why isn't this delivering?",
    description: "Full delivery diagnosis for a line item or a whole order, with the likely causes ranked.",
    argsSchema: {
      id: z.string().describe("Line item id, or order id."),
      kind: z.string().optional().describe("'line_item' (default) or 'order'."),
    },
    build: (a) =>
      `Diagnose why ${a.kind === "order" ? `order ${a.id}` : `line item ${a.id}`} is not delivering as expected.\n\n` +
      `Use ${a.kind === "order" ? "gam_diagnose_order" : "gam_diagnose_line_item"} first — it runs every standard check in one call. ` +
      `Then follow up ONLY on what it flags: gam_line_item_creatives if creatives are implicated, gam_check_pacing for the delivery curve, ` +
      `gam_change_history if a recent change looks responsible. ` +
      `Report the verdict, the ranked likely causes in plain language, and what to do next. ` +
      `If any check was skipped, say so rather than implying it passed.`,
  },
  {
    name: "yesterday-performance",
    title: "Yesterday's performance",
    description: "Revenue and impressions for yesterday by ad unit, or revenue, impressions and eCPM by advertiser/order/line item.",
    argsSchema: { breakdown: z.string().optional().describe("'ad_unit' (default) or 'delivery' for advertiser/order/line item.") },
    build: (a) =>
      `Report yesterday's performance, broken down by ${a.breakdown === "delivery" ? "advertiser, order and line item" : "ad unit"}.\n\n` +
      `Use gam_run_report with preset '${a.breakdown === "delivery" ? "delivery_detail" : "ad_unit_totals"}' and date_range_relative YESTERDAY. ` +
      `Lead with the computed totals, then the notable rows. Money is already in currency units — do not rescale. ` +
      `If the result is truncated, say so and give the totals' coverage.`,
  },
  {
    name: "inventory-availability",
    title: "Can we sell this?",
    description: "Availability forecast for a prospective booking — sizes, dates and targeting.",
    argsSchema: {
      start_date: z.string().describe("YYYY-MM-DD."),
      end_date: z.string().describe("YYYY-MM-DD, inclusive."),
      size: z.string().optional().describe("e.g. 970x250. Defaults to 300x250."),
      targeting: z.string().optional().describe("Free text: sites, geo, key-values, devices."),
    },
    build: (a) =>
      `Can we sell inventory from ${a.start_date} to ${a.end_date}${a.size ? ` at ${a.size}` : ""}${a.targeting ? `, targeting: ${a.targeting}` : ""}?\n\n` +
      `First RESOLVE every targeting term to real ids (gam_ad_unit_tree, gam_geo_lookup, gam_targeting_keys/values, gam_technology_targets) — never guess an id. ` +
      `Then run gam_forecast_availability. If no targeting could be resolved, the tool falls back to run-of-network and flags it in defaults_applied — surface that caveat prominently, because a run-of-network number is not an answer to a targeted question. ` +
      `Give available vs matched units and whether the requested volume is achievable.`,
  },
  {
    name: "traffic-and-sell-through",
    title: "Traffic and sell-through",
    description: "Historical + forecast daily traffic for a segment, and how much is already reserved.",
    argsSchema: {
      start_date: z.string().describe("YYYY-MM-DD (may be in the past — that returns history)."),
      end_date: z.string().describe("YYYY-MM-DD."),
      targeting: z.string().optional().describe("Free text: sites, geo, key-values, devices."),
    },
    build: (a) =>
      `Show traffic and sell-through from ${a.start_date} to ${a.end_date}${a.targeting ? ` for: ${a.targeting}` : ""}.\n\n` +
      `Resolve any targeting to ids first, then use gam_traffic_data. Report the historical daily average, the forecast daily average, ` +
      `and what share of forecast inventory is already committed (forecastedAssigned ÷ forecasted). ` +
      `If no targeting was given the tool answers run-of-network and says so — pass that on.`,
  },
  {
    name: "recent-changes",
    title: "What changed recently?",
    description: "Who changed an order or line item lately, and what they did.",
    argsSchema: {
      entity_id: z.string().describe("Order or line item id."),
      entity_type: z.string().optional().describe("'LINE_ITEM' (default) or 'ORDER'."),
      days: z.string().optional().describe("How many days back. Default 7."),
    },
    build: (a) =>
      `What changed on ${a.entity_type === "ORDER" ? "order" : "line item"} ${a.entity_id} in the last ${a.days ?? 7} days?\n\n` +
      `Use gam_change_history with both date bounds set and entity_type ${a.entity_type ?? "LINE_ITEM"}. ` +
      `Summarise who did what and when, newest first. Note that the log records THAT an entity changed, not field-level diffs — ` +
      `do not claim to know which field changed unless another tool confirms it.`,
  },
  {
    name: "ad-speed",
    title: "Ad speed check",
    description: "Page latency buckets: DOM load → GPT tag load, and tag load → first ad request.",
    argsSchema: { date_range: z.string().optional().describe("Relative range, e.g. YESTERDAY (default) or LAST_7_DAYS.") },
    build: (a) =>
      `Report ad speed for ${a.date_range ?? "YESTERDAY"}.\n\n` +
      `Use gam_run_report with preset 'ad_speed'. The metrics are BUCKET PERCENTAGES (share of loads falling in each latency band), not durations — ` +
      `interpret them as distributions. Highlight ad units where a large share sits in the slowest buckets (>4s, >8s), since that is where revenue leaks.`,
  },
];
