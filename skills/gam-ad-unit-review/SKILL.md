---
name: gam-ad-unit-review
description: Review the ad unit setup of a site, app or branch of the Google Ad Manager inventory tree - structure and naming, sizes configured vs delivered, special (explicitly targeted) units, frequency caps and labels, placements, fill by unit class, zero-demand units, suggested ad units and pricing-rule coverage. Use for "analyse the ad unit setup of Y", "check our inventory structure", "why does this unit get no demand", "which units are dead".
---

# GAM ad unit review

## Before you start

1. **Profile.** Load `./gam-profile.md`, else `~/.claude/gam-profile.md`, else a "GAM profile" block in the conversation or project instructions. If its `network_code` differs from `gam_network_info`, ignore it and say so. Apply its scope, `non_paid` and the rules in its Notes (non-paid revenue is on paper only: leave it out of rankings and eCPM. `AD_REQUESTS` does not combine with name filters: fetch the non-paid revenue in its own report with `CONTAINS` and subtract it), `fill_floor`, `min_volume`, exclusions and `site_mapping`. No profile: compare each unit to its class median on this network, say so in one line, and suggest the `gam-setup` skill.
**Profile to report settings** (reuse in every report call so windows and peers stay comparable):
- Inventory in scope, in **every** report, follow-ups too, also where a step below shows its own `where`: `where INVENTORY_TYPE_NAME IN [...]` (web display = `Desktop web`, `Mobile web`; app = `Mobile app`; video = `In-stream video`).
- Exclusions: `where AD_UNIT_ID_ALL_LEVEL NOT_IN [ad_unit_ids]`.
- Site grouping: the profile's `site_mapping`; without one, level-1 ad units (`AD_UNIT_ID_LEVEL_1`, `AD_UNIT_NAME_LEVEL_1`). GAM's `SITE` dimension is often unattributed for direct and header-bidding traffic, so it undercounts.
- Every report needs at least one dimension; use `sort` for every ranking (`totals` cover the whole report whatever `max_rows` is).

2. **Scope line.** One line: which branch, which planes, window (default last 28 complete days), e.g. `Ad unit review: example.com subtree · web display · last 28 days · profile applied`.

This is a configuration review with just enough performance data to judge it. For a full performance audit use the domain audit.

## Steps

### 1. Locate the branch
"Largest" or "biggest" means by revenue unless the user says traffic: rank level-1 units (or the profile's site mapping) by `REVENUE`, and name the runner-up by traffic if it differs, in one line.
`gam_ad_unit_tree search: <name or code>` (or `parent_ad_unit_id`) with `status: ACTIVE`, and once more with `status: INACTIVE` (for placements that still hold them, step 4). List the children with ids, codes and paths. Note naming consistency (mixed conventions, duplicated codes, units at the wrong level). Split web, app and video units by path and name (video sizes carry a `v`). Use `include_special_only: true` to list explicitly targeted units.

### 2. Read the configuration
`gam_get_ad_unit` for each unit in scope (up to ~30; for larger branches run step 3 first, take the units with the most requests and say how many were skipped). Collect: sizes, `explicitlyTargeted`, frequency caps, labels (`gam_labels` to decode competitive exclusions), placements (`include_placements: true`), AdSense setting.

### 3. Pull delivery (three reports)
- Report A: `AD_UNIT_ID`, `AD_UNIT_NAME` with `AD_REQUESTS`, `IMPRESSIONS`, `FILL_RATE`, `UNFILLED_IMPRESSIONS`, `REVENUE`, `ACTIVE_VIEW_VIEWABLE_IMPRESSIONS`, `ACTIVE_VIEW_MEASURABLE_IMPRESSIONS`, network-wide, no `DATE`, `max_rows: 10000` (the maximum), sorted by `AD_REQUESTS`: it gives the branch's units and the class medians in step 4.
- Report B: `AD_UNIT_ID`, `AD_UNIT_NAME` x `RENDERED_CREATIVE_SIZE` with `IMPRESSIONS`, `REVENUE`, `where AD_UNIT_ID_ALL_LEVEL IN [branch id]` (this pair rejects `AD_REQUESTS`). Responsive and fluid creatives produce a long tail of one-off viewport sizes (tens of thousands of rows on a big site): `sort` by `IMPRESSIONS` with `max_rows: 10000`, and treat sizes under ~1% of a unit's impressions as noise. A 1x1 render is usually header bidding or native, not a misconfigured size. Video renders as "Video/Overlay", so video sizes cannot be compared.
- Report C: `DATE` x `AD_UNIT_ID`, `AD_UNIT_NAME` with `AD_REQUESTS`, `IMPRESSIONS`, `REVENUE` for the branch. A unit that stopped mid-window looks normal in A.
Check names with `gam_report_metadata report_type: HISTORICAL` first; if a dimension is rejected, use its suggestion.

### 4. Judge
- **Sizes**: configured (step 2) vs delivered (report B). Configured, never delivered = demand or eligibility gap. Delivered, not configured = out-of-page, size overrides or line item size overrides; investigate. Sizes siblings carry that this unit lacks; premium sizes clearing cheaper than standard ones.
- **Fill by class**: classify each unit (in-page, anchor or sticky, interstitial, out-of-page, video). Compare fill only within a class, to the class median computed now across the network (or the profile's `fill_floor`). The median comes from report A, over units above `min_volume` (none set: 1,000 requests). Interstitial and out-of-page units report `UNFILLED_IMPRESSIONS` = 0: use `FILL_RATE`, never requests minus impressions.
- **Stopped units** (report C): requests near zero since a date. Always a finding, whatever the tree below says: give the date and the loss per day, and if `gam_change_history` shows nothing, ask the user to check their own change log for that date, in case it was removed on purpose.
- **Zero-demand tree** for every other unit with requests but little fill:
  1. `explicitlyTargeted`? Only line items naming it can serve: by design.
  2. Frequency cap or a label that blocks demand? Intended.
  3. Within its class norm? Not a finding.
  4. Otherwise a genuine finding: check sizes, `gam_pricing_rules` covering the unit (a floor above market clears nothing; `full_inventory: true` lists every covered unit), and `gam_change_history entity_type: AD_UNIT` for the window (match `entityId` with the branch's ids: rows name only the unit, and sites share unit names; while `truncated`, go on with `before_id`).
- **Dead and stray units**: active units with no requests in the window (candidates to archive); `gam_suggested_ad_units` under this branch (no filter: match its ids in `existingPathAdUnitIds`; requests for undefined codes; impressions roll up to the parent, so this is an attribution defect, not lost revenue).
- **Placements**: units in no placement can be missed by placement-targeted campaigns; placements that include inactive units (`gam_get_ad_unit` with `include_placements: true` on the inactive ids).
- **Viewability** per unit (Σviewable ÷ Σmeasurable) against the profile target; mark units with no measurable impressions as "not measured", never 0%.

### 5. Output
1. Header: branch, planes, window, profile applied or not.
2. Unit table: unit, class, sizes configured / delivering, special, requests, fill vs class median, eCPM, viewability.
3. Findings, ranked by revenue affected, each with evidence (Measured / Corroborated / Inferred) and owner. Separate "intended low fill" (special, capped, within norm) from genuine findings.
4. Hygiene list: dead units, suggested units, placement gaps, naming issues.
Cap at 8 findings; name what was cut.

## Rules
- Never select inventory with CONTAINS on a name; use exact ids.
- Report the gap a size or unit leaves, not a guessed revenue figure, unless a sibling or peer supplies a verified reference price.
