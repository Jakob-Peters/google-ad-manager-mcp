---
name: gam-setup
description: Set up or update the GAM profile that tailors every other GAM skill to this Google Ad Manager network - business focus (open market, direct sold or mixed), inventory in scope (web, app, video), demand sources, targets and alert levels, reporting preferences and exclusions. Use when the user says "set up", "configure", "onboard", "personalise", "change my thresholds", "update my profile", "only look at web", "use 70% viewability", or when another GAM skill reports that no profile exists. Also use the first time someone connects the GAM MCP and asks what it can do for them.
---

# GAM setup

Build a short profile of this Google Ad Manager network so the other GAM skills focus on what this user cares about and judge with their numbers instead of generic defaults. Detect what GAM can tell you first, then ask only what it cannot: a user answers four good questions happily, twenty bad ones never.

## 1. Look for an existing profile

Check, in order: `./gam-profile.md`, `~/.claude/gam-profile.md`, a "GAM profile" block in the conversation or project instructions. If one exists and the user wants a change, show the current values for the parts they named, change only those, keep everything else, and go to step 4. A full re-detection is wasted quota when the user only wants a new threshold.

## 2. Detect

Use cheap reads first, then the few reports below. Most detection questions are "does this exist, and how much?", so request small pages (`limit` 5-20) and read the `total` field. Full listings of sites, child publishers, deals or proposals run to tens of thousands of rows on large networks and flood the context without changing the answer.

| What | How |
|---|---|
| Network code, name, currency, time zone | `gam_network_info` |
| Site structure | `gam_ad_unit_tree parent_ad_unit_id: <root id> status: ACTIVE` (the level-1 units, usually one per site or publisher; names of publishers instead of sites: open one, the sites may be level 2); `gam_sites limit: 20` for the count |
| App inventory | `gam_mobile_apps limit: 5` (any non-archived app) |
| Video inventory | `gam_ad_unit_sizes environment: VIDEO_PLAYER`, `gam_ad_rules kind: rules` |
| MCM | `gam_child_publishers limit: 5` (any child = parent) |
| Open Bidding / mediation | `gam_yield_groups` |
| Deals | `gam_private_auctions limit: 5`; `gam_find_proposals limit: 5` (read `total`) |
| Floors | `gam_pricing_rules limit: 10` (count and a few examples) |
| Non-paid campaigns | One report: last 30 complete days by `ADVERTISER_NAME`, `ORDER_NAME`, metrics `IMPRESSIONS`, `REVENUE`, `where LINE_ITEM_TYPE_NAME IN [Standard, Sponsorship]`, `sort` by `REVENUE`, `max_rows: 100`: look for a recurring marker (unpaid, bonus, barter, a short code in brackets), test campaigns, and an eCPM far above the rest (a placeholder price on a free campaign inflates revenue) |
| Demand mix | Report 1: last 30 complete days, `DEMAND_CHANNEL_NAME` x `LINE_ITEM_TYPE_NAME`, metrics `IMPRESSIONS`, `REVENUE` |
| Current levels | Report 2: same days, `INVENTORY_TYPE_NAME`, metrics `AD_REQUESTS`, `IMPRESSIONS`, `REVENUE`, `FILL_RATE`, `ACTIVE_VIEW_VIEWABLE_IMPRESSIONS`, `ACTIVE_VIEW_MEASURABLE_IMPRESSIONS` |

If a report name is rejected, use the suggestion it returns (`gam_report_metadata report_type: HISTORICAL` lists them).

**Exclusions come before levels.** Look for exclusion candidates (below) before running the two level reports: its own report comes first. No answer possible: run them unfiltered and say so in the Notes. If there are any, or possible non-paid lines, ask about them first (round 0) and run the level reports without the confirmed ones:
- Ad units: `AD_UNIT_ID_ALL_LEVEL NOT_IN` on every report.
- Non-paid: `NOT_CONTAINS` the marker on every name field that carries it (`ADVERTISER_NAME`, `ORDER_NAME`, `LINE_ITEM_NAME`; one is often not enough). GAM refuses `AD_REQUESTS` and `FILL_RATE` together with these filters, so split Report 2: impressions, revenue and viewability with both filters; requests and fill with the ad unit filter only.

Levels measured with a test unit or someone else's inventory in them lead to wrong suggestions for every target.

**Reading the demand mix.** Compute the revenue share per channel and line item type. Some types are unambiguous: Ad Exchange, Open Bidding and preferred deals are programmatic; Sponsorship and Standard are guaranteed, almost always direct sold; House earns nothing. Two are not: **Price priority** and **Bulk** are header bidding (Prebid line items) at one publisher and direct remnant or filler at the next, and the type alone does not tell which. Order names often do (`gam_find_orders search: "prebid"`, or the wrapper's name): show what you found as evidence. When they hold a meaningful share, ask (step 3). Only then propose a focus: direct share above about 70% = `direct_sold`, programmatic above about 70% = `open_market`, otherwise `mixed`. Guessing here would tilt every later report.

**Reading current levels.** Per inventory type: fill, viewability (Σviewable ÷ Σmeasurable) and eCPM (Σrevenue ÷ Σimpressions × 1000), plus each type's share of revenue. These become the "your last 30 days" hints next to each target question.

**Exclusion candidates.** Scan the level-1 units for names that are clearly not inventory: sandbox, test, demo, pixel, audience pixel, archive, deprecated. Propose them with their ids. Do not propose a unit just because it is marked special (explicitly targeted): those are often real sponsorship inventory. Then run one report by level-1 unit (30 days, `IMPRESSIONS`, `REVENUE`, sorted by `IMPRESSIONS`, `max_rows: 10`): one unit with an outsized share of impressions and far less revenue than the rest may be a partner's or someone else's inventory. Show its share and ask whether it counts as the user's own.

## 3. Ask

Ask in at most four rounds (one more when round 0 applies, one more when writes are in play) of multiple-choice questions where the client supports it, each with the detected answer marked as the suggestion and the current level shown next to every number. Offer "use my own history" wherever a number is asked: a blank target is a real answer, and it is better than a number the user picked to get through the form. Skip anything step 2 answered with certainty.

0. **What does not count** (only when step 2 found candidates, before the reports): which of the exclusion candidates (ad units, test campaigns) to leave out; whether some campaigns in GAM are not paid (bonus, barter, own promotion) and how to recognise them (a marker in the name, an advertiser, a label). Their revenue in GAM is on paper only: save the rule in `non_paid`, with the field or fields it sits in, so every later report can leave it out or show it apart.
1. **Focus and demand**: focus (open market, direct sold, mixed); priorities (revenue and eCPM, price integrity, fill, viewability, pacing); what Price priority and Bulk line items are, when they matter.
2. **Scope**: inventory in scope (web display, app, video, other), showing each one's revenue share; how a site maps to inventory (offer what the tree suggests).
3. **Targets and alert levels**: viewability target or band; fill floor per unit class; eCPM and volume drop alerts; outage drop; pacing tolerance; minimum filler rate; the smallest volume worth ranking (`min_volume`).
4. **Reporting and exclusions**: audience (internal, management, publisher facing) and language; week start and comparison if they differ from Monday and previous period; whether house campaigns count (`revenue_lens`); any further orders or advertisers to leave out.

5. **Writes**, only if the user will make changes through the write tools (`gam_write_plan` is listed, or they say so): whether writes are on and where (off, test network, production sandbox); confirmation (`client`: they approve each write in a dialog, the default; `none`: Claude asks in the chat, test network only); what to show after a write (`full`: every changed field including GAM's defaults, the default; `planned`: only the fields asked for; `none`: just the outcome); the write log (`on`, needed for undo after a restart, or `off`); an audit trail (off, a file, or an https endpoint for a shared log). Recommend the defaults and say what each choice gives up. If they will book campaigns, fill `booking_rules` too: read a few recent line items (`gam_find_line_items`, `gam_get_line_item`) for the sizes per format, targeting and defaults, and have the user confirm them.

If the user cannot answer now (for example, "just use what you find"), fill in what was detected and what the user did say, and leave everything else blank: focus (unless the mix settles it), targets, priorities, and the Exclusions fields too. List the exclusion candidates (with ids) and the other open questions in the profile's Notes so the next setup run can finish them. An exclusion hides inventory from every later report, so it needs the user's yes; a wrongly excluded unit is much harder to notice than a missing exclusion.

## 4. Save

Fill `references/profile-template.md` with the answers, leave blank anything judged from history, and set `updated` to today.

- **With file access** (Claude Code and similar): write `gam-profile.md`. Ask once where: the current project folder (one profile per project) or `~/.claude/gam-profile.md` (one per user, the default). For several networks, name it `gam-profile-<network_code>.md`.
- **Without file access** (claude.ai): print the filled profile in one code block and tell the user to paste it into their Project instructions or project knowledge, so every chat in that project applies it.
- **Write settings** live in the server's environment, not in the profile: print the `.env` lines that match the answers (`GAM_WRITE_ENABLED`, `GAM_WRITE_CONFIRM`, `GAM_WRITE_REPORT`, `GAM_WRITE_LOG`, `GAM_WRITE_AUDIT`; for a production sandbox also `GAM_WRITE_NETWORKS`, `GAM_WRITE_ALLOW_PRODUCTION`, `GAM_WRITE_SCOPE_PREFIX` and `GAM_WRITE_SCOPE_ADVERTISER`, without which production writes are refused, and `GAM_WRITE_SCOPE_AD_UNIT`, without which nothing with targeting can be booked), say they take effect when the server restarts, and never write `.env` yourself: it holds the credentials.

## 5. Confirm

End with a five-line summary: focus, scope, the targets that will be applied, what is judged from history, and where the profile lives. Say that any GAM skill now uses it and that re-running setup changes the answers.

## Rules

- Read-only: setup never changes anything in GAM, and never edits the server's `.env`.
- Never invent a target. The skills treat a number in the profile as the user's own standard, so an invented one produces alerts nobody asked for.
- Store ids for exclusions, not names: names change, ids do not. Resolve with `gam_ad_unit_tree`, `gam_find_orders`, `gam_find_advertiser`.
- Never put credentials or service account details in the profile; it may be pasted into shared project instructions.
