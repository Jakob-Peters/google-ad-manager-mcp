import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { GamTool } from "./registry.js";

/**
 * Access groups + MCP tool annotations.
 *
 * A proxy or client can read `_meta["gam/group"]` (falling back to
 * `annotations.readOnlyHint === false` => write) to gate tools per user:
 *
 *   read      — reads Google Ad Manager data
 *   reporting — runs / lists / downloads reports
 *   write     — changes Google Ad Manager state (registered only when GAM_WRITE_ENABLED=true)
 *
 * Every tool in ALL_TOOLS must appear here: the registry refuses to register a
 * tool without a group, and tests/unit/tool-annotations.test.ts asserts the
 * map and the catalog agree. Adding a tool means adding one line below.
 */

export type ToolGroup = "read" | "reporting" | "write";
export const TOOL_GROUP_VALUES: readonly ToolGroup[] = ["read", "reporting", "write"];
export const GROUP_META_KEY = "gam/group";

export const TOOL_GROUPS: Readonly<Record<string, ToolGroup>> = {
  // Reporting — Interactive Reports: run, list / run saved, vocabulary.
  gam_run_report: "reporting",
  gam_saved_reports: "reporting",
  gam_report_metadata: "reporting",

  // Forecasting & planning (compute only; creates no entities).
  gam_traffic_data: "read",
  gam_forecast_availability: "read",
  gam_forecast_existing_line_item: "read",
  gam_forecast_delivery: "read",
  gam_forecast_adjustments: "read",

  // Delivery & troubleshooting.
  gam_find_line_items: "read",
  gam_get_line_item: "read",
  gam_find_orders: "read",
  gam_get_order: "read",
  gam_check_pacing: "read",
  gam_diagnose_line_item: "read",
  gam_diagnose_order: "read",
  gam_change_history: "read",
  gam_line_item_templates: "read",

  // Creatives.
  gam_line_item_creatives: "read",
  gam_find_creatives: "read",
  gam_creative_templates: "read",
  gam_creative_config: "read",

  // Inventory & targeting inputs.
  gam_ad_unit_tree: "read",
  gam_get_ad_unit: "read",
  gam_ad_unit_sizes: "read",
  gam_find_placements: "read",
  gam_targeting_keys: "read",
  gam_targeting_values: "read",
  gam_audience_segments: "read",
  gam_geo_lookup: "read",
  gam_labels: "read",
  gam_technology_targets: "read",
  gam_suggested_ad_units: "read",

  // Video demand.
  gam_video_content: "read",
  gam_cms_metadata: "read",
  gam_ad_rules: "read",
  gam_taxonomy_categories: "read",

  // Deals & programmatic.
  gam_find_proposals: "read",
  gam_get_proposal: "read",
  gam_private_auctions: "read",
  gam_pricing_rules: "read",
  gam_yield_groups: "read",
  gam_programmatic_buyers: "read",

  // Entry point.
  gam_find_advertiser: "read",

  // Feedback — writes ONLY this server's own feedback log, never GAM data, so
  // it stays open to everyone (group read) while honestly not read-only.
  gam_submit_feedback: "read",

  // Network, people, MCM & admin.
  gam_network_info: "read",
  gam_teams: "read",
  gam_users: "read",
  gam_companies: "read",
  gam_sites: "read",
  gam_child_publishers: "read",
  gam_mobile_apps: "read",
  gam_ads_txt_diagnostics: "read",
  gam_admin_config: "read",
  gam_ad_review_center: "read",

  // Escape hatch (PQL SELECT only).
  gam_pql_query: "read",
};

/**
 * Tools whose handler writes something that is NOT Google Ad Manager state
 * (so `readOnlyHint` is false although the group is not `write`).
 */
export const SELF_CONTAINED_WRITES: ReadonlySet<string> = new Set(["gam_submit_feedback"]);

const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

/** Per-tool deviations from READ_ONLY. */
const ANNOTATION_OVERRIDES: Readonly<Record<string, Partial<ToolAnnotations>>> = {
  // Appends a feedback entry per call — not read-only, not idempotent, never destructive.
  gam_submit_feedback: { readOnlyHint: false, idempotentHint: false },
  // Write tools: only apply changes GAM. Plan and revert read GAM and append to the local log.
  gam_write_plan: { readOnlyHint: true, idempotentHint: false },
  gam_write_revert: { readOnlyHint: true, idempotentHint: false },
  gam_write_log: { readOnlyHint: true, openWorldHint: false },
  // lists a local folder: touches neither GAM nor anything else
  gam_write_assets: { readOnlyHint: true, openWorldHint: false },
  gam_write_apply: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
};

/** "gam_find_line_items" → "GAM: find line items". */
export function titleFor(name: string): string {
  return `GAM: ${name.replace(/^gam_/, "").replace(/_/g, " ")}`;
}

/** The write tools (src/tools/write.ts). Kept apart: they exist only when writes are switched on. */
export const WRITE_TOOL_GROUPS: Readonly<Record<string, ToolGroup>> = {
  gam_write_plan: "write",
  gam_write_apply: "write",
  gam_write_revert: "write",
  gam_write_log: "write",
  gam_write_assets: "write",
};

export function groupFor(tool: Pick<GamTool, "name">): ToolGroup {
  const group = TOOL_GROUPS[tool.name] ?? WRITE_TOOL_GROUPS[tool.name];
  if (!group) {
    throw new Error(`Tool ${tool.name} has no access group — add it to src/tools/groups.ts`);
  }
  return group;
}

export function annotationsFor(tool: Pick<GamTool, "name">): ToolAnnotations {
  const group = groupFor(tool);
  return {
    title: titleFor(tool.name),
    ...READ_ONLY,
    ...(group === "write" ? { readOnlyHint: false } : {}),
    ...ANNOTATION_OVERRIDES[tool.name],
  };
}

export function metaFor(tool: Pick<GamTool, "name">): Record<string, unknown> {
  return { [GROUP_META_KEY]: groupFor(tool) };
}
