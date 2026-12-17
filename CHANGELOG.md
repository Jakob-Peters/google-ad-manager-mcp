# Changelog

Changes to the tools, their inputs and outputs, and their behaviour.

## 1.4.0 — 2026-12-17

### Changed
- `gam_change_history`, the recent changes in `gam_diagnose_line_item` and `gam_diagnose_order`, and the team lookups in `gam_users` read the REST API; they used SOAP. Inputs are the same, and so are the fields, except those named below. Still on SOAP, because REST cannot do it yet: `gam_pql_query`, `gam_ads_txt_diagnostics`, and forecasts and traffic data for device categories.
- `gam_change_history` gives `entityName` for every type GAM can name (orders, creatives, companies, users and more); it was line items, ad units and placements only. Large pages take longer because of it.
- `gam_users` with `team_id` finds every member; it stopped at 500. `teamIdsTruncated` and `teamMembersTruncated` are gone, since nothing is cut any more.
- `gam_diagnose_line_item`: a line item that has not started yet is `HEALTHY` when nothing else is wrong; it was `IMPAIRED`. The start date is in the `flight_window` check, no longer in `likely_causes`.
- Order `retract` is refused in the plan unless the order is pending approval, `disapprove` on an approved order is too, and so is undoing an `approve`: GAM allows none of them, so they failed only when applied. To change an approved order, update it directly.
- The plan and the confirmation dialog show the options of an action, such as `allowOverbook`, as a warning; they were sent without being shown.
- `gam_write_log` says when the log is off and so holds only what was done since the server started.
- Skills: corrections after a full run of all 11. Among them: orders are edited while approved, preferred deals are priced from their line items, changes to ad units are matched by id, inactive units in placements are found, and setup suggests `mixed` unless one side has about 70% of revenue.

### Fixed
- `gam_sites` finds a site by its whole domain. GAM's filter does not match across a dot, so `example.com` returned nothing and the answer said the site was not registered.
- `gam_diagnose_order` names running line items behind pace also when others finished below goal.
- `gam_diagnose_line_item`: a shortage of inventory is no longer called contradicted because some impressions were delivered; flight dates are days in network time (were UTC timestamps); a line item that never delivered says so, not "unknown".
- **Security:** ids inside a batch were not checked, so a crafted id could put made-up lines in the confirmation dialog above the real change. Every plan now refuses anything that is not an id. The network check was not affected.
- `gam_write_plan` takes ad review center ids (`<ca-pub code>/<ad id>`), as documented; outside a batch they were refused.
- The plan for resuming a paused line item shows `READY` as the new status; it showed `DRAFT`.

## 1.3.0 — 2026-12-17

### Added
- Names next to ids: the plan `summary`, the confirmation dialog and the change report show `"Acme" (ID: 123)` instead of `networks/…/companies/123`, for every object GAM can name. `diff`, the stored log and undo keep the raw resource names. A name that cannot be read leaves the resource name as it was.
- `gam_write_apply` returns `objects`: every object the write touched, with its resource name, its name and id (`object`, when GAM can name it) and its change id. After a batch, the new ids had to be looked up in the log.
- `gam_write_log`: `object` (only entries about one object, by id, resource name or part of its name) and `full`.
- With `GAM_WRITE_LOG=off`, the plan and the dialog say that undo is possible only until the server stops (not for a delete, which cannot be undone).

### Changed
- `gam_write_log` returns short rows by default: what was done, to which object, the `diff` (for a create or a batch only the field names, as `fields`) and `verified`. `before`, `after`, `draft`, `report`, `changes`, `calls`, `warnings` and `verification` come with `full: true`. `total` counts every matching entry (it was the number of rows returned), and `truncated` says when older ones were left out.
- REST catalog pinned to revision **20261215**: the report dimensions `DEVICE` and `DEVICE_NAME` are no longer deprecated; the Cloud Media CDN security policy is.
- Skills: frequency cap and geo shapes and a one-dialog creative swap (`gam-campaign-changes`), "all inventory" (`gam-booking`), undoing edits to an object created the same day and reports the server does not return (`gam-write-change`), the inventory filter on every report (the review, audit, breakage and status skills), paid revenue and quick looks (`gam-domain-audit`), buyers against floors (`gam-pricing-and-demand-review`), the pacing tolerance (`gam-status-report`).

### Fixed
- After a batch, the answer said to undo it with the batch's own id, which is refused. It now says to use each change id, the last one first.
- A batch whose first write was half applied, or got no answer from GAM, is logged as `partial`. It was logged as `failed`, and the answer said nothing had changed.
- The log entry of an undone booking lists its line items.
- `gam-campaign-changes` said that adding a place keeps the existing ones. The list is replaced, so the skill now sends the current places too.

## 1.2.1 — 2026-12-16

### Security
- **A write stays on the network it was planned for.** In 1.0.0 to 1.2.0 a creative attachment planned on the test network could name a line item of the production network, and the request went there: past the production switch, the network list and the production sandbox. The dialog said the test network and showed the real line item only in a field row. Plans now refuse any field that names another network, and the client refuses every request whose path is on another network than the one that was checked. Update if you use the write tools.
- `zod` 4.6.7 fixes a memory exhaustion advisory. `vitest` 5 clears the advisories in the development tools; `npm audit` reports none.

### Changed
- An unknown field inside a nested input (a `where`, `having` or `sort` entry, a key-value criterion, a frequency cap) is refused by name. It was dropped silently, so a misspelled `operator` fell back to the default.
- Validation messages are worded differently (zod 4).
- Faster: placement names in the change history and goals in the delivery forecast are looked up in one request, the ad unit tree reads only the fields it uses, and a line item diagnosis runs its checks side by side.

### Fixed
- A booking that GAM did not answer is logged as `unknown`, so undoing it says to look in GAM first. It was logged as failed, and an undo said nothing had been created. If the clean-up of a failed booking fails too, the undo names what may be left.
- The "order name is taken" message gives the real delivered impressions (it always said 0).
- `gam_forecast_availability` and `gam_traffic_data` accept audience segment ids ending in `~direct` or `~global`.
- `gam_diagnose_order` keeps both notes when checks were skipped and the list of problem line items was cut.
- `gam_get_line_item` counts all attached creatives (it stopped at 200), and sizes without a width, such as fluid, no longer show as `undefinedxundefined`.
- The warning before an order is deleted names all of its line items (it stopped at 100).

## 1.2.0 — 2026-12-16

### Added
- **Reports can be sorted** (`gam_run_report` `sort`, applied by GAM), and every report is read in full (up to 100,000 rows) whatever `max_rows` is: `totals`, `having` and `flagged_only` cover the whole report, and an unsorted cut says it is not a ranking.
- **Line item delivery settings**: `gam_get_line_item` returns `deliverySettings` (delivery rate, creative rotation, display creatives, limits, frequency caps, day parts, date ranges, auto extension, contracted units, custom pacing, budget, discount). `gam_diagnose_line_item` names the ones that hold delivery back.
- `gam_forecast_availability` forecasts a share of voice (`share_pct`) and says how many impressions it comes to.
- `gam_check_pacing` shows `neededPerDay` next to `recentPerDay`.
- `gam_pricing_rules` names the key-values, devices and platforms a rule targets.
- `gam_find_line_items` shows each line item's `sizes`, and the `limits` set next to a share.
- Plans refuse a targeted place that lies inside another targeted one (GAM drops it silently) or that GAM cannot target, and name it.
- gam-booking: house sizes per format from the GAM profile or recent line items, a working video line item, postal codes, late and follow-up IOs.
- Plans refuse a share-of-voice goal above 100, an automatic extension over 7 days and a limit on a CPD line item, and say why.
- Skills: setup settles exclusions and non-paid campaigns before it measures levels; the breakage check asks the user to look in their own change log before it calls a drop an outage; the pricing review asks about rates that look like typing errors; booking lists every delivery setting and says how to split a budget or volume over geos, sizes and prices.

### Changed
- `gam_geo_lookup` always reads GAM's own list. The bundled file for Denmark, Sweden and Norway is gone: it was out of date, and its partial matches could hide the right place elsewhere. The `live` input, `source` and `canonical` are removed; every row has `targetable` and `parentGeoIds`.
- Reports return `DATE` and `WEEK` as `2026-11-23` (was `20261123`) and `MONTH_YEAR` as `2026-11` (was `1522`, months since 1900).
- The goal of a SPONSORSHIP, NETWORK or HOUSE line item is returned as `sharePct` and `shareOf` instead of `units`, which read as "100 impressions" (`goalSharePct` in `gam_diagnose_order`).
- `gam_get_line_item`: `deliveryRateType` is now `deliverySettings.deliveryRate`, and `frequencyCaps` is `deliverySettings.frequencyCaps` (left out when there are none).
- `gam_pricing_rules`, under `otherTargeting`: `customTargeting` is now `keyValues`, `technologyTargeting.deviceCategoryTargeting` is `devices` and `requestPlatformTargeting` is `platforms`.
- A parameter a tool does not know is refused. It was dropped silently, so a report with a misspelled `where` returned unfiltered numbers.
- Lists that continue with `page_token` no longer return `offset` and `nextOffset`, which those tools do not accept.
- Dependencies updated for security, among them the MCP SDK (1.32.2: token audience checks, request size limits).
- README: REST is generally available, and Google shuts SOAP down on 1 March 2028. New: [ROADMAP.md](ROADMAP.md).

### Fixed
- `gam_geo_lookup` puts exact names first ("Essen" started with Hessen) and finds names written with accents (São Paulo, Zürich, Næstved).
- The 7-day delivery series was missing on lifetime-goal line items: GAM leaves it out, so `gam_check_pacing` and `gam_diagnose_line_item` now take it from a report.
- `gam_forecast_availability` with `line_item_type: SPONSORSHIP` always failed: it sent a lifetime volume where GAM takes a daily percentage.
- An order without an external id no longer shows `externalOrderId: 0`.
- The last page of a list read with `page_token` no longer says `truncated`.
- The hint on an incompatible report names the usual cause (ad requests or fill with an advertiser, order or line item field) instead of an option the tool does not have.
- `gam_pql_query` says which tables disclose their columns, and lists known columns for 13 more.
- The delivery skill lists live line items by type, instead of tens of thousands of header-bidding items.

## 1.1.0 — 2026-12-15

### Added
- **Configurable writes**: `GAM_WRITE_CONFIRM` (`client` dialog, the default, or `none`: the agent asks in chat; production always keeps the dialog), `GAM_WRITE_REPORT` (`full`, `planned` or `none` after a write; failures are always reported in full) and `GAM_WRITE_LOG=off` (plans and changes in memory, no file). `gam-setup` asks about them and prints the matching `.env` lines.

### Fixed
- **A confirmation answered after the client stopped waiting no longer applies.** In 1.0.x, a write the client had cancelled (for example on its own timeout) was still carried out if the user then clicked yes. The dialog is now cancelled with the request, and a late answer is refused. The dialog waits up to 5 minutes (the MCP default, 60 seconds, was too short to read a diff), and an unanswered dialog says plainly that nothing was sent and the plan can still be applied.
- Undoing a booking returns a report (the order, and the line items deleted with it).
- A failed or partial batch is reported as not applied / partially applied.
- Plans refuse reserved example domains as click-through (GAM refuses them at apply).
- `gam_write_assets` and `gam_write_log` are marked read-only.
- Line item creates and updates check the goal range when planned (a negative goal was refused only at apply).
- After a delete, the reply points to the write log for the object's last state.
- Tool descriptions and the server instructions match the settings: the undo tool says never-served objects are deleted (not archived), the apply tool describes the report modes and the 5-minute dialog, and with `GAM_WRITE_CONFIRM=none` the instructions tell the agent to ask in the chat.

## 1.0.1 — 2026-12-15

### Fixed
- With the write tools switched on, the server instructions no longer tell the client that nothing can change: they say which tools write and how (plan, user confirms, apply, report).
- README, banner and package description describe the opt-in write tools instead of a read-only server; the README lists the write tools, the API revision (20261210) and the access group they carry.

## 1.0.0 — 2026-12-15

### Added
- **Write tools, off by default** (`GAM_WRITE_ENABLED`). `gam_write_plan`, `gam_write_apply`, `gam_write_revert` and `gam_write_log` run every write as plan → user confirms (MCP elicitation) → drift check → apply → read-back verification, with rollback from a local append-only log. Writes go to the test network only unless production is switched on twice. Archiving as removal adds an ` (archived)` suffix. Verified on a test network:
  - **campaign**: companies, contacts, labels, teams, orders, line items. Updates merge into objects (a partial targeting change keeps the rest). Orders submit, approve, disapprove and retract (with or without reservation); line items reserve, release, activate, pause, resume, archive, delete.
  - **bookings**: an order and its line items planned as one unit and validated by GAM (through a forecast) before anything is created; a failure part-way deletes what was made.
  - **creatives**: image, HTML5 (.zip), third-party tag, VAST redirect and template creatives (custom templates included), and attaching them to line items. Files come from one folder (`GAM_WRITE_ASSET_DIR`), are typed by content, and never appear in plans or logs.
  - **key-values**.
  - Removing something that never served deletes it; anything that delivered is archived or deactivated with an ` (archived)` suffix.
  - **inventory** (ad units, placements, sites, mobile apps), **yield** (pricing rules incl. target CPM, yield groups, targeting presets), **admin** (custom fields, saved reports, viewability providers), native styles and creative sets: generated from the discovery document, verified on a test network.
  - Built but not yet verified, off by default: **deals**, **users**, **audiences**, **video** (DAI, CDN). Test networks lack them.
  - Production writes are confined to a sandbox the server enforces: a name prefix, one advertiser, one ad unit for all targeting.
  - Writes are never resent after a timeout or a 5xx (logged as "unknown" instead).
  - Every apply returns `report`: a table of every field that changed, before and after, GAM's own changes included, and the client is told to show it whole. A write whose read-back fails is logged as "unverified", never lost.
  - Every write method of the REST API is now covered: proposals (programmatic guaranteed), ad products, child publishers (MCM), forecast adjustments and segments, ad review center (block, allow, label), creative wrappers, suggested ad units, partners, video ad rules, ad spots, break templates, live streams, slates and CMS metadata. Off by default until verified; test networks lack most of them. Long-running actions are waited for. Targeting presets can be deleted.
  - **Audit trail**, off by default (`GAM_WRITE_AUDIT`): every write call and GAM's answer, to a file and/or any https endpoint, hash-chained so edits and deletions show (`gam_write_log` `verify_audit`). A call that cannot be audited is not sent.

  - Plans check what GAM would only refuse at apply, or never: nested fields, image pixel size against the creative size, click-through URLs, rates GAM cannot store. Legal but unlikely things come back as `warnings` in the plan and the confirmation dialog: a forecast short of the goal, a rate of 0 on a guaranteed line item, a placeholder price, plain http, a file named for another type.
  - A booking's plan shows every field of the order and each line item; a refused booking says which line items passed; HOUSE line items can be booked. Create plans and reports show fields set to `false` or `0`; a delete returns a report.

  - **Batches**: several writes under one confirmation (`entity: "batch"`), applied in order, stopping at the first refusal. **Dry run** for bookings (`options.dry_run`). `gam_write_assets` lists the creative files with their real type and pixel size. Plans warn about a likely duplicate creative, a booking that starts within 24 hours, and what a CPD rate comes to; a taken order name comes with the existing order's details.

  See [docs/write-tools.md](docs/write-tools.md).

### Changed
- REST catalog re-pinned to discovery revision **20261210**: `adProducts` added; the overbook batch actions removed; `ADVERTISER_DOMAIN_NAME`, `TOPICS_STATUS`, `TOPICS_STATUS_NAME` and `AD_SERVER_UNFILTERED_IMPRESSIONS` removed from the report catalog. SOAP v202608 is still the latest version.
- Ids come from resource names everywhere: the numeric `*Id` output fields were removed upstream.

- `gam_get_line_item` counts the attached creatives itself (`creativesAttached`): GAM's `missingCreatives` can read false on a line item with none.
- Forecasts on the test network say their figures are synthetic (`testNetwork`).
- `gam_find_advertiser` also takes `search`, and finds names spelled with other letters (Søndergaard for Sondergaard). `gam_forecast_existing_line_item` takes the id as a string too.
- `gam_ad_unit_tree` returns each ad unit's `sizes`, filters by `size`, and answers a search that finds nothing with the closest names (`didYouMean`).

### Fixed
- `gam_companies` with `company_ids` returned nothing after Google stopped accepting `companyId` as a filter field; it now filters on the resource name. The sweep covers it.
- Orders read `endTimeUnlimited` (`unlimitedEndTime` was removed upstream); deals no longer report the removed `auctionPriorityEnabled`.

### Known limitations (planned for 1.0.x / 1.1)
- **Unverified suites**: deals, users, audiences, video, forecasting adjustments, proposals, MCM, ad review and the extras are built from the discovery document but not yet verified on a network that has them. They are off by default.
- **Bookings**: creative targeting (one size per device) cannot go inside a booking, because GAM's forecast check refuses it: book, then update the line item, then attach. The booking plan has no budget field, so budget against goal × rate is checked by the skill, not the tool.
- **Batches**: items are independent (an attachment cannot point at a creative created in the same batch: use two batches), and a batch stops at the first refusal without undoing the items already applied.
- **Creatives**: GAM never deletes a creative; the duplicate warning matches advertiser, size and name or click-through, not the file itself.
- **Price warnings** use fixed thresholds (CPM above 2,000, CPC above 200, in any currency): too low for currencies with small units.
- **Reports and checks**: an approval's report does not show its line items moving from draft to ready; a delete plan lists the line items of an order, not the children of other objects; nothing checks that a political booking's creatives carry the EU political-ad flag.
- **Read tools**: forecasts take whole days, not times of day; `gam_ad_unit_tree` has no out-of-page or native flag and its size filter matches exactly; there is no search of one value across all key-value keys; `gam_programmatic_buyers` cannot filter by partner id; the offline geo pack has gaps (the live lookup fills them).
- **GAM itself**: `missingCreatives` can read false on a line item with nothing attached (`gam_get_line_item` counts for itself); test networks return synthetic forecasts (flagged as such).

## 0.3.0 — 2026-12-10

Agent Skills: finished workflows on top of the tools, plus a profile that tailors them to each network. Tools gained `TOTAL_` metric aliases; three tool descriptions were corrected (see Fixed).

### Added
- **`skills/`** with eight Agent Skills: `gam-setup`, `gam-status-report`, `gam-breakage-check`, `gam-domain-audit`, `gam-ad-unit-review`, `gam-pricing-and-demand-review`, `gam-delivery-troubleshooting` and `gam-availability-forecast`. Install by copying them to `~/.claude/skills` (Claude Code) or uploading a zip per skill (claude.ai).
- **GAM profile.** `gam-setup` detects the network (sites, apps, video, MCM, deals, floors, demand mix and current levels from two reports), asks up to four rounds of pre-filled questions and saves `gam-profile.md`, or prints it for claude.ai Project instructions. Every skill applies its scope, targets, exclusions and reporting preferences; without one they judge against the network's own history.
- **`setup` prompt** for clients without skills support.
- **`examples/`**: one example output per skill, on a fictional network.
- **Test cases** for every skill in `skills/<name>/evals/`, in the format `claude plugin eval` reads.

### Changed
- **Server instructions** gained ANALYSIS RULES that every client receives: use the Total metric family, recompute ratios from summed parts, keep web, app and video apart, filter inventory by exact id (`AD_UNIT_ID_ALL_LEVEL IN [parent]` selects a subtree), compare fill only within a unit class, read line item types correctly (filler swings are auction depth, CPD eCPM is not price), use complete days and matched windows, check `gam_change_history` before calling a fault, and apply a "GAM profile" when one is present.

### Added (tools)
- `gam_run_report` and `gam_report_metadata` accept the GAM UI's "Total" metric names with a `TOTAL_` prefix (`TOTAL_IMPRESSIONS`, `TOTAL_REVENUE`, `TOTAL_AD_REQUESTS`, ...) and map them to the API names, which have no prefix. Every mapping is reported (`valueNotes` / `aliasesResolved`). Unknown names still get the usual "did you mean" error.

### Fixed
- `gam_run_report`: with `match_any`, the echoed `filtersApplied` / `filterLogic` claimed `having` was OR-ed with the `where` clauses. It never was: `match_any` ORs the `where` clauses only, and `having` is applied (AND) to the result. The echo, the parameter descriptions and a new unit test now say so. Results are unchanged.
- `gam_forecast_delivery`: the description now says that `predictedDeliveryUnits` and `matchedUnits` cover the rest of the flight only, so projected final delivery = `deliveredUnits` + `predictedDeliveryUnits` (verified live).
- `gam_private_auctions`: deal floors are in the deal's own currency (for example SEK), converted from micros but not exchanged into the network currency; the description said "converted to currency".

### Learned from live runs (documented in the skills)
- GAM's `SITE` dimension is unattributed for most direct and header-bidding traffic; the skills group by level-1 ad unit instead.
- `DEMAND_CHANNEL_NAME` x `LINE_ITEM_TYPE_NAME` rejects `AD_REQUESTS` and `DATE`; `RENDERED_CREATIVE_SIZE` rejects `AD_REQUESTS`; deal bid metrics need their own report; a report needs at least one dimension; `ADVERTISER_DOMAIN_NAME` is listed but rejected by REST (use `CLASSIFIED_ADVERTISER_NAME`).
- A `where` filter on `DATE` or `LINE_ITEM_END_DATE` matches nothing; use date ranges and filter end dates client-side.
- On large networks order and line item listings, the unfiltered change log and multi-day unit reports truncate; the skills rank orders with a revenue report, read change history per entity type, and run unit reports one day at a time.

## 0.2.0 — 2026-12-06

Google's REST API (discovery revision 20261203) now covers most of what used to be SOAP-only, so most reads moved to REST. There are 55 tools. Every tool and every `kind` was checked against a live network with the new `npm run sweep`.

### Added
- **`gam_pricing_rules`** (new tool) lists the unified pricing rules. For each rule it shows the floor, target or optimized CPM, what the rule applies to (sizes, demand channels and bidders, exchange advertisers and brands, ad categories), and which ad units and placements it targets. By default it shows ACTIVE rules only, and says so in `defaults_applied`. Each rule lists its first 10 targeted ad units plus the total; `full_inventory: true` returns all of them. Pricing rules had no API before this.
- `gam_programmatic_buyers` has new kinds:
  - `kind=bidders`, with buyer types and a `buyer_type` filter
  - `kind=exchange_advertisers` and `kind=exchange_brands`, with an `exchange_advertiser_id` filter

  These turn the ids used by pricing rules and the `BIDDER_ID` report dimension into names.
- `gam_taxonomy_categories`: new `kind=ad_categories` for Google's ad categories (GENERAL, SENSITIVE, RESTRICTED, VERTICAL) with parent and child ids, and an `ad_category_type` filter.
- `gam_audience_segments`: each segment has `categoryIds`, and the new `kind=categories` lists the category tree.
- `gam_ad_rules`: new `kind=break_templates` lists the ordered ad spots in a pod, each with REQUIRED, OPTIONAL or CONDITIONAL fill.
- `gam_yield_groups`: new `kind=partners` lists yield partners and their active formats per environment. Every ad source also has its `partnerName`.
- `gam_forecast_availability` and `gam_forecast_existing_line_item`: `alternativeUnitTypes` gives the same forecast in viewable impressions.
- `gam_line_item_creatives`: `delivered` gives impressions, clicks and viewable impressions per creative on the line item.
- `gam_find_proposals` and `gam_get_proposal`:
  - New fields: unsent-draft and new-buyer-version flags, programmatic buyer, supply path and agency types.
  - New fields for each proposal line item: who paused it and why, buyer permission, and impressions for each of the last 7 days.
  - New filters: `negotiation_status`, `sold` and `advertiser_id`.
- `gam_private_auctions` deals show:
  - `publisherFloorExempt` (the deal bypasses pricing rules)
  - `blockOverrideEnabled` and `buyerPermissionType`
  - start time, the archived flag and targeting dimensions
- `gam_users`: role names are filled in. Ids that were requested but not returned are listed under `notReturned`.
- REST errors include the rejected field path, GAM's reason code and a `requestId`. For example: `lineItem.targeting.geoTargeting.targetedGeos[0]: Entity was not found.`
- The re-pinned report catalog has 817 dimensions (44 new, e.g. `BIDDER_ID`, `LINE_ITEM_TYPE_EXTENDED`, `NON_GUARANTEED_DEAL_PRIORITY_TIER`, `AD_PRODUCT_*`, pod and sponsored-product dimensions) and 560 metrics (27 new, e.g. begin-to-render impressions and attributed purchases). None were removed.
- `npm run sweep` calls every tool and every `kind` against your network (read-only: 1 report job and 4 forecasts). It fails on any unexpected error, or if a tool has no sweep entry. Pass `-- --network <code>` to sweep a test network.
- `npm run test:integration` (needs `GAM_INTEGRATION=1`) runs a REST canary. It passes while REST still ignores device-category targeting, and starts failing once Google fixes that, which is the signal to delete the SOAP fallback.

### Changed
- **Moved from SOAP to REST**:
  - availability forecasts (new and existing line items), delivery forecasts and traffic data
  - creatives, line item creatives and their on-page previews
  - proposals and their line items
  - users, yield groups, line item templates, forecast adjustments and traffic segments

  Outputs keep their shape. REST and SOAP gave the same numbers in testing: traffic data matched exactly, and forecasts were within simulation noise.
- **SOAP v202605 → v202608.** SOAP is now used only for:
  - PQL, which also serves `gam_change_history`
  - `gam_ads_txt_diagnostics`
  - team memberships
  - forecasts and traffic data that target device categories (see Fixed)
- These list tools now page with `page_token` / `next_page_token` instead of `offset`: `gam_find_creatives`, `gam_find_proposals`, `gam_yield_groups`, `gam_users`, `gam_forecast_adjustments` and `gam_line_item_templates`.
- `gam_find_proposals`: the `status` filter is gone, because REST proposals have no workflow status. Use `negotiation_status`, `sold` or `advertiser_id` instead.
- `gam_yield_groups`: `format` and `environment` are now `formats[]` and `platforms[]`, read from the group's targeting.
- `gam_users`: the active and service-account filters run on the server, so `total` is exact. Ids are returned as strings.
- Forecasts and traffic data: when no ad units or placements are given, the inventory is the network's root ad unit, narrowed by any other targeting, and `defaults_applied` says so. REST requires inventory targeting, where SOAP assumed the whole network.
- Self-healing forecasts look up each referenced key-value, segment and geo id and drop only the ones that no longer exist, instead of parsing SOAP fault text. Whatever was dropped is still reported under `selfHealed`.

### Fixed
- REST ignores device-category targeting in new-booking forecasts and traffic data, and returns run-of-network numbers. Requests with `device_categories` therefore use SOAP, and `note` says so.
- Users that GAM's user list leaves out, such as Google's own support user making changes on a network, are now named in `gam_change_history`, the diagnose tools and `gam_users` instead of showing as unknown.
- Preview-on-page covers the first 5 ACTIVE creatives. Before, inactive associations listed first could leave active creatives without a preview.
- Lists that hit a cap now say so: more than 1,000 creatives on a line item, more than 50 forecast criteria breakdowns, and more than 500 team-membership rows.
- **Reports could return another network's rows.** The scratch-report cache ignored the network, so an identical report run on a test network and then on production in the same session reused the first network's report. The cache is now per network.
- **Report money and totals** now follow the data format GAM declares for each metric, instead of guessing from the metric's name.
  - Four `REVENUE_VERIFICATION_*` revenues were returned in micros (1,000,000× too large).
  - `AD_EXCHANGE_LIFT` and a mediation eCPM were divided when they should not have been.
  - `totals` no longer adds up uniques, reach or per-viewer averages (`UNIQUE_VISITORS`, `REACH_IMPRESSIONS`, `*_PER_*`).
- **Pacing on view goals.** `gam_check_pacing` measured COMPLETED_VIEWS goals against impressions, so a CPCV line item at 70% of its goal showed as 130% and COMPLETED. It now uses video completions. IN_TARGET_IMPRESSIONS goals no longer report an attainment, because the API has no counter to measure them against.
- `gam_diagnose_line_item`: a line item that is paused, inactive or archived today, or sits on a paused or cancelled order, is BROKEN even if it delivered yesterday. Only inferred failures (creatives, flight) are still capped at IMPAIRED by recent delivery.
- `gam_diagnose_order` lists `checks_skipped` when a lookup failed, so a HEALTHY verdict no longer hides missing checks. Both diagnose tools flag an assumed time zone in `defaults_applied`.
- `gam_run_report`: the eCPM caveat and the partial-HAVING note no longer overwrite each other.
- `gam_saved_reports`: `flagged_only` works. It was missing from the input schema.
- `gam_check_pacing` in order mode excludes archived line items.
- **Dates around daylight-saving changes.** Delivery-series dates and the day boundaries for `live_on_date` were a day or an hour off around DST changes. Both now follow the network's calendar.
- **Inputs that were silently ignored are now named:**
  - `gam_companies`: third-party / rich-media
  - `gam_child_publishers`: search combined with earnings
  - `gam_cms_metadata`: `key_id`

  `gam_geo_lookup` with `type` also says when more matches may exist beyond the ones it checked.
- Default filters are flagged in `defaults_applied`: active-only users and labels, and unarchived proposals, auctions and apps.
- `gam_users`:
  - A quota or server error during the by-id fallback is raised, instead of being reported as "not on this network".
  - Inactive team members dropped by the default filter are listed under `notReturned`.
- `gam_yield_groups` reports excluded formats (`excludedFormats`) instead of reading them as "all formats".
- `gam_audience_segments` leaves out an audience size that GAM didn't report, instead of showing it as 0.
- `gam_technology_targets`: other notes no longer overwrite its OS-version caveat.
- Error handling:
  - HTTP status codes are only recognised at the start of an error message, so an id containing 404 or 429 no longer misclassifies the error.
  - Ids above 2^53 stay strings in report dimensions. Change history and delivery forecasts reject them instead of rounding them.
- Report bisection (explaining an incompatible metric) reuses its probe reports instead of creating duplicates on every call.
- `gam_ad_rules`: `breaks` now gives each slot's `slotBehavior` (ALWAYS_SHOW, NEVER_SHOW or DEFER) for preroll, each midroll and postroll. Before, every slot read as configured, because GAM requires all three on every rule. **Output change:** `breaks.preroll` and `breaks.postroll` are strings and `breaks.midrolls` is an array.
- `gam_private_auctions`: deals report `programmaticBuyerId` from Google's current `programmaticBuyer` field, falling back to the deprecated `buyerAccountId`. **Output change:** the field is renamed from `buyerAccountId`.
- `gam_admin_config` (`signal_mappings`) reads Google's current resource-name fields, falling back to the deprecated id fields.
- `gam_geo_lookup`: the `type` filter now ignores spaces and underscores on the offline pack too, so `POSTAL_CODE` matches "Postal Code".
- `gam_find_advertiser` tokenizes names in any script and ignores common legal-entity suffixes (A/S, ApS, AB, Ltd, Inc, GmbH, LLC).
- `gam_change_history` names PLACEMENT entities again. PQL has no Placement table in v202608, so every lookup failed silently; placement names now resolve over REST.
- The diagnose and pacing tools no longer treat a missing 7-day delivery series as zero delivery. GAM's REST API documents `deliveryData` but does not always return it. When it's missing, `deliveredLast7Days` is `null` with a note, and an inferred failure (creatives, flight) is capped at IMPAIRED instead of being escalated to BROKEN.
- When the network's time zone cannot be looked up, dates fall back to UTC (flagged in `defaults_applied`) instead of a fixed European zone.

### Documentation
- Every tool and parameter description was checked against Google's API reference and help center, and against what each handler actually does. Corrections include:
  - UI paths: forecasting, traffic forecast segments, network settings, protections, MCM, line item templates and pacing
  - enum meanings: audience segment UNUSED, credit statuses, negotiation statuses, ad review statuses
  - output fields: the pacing UNDER_DELIVERED verdict, the diagnose verdict rules, traffic data counting ad opportunities, and the oldest-first 7-day proposal series
  - the PQL example query and table list
  - descriptions for all 55 tools' parameters

## 0.1.0 — 2026-12-04

First public release: 54 read-only tools over the GAM REST API (beta), with SOAP v202605 for what REST did not cover yet.
