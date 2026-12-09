# GAM profile

network_code:
network_name:
currency:
time_zone:
updated: 2026-12-09

## Focus
focus: mixed
priorities: revenue, price_integrity, pacing

## Inventory in scope
web_display: yes
app: no
video: no
other:
site_mapping: one level-1 ad unit per publisher under root; domains below it

## Demand in use
ad_exchange: yes
header_bidding: both            # Price priority line items = Prebid; Open Bidding yield groups
programmatic_direct: preferred_deals, private_auctions, programmatic_guaranteed
direct_sold: yes
house: yes
mcm: parent

## Targets and alert levels (blank = judge against own history)
viewability_target: 0.65
fill_floor:
ecpm_drop_alert:
volume_drop_alert:
outage_drop: 0.50
pacing_tolerance: 0.80
filler_min_cpm:
min_volume:

## Reporting
week_start: MONDAY
comparison: previous_period
revenue_lens: all
audience: internal
language: English

## Exclusions
ad_unit_ids:
order_ids:
order_name_patterns:
advertiser_ids:

## Notes
Price priority line items are header bidding (open market), not direct remnant.
