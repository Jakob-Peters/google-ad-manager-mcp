---
name: gam-campaign-changes
description: Change a running or booked Google Ad Manager campaign - extend or move dates, raise or cut the goal, change the CPM, add or remove targeting, set frequency caps, pause, resume, release or reserve inventory, approve or retract an order, swap or reuse creatives, add teams or labels, archive. Use for "extend line item X to the 31st", "pause this campaign", "add Copenhagen to the targeting", "cap it at 3 per day", "swap the creative", "release the inventory", "move it to next week", or any edit to an existing order, line item or creative.
---

# GAM campaign changes

Edits to existing orders, line items and creatives. Follow gam-write-change for plan, confirm, apply and reporting; this skill adds what GAM's status rules and field semantics mean for each kind of change.

References (`lineItem`, `creative`, `advertiser`, ad units) are full resource names (`networks/<code>/lineItems/<id>`), never bare ids.

When a request's type and its text disagree (a "creative switch" whose notes ask for new dates and volume), do what the text asks, and say which you followed. Answer in the language of the request.

## Before you change anything
1. Resolve the order or line item (`gam_find_orders`, `gam_find_line_items`) and read it (`gam_get_line_item`, `gam_get_order`): status, reservation, dates, goal, targeting, creatives. Say what it is now.
2. If it is delivering, say what the change does to delivery (a pause stops it now; a targeting cut can leave it short). For a goal, date or targeting change on a guaranteed line item, check `gam_forecast_existing_line_item` first and give the forecast next to the plan. It forecasts the line item as it is now: for new dates, a higher goal or narrower targeting, run `gam_forecast_availability` with the new values (`goal_impressions`, or `share_pct` for a Sponsorship) and say it is for a comparable new booking.

## Field changes (`operation: update`, only what changes)
| Change | Fields | Watch |
|---|---|---|
| Extend or move dates | `targetEndTime` (`endTime` is output only: GAM derives it); `startTime` only before it starts | A start in the past is refused. |
| Goal or budget | `goal.units` (objects merge: `{goal: {units: "600000"}}` keeps the rest) | Forecast first on guaranteed items. |
| Rate | `rate: {currencyCode, units, nanos}` | |
| Add geo or key-values | `targeting: {geoTargeting: {targetedGeos: ["networks/<code>/geoTargets/<id>"]}}` keeps the ad units, but `targetedGeos` is a list: send the current places plus the new one. A city inside a country already targeted adds nothing and is refused: ask whether the user wants only the city, then replace the country. Key-values are a whole list too (`customTargetingClauses`, shape in gam-booking) | Ids from `gam_geo_lookup`. |
| Ad units | `targeting.inventoryTargeting.targetedAdUnits` is a list: send the whole new list | |
| Frequency caps | `frequencyCaps: [{maxImpressions: "2", timeAmount: "1", timeUnit: "DAY"}]` is a list: send all caps, `[]` removes them | |
| Delivery: pacing, rotation, display creatives, day parts, limits, extension | `deliveryRateType`, `creativeRotationType`, `roadblockingType`, `targeting.dayPartTargeting`, `secondaryGoals`, `autoExtensionDays`: values in gam-booking | Read the current ones in `gam_get_line_item` `deliverySettings`. A Sponsorship's `goal.units` is a percentage. |
| No delivery on certain dates (blackout) | `targeting.dateTimeRangeTargeting`: the periods it SHOULD run, see gam-booking | Extending the line item later means extending the last range too, or it stops there. |
| Sizes | `creativePlaceholders`: the whole list | Attached creatives must still fit. Add a size only when the targeted ad units accept it (`gam_ad_unit_tree size:`). |
| Device, geo, key-values | `targeting.technologyTargeting`, `geoTargeting`, `customTargeting`: shapes in gam-booking | Ids from the lookup tools. |
| Teams, labels | order `appliedTeams`; `appliedLabels`: whole lists | |
| Notes, name | `notes`, `displayName` | |

## Status actions
| Want | Operation | GAM's rules |
|---|---|---|
| Stop now, keep it | line item or order `pause`; back with `resume` | Pause and activate need active creatives on the line item. Pausing an approved order pauses its line items; the order stays APPROVED. A `DRAFT` line item cannot be paused. |
| Start an inactive line item | `activate` | Only from `INACTIVE`. A `DRAFT` one starts when its order is approved. |
| Free the inventory | `release`; `reserve` (option `allowOverbook`) | Release, then reserve, leaves the line item `PAUSED`: `resume` brings it back. |
| Approve | order `submit` / `approve` | `withoutReservation: true` skips reservation changes; approving without it fails while line items are unreserved. Too little inventory: `allowOverbook: true`, only if the user accepts it. GAM refuses it together with `skipInventoryCheck`, which needs its own permission. After `submit` it may stay `PENDING_APPROVAL` until someone approves it. |
| Edit an approved order | `update` it directly | It stays approved. GAM can neither retract nor disapprove an approved order, so an approval cannot be undone. |
| Take back a pending order | `retract` (back to draft) | Only from `PENDING_APPROVAL`. |
| End it | `archive` (with ` (archived)` suffix); `delete` only if it never served | |

## Creatives
- **The order or line item cannot be found** (a creative switch or change for a campaign that is not in GAM): say so, show what you searched (name, advertiser, dates), and stop. Never create a new order to have something to change.
- **Swap**: a new file first becomes a creative (`entity: creative`, `fields: {displayName, advertiser, size, imageCreative: {primaryImageAsset: {file}, destinationUrl}}`, the old creative's advertiser and click-through from `gam_find_creatives` or `gam_line_item_creatives`); its id is in the answer (`objects`). Then one batch, so one confirmation: attach it (`entity: line_item_creative`, `fields: {lineItem, creative}`) and `deactivate` the old attachment (id `"<line item id>/<creative id>"`). No name given: follow the old creative's. With the same size and click-through, the plan warns of a possible copy: check that the file really is new. Deactivate rather than delete an attachment that served, so its history stays.
- **Add creatives to a booking**: check each file against the line item's placeholders before uploading (the attach plan names the sizes that fit). A file that fits none: ask whether to add the size; do not upload it first (an uploaded creative cannot be deleted, only left unattached). The click-through must be the real landing page: GAM refuses example domains.
- **Reuse**: a creative can be attached to any line item of the same advertiser whose sizes it fits; `gam_find_creatives` by advertiser.
- **Per-attachment overrides**: an attachment can carry its own dates and sizes.
- Creative activate/deactivate needs the network feature `ACTIVATE_AND_DEACTIVATE_CREATIVES`; without it, work on the attachments.

## Output
Current state, the plan (diff) with the forecast where relevant, the apply report as the server returns it (gam-write-change, step 4), then the line item or order as it is now: status, dates, goal, targeting summary, creatives. If the change left it not serving (paused, released, no active creatives), say so in the first line.
