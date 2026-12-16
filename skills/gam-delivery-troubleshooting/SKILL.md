---
name: gam-delivery-troubleshooting
description: Find out why a Google Ad Manager campaign, order, line item or advertiser is not delivering or is under-pacing, rank the likely causes and say what to do next. Use for "why isn't this delivering", "campaign X is under-delivering", "is this order on track", "will it catch up", "what changed on this line item", or any pacing worry.
---

# GAM delivery troubleshooting

## Before you start
Load the profile (`./gam-profile.md`, else `~/.claude/gam-profile.md`, else a "GAM profile" block in the conversation or project instructions; ignore it if its `network_code` differs from `gam_network_info`). Use its `pacing_tolerance` to decide what counts as behind; without one, use the tool's own verdict bands. No profile is fine here: do not stop to suggest setup.

## Steps

1. **Resolve the target.** Brand or advertiser name: `gam_find_advertiser` (typo-tolerant; do not sum `matchQuality: near` results before confirming they are the same company), then `gam_find_orders advertiser_id`. Order or line item named: `gam_find_orders search` / `gam_find_line_items search`. Searching line items by name misses orders whose items have generic names; prefer the advertiser route. Never guess an id. For "which campaigns are behind" across the network, do not page `gam_find_orders` (thousands of orders, oldest first) and do not stop at the biggest orders: small campaigns with broken creatives or too-narrow targeting are the ones nobody else notices. List `gam_find_line_items status: DELIVERING line_item_type: STANDARD limit: 200`, then the same for `SPONSORSHIP`. The list does not show whether a sponsorship gets its share: check only those with a `limits` volume (shown only where one is set) or no delivery, and say the rest were not judged. Then list `INACTIVE` and `READY` for both types and keep those whose start has passed and end has not: they never started, usually for lack of creatives, and no pacing list shows them. Always filter by type: without it the list fills with header-bidding price-priority items, tens of thousands on some networks. Read `total` and page on when it is larger than the rows you got. Screen them client-side (delivered ÷ goal against elapsed share of the flight, in the goal's own unit: a viewable or click goal against viewable impressions or clicks; where the list lacks that figure, leave it to the pacing check), confirm the 10-15 with the most money short with `gam_check_pacing` (`order_id` with `only_problems: true`), and run `gam_forecast_delivery` on the confirmed ones to separate "will catch up" from "will finish short" (one faulty line item fails the whole batch: take it out and retry). Where the forecast and the recent daily rate disagree, report both. "Matters most" = expected money short at the end of the flight by the forecast (by the recent rate where there is none), paid campaigns first; the profile's `non_paid` ones are listed apart. With many behind, diagnose the top ones and say how many were only screened. Paused line items are not in these lists: say so, or list `PAUSED` and `PAUSED_INVENTORY_RELEASED` if the user asks.
2. **Diagnose.** `gam_diagnose_order order_id` for an order, `gam_diagnose_line_item line_item_id` for one item. Behind on pace with everything else OK: run `gam_diagnose_line_item` with `include_forecast: true`, which shows whether inventory is the cause. It already checks status, flight, order approval, creatives, targeting, pacing and recent changes; the order version covers the order state, pacing, creatives and recent changes only. Read the verdict and the evidence it ships.
   - `contradictions` = a check failed but the item is still serving: never escalate as broken.
   - `checks_skipped` = not checked: say so, never imply it passed.
   - `missingCreatives` is normal for PREFERRED_DEAL, AD_EXCHANGE, ADSENSE and CLICK_TRACKING. Programmatic guaranteed deals are listed as STANDARD or SPONSORSHIP, so on those check first whether the order is programmatic.
   - HEALTHY on a zero-delivering non-guaranteed item is the answer: the cause is on the buyer side (no bids, budget, buyer paused).
3. **Follow up only on what was flagged**:

| Flag | Next call |
|---|---|
| Creatives | `gam_line_item_creatives` (which creative delivers; size or approval gaps; `preview_site_url` for a preview link) |
| Delivery settings | The diagnosis names caps, day parts, limits and roadblocking that can hold it back; all settings are in `gam_get_line_item` `deliverySettings`. A reached limit means it is done, not broken |
| Pacing | `gam_check_pacing` (7-day series ending yesterday; `recentPerDay` below `neededPerDay` = it will not catch up at this rate); `gam_forecast_delivery` with the at-risk line item ids to see whether it will catch up |
| Inventory contention | `gam_forecast_existing_line_item` (guaranteed types only); `gam_forecast_delivery ignored_line_item_ids` to test "what if we pause that one". Low `matchedUnits` = targeting too narrow or too little traffic; high `matchedUnits` with a low prediction = competition. The same competitor in several forecasts: inspect it (`gam_get_line_item`, `gam_change_history`, today's volume by `HOUR`), it may be a mistake such as a test campaign gone live; report that first |
| Recent change | `gam_change_history entity_type: LINE_ITEM` or `ORDER`, both dates set; it records that an entity changed, not which field. Empty: the change may be outside GAM (tag, wrapper, site); ask the user to check their own change log for that date |
| Advertiser blocked | `gam_companies` (credit status BLOCKED stops serving; INACTIVE, ON_HOLD and STOP only keep new line items from being activated); competitive exclusion labels via `gam_labels` |
| Deal not spending | `gam_private_auctions include_deals: true` (deal status, floor), `gam_pricing_rules` (a floor above the deal price) |
| Targeting too narrow | `gam_forecast_availability` with the line item's targeting resolved to ids |

4. **Pacing reading.** AHEAD at or above 105%, ON_PACE 95-105%, BEHIND 80-95%, AT_RISK below 80% (or the profile's `pacing_tolerance`). A Sponsorship goal is a share of voice (`sharePct: 25` = a quarter of the available impressions), never a volume; a volume limit next to it is in `limits`. `NO_GOAL` is expected for non-guaranteed items. DELIVERING with seven zero days in the series is buyer-side: confirm with diagnose.

## Output
Verdict in one line, then the likely causes ranked with the evidence for each, then the next action and who owns it (trafficker, sales, buyer, creative agency). List skipped checks. For an order, a table of its line items with verdict, delivered vs expected, and the cause per row; only problem rows unless asked.
