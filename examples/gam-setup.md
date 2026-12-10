# gam-setup

> **You:** Set up my GAM profile.

**Claude** (after reading the network: 11 cheap reads and 2 reports):

I read your network first. Last 30 complete days (3 Nov – 2 Dec):

| | Detected |
|---|---|
| Network | Northwind Media (90000001), EUR, Europe/Amsterdam |
| Structure | 14 top-level ad units, one per site; not an MCM parent |
| Inventory | Web display 94% of revenue, app 4% (6 apps), video 2% |
| Demand (revenue share) | Standard + Sponsorship 38% · Price priority 29% · Ad Exchange 21% · Preferred deals 7% · Bulk 4% · Open Bidding 1% |
| Current levels (web) | Fill 72% · viewability 68% · eCPM 2.10 |

Price priority earns 29% of revenue, and GAM can't tell whether those line items are header bidding or direct remnant, so I'll ask rather than guess.

*(Four rounds of pre-filled questions follow: focus and demand, scope, targets, reporting and exclusions.)*

```markdown
# GAM profile

network_code: 90000001
network_name: Northwind Media
currency: EUR
time_zone: Europe/Amsterdam
updated: 2026-12-03

## Focus
focus: mixed
priorities: revenue, price_integrity, pacing

## Inventory in scope
web_display: yes
app: no
video: no
site_mapping: one level-1 ad unit per site under root

## Demand in use
ad_exchange: yes
header_bidding: both            # Price priority = Prebid; Open Bidding yield groups
programmatic_direct: preferred_deals, private_auctions
direct_sold: yes
house: yes
mcm: none

## Targets and alert levels (blank = judge against own history)
viewability_target: 0.60
outage_drop: 0.50
pacing_tolerance: 0.85
ecpm_drop_alert:
volume_drop_alert:
filler_min_cpm:

## Reporting
week_start: MONDAY
comparison: previous_period
audience: internal
language: English

## Exclusions
ad_unit_ids: 90000999   # QA Sandbox

## Notes
Last 30 days at setup, web: viewability 0.68, fill 0.72, eCPM 2.10.
```

- **Focus:** mixed; revenue, price integrity and pacing first. Price priority counts as header bidding.
- **Scope:** web display only; a site is a level-1 ad unit; QA Sandbox is excluded.
- **Targets applied:** viewability at least 60%, outage at −50% requests, pacing flagged below 85% of expected.
- **Judged from your own history:** eCPM and volume drops, fill, filler rates.
- **Saved to** `~/.claude/gam-profile.md`. Every GAM skill now uses it; run setup again to change it.
