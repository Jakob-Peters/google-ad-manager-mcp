---
name: gam-domain-audit
description: Audit one site or domain in Google Ad Manager end to end - inventory and ad unit setup, traffic, fill, price, demand mix, floors and deals, viewability, supply chain (ads.txt, MCM), recent changes and anomalies - and return ranked findings with a prioritised backlog. Use for "audit domain X", "review site X", "why is X underperforming", "quick look at X", or a publisher review / QBR for one site.
---

# GAM domain audit

## Before you start

1. **Profile.** Load `./gam-profile.md`, else `~/.claude/gam-profile.md`, else a "GAM profile" block in the conversation or project instructions. If its `network_code` differs from `gam_network_info`, ignore it and say so. Apply its scope (skip planes and demand marked out of scope), targets (as cut-offs), exclusions (as `where ... NOT_IN`), `non_paid` and the rules in its Notes (non-paid revenue is on paper only: leave it out of rankings, eCPM and revenue. `AD_REQUESTS` does not combine with name filters: get the paid revenue in its own report, with `NOT_CONTAINS` on every name field that carries the marker), revenue lens, week start, comparison, audience and language. No profile: judge against the network's own history and peers, say so in one line, and suggest the `gam-setup` skill.
**Profile to report settings** (reuse in every report call so windows and peers stay comparable):
- Inventory in scope, in **every** report, follow-ups too, also where a step below shows its own `where` (only `preset: ad_speed` cannot take it): `where INVENTORY_TYPE_NAME IN [...]` (web display = `Desktop web`, `Mobile web`; app = `Mobile app`; video = `In-stream video`).
- Exclusions: `where AD_UNIT_ID_ALL_LEVEL NOT_IN [ad_unit_ids]`.
- Site grouping: the profile's `site_mapping`; without one, level-1 ad units (`AD_UNIT_ID_LEVEL_1`, `AD_UNIT_NAME_LEVEL_1`). GAM's `SITE` dimension is often unattributed for direct and header-bidding traffic, so it undercounts.
- Every report needs at least one dimension; use `sort` for every ranking (`totals` cover the whole report whatever `max_rows` is).

2. **Scope line.** Infer the depth from the request and print one line before starting, e.g. `Audit: example.com · Standard · last 7 complete days + 8-week trend · internal · profile applied`. Ask at most two questions, and only if the request is genuinely ambiguous and the cheapest reading costs 10+ calls.

| Depth | When | Covers | Output |
|---|---|---|---|
| Probe | one symptom ("is X's fill down?") | the one module that answers it | answer + up to 3 findings, in chat |
| Triage | "is X broken?", "quick look at X" | steps 1, 2, 6, and the KPI report of step 3 | verdict + top 3, no backlog |
| Standard (default) | "audit X" | steps 1-7 | up to 8 findings + backlog |
| Full | "deep dive", "everything" | steps 1-7 at unit level, all planes | all findings + backlog + measurement plan |

Depth reduces breadth, never correctness: a cheaper run audits less, never more loosely. Run deep, print short. If torn between two depths, take the lower one and offer to expand. Requests like "deeper", "shorter", "just the conclusion" re-render what you have; do not re-query.

Reports are metered async jobs: plan them, combine dimensions where compatible, and never loop a report per unit.

## Steps

### 1. Map the domain
"Largest" or "biggest" means by revenue unless the user says traffic; if the request names a rank rather than a domain, say which ranking you used and the alternative in one line.
- `gam_network_info` (currency, time zone). Resolve the domain to inventory using the profile's `site_mapping`, else: `gam_ad_unit_tree search: <domain>` and `gam_sites search: <domain>`. Note the id of the domain's parent ad unit: `where AD_UNIT_ID_ALL_LEVEL IN [parent id]` then scopes every report to its whole subtree. Split the units into web, app and video by their path and name in the tree (video sizes carry a `v`). Never select inventory with CONTAINS on a name.
- Peers: sites the user names, else the top sites on the network by revenue (one report by the site grouping above). Use at least 3 peers when comparing; with fewer, compare to the network total only and say so.
- `gam_change_history` for the audit window plus 2 weeks before, and around the date of any break found later, one call per entity type: `AD_UNIT` and `PLACEMENT` for the window, `ORDER` / `LINE_ITEM` only for the orders that deliver on this domain. The unfiltered log fills with network-wide automation edits and truncates within days; one type can too: go on with `before_id` (the answer's `nextBeforeId`), or ask per `entity_id`. An `AD_UNIT` row names only the unit, and many sites share unit names: match its `entityId` with the domain's unit ids. Changes explain movements before anything is called a fault.

### 2. Measurement hygiene (gates everything else)
- Supply chain: `gam_ads_txt_diagnostics search: <domain>`; read `summary` first. Route each non-authorized row by side: missing from your own sellers.json is yours to fix, missing authorization in the site's ads.txt is the publisher's. `gam_child_publishers` / `gam_sites` if the site is an MCM child: READY with no pending tasks = live; site approval is a separate check from ads.txt. Both cover child publishers only: no rows for the network's own site means "not measurable here", not a problem.
- `gam_suggested_ad_units`: requests arriving for undefined codes under this domain (no filter: match its ad unit ids in `existingPathAdUnitIds`) are an attribution defect (impressions roll up to the parent), not lost revenue.
- Ad requests as the independent traffic signal: if impressions fell but requests did not, the problem is fill or demand; if requests fell too, it is traffic or tagging.

### 3. Baseline and trend
One report, domain units + peers (or network): `AD_REQUESTS`, `IMPRESSIONS`, `REVENUE`, `FILL_RATE`, `ACTIVE_VIEW_VIEWABLE_IMPRESSIONS`, `ACTIVE_VIEW_MEASURABLE_IMPRESSIONS`, last 7 complete days. One trend report by `DATE` (or `WEEK`, weeks per profile) over 8 weeks. Decompose any gap as **requests x fill x eCPM**: which of the three moved? Synchronised moves across peers are market or seasonal; a move only this domain makes is domain-specific. Annotate the trend with change dates from step 1.

### 4. Demand
- Mix: `DEMAND_CHANNEL_NAME` x `LINE_ITEM_TYPE_NAME`, revenue and impressions, domain vs peers. Read filler (NETWORK, BULK, HOUSE, and PRICE_PRIORITY unless the profile says it is header bidding) share as an inverse indicator of auction depth, never as lost revenue.
- Guaranteed displacement: STANDARD / SPONSORSHIP line items on these units booked below the units' auction eCPM are the real cost. Find them with a report (`ORDER_ID`, `LINE_ITEM_ID`, `LINE_ITEM_NAME` with `IMPRESSIONS`, `REVENUE`, `where AD_UNIT_ID_ALL_LEVEL IN [parent id]` and `LINE_ITEM_TYPE_NAME IN [Standard, Sponsorship]`), not a line item listing: on a busy network listings run to thousands of rows that are not scoped to the domain. Pace the largest orders with `gam_check_pacing order_id: <id> only_problems: true`.
- Floors: `gam_pricing_rules` (do the domain's units fall under an active rule?) and `gam_private_auctions include_deals: true` (deal floors, `publisherFloorExempt`). A header-bidding layer without floors is not "no floors": check the ad server rules first.
- Filler price: non-guaranteed fixed-price line items below the profile's `filler_min_cpm` (or below the matching pricing-rule floor) are flagged neutrally, see `references/output.md`. Leave out line items that are header bidding per the profile: their rate is a bid bucket. Also compare BULK / NETWORK with the guaranteed rate on the same high-impact unit: a large gap is worth a question even above the minimum.

### 5. Supply and configuration
- Configured vs delivering sizes: `gam_get_ad_unit` per unit, up to ~30 (take the units with the most requests first and say how many were skipped) (sizes, `explicitlyTargeted`, frequency caps, labels) vs a report `AD_UNIT_ID`, `AD_UNIT_NAME` x `RENDERED_CREATIVE_SIZE` with eCPM and viewability. Configured but never delivering = demand or eligibility finding; delivering but not configured = usually out-of-page or overrides, investigate.
- Fill by unit class: classify units (in-page, anchor, interstitial, out-of-page, video), compare each unit's fill to its class median across the network (one network-wide unit report for the window, no `DATE`, `max_rows: 10000`, the maximum, sorted by `AD_REQUESTS`), or to the profile's `fill_floor`. Run the zero-demand tree (below) before calling any unit "no demand".
- Viewability per unit (Σviewable ÷ Σmeasurable) against the profile target or band; below = price opportunity (fetch later), above a band = volume opportunity (fetch earlier), inside = no action.
- Optional, if relevant: refresh share (`AUTO_REFRESHED_TRAFFIC_NAME`), geo tail (`COUNTRY_NAME` share and eCPM), device mix (`DEVICE_CATEGORY_NAME`), ad speed (`gam_run_report preset: ad_speed`), offending creatives (`gam_ad_review_center`).

### 6. Anomaly sweep (up to yesterday)
Run one report by `DATE` x `AD_UNIT_ID`, `AD_UNIT_NAME` for the domain, last 28 days: totals hide a unit that stopped mid-window. Units that went to zero (give the date and the loss per day; nothing in GAM's change log = ask the user to check their own for that date), eCPM outliers beyond 3x siblings, units appearing or disappearing, sizes that should not exist on a unit. A non-guaranteed line item's volume swinging is not an anomaly.

### 7. Output
Follow `references/output.md`: header, KPI table vs peers, verdict ("if it is fine, say it is fine"), ranked findings with evidence tags, anomalies, backlog, measurement plan. Publisher-facing mode only when the profile's audience or the request asks for it.

## Zero-demand tree (before flagging a quiet unit)
1. `explicitlyTargeted` (special ad unit)? Only line items that name it can serve: low fill is by design.
2. Frequency cap or label on the unit that limits serving? Intended.
3. Fill within its class norm (class median now, or profile `fill_floor`)? Not a finding.
4. Otherwise: a genuine demand or eligibility finding; check sizes, pricing rules covering it, and recent changes.

## Not available through the API
Pageviews (so revenue or ads per pageview), client-side header-bidding health (bid rates, timeouts), Core Web Vitals, Protections, Optimization tab. Say "not measurable here", never "not happening".
