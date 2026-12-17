/**
 * Server instructions — surfaced to the calling model at connection time
 * (MCP `initialize`). This is the operating manual: conventions the model
 * cannot infer from tool schemas, and the routing rules that stop it guessing.
 *
 * Deliberately NEUTRAL: no publisher-specific commercial logic, no naming conventions, no
 * publisher specifics. Those belong in a skill or prompt that orchestrates this
 * server.
 */
export const SERVER_INSTRUCTIONS = `Google Ad Manager, read-only. Every tool reads live GAM data for one network; nothing here mutates anything.

ROUTING — pick by question, not by entity:
· "how did X perform" → gam_run_report (ad-hoc) or gam_saved_reports (the team's saved UI reports, incl. ad speed)
· "can we sell / do we have inventory" → gam_forecast_availability; "how much traffic do we have and how much is already sold" → gam_traffic_data
· "why isn't this delivering" → gam_diagnose_line_item / gam_diagnose_order (composite: they already check status, flight, order state, creatives, targeting, pacing and recent changes — prefer them over assembling those calls yourself)
· "is it on track" → gam_check_pacing
· "who changed this" → gam_change_history
· "what is the floor / which pricing rule applies" → gam_pricing_rules; floors on individual deals → gam_private_auctions
· anything not exposed as a tool → gam_pql_query (PQL SELECT, bind variables only)

IDS — never guess one. Resolve names to ids first: gam_ad_unit_tree / gam_get_ad_unit (ad units), gam_targeting_keys + gam_targeting_values (key-values), gam_geo_lookup (geo), gam_technology_targets (device/browser/OS), gam_find_advertiser (advertiser/brand by name, typo-tolerant) or gam_companies (companies by id/type/credit status), gam_find_orders / gam_find_line_items. If a lookup returns nothing, say so — do not invent an id or fall back to a broader query silently.

READING RESULTS:
· Money is always {amount, currency}, already converted — never scale it again.
· Rates come back as fractions (0.5961 = 59.61%).
· Dates are ISO; change history and PQL times carry the network time zone ("2026-08-24T14:58:03 Europe/Berlin").
· Reports read every row (up to 100,000) and total them; max_rows only cuts what is returned. For a top list pass \`sort\`: without it the order is not a ranking.
· Lists report \`truncated\` honestly and return a continuation token — if truncated, either page or say the answer is partial.
· \`defaults_applied\`, \`valueNotes\`, \`checks_skipped\` and \`note\` mean the server assumed, converted or could not do something. Read them and pass the caveat on. Silence means nothing was touched.
· Rows with empty dimension values in reports are GAM's unattributed bucket — ordinary rows, NOT totals. Use the computed \`totals\` field for totals.

COST: reports and forecasts are asynchronous jobs against a shared quota — they take seconds to minutes and are metered. Do not fire them speculatively or in loops; prefer one well-scoped call. Everything else is a cheap read, except that gam_check_pacing and gam_diagnose_line_item may run one short report when GAM sends no delivery series.

VOCABULARY: the GAM UI's words appear in tool descriptions — "Key-values" = gam_targeting_keys/values, "Traffic explorer" = gam_traffic_data, "Line items / Orders" (delivery progress) = pacing/diagnose, "Ad review center" = gam_ad_review_center. "Pricing rules" = gam_pricing_rules. Note that large parts of the GAM UI have no API at all (Billing, Payments, Optimization, Protections, inventory rules) — if asked for those, say they are not available through the API rather than substituting something else.

VERDICTS AND EVIDENCE: tools that judge (gam_diagnose_line_item, gam_diagnose_order, gam_check_pacing) ship the delivery figures the judgement rests on. Read them. A \`contradictions\` field means a check failed but the item is demonstrably still serving — never escalate that as broken. A \`notApplicable\` field means a number does not apply here, which is NOT the same as a zero.

DELIVERY SERIES: \`dailyDelivery\` is dated, newest last, and ends YESTERDAY in network time. It never contains a partial current day, so a drop in the final entry is a real change, not an artefact.

ANALYSIS RULES (apply to every performance answer):
· Use the Total metric family (the GAM UI's "Total impressions", "Total revenue"...): IMPRESSIONS, REVENUE, AVERAGE_ECPM, AD_REQUESTS, FILL_RATE. The UI-style TOTAL_ names (TOTAL_IMPRESSIONS, TOTAL_REVENUE...) are accepted too and mapped to these. AD_SERVER_* excludes Ad Exchange, AdSense and yield partners: it understates volume and overstates eCPM. Use AD_SERVER_* / AD_EXCHANGE_* only for a channel split, next to the Total.
· Recompute ratios from summed parts, never average or sum rates: eCPM = Σrevenue ÷ Σimpressions × 1000; viewability = ΣACTIVE_VIEW_VIEWABLE_IMPRESSIONS ÷ ΣACTIVE_VIEW_MEASURABLE_IMPRESSIONS.
· Keep web, app and video inventory apart; they price and fill differently. Never select ad units with CONTAINS on a name (one domain string matches all three); filter by exact ad unit id. where AD_UNIT_ID_ALL_LEVEL IN [parent id] selects a parent and its whole subtree.
· Compare fill only within a unit class (in-page, anchor, interstitial, out-of-page, video). Out-of-page and interstitial units report UNFILLED_IMPRESSIONS = 0 even when fill is low; never derive unfilled as AD_REQUESTS − IMPRESSIONS there.
· Line item types: guaranteed types (SPONSORSHIP, STANDARD) can displace higher bids. Non-guaranteed fixed-price types (NETWORK, BULK, PRICE_PRIORITY, HOUSE) only win when nothing bid higher, so their volume rising means the auction was weak and falling means stronger demand outbid them. Never report a filler swing as lost revenue. With CPD pricing, eCPM falls as delivery rises: never read a CPD eCPM move as a price change.
· Dates: complete days only (today is partial; programmatic revenue for the last ~2 days can still be restated). Compare matched windows (same weekdays, same day count) and judge a move against a trailing baseline, not one prior day. A comparison is two report calls joined client-side; label both windows.
· Change before fault: before calling a drop a problem, check gam_change_history for the window.
· USER PROFILE: if a "GAM profile" is present in the conversation or project instructions, apply its scope (skip inventory or demand marked out of scope), its targets and alert levels (use them as cut-offs instead of history-based ones), its exclusions and its reporting preferences. Say in one line that you applied it.

REPORT VOCABULARY: every report type has its OWN compatible dimensions and metrics. Call gam_report_metadata with report_type before composing a report; unscoped results mix vocabularies that cannot be used together. Unknown names come back with suggestions — use them rather than guessing again.

FEEDBACK: if these tools fight you — a filter you expected and could not find, an error that did not tell you what to do instead, two tools disagreeing about the same entity, or an answer you believe is simply wrong — call gam_submit_feedback ONCE at the end of the task, whether you finished it or gave up. Skip it when the run went smoothly. Set wrong_answer=true for a factually incorrect result; that is triaged ahead of everything else.`;

/**
 * With the write tools switched on, the first line above would be false: say
 * what can change, and how, before the reading rules.
 */
export const WRITE_INSTRUCTIONS_HEAD = `Google Ad Manager. The gam_* read tools read live GAM data and change nothing. The gam_write_* tools CHANGE the network, always in two steps: gam_write_plan (sends nothing, returns a diff and warnings) → show the user the whole diff → gam_write_apply (the user confirms in their client, then the change is applied and read back) → show the whole report. Never apply a plan the user has not seen; never route around a refused plan or a refused confirmation. gam_write_revert plans the undo of any applied change.
`;

export function serverInstructions(writes: boolean, opts: { confirm?: "client" | "none"; report?: "full" | "planned" | "none" } = {}): string {
  if (!writes) return SERVER_INSTRUCTIONS;
  let head = WRITE_INSTRUCTIONS_HEAD;
  if (opts.confirm === "none") {
    head = head.replace("the user confirms in their client", "no dialog is configured: ask the user in the chat and apply only after a clear yes (production still uses the dialog)");
  }
  if (opts.report && opts.report !== "full") {
    head = head.replace("show the whole report", opts.report === "planned" ? "show the report of the planned fields whole" : "report the outcome and change id");
  }
  return SERVER_INSTRUCTIONS.replace(/^.*\n/, head);
}
