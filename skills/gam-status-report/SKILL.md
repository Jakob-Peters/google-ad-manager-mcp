---
name: gam-status-report
description: Daily, weekly or monthly status for a Google Ad Manager network, site or advertiser - KPI header with period-over-period deltas, top movers decomposed into traffic, fill and price, demand-channel and line-item-type split, live campaigns behind pace and what changed. Use for "how did yesterday go", "weekly status", "monthly report", "compare this week to last week", "month over month", "year over year", "what moved", "numbers for the Monday meeting", and any request to summarise recent ad revenue or delivery, even when the user does not say "report".
---

# GAM status report

A status report answers three questions in order: did anything material move, why, and does anyone need to act. Most weeks the honest answer is "nothing material", and the report should say so in one line rather than inflate small moves.

## Before you start

1. **Profile.** Load `./gam-profile.md`, else `~/.claude/gam-profile.md`, else a "GAM profile" block in the conversation or project instructions. If its `network_code` differs from `gam_network_info`, ignore it and say so. No profile: flag a move when it exceeds the normal variation of the trailing 4 weeks (and at least 15%), say so in one line, and suggest the `gam-setup` skill.
2. **Turn the profile into report settings** once, and reuse them in every report call so the windows stay comparable:

| Profile field | How to apply it |
|---|---|
| Inventory in scope | in **every** report, follow-ups too, also where a step below shows its own `where`: `where INVENTORY_TYPE_NAME IN [...]`: web display = `Desktop web`, `Mobile web`; app = `Mobile app`; video = `In-stream video` |
| `ad_unit_ids` exclusions | `where AD_UNIT_ID_ALL_LEVEL NOT_IN [ids]` (drops each unit and its subtree) |
| `non_paid`, and rules in Notes | revenue of these campaigns is on paper only: subtract it (a second report per window with `CONTAINS` the marker; marker in two name fields: one more with `NOT_CONTAINS` on the first and `CONTAINS` on the other) from revenue and movers, and from the revenue in eCPM while its impressions stay in, and show both the net figure and the one GAM shows |
| `site_mapping` | level-1 units = `AD_UNIT_ID_LEVEL_1`, `AD_UNIT_NAME_LEVEL_1`; level 2 = `..._LEVEL_2`; "SITE dimension" = `SITE`. No profile: use level 1, because `SITE` is often unattributed for most of the revenue |
| `focus` | `open_market` leads with auction channels and skips campaigns; `direct_sold` leads with campaigns and pacing; `mixed` covers both |
| `header_bidding` | if it includes price-priority line items, label `Price priority` as header bidding in the demand split |
| `viewability_target` | compare current viewability to it in the KPI header |
| `ecpm_drop_alert`, `volume_drop_alert`, `min_volume` | flag thresholds and ranking cut-off; blank = trailing-baseline rule above |
| `pacing_tolerance` | flag guaranteed items delivering below this share of expected |
| `week_start`, `comparison`, `audience`, `language`, `revenue_lens` | period, comparison windows, depth and language of the output |

3. **Scope line.** One line: period, comparison, scope, lens, e.g. `Weekly status: week 49 (Mon 30 Nov - Sun 6 Dec) vs week 48 · web display · 2 test units excluded · profile applied`.

## Periods

| Ask | Current | Compare to |
|---|---|---|
| Daily | yesterday | same weekday last week, plus trailing 7-day average |
| Weekly | last complete week (`week_start`, default Monday) | previous week; same week last year if `comparison` asks |
| Monthly | last complete month | previous month (note unequal day counts); same month last year |
| Custom | the user's dates | the same number of days immediately before, weekdays aligned |

Use complete days only. Programmatic revenue for the last ~2 days can still be restated, so say so on daily reports. Build weeks from `DATE` rows if the `WEEK` dimension's anchor does not match `week_start`. A comparison is two report calls joined client-side; label both windows with dates.

## Steps

1. **KPI header**: one report by `DATE` (a report needs at least one dimension) covering both windows plus the trailing weeks you need for the baseline, metrics `AD_REQUESTS`, `IMPRESSIONS`, `REVENUE`, `FILL_RATE`, `ACTIVE_VIEW_VIEWABLE_IMPRESSIONS`, `ACTIVE_VIEW_MEASURABLE_IMPRESSIONS`. Recompute eCPM and viewability from summed parts, because averaged ratios are skewed by small rows. Show current, previous, delta, and the viewability target if the profile has one.
2. **Movers**: one report per window by the site mapping, same metrics, sorted by `REVENUE`, plus one by `DATE` x site over the trailing 4 weeks for the baseline. Rank by revenue change, then run a relative sweep so a small site with a large percentage move above `min_volume` also surfaces. For each flagged mover, split the change into requests (traffic), fill and eCPM (price): the split points at who acts (editorial, ad tech or sales). Check the trailing baseline before flagging: a drop after a spike is a return to normal. Many sites moving together is a network or market effect; report it once, not per site.
3. **Demand split**: by `DEMAND_CHANNEL_NAME` and `LINE_ITEM_TYPE_NAME`, both windows, metrics `IMPRESSIONS` and `REVENUE` only (`LINE_ITEM_TYPE_NAME` rejects `AD_REQUESTS`). Channel revenue must sum to the total; if not, say what is unattributed. Read moves by line item type: a filler swing (Bulk, Price priority used as filler, House) reflects auction depth, not lost money; a CPD eCPM move is not a price change; one guaranteed order ending is a commercial event, not a decline.
4. **Campaigns** (skip when `focus` is `open_market` and no direct demand is in use). Find the largest live direct orders with a report, not an order listing: on a busy network `gam_find_orders` returns thousands of orders oldest first. Report `ORDER_ID`, `ORDER_NAME`, `ADVERTISER_NAME` with `IMPRESSIONS`, `REVENUE` for the current window, `where LINE_ITEM_TYPE_NAME IN [Standard, Sponsorship]`, without the non-paid ones, then `gam_check_pacing order_id: <id> only_problems: true` for the top 5-6 by revenue (it also returns items that are on pace but flagged for creatives, and finished ones that fell short: neither is behind now). A second one, the same per window but sorted by `IMPRESSIONS` and with the non-paid ones included, shows orders whose impressions jumped although they earn nothing: name those too. For items ending soon, list `gam_find_line_items status: DELIVERING` (Standard and Sponsorship) and filter end dates client-side (a report cannot filter on them). Check pacing only for the ones that look behind. Flag against `pacing_tolerance`, not GAM's own BEHIND (below 95%).
5. **Changes**: the general change log fills up with creative, placement and automation edits and truncates within days, so pull `gam_change_history` for the window per entity type that can explain a mover: `AD_UNIT` for the whole window (rows carry no site: look up the few that matter with `gam_get_ad_unit`), then `ORDER` / `LINE_ITEM` only for the orders behind a flagged mover. For an unexplained drop, ask the user to check their own change log for that date: GAM does not log tag, wrapper or site changes. Attach each relevant change to the mover it explains; a move with a matching change is a known cause, not an incident.

## Output

1. Scope line and KPI table.
2. Two or three sentences on what happened. If nothing material moved, say that plainly.
3. Up to 5 flagged movers: what, the traffic / fill / price split, likely reason, evidence.
4. Demand split table; campaigns at risk; relevant changes.
5. What was left out ("3 smaller movers omitted", "app and video out of scope per profile").

Management audience (and no other in `audience`): KPI table, three sentences and the top 3 movers only. Charts, if any: KPI header first, movers as a diverging bar of change, trends as a line; keep metrics of different size on separate axes.
