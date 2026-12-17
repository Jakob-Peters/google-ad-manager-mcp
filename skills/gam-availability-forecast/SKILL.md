---
name: gam-availability-forecast
description: Answer sellability questions with Google Ad Manager forecasts - can we sell X impressions, how much room is there in a period, how much is already sold, will these campaigns starve each other, what if we pause one. Use for "can we sell", "do we have room in November", "available impressions for this targeting", "sell-through", "inventory availability", "contention".
---

# GAM availability forecast

## Before you start
Load the profile (`./gam-profile.md`, else `~/.claude/gam-profile.md`, else a "GAM profile" block in the conversation or project instructions; ignore it if its `network_code` differs from `gam_network_info`). Use its scope and `site_mapping` to resolve sites to ad units, and its exclusions. No profile is fine here.

Forecasts are metered async jobs: resolve everything first, then run one well-scoped forecast.

## Pick the tool

| Question | Tool |
|---|---|
| Can we sell N impressions with this targeting? | `gam_forecast_availability` |
| Can we sell a share of voice (25% of the site)? | `gam_forecast_availability` with `share_pct: 25`: `share.impressions` is what it comes to. Then list the `SPONSORSHIP` line items live in the period on the same units (`gam_find_line_items`) and add up their `sharePct`: over 100% together they will not all get their share |
| How much traffic is there and how much is already sold? | `gam_traffic_data` (all sizes together; for one size use matched minus available from the availability forecast; sell-through = forecastedAssigned ÷ forecasted; a past start date returns history) |
| Will this booked guaranteed line item finish? | `gam_forecast_existing_line_item` (SPONSORSHIP / STANDARD only) |
| Will these line items starve each other / what if we pause one? | `gam_forecast_delivery` (up to 20 ids, `ignored_line_item_ids`) |
| Why does a forecast look wrong or suspiciously round? | `gam_forecast_adjustments` |
| Unreserved inventory by line item, months ahead | `gam_run_report report_type: FUTURE_SELL_THROUGH` with explicit dates, or a range such as `NEXT_MONTH` or `NEXT_3_MONTHS` |

## Steps
1. **Resolve every targeting term to ids**: sites and sections via `gam_ad_unit_tree` or `gam_find_placements`; geo via `gam_geo_lookup` (English names); key-values via `gam_targeting_keys` + `gam_targeting_values`; devices need no lookup (`device_categories` takes names: `MOBILE`, `DESKTOP`…); audiences via `gam_audience_segments`. If a term cannot be resolved, say so; do not drop it silently. A forecast is for one or more sizes: none given, use those of the format asked for (the profile's `booking_rules`, or what its slots accept: `gam_ad_unit_sizes`), or else ask which format; never pick one from habit. "Largest" or "biggest" site means by revenue unless the user says traffic: rank the last 28 complete days with one report, without the profile's non-paid campaigns, and say which ranking you used in one line. "Mobile web" or "web" is not a device: GAM's device category counts in-app traffic too, so exclude the app ad units (or target the web units) and, if that is not possible, state the caveat at the top.
2. **Run the forecast** with explicit ad units or placements. Explicitly targeted (special) units only receive line items that target them directly: targeting their parent forecasts 0 for them, so list special units by id (`gam_ad_unit_tree include_special_only: true`), but only those that are part of the product being sold, and name them: an interstitial that also accepts 300x250 inflates the number. When a forecast contradicts recent delivery (0 available where the same size delivered last month), check that before answering. Without ad units or placements the tool falls back to run-of-network and flags it in `defaults_applied`: a run-of-network number does not answer a targeted question, so say that prominently.
3. **Read the caveats**: `selfHealed` (a dropped or changed targeting term means the forecast answers a different question), `defaults_applied`, `alternativeUnitTypes` (viewable-impression forecast for vCPM deals; not available when `device_categories` is used). Match the deal: a volume is `goal_impressions` (Standard), a share is `share_pct` (Sponsorship).
4. **Contention**: `include_contending_line_items: true` shows who else wants the same inventory; for a booked set, `gam_forecast_delivery`.

## Output
Requested vs available vs matched, the share already committed (matched minus available; `reservedUnits` is your own goal, not what others booked), and a plain answer: yes, partly (how much), or no. List the resolved targeting with ids, every caveat the tool returned, and contending line items if relevant. Forecasts are estimates: give round numbers and never promise delivery.
