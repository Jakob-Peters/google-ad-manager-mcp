# GAM profile

<!-- Written by the gam-setup skill. Edit by hand or re-run setup. Blank value = the skills use the network's own history. -->

network_code:
network_name:
currency:
time_zone:
updated:

## Focus
focus:                 # open_market | direct_sold | mixed
priorities:            # ordered, e.g. revenue, price_integrity, fill, viewability, pacing

## Inventory in scope
web_display:           # yes | no
app:                   # yes | no
video:                 # yes | no
other:                 # free text, e.g. audio, CTV, DOOH
site_mapping:          # how a site maps to inventory, e.g. "one ad unit per domain under root", "SITE dimension", "key-value <key>"

## Demand in use
ad_exchange:           # yes | no
header_bidding:        # no | price_priority_line_items | yield_groups (Open Bidding / SDK mediation) | both
programmatic_direct:   # none | preferred_deals | private_auctions | programmatic_guaranteed (list all that apply)
direct_sold:           # yes | no
house:                 # yes | no
mcm:                   # none | parent | child

## Targets and alert levels (blank = judge against own history)
viewability_target:    # fraction, or a band "0.55-0.70" (below = price opportunity, above = volume opportunity)
fill_floor:            # fraction per unit class, e.g. "in_page: 0.80, anchor: 0.40"
ecpm_drop_alert:       # fraction, e.g. 0.25 = flag a 25% drop vs baseline
volume_drop_alert:     # fraction, e.g. 0.40
outage_drop:           # fraction of ad requests lost in one day that counts as a break, e.g. 0.50
pacing_tolerance:      # fraction of expected delivery below which a guaranteed item is flagged, e.g. 0.90
filler_min_cpm:        # lowest acceptable rate for non-guaranteed fixed-price line items, in network currency
min_volume:            # ignore rows below this many impressions in rankings

## Reporting
week_start:            # MONDAY | SUNDAY
comparison:            # previous_period | same_period_last_year | both
revenue_lens:          # all | exclude_house | custom (describe below)
audience:              # internal | management | publisher_facing
language:              # e.g. English

## Exclusions
ad_unit_ids:           # comma-separated ids to leave out (test units, deprecated sites)
order_ids:
order_name_patterns:   # e.g. "(test)", "house -"
advertiser_ids:

## Notes
<!-- Naming conventions, known quirks, seasonal patterns, anything the skills should know. -->
