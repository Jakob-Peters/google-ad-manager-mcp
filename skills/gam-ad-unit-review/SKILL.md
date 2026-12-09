---
name: gam-ad-unit-review
description: Review the ad unit setup of a site, app or branch of the Google Ad Manager inventory tree - structure and naming, sizes configured vs delivered, special (explicitly targeted) units, frequency caps and labels, placements, fill by unit class, zero-demand units, suggested ad units and pricing-rule coverage. Use for "analyse the ad unit setup of Y", "check our inventory structure", "why does this unit get no demand", "which units are dead".
---

# GAM ad unit review

## Before you start

1. **Profile.** Load `./gam-profile.md`, else `~/.claude/gam-profile.md`, else a "GAM profile" block in the conversation or project instructions. If its `network_code` differs from `gam_network_info`, ignore it and say so. Apply its scope, `fill_floor`, `min_volume`, exclusions and `site_mapping`. No profile: compare each unit to its class median on this network, say so in one line, and suggest the `gam-setup` skill.
**Profile to report settings** (reuse in every report call so windows and peers stay comparable):
- Inventory in scope: `where INVENTORY_TYPE_NAME IN [...]` (web display = `Desktop web`, `Mobile web`; app = `Mobile app`; video = `In-stream video`).
- Exclusions: `where AD_UNIT_ID_ALL_LEVEL NOT_IN [ad_unit_ids]`.
- Site grouping: the profile's `site_mapping`; without one, level-1 ad units (`AD_UNIT_ID_LEVEL_1`, `AD_UNIT_NAME_LEVEL_1`). GAM's `SITE` dimension is often unattributed for direct and header-bidding traffic, so it undercounts.
- Every report needs at least one dimension; check `totalRowCount` and raise `max_rows` rather than reading a truncated page.

2. **Scope line.** One line: which branch, which planes, window (default last 28 complete days), e.g. `Ad unit review: example.com subtree · web display · last 28 days · profile applied`.

This is a configuration review with just enough performance data to judge it. For a full performance audit use the domain audit.

## Steps

### 1. Locate the branch
"Largest" or "biggest" means by revenue unless the user says traffic: rank level-1 units (or the profile's site mapping) by `REVENUE`, and name the runner-up by traffic if it differs, in one line.
`gam_ad_unit_tree search: <name or code>` (or `parent_ad_unit_id`) with `status: ACTIVE`. List the children with ids, codes and paths. Note naming consistency (mixed conventions, duplicated codes, units at the wrong level). Split web, app and video units (`gam_mobile_apps`, `gam_ad_unit_sizes environment: VIDEO_PLAYER`). Use `include_special_only: true` to list explicitly targeted units.

### 2. Read the configuration
`gam_get_ad_unit` for each unit in scope (up to ~30; for larger branches take the units with the most requests from step 3 first and say how many were skipped). Collect: sizes, `explicitlyTargeted`, frequency caps, labels (`gam_labels` to decode competitive exclusions), placements (`include_placements: true`), AdSense setting.

### 3. Pull delivery (two reports)
- Report A: `AD_UNIT_ID`, `AD_UNIT_NAME` with `AD_REQUESTS`, `IMPRESSIONS`, `FILL_RATE`, `UNFILLED_IMPRESSIONS`, `REVENUE`, `ACTIVE_VIEW_VIEWABLE_IMPRESSIONS`, `ACTIVE_VIEW_MEASURABLE_IMPRESSIONS`, filtered with `where AD_UNIT_ID_ALL_LEVEL IN [branch id]`.
- Report B: `AD_UNIT_NAME` x `RENDERED_CREATIVE_SIZE` with `IMPRESSIONS`, `REVENUE`, same filter (this pair rejects `AD_REQUESTS`). Responsive and fluid creatives produce a long tail of one-off viewport sizes (tens of thousands of rows on a big site): set `max_rows` high, check `totalRowCount`, and treat sizes under ~1% of a unit's impressions as noise. A 1x1 render is usually header bidding or native, not a misconfigured size.
Check names with `gam_report_metadata report_type: HISTORICAL` first; if a dimension is rejected, use its suggestion.

### 4. Judge
- **Sizes**: configured (step 2) vs delivered (report B). Configured, never delivered = demand or eligibility gap. Delivered, not configured = out-of-page, size overrides or line item size overrides; investigate. Sizes siblings carry that this unit lacks; premium sizes clearing cheaper than standard ones.
- **Fill by class**: classify each unit (in-page, anchor or sticky, interstitial, out-of-page, video). Compare fill only within a class, to the class median computed now across the network (or the profile's `fill_floor`). For the median, run one network-wide unit report for the same window with no `DATE` dimension and `max_rows` high enough for every unit (check `totalRowCount`); a per-day unit report runs to tens of thousands of rows and truncates. Interstitial and out-of-page units report `UNFILLED_IMPRESSIONS` = 0: use `FILL_RATE`, never requests minus impressions.
- **Zero-demand tree** for every unit with requests but little fill:
  1. `explicitlyTargeted`? Only line items naming it can serve: by design.
  2. Frequency cap or a label that blocks demand? Intended.
  3. Within its class norm? Not a finding.
  4. Otherwise a genuine finding: check sizes, `gam_pricing_rules` covering the unit (a floor above market clears nothing; `full_inventory: true` lists every covered unit), and `gam_change_history entity_type: AD_UNIT` for the window.
- **Dead and stray units**: active units with no requests in the window (candidates to archive); `gam_suggested_ad_units` under this branch (requests for undefined codes; impressions roll up to the parent, so this is an attribution defect, not lost revenue).
- **Placements**: units in no placement can be missed by placement-targeted campaigns; placements that include inactive units.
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
