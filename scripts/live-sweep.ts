/**
 * Live sweep — calls EVERY registered tool (and every `kind`) against a real
 * network, read-only. Answers "does each tool still work against today's API?"
 * after a discovery re-pin or SOAP bump.
 *
 *   npm run sweep                       # production (1 to 3 report jobs + 4 forecasts)
 *   npm run sweep -- --network <test-network-code>   # test network (non-360 gaps expected)
 *
 * Ids are resolved live first (a delivering line item, its order, an ad unit,
 * a key, a proposal) — never hardcoded, so the sweep does not rot.
 * Exits 1 when any tool fails unexpectedly. Coverage is asserted: a tool added
 * to ALL_TOOLS without a sweep entry fails the run.
 */
import { ALL_TOOLS } from "../src/tools/index.js";
import { getNetworkCode } from "../src/config.js";

const argNet = process.argv.indexOf("--network");
const network = argNet > 0 ? process.argv[argNet + 1]! : getNetworkCode();
const isProd = network === getNetworkCode();
const net = { network_code: network };

const tool = (name: string) => {
  const t = ALL_TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`unknown tool ${name}`);
  return t;
};
const call = async (name: string, args: Record<string, unknown>) => (await tool(name).handler({ ...net, ...args })) as Record<string, any>;
const first = (r: Record<string, any>) => (r.items ?? [])[0] ?? {};

// --- resolve live ids -------------------------------------------------------
const ids: Record<string, string | undefined> = {};
const resolve = async (label: string, fn: () => Promise<string | undefined>) => {
  try {
    ids[label] = await fn();
  } catch (e) {
    console.error(`  (could not resolve ${label}: ${(e as Error).message.slice(0, 120)})`);
  }
};
await resolve("lineItem", async () => {
  const r = await call("gam_find_line_items", { status: "DELIVERING", line_item_type: "STANDARD", limit: 1 });
  ids.order = first(r).orderId;
  return first(r).id;
});
await resolve("adUnit", async () => first(await call("gam_ad_unit_tree", { depth: 1, limit: 1 })).id ?? (await call("gam_network_info", {})).network?.effectiveRootAdUnitId);
await resolve("key", async () => first(await call("gam_targeting_keys", { limit: 1 })).id);
await resolve("proposal", async () => first(await call("gam_find_proposals", { limit: 1 })).id);
await resolve("company", async () => first(await call("gam_companies", { limit: 1 })).id);
console.error("resolved ids:", JSON.stringify(ids));

const today = new Date();
const iso = (d: number) => new Date(today.getTime() + d * 86_400_000).toISOString().slice(0, 10);
const month = iso(-40).slice(0, 7);

// --- the sweep ----------------------------------------------------------------
type Case = [tool: string, args: Record<string, unknown>];
const SKIP: Record<string, string> = {
  gam_submit_feedback: "writes to the feedback log — exercising it would plant a fake report in the feedback log",
};
const EXPECTED_ERRORS: Record<string, RegExp> = {
  // a service account role without Ad Review Center permission is refused; test networks 500
  gam_ad_review_center: /PERMISSION|INTERNAL/,
};
// test networks are not GAM 360 and lack MCM / Marketplace features
const SANDBOX_GAPS = /UNSUPPORTED_OPERATION|MISSING_FEATURE|MULTIPLE_ERRORS|not supported/i;

const technologyKinds = ["browsers", "browser_languages", "bandwidth_groups", "device_capabilities", "device_categories", "device_manufacturers", "mobile_carriers", "mobile_devices", "mobile_device_submodels", "operating_systems", "operating_system_versions"];
const adminKinds = ["roles", "custom_fields", "signal_mappings", "viewability_providers", "targeting_presets", "linked_devices"];

const cases: Case[] = [
  ["gam_network_info", {}],
  ["gam_report_metadata", { kind: "report_types" }],
  ["gam_report_metadata", { kind: "dimensions", report_type: "HISTORICAL", search: "BIDDER", limit: 3 }],
  ["gam_run_report", { preset: "ad_unit_totals", date_range_relative: "YESTERDAY", max_rows: 5 }],
  ["gam_saved_reports", { limit: 3 }],
  ["gam_traffic_data", { start_date: iso(-3), end_date: iso(7) }],
  ["gam_forecast_availability", { start_date: iso(30), end_date: iso(44), sizes: [[300, 250]], geo_targeted_location_ids: [2840] }],
  ["gam_forecast_availability", { start_date: iso(30), end_date: iso(44), sizes: [[300, 250]], device_categories: ["DESKTOP"] }], // SOAP path
  ["gam_forecast_existing_line_item", { line_item_id: Number(ids.lineItem) }],
  ["gam_forecast_delivery", { line_item_ids: [ids.lineItem] }],
  ["gam_forecast_adjustments", { limit: 2 }],
  ["gam_forecast_adjustments", { kind: "adjustments", limit: 2 }],
  ["gam_find_line_items", { limit: 2 }],
  ["gam_get_line_item", { line_item_id: ids.lineItem }],
  ["gam_find_orders", { limit: 2 }],
  ["gam_get_order", { order_id: ids.order }],
  ["gam_check_pacing", { line_item_id: ids.lineItem }],
  ["gam_diagnose_line_item", { line_item_id: ids.lineItem }],
  ["gam_diagnose_order", { order_id: ids.order }],
  ["gam_change_history", { start_date: iso(-2), end_date: iso(0), limit: 3 }],
  ["gam_line_item_templates", {}],
  ["gam_line_item_creatives", { line_item_id: ids.lineItem }],
  ["gam_find_creatives", { limit: 2 }],
  ["gam_creative_templates", { limit: 2 }],
  ...["native_styles", "wrappers", "sets"].map((kind): Case => ["gam_creative_config", { kind, limit: 2 }]),
  ["gam_ad_unit_tree", { depth: 1, limit: 3 }],
  ["gam_get_ad_unit", { ad_unit_id: ids.adUnit }],
  ["gam_ad_unit_sizes", { limit: 3 }],
  ["gam_find_placements", { limit: 2 }],
  ["gam_targeting_keys", { limit: 2 }],
  ["gam_targeting_values", { key_id: ids.key, limit: 2 }],
  ["gam_audience_segments", { limit: 2 }],
  ["gam_audience_segments", { kind: "categories", limit: 2 }],
  ["gam_geo_lookup", { search: ["Berlin"] }],
  ["gam_labels", { limit: 2 }],
  ...technologyKinds.map((kind): Case => ["gam_technology_targets", { kind, limit: 2 }]),
  ["gam_suggested_ad_units", { limit: 2 }],
  ...["content", "bundles", "labels"].map((kind): Case => ["gam_video_content", { kind, limit: 2 }]),
  ...["keys", "values"].map((kind): Case => ["gam_cms_metadata", { kind, limit: 2 }]),
  ...["rules", "spots", "break_templates"].map((kind): Case => ["gam_ad_rules", { kind, limit: 2 }]),
  ...["taxonomy", "ad_categories"].map((kind): Case => ["gam_taxonomy_categories", { kind, limit: 2 }]),
  ["gam_find_proposals", { limit: 2 }],
  ["gam_get_proposal", { proposal_id: ids.proposal }],
  ["gam_private_auctions", { include_deals: true, limit: 2 }],
  ["gam_pricing_rules", { limit: 2 }],
  ...["groups", "partners"].map((kind): Case => ["gam_yield_groups", { kind, limit: 2 }]),
  ...["buyers", "bidders", "exchange_advertisers", "exchange_brands", "partners"].map((kind): Case => ["gam_programmatic_buyers", { kind, limit: 2 }]),
  ["gam_find_advertiser", { name: process.env.SWEEP_ADVERTISER ?? "test" }],
  ["gam_teams", { limit: 2 }],
  ["gam_users", { limit: 2, include_teams: true }],
  ...["companies", "third_party", "rich_media"].map((kind): Case => ["gam_companies", { kind, limit: 2 }]),
  // filtering by id broke silently in rev 20261210 (companyId no longer filterable) — keep it swept
  ["gam_companies", { company_ids: [ids.company], limit: 2 }],
  ["gam_sites", { limit: 2 }],
  ["gam_child_publishers", { limit: 2 }],
  ["gam_child_publishers", { earnings_month: month, limit: 2 }],
  ["gam_mobile_apps", { limit: 2 }],
  ["gam_ads_txt_diagnostics", { limit: 2 }],
  ...adminKinds.map((kind): Case => ["gam_admin_config", { kind, limit: 2 }]),
  ["gam_ad_review_center", { limit: 2 }],
  ["gam_pql_query", { table: "Line_Item", columns: ["Id", "Name"], limit: 2 }],
];

// coverage gate — a new tool without a sweep entry fails the run
const covered = new Set([...cases.map((c) => c[0]), ...Object.keys(SKIP)]);
const uncovered = ALL_TOOLS.map((t) => t.name).filter((n) => !covered.has(n));

let failures = 0;
const ID_ARGS = ["line_item_id", "line_item_ids", "order_id", "ad_unit_id", "key_id", "proposal_id"];
for (const [name, args] of cases) {
  const missing = ID_ARGS.filter((k) => k in args && (args[k] === undefined || Number.isNaN(args[k]) || (Array.isArray(args[k]) && (args[k] as unknown[]).includes(undefined))));
  if (missing.length) {
    console.log(`- ${name.padEnd(52)} n/a: no entity on this network to resolve ${missing.join(", ")}`);
    continue;
  }
  const label = `${name}${args.kind ? `[${args.kind as string}]` : ""}${args.device_categories ? "[device→SOAP]" : ""}`;
  const started = Date.now();
  try {
    const r = await call(name, args);
    const rows = Array.isArray(r.items) ? `${r.items.length} rows` : `${JSON.stringify(r).length} chars`;
    const flags = ["defaults_applied", "note", "valueNotes", "checks_skipped"].filter((k) => r[k]).join(",");
    console.log(`✓ ${label.padEnd(52)} ${String(Date.now() - started).padStart(5)}ms  ${rows}${flags ? `  [${flags}]` : ""}`);
  } catch (e) {
    const msg = (e as Error).message.replace(/\s+/g, " ").slice(0, 160);
    const expected = EXPECTED_ERRORS[name]?.test(msg) || (!isProd && SANDBOX_GAPS.test(msg));
    if (!expected) failures++;
    console.log(`${expected ? "~" : "✗"} ${label.padEnd(52)} ${String(Date.now() - started).padStart(5)}ms  ${expected ? "(expected) " : ""}${msg}`);
  }
}
for (const [name, why] of Object.entries(SKIP)) console.log(`- ${name.padEnd(52)} skipped: ${why}`);
if (uncovered.length) console.log(`✗ NOT COVERED by the sweep: ${uncovered.join(", ")}`);
console.log(`\n${cases.length} calls · ${ALL_TOOLS.length} tools · ${failures} unexpected failure(s) · network ${network}`);
process.exit(failures || uncovered.length ? 1 : 0);
