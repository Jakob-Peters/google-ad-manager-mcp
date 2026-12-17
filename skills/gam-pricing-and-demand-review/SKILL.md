---
name: gam-pricing-and-demand-review
description: Review who buys the inventory in Google Ad Manager and at what price - demand channel and line item type mix, open-market share, deals and private auctions, header bidding and yield groups, pricing rules and floors, filler and booked rates, and whether anything is sold cheap by accident. Use for "check our floors", "demand mix", "are we selling too cheap", "deal performance", "pricing rules review", "who are our top buyers".
---

# GAM pricing and demand review

## Before you start

1. **Profile.** Load `./gam-profile.md`, else `~/.claude/gam-profile.md`, else a "GAM profile" block in the conversation or project instructions; ignore it if its `network_code` differs from `gam_network_info`. Use `focus`, `non_paid`, demand in use, `filler_min_cpm`, `min_volume`, exclusions, revenue lens. No profile: compare against the network's own history and say so in one line; suggest `gam-setup`.
**Profile to report settings** (reuse in every report call so windows and peers stay comparable):
- Inventory in scope, in **every** report, follow-ups too, also where a step below shows its own `where`: `where INVENTORY_TYPE_NAME IN [...]` (web display = `Desktop web`, `Mobile web`; app = `Mobile app`; video = `In-stream video`).
- Exclusions: `where AD_UNIT_ID_ALL_LEVEL NOT_IN [ad_unit_ids]`.
- Site grouping: the profile's `site_mapping`; without one, level-1 ad units (`AD_UNIT_ID_LEVEL_1`, `AD_UNIT_NAME_LEVEL_1`). GAM's `SITE` dimension is often unattributed for direct and header-bidding traffic, so it undercounts.
- Every report needs at least one dimension; use `sort` for every ranking (`totals` cover the whole report whatever `max_rows` is).

2. **Scope line.** One line: scope (network or site), window (default last 28 complete days), lens.

Lead with what the profile's `focus` cares about: `open_market` leads with auction mix, floors and buyers; `direct_sold` leads with booked rates, guaranteed displacement and deals; `mixed` covers both briefly.

## Steps

### 1. Mix
Report by `DEMAND_CHANNEL_NAME` x `LINE_ITEM_TYPE_NAME` (add the site grouping if per-site), metrics `IMPRESSIONS`, `REVENUE` only (`LINE_ITEM_TYPE_NAME` rejects `AD_REQUESTS`). Leave `non_paid` campaigns out with `NOT_CONTAINS` on every name field that carries the marker. Revenue share, impression share and eCPM (recomputed) per row. Channel revenue must sum to the total. Compare to the previous matched window.

Reading by type:
- Guaranteed (SPONSORSHIP, STANDARD): a volume move is real. Booked below the auction price of the same inventory = real displacement cost.
- Non-guaranteed fixed price (NETWORK, BULK, PRICE_PRIORITY): wins only when nothing bid higher. More filler volume = a weaker auction; less = stronger demand. Never value it as lost revenue: rank filler by its price against `filler_min_cpm`, apart from the booked lines.
- HOUSE: zero-revenue volume is expected; report as share, informationally.
- CPD: eCPM falls as delivery rises; exclude from the price bands in step 4, not from the typing-error check (use `AVERAGE_ECPM_WITHOUT_CPD` where needed).

### 2. Floors and pricing rules
`gam_pricing_rules` (active), with `full_inventory: true` and `search` (one rule at a time) when checking whether specific units are covered. What each rule earns: report by `PRICING_RULE_NAME` with `AD_EXCHANGE_IMPRESSIONS`, `AD_EXCHANGE_REVENUE`; its eCPM against the rule's floor is the best evidence here. Add `BUYER_NETWORK_NAME` to see which buyers average near or below a floor (an average, not single bids). Both cover Ad Exchange only: they say nothing about floors on header-bidding key-values. Only a `FLOOR` is a minimum: a target or Google-optimised price is not, so a rule named "block" needs a very high floor to block anything. Note: rules without inventory targeting apply network-wide; what narrows each rule (`otherTargeting`: key-values and devices by name; check they match what the rule's name says, a "desktop" rule that also targets smartphones); rules that overlap; floors far above the realised eCPM of the inventory they cover (clear little) or far below (no protection). `gam_yield_groups`: stale manual CPM overrides cap a partner silently; an empty format list is not "all formats".

### 3. Deals and buyers
`gam_private_auctions include_deals: true` (50 auctions by default: raise `limit` or page until `total` is covered): deal status, floor, `publisherFloorExempt` (bypasses pricing rules). Report by `DEAL_NAME`, `DEAL_BUYER_NAME` with `IMPRESSIONS`, `REVENUE`; bid metrics (`DEALS_BIDS`, `DEALS_WIN_RATE`) do not combine with those, so run them as a second report by `DEAL_NAME`. Preferred deals are not in there, and there can be thousands: take the largest from a report by `LINE_ITEM_ID`, `DEAL_NAME` `where LINE_ITEM_TYPE_NAME IN [Preferred deal]`, sorted by `REVENUE`; `gam_get_line_item` gives their rate and status, and `gam_find_proposals` the proposals behind them, plus programmatic guaranteed still in negotiation. Resolve buyer ids with `gam_programmatic_buyers`. If the user transacts deals outside GAM, a drop here may be migration, not lost demand: say so.

### 4. Price integrity (nobody sells cheap by accident)
- Booked rates: report by `ORDER_NAME`, `LINE_ITEM_TYPE_NAME`, `LINE_ITEM_COST_TYPE_NAME`, `LINE_ITEM_COST_PER_UNIT`, `LINE_ITEM_CURRENCY_CODE`, `RENDERED_CREATIVE_SIZE` with `IMPRESSIONS`, `REVENUE`, `where LINE_ITEM_TYPE_NAME IN [Standard, Sponsorship, Network, Bulk, Price priority]` and `having REVENUE` above a small amount (about 500 in a 28-day window) so the result is the money that matters, not thousands of tiny rows. Do not filter on impressions: the rows with a mistyped rate are usually the ones with few; `sort` by `REVENUE`, and leave non-paid campaigns out with `NOT_CONTAINS` the marker. The rate is in the line item's own currency, `REVENUE` in the network's: compare on revenue per thousand impressions. Always split by size first: a blended order across sizes cannot be compared to one reference. If the profile marks Price priority as header bidding, leave it out here: its "rate" is a bid-price bucket, not a booked price.
- Reference: the user's rate card if supplied in the profile notes; else the realised auction eCPM of the same size and inventory; else the pricing-rule floor, if the rule covers that inventory for everyone (one that targets header-bidding key-values says nothing about a direct line). A CPC line has no booked CPM: its eCPM follows the click rate, so judge it over the whole period and name the CPC. For the auction reference, run one report by `RENDERED_CREATIVE_SIZE` with `where RENDERED_CREATIVE_SIZE IN [the booked sizes]` and `LINE_ITEM_TYPE_NAME IN [Ad Exchange]` (add `Price priority` if it is header bidding; display header bidding often reports as 1x1, then it gives no price per size and Ad Exchange is the only reference): an unfiltered size report runs to tens of thousands of fluid and responsive sizes. Where the auction has almost no volume for a size (high-impact formats), use the floor and the deal prices for that format instead, and say so.
- **Rates that look like a typing error**: list booked rates far above the rest of the same type and size (about ten times the median, or a CPM in the thousands; for CPD, a day rate that comes out at an eCPM in the hundreds or more) with the revenue they add, as a question: "Is this correct?" Often it is a placeholder, a total typed as a CPM, or a non-paid campaign. Ask the same about names that say unpaid ("free", "bonus", "not to be invoiced", in the user's language) but lack the profile's marker. Say how much of the period's revenue rests on them, and leave them out of averages until the user answers.
- Filler rates below `filler_min_cpm` (or below the covering floor) are listed.
- Three neutral bands: at or above reference; below reference but above floor; well below floor. Never "wrong", "violation" or "too cheap". Always allow that a rate may be intentional (bundles, make-goods, launches). Rank by money at stake.

### 5. Optional extras (only if asked)
- High-paying auction advertisers not booked direct: `CLASSIFIED_ADVERTISER_NAME` where `DEMAND_CHANNEL_NAME` is Ad Exchange, ranked by eCPM above `min_volume`, minus advertisers with direct orders (`gam_find_advertiser`). Naming differs between systems; say it is approximate.
- Identity gap by browser: `BROWSER_CATEGORY_NAME` eCPM vs the top browser. It is a ceiling on the addressable gap, not recoverable revenue.

## Output
Header, mix table with deltas, floors and yield group notes, deals table, price-integrity table in three bands, ranked findings (evidence tag, owner: ad ops, sales, programmatic), and what was left out.
