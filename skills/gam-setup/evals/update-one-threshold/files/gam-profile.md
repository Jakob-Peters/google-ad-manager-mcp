# GAM profile

network_code:
network_name: Example Media
currency: EUR
time_zone: Europe/Amsterdam
updated: 2026-01-15

## Focus
focus: mixed
priorities: revenue, pacing

## Inventory in scope
web_display: yes
app: yes
video: no
other:
site_mapping: one ad unit per domain under root

## Demand in use
ad_exchange: yes
header_bidding: price_priority_line_items
programmatic_direct: preferred_deals
direct_sold: yes
house: yes
mcm: none

## Targets and alert levels (blank = judge against own history)
viewability_target: 0.60
fill_floor:
ecpm_drop_alert: 0.25
volume_drop_alert:
outage_drop: 0.50
pacing_tolerance: 0.80
filler_min_cpm: 0.50
min_volume: 1000

## Reporting
week_start: MONDAY
comparison: previous_period
revenue_lens: exclude_house
audience: management
language: English

## Exclusions
ad_unit_ids: 1234567890
order_ids:
order_name_patterns: (test)
advertiser_ids:

## Notes
Sports sites peak on weekends.
