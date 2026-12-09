---
name: gam-breakage-check
description: Detect outages and slow drift in Google Ad Manager - broken tags, sites or ad units going dark, demand channels collapsing, viewability or price jumps that signal measurement problems, and gradual week-over-week erosion. Use for "is anything broken", "did something break yesterday", "health check", "weekly drift check", "revenue dropped suddenly", "a site looks dead", "Ad Exchange is gone", or as a scheduled daily or weekly check, even when the user only says something "looks off".
---

# GAM breakage and drift check

The job is to tell a broken setup apart from a normal bad day. A tag failure costs money every hour it goes unnoticed, while a false alarm teaches people to ignore the check, so lead with what is broken, prove it with more than one signal, and say plainly when nothing is.

## Before you start

1. **Profile.** Load `./gam-profile.md`, else `~/.claude/gam-profile.md`, else a "GAM profile" block in the conversation or project instructions; ignore it if its `network_code` differs from `gam_network_info`. No profile: use the defaults in the detector table, say so in one line, and suggest the `gam-setup` skill.
2. **Report settings from the profile**, reused in every call so days stay comparable:
   - Inventory in scope: `where INVENTORY_TYPE_NAME IN [...]` (web display = `Desktop web`, `Mobile web`; app = `Mobile app`; video = `In-stream video`).
   - Exclusions: `where AD_UNIT_ID_ALL_LEVEL NOT_IN [ad_unit_ids]`.
   - Site grouping: the profile's `site_mapping`; with no profile, level-1 ad units (`AD_UNIT_ID_LEVEL_1`, `AD_UNIT_NAME_LEVEL_1`), because GAM's `SITE` dimension is often unattributed for most traffic.
   - Thresholds: `outage_drop`, `volume_drop_alert`, `ecpm_drop_alert`, `min_volume`.
3. **Mode.** Break check (default, daily: yesterday vs the same weekday last week and the trailing 7-day average) or drift check (weekly: the last 8 complete weeks). Say which in one line.

GAM has no alert API. To run this on a schedule, use the client's scheduler (for example a scheduled Claude task) with the prompt "run the GAM breakage check".

## Break check

Three reports, complete days only, last 15 days, with the settings above:
- **A** by `DATE` x site grouping, metrics `AD_REQUESTS`, `IMPRESSIONS`, `REVENUE`, `ACTIVE_VIEW_VIEWABLE_IMPRESSIONS`, `ACTIVE_VIEW_MEASURABLE_IMPRESSIONS`.
- **B** by `DATE` x `DEMAND_CHANNEL_NAME`, metrics `AD_REQUESTS`, `IMPRESSIONS`, `REVENUE`.
- **C** two single-day unit reports, yesterday and the same weekday last week: `AD_UNIT_ID_LEVEL_1`, `AD_UNIT_ID`, `AD_UNIT_NAME`, no `DATE`, same metrics, `max_rows` high enough for every unit (check `totalRowCount`). One day per report keeps it to a few thousand rows, where a 15-day unit report runs to tens of thousands and truncates. It still catches the break a site total hides: one format or unit going dark while the rest of the site holds.

| # | Detector | Default (profile overrides) |
|---|---|---|
| 1 | A site's ad requests fall vs baseline | -50% (`outage_drop`) |
| 2 | A unit, or a site's count of active units (above `min_volume`), falls in report C | -50% vs the same weekday last week |
| 3 | A demand channel's revenue collapses while others hold | -70% |
| 4 | Viewability jumps while volume falls | +10 pp with impressions -25% |
| 5 | Revenue or impressions fall while requests hold | `volume_drop_alert` / `ecpm_drop_alert`, else -40% / -25% |

Compare yesterday with both the same weekday last week and the trailing 7-day average; a drop against only one of them is usually a weekday or holiday pattern.

**Reading the signals**
- **Volume collapses while eCPM and viewability rise** = instrumentation, not performance: the surviving impressions are the better-quality subset. Treat it as a tag failure.
- **One detector** firing warrants a look. **Two or more on the same site** = tag failure until proven otherwise.
- **Footprint test** (report C): a technical failure leaves a sharp, uneven footprint (independently tagged units keep their volume, the rest drop to near zero). Real traffic loss scales every unit down together. Recovery reads the same in reverse.
- **Requests vs impressions**: requests down = traffic or tagging. Requests stable, impressions down = demand, floors or eligibility.
- **Channel collapse**: Ad Exchange near zero network-wide points at the account, MCM or ads.txt (`gam_ads_txt_diagnostics`, `gam_child_publishers`). One header-bidding partner gone points at its integration. Direct demand gone on one site while programmatic holds points at placement or targeting membership (`gam_find_placements`).
- **Renames**: a site or unit that was renamed or re-coded shows as one dying and another appearing. Check `gam_suggested_ad_units` and `gam_change_history entity_type: AD_UNIT` before calling it a break.
- Never alert on non-guaranteed filler volume on its own; it rises and falls with auction depth, so its only useful signal is price.

**Explain and quantify**
- Changes: `gam_change_history` for the break date, per entity type (`AD_UNIT`, `NETWORK`, then `PLACEMENT` or `ORDER` if the reading points there). The unfiltered log fills with automation edits and truncates within days.
- Loss: baseline revenue per day (median of the last 7 healthy days) minus current = loss per day, and since when.

## Drift check

Eight complete weeks by `WEEK` (check its anchor matches `week_start`; otherwise build weeks from `DATE`), by site grouping and by demand channel. A 3% weekly slide never crosses a daily threshold, which is why this check exists.
- Build the comparison base first: sites present in all 8 weeks only, with one-off outliers set aside (a flat-fee booking, an implausible eCPM). A publisher that joined mid-period, or one mis-entered rate, can move the network total more than any real drift and hide it.
- Flag a cumulative move of 10% or more over the 8 weeks that this base did not make. State the base's own move next to each finding.
- A step change (near zero overnight and staying there) inside a drift window is an incident, not a trend: run the footprint reading on it and report it at the top.
- Viewability: split any change into rate (units getting better or worse) vs mix (traffic shifting between units).
- Unit population: units that appeared or disappeared week over week.
- Channel share creep: one channel steadily taking or losing share.

## Output

Lead with "No breaks found" and the checks run when that is the case; it is the most common and most useful answer. Otherwise ranked findings: what broke, since when, detectors fired, footprint, loss per day, likely cause, who checks (ad ops, ad tech, the publisher's developers, a demand partner). Drift findings come separately, labelled as trends, not incidents. End with what was out of scope (per profile) and any check that could not run.
