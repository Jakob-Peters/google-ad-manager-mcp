---
name: gam-pricing-and-demand-review
description: Review who buys the inventory in Google Ad Manager and at what price - demand channel and line item type mix, open-market share, deals and private auctions, header bidding and yield groups, pricing rules and floors, filler and booked rates, and whether anything is sold cheap by accident. Use for "check our floors", "demand mix", "are we selling too cheap", "deal performance", "pricing rules review", "who are our top buyers".
---

# GAM pricing and demand review

## Before you start

1. **Profile.** Load `./gam-profile.md`, else `~/.claude/gam-profile.md`, else a "GAM profile" block in the conversation or project instructions; ignore it if its `network_code` differs from `gam_network_info`. Use `focus`, demand in use, `filler_min_cpm`, `min_volume`, exclusions, revenue lens. No profile: compare against the network's own history and say so in one line; suggest `gam-setup`.
**Profile to report settings** (reuse in every report call so windows and peers stay comparable):
- Inventory in scope: `where INVENTORY_TYPE_NAME IN [...]` (web display = `Desktop web`, `Mobile web`; app = `Mobile app`; video = `In-stream video`).
- Exclusions: `where AD_UNIT_ID_ALL_LEVEL NOT_IN [ad_unit_ids]`.
- Site grouping: the profile's `site_mapping`; without one, level-1 ad units (`AD_UNIT_ID_LEVEL_1`, `AD_UNIT_NAME_LEVEL_1`). GAM's `SITE` dimension is often unattributed for direct and header-bidding traffic, so it undercounts.
- Every report needs at least one dimension; check `totalRowCount` and raise `max_rows` rather than reading a truncated page.

2. **Scope line.** One line: scope (network or site), window (default last 28 complete days), lens.

Lead with what the profile's `focus` cares about: `open_market` leads with auction mix, floors and buyers; `direct_sold` leads with booked rates, guaranteed displacement and deals; `mixed` covers both briefly.

## Steps

### 1. Mix
Report by `DEMAND_CHANNEL_NAME` x `LINE_ITEM_TYPE_NAME` (add the site grouping if per-site), metrics `IMPRESSIONS`, `REVENUE` only (this pair rejects `AD_REQUESTS` and `DATE`). Revenue share, impression share and eCPM (recomputed) per row. Channel revenue must sum to the total. Compare to the previous matched window.

Reading by type:
- Guaranteed (SPONSORSHIP, STANDARD): a volume move is real. Booked below the auction price of the same inventory = real displacement cost.
- Non-guaranteed fixed price (NETWORK, BULK, PRICE_PRIORITY): wins only when nothing bid higher. More filler volume = a weaker auction; less = stronger demand. Never value it as lost revenue.
- HOUSE: zero-revenue volume is expected; report as share, informationally.
- CPD: eCPM falls as delivery rises; exclude from price comparisons (use `AVERAGE_ECPM_WITHOUT_CPD` where needed).

### 2. Floors and pricing rules
`gam_pricing_rules` (active), with `full_inventory: true` when checking whether specific units are covered. Note: rules without inventory targeting apply network-wide; rules that overlap; floors far above the realised eCPM of the inventory they cover (clear little) or far below (no protection). `gam_yield_groups`: stale manual CPM overrides cap a partner silently; an empty format list is not "all formats".

### 3. Deals and buyers
`gam_private_auctions include_deals: true`: deal status, floor, `publisherFloorExempt` (bypasses pricing rules). Report by `DEAL_NAME`, `DEAL_BUYER_NAME` with `IMPRESSIONS`, `REVENUE`; bid metrics (`DEALS_BIDS`, `DEALS_WIN_RATE`) do not combine with those, so run them as a second report by `DEAL_NAME`. `gam_find_proposals` for programmatic guaranteed in negotiation. Resolve buyer ids with `gam_programmatic_buyers`. If the user transacts deals outside GAM, a drop here may be migration, not lost demand: say so.

### 4. Price integrity (nobody sells cheap by accident)
- Booked rates: report by `ORDER_NAME`, `LINE_ITEM_TYPE_NAME`, `LINE_ITEM_COST_TYPE_NAME`, `LINE_ITEM_COST_PER_UNIT`, `RENDERED_CREATIVE_SIZE` with `IMPRESSIONS`, `REVENUE`, `where LINE_ITEM_TYPE_NAME IN [Standard, Sponsorship, Bulk, Price priority]` and `having IMPRESSIONS` above `min_volume` (or a sensible floor) so the result is the money that matters, not thousands of tiny rows. Always split by size first: a blended order across sizes cannot be compared to one reference. If the profile marks Price priority as header bidding, leave it out here: its "rate" is a bid-price bucket, not a booked price.
- Reference: the user's rate card if supplied in the profile notes; else the realised auction eCPM of the same size and inventory; else the pricing-rule floor. For the auction reference, run one report by `RENDERED_CREATIVE_SIZE` with `where RENDERED_CREATIVE_SIZE IN [the booked sizes]` and `DEMAND_CHANNEL_NAME IN [Ad Exchange]` (plus the price-priority types if they are header bidding): an unfiltered size report runs to tens of thousands of fluid and responsive sizes. Where the auction has almost no volume for a size (high-impact formats), use the floor and the deal prices for that format instead, and say so.
- Filler rates below `filler_min_cpm` (or below the covering floor) are listed.
- Three neutral bands: at or above reference; below reference but above floor; well below floor. Never "wrong", "violation" or "too cheap". Always allow that a rate may be intentional (bundles, make-goods, launches). Rank by money at stake.

### 5. Optional extras (only if asked or Full depth)
- High-paying auction advertisers not booked direct: `CLASSIFIED_ADVERTISER_NAME` where `DEMAND_CHANNEL_NAME` is Ad Exchange, ranked by eCPM above `min_volume`, minus advertisers with direct orders (`gam_find_advertiser`). Naming differs between systems; say it is approximate.
- Identity gap by browser: `BROWSER_CATEGORY_NAME` eCPM vs the top browser. It is a ceiling on the addressable gap, not recoverable revenue.

## Output
Header, mix table with deltas, floors and yield group notes, deals table, price-integrity table in three bands, ranked findings (evidence tag, owner: ad ops, sales, programmatic), and what was left out.
