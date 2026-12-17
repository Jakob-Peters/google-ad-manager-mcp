# Write tools

Off by default. When switched off, the write tools are not registered, so a client never sees them.

## Switches

| Variable | Default | Meaning |
|---|---|---|
| `GAM_WRITE_ENABLED` | `false` | Register the write tools at all. Ignored on Vercel: rollback needs a durable log. |
| `GAM_WRITE_NETWORKS` | `GAM_TEST_NETWORK_CODE` | The only networks a write may touch. A field that names an object of another network is refused. |
| `GAM_WRITE_ALLOW_PRODUCTION` | `false` | The production network (`GOOGLE_AD_MANAGER_NETWORK_CODE`) needs this **and** to be listed in `GAM_WRITE_NETWORKS`. |
| `GAM_WRITE_SUITES` | the verified suites | Which entity suites are on. |
| `GAM_WRITE_SCOPE_PREFIX` | none | Production only, required there: objects created must be named with it, and only objects named with it may change. |
| `GAM_WRITE_SCOPE_ADVERTISER` | none | Production only, required there: the one advertiser (company id) objects may belong to. Line items must sit in a sandbox order; attachments need a sandbox line item and creative. |
| `GAM_WRITE_SCOPE_AD_UNIT` | none | Production only: the one ad unit targeting may reference (see [Production](#production)). |
| `GAM_WRITE_ASSET_DIR` | none | The one folder creative files may be read from. Files elsewhere are refused. |
| `GAM_WRITE_LOG` | `./.gam-write-log.jsonl` | Append-only log of plans and changes; rollback reads it. Gitignored. `off`: nothing is written to disk; plans and changes are kept in memory, so undo works until the server stops. |
| `GAM_WRITE_CONFIRM` | `client` | `client`: every apply is confirmed by the user in the client's own dialog (MCP elicitation; clients without it cannot write). `none`: no dialog, the agent asks in the chat instead. Production always keeps the dialog. |
| `GAM_WRITE_REPORT` | `full` | What an apply returns: `full` (every changed field, GAM's own defaults marked), `planned` (only the fields the plan set) or `none` (the outcome and change id). The plan's diff is always shown before a write, and a write that failed, partly applied or could not be verified is always reported in full. |
| `GAM_WRITE_AUDIT` | off | Audit trail of every write call sent to GAM (see [Audit trail](#audit-trail)): `file:<path>`, an `https://` URL, or both, comma-separated. |
| `GAM_WRITE_AUDIT_TOKEN` | none | Sent as `Authorization: Bearer …` to an `https://` audit sink. |

Google provides one test network per account (`isTestNetwork: true`): it cannot serve ads, reports are empty and forecasts are faked, but creates and updates work. Develop and verify there. Some features are missing on test networks (see [Limits found](#limits-found)).

## The flow

Every write, including a rollback, takes the same path:

| Step | Where | What happens |
|---|---|---|
| A | `gam_write_plan` | Read the object from GAM. |
| B | `gam_write_plan` | Store that snapshot in the log. |
| C | `gam_write_plan` | Build the draft: the object as it will be. Unknown, output-only and immutable fields, bad enum values and missing required fields are rejected here, before anything runs. |
| D | `gam_write_plan` | Return a field-by-field diff and a `planId`. Nothing but reads has been sent. The `summary` and the dialog show names next to ids (`"Acme" (ID: 123)`) for everything GAM can name; `diff` keeps the raw resource names. |
| E | `gam_write_apply` | The **user** confirms the diff in their client's own dialog (MCP elicitation, up to 5 minutes). Clients that cannot ask are refused; a write never assumes yes. If the client cancels the call while the dialog is open, a late answer is refused. With `GAM_WRITE_CONFIRM=none` (never on production) the agent asks in the chat instead. |
| F | `gam_write_apply` | Re-read the object; if anything changed since the snapshot, stop. Otherwise send only the planned fields (`updateMask`). |
| G | `gam_write_apply` | Read back, check every planned field holds what was sent and nothing else changed (output-only fields nested in the object, such as a VAST creative's regenerated preview URL, are ignored), and log before, after and the verification. Returns a `changeId`, `objects` (every object touched: `resourceName`, its name and id in `object` when GAM can name it, and its own `changeId`) and `report`: by default a table of **every** field that changed, before and after, with what GAM set by itself marked as not planned (`GAM_WRITE_REPORT` can limit it to the planned fields or to the outcome; failed, partial and unverified writes are always reported in full). The client is told to show what it gets whole. If every call went through but the read-back fails, the change is still logged, as `unverified`. |

A write GAM refuses is logged as `failed` (nothing changed); one that stops half-way (e.g. the rename before an archive went through, the archive did not) is logged as `partial` and can be reverted. A write is never resent after a timeout or a 5xx, since GAM may have applied it: it is logged as `unknown`, and the error says to check GAM before planning it again (only quota refusals, which GAM did not process, are retried). Plans expire after 15 minutes and apply once. `gam_write_log` lists plans and changes, short by default (`object` filters by id, resource name or name, `full: true` adds the snapshots, reports, warnings and calls, `truncated` says when older rows were left out); GAM's own record is `gam_change_history`.

### Updates

`fields` holds only what changes. Objects are **merged** into the current value, so `{targeting: {geoTargeting: {...}}}` sets the geos and keeps the ad units; `null` removes a key. Lists (`frequencyCaps`, `targetedAdUnits`, `targetedGeos`, `appliedLabels`) are replaced whole. The diff always shows the full resulting value.

### Actions

| Entity | Operations |
|---|---|
| order | `submit` and `approve` (options: `allowOverbook` or `skipInventoryCheck`), `disapprove` (only from `DRAFT` or `PENDING_APPROVAL`), `retract` (only from `PENDING_APPROVAL`); these four take `withoutReservation: true`, `pause`, `resume`, `archive`, `unarchive`, `delete` |
| line item | `reserve` (option `allowOverbook`), `release`, `activate` (only from `INACTIVE`), `pause`, `resume`, `archive`, `unarchive`, `delete` |
| creative, line item creative, key, value, team, label | `activate`, `deactivate`; a line item creative also `delete` |
| targeting preset | `delete` (GAM calls it deactivate, on a misspelled `targetingPreset` path; the preset is gone afterwards) |
| proposal | `request_buyer_review`, `request_buyer_accept` (option `allowOverbook`), `reserve`, `pause` (option `reason`), `resume`, `redraft`, `discard_draft`, `terminate`, `push_to_order`, `archive`, `unarchive` |
| proposal line item | `reserve`, `release`, `pause`, `resume`, `archive`, `unarchive` |
| child publisher (MCM) | `withdraw`, `resend_invitation`, `renegotiate` (options: the new terms, e.g. `parentRevenueShareMillipercent`) |
| live stream | `activate`, `pause`, `pause_ads`, `refresh_playlists`, `archive` |
| ad review center ad (id `"<ca-pub code>/<ad id>"`) | `block`, `allow`, `label` (options `add` / `remove`: label ids) |
| suggested ad unit | `approve` |
| audience segment | also `approve`, `reject`, `populate` |
| pricing rule | also `enable_target_cpm` |
| site | also `submit` |
| everything generated | `activate`, `deactivate`, `archive`, `unarchive`, `delete` where GAM offers them |

Actions that GAM runs as a long-running operation (ad review center) are waited for (up to 60 s) before the read-back.

Actions that move a computed status are checked against the statuses GAM may land in: submitting can leave an order `PENDING_APPROVAL` or approve it at once, pausing an approved order pauses its line items while the order stays `APPROVED`, and releasing inventory moves a line item to `PAUSED_INVENTORY_RELEASED`. The options sent with an action are shown as a warning in the plan and the dialog.

## Bookings

`entity: "booking"` plans an order and its line items as one unit, and checks all of it **before anything exists in GAM**:

- field rules for the order and every line item;
- the order name is free (GAM order names are unique per network);
- every line item passes GAM's own validation, through an availability forecast of exactly that line item. It returns the errors a create would (start in the past, missing video settings, goal or rate out of range…) and creates nothing. The goal range is also checked locally: the forecast accepts a negative goal that create refuses.

Every problem is listed at once, with the line items that passed and their availability, so a refused plan doubles as a dry run (before the advertiser exists, say). HOUSE line items skip the forecast check: GAM does not forecast them.

The plan's diff lists every field of the order and of each line item, so the confirmation shows what will be created, not just names. Plans also carry **warnings**: legal, but probably not meant, shown in the diff and the confirmation dialog:

- a lifetime impression goal above what the forecast says is available (with the shortfall);
- a rate of 0 on a STANDARD or SPONSORSHIP line item; a CPM or CPC far above any normal price.

A rate larger than GAM can store is refused, and so are a goal above 100 on a SPONSORSHIP, NETWORK or HOUSE line item (it is a percentage), an automatic extension over 7 days and a limit (`secondaryGoals`) on a CPD line item. The same price checks run on line item creates and updates.

`options: {dry_run: true}` runs every check (GAM's forecast per line item included) and returns the problems, warnings and availability without planning or storing anything, also before the advertiser exists. A taken order name is reported with the existing order's advertiser, status, dates and delivery, so "the same IO again" is told from "another campaign" at once. A line item starting within 24 hours is warned about (the new order is a draft), and a CPD rate is shown with the total it comes to over the flight.

Apply creates the order, then the line items; if one still fails, what was created is deleted again, so a half booking never stays behind.

## Batches

`entity: "batch"`, `fields: {items: [{entity, operation, id?, fields?, options?}, …]}` (1 to 25 items) plans several single writes together: each item gets every check it would get alone, the user confirms them in one dialog, and they apply in order. The first refusal stops the rest; the report says which were applied and which were not. Each applied item is logged as its own change, so it is undone one by one (newest first), by the change ids in `objects`; the batch's own id cannot be reverted.

## Creatives

`fields` may name a file anywhere an asset goes: `{"file": "banner.png"}`. It is read from `GAM_WRITE_ASSET_DIR` only.

- The file's **content** decides its type, not its name: an image creative takes PNG, JPG or GIF; an HTML5 creative takes a `.zip` bundle (a loose `.html`, or one renamed to `.zip`, is refused); a template's asset variable takes the types the template allows.
- Plans and the log carry the file's name, size and SHA-256, never the bytes. Apply re-reads the file and refuses if it changed after the plan.
- Each upload gets a unique asset name (GAM's asset library requires it).
- An image whose pixel size differs from the creative's `size` is refused at plan, not at apply. A file whose name and content disagree (a PNG named `.jpg`) is accepted with a warning.
- Click-through URLs (`destinationUrl`, `clickThroughUrl`, `vastXmlUrl`) must be web addresses without spaces; plain http and two URLs run together are warned about.
- Fields nested inside objects are checked against the discovery document too: an unknown or output-only nested field (`html5Creative.destinationUrl`) is refused at plan, with the fields that do exist.
- A new creative that looks like an existing one of the same advertiser (same size, and the same name or click-through) is warned about: creatives cannot be deleted, so a copy stays.
- `gam_write_assets` lists the asset folder: each file's real type, pixel size, and a note when the name and the content disagree.
- Template creatives: variable names and required variables are checked against the template before sending.
- Attaching (`line_item_creative`, id `"<line item id>/<creative id>"`): a creative whose size the line item does not expect is refused with the sizes that would fit. One creative can be attached to many line items; an attachment can override dates and sizes.

## Removing things

- Something that **never served** is deleted (orders, line items, bookings, attachments).
- Anything with delivery is archived (orders, line items) or deactivated (creatives, key-values, labels, teams), and the display name gets an ` (archived)` suffix first, so it is obvious in the UI why it is gone. Unarchiving removes the suffix.
- Companies and contacts can be neither deleted, archived nor deactivated: undoing a create only adds the suffix.
- Deals have no name, archive or delete in the API: undoing a deal create ends it (sets `endTime` to a few minutes from now).
- `gam_write_revert` builds every undo: an update is set back field by field, and an action by its inverse, where it has one. Approving an order has none: GAM can neither retract nor disapprove an approved order.

## Suites

| Suite | Entities | Status |
|---|---|---|
| `campaign` | company, contact, team, label, order, line item, booking | verified (teams on production) |
| `key_values` | key, value | verified |
| `creatives` | creative (image, HTML5, third-party, VAST redirect, template), line item creative, native style, creative set | verified |
| `inventory` | ad unit, placement, site, mobile app | verified; ad units and placements also on production (sites: create only, see below) |
| `yield` | pricing rule (incl. target CPM), yield group, targeting preset | verified, also on production |
| `admin` | custom field, saved report, viewability provider | verified |
| `users` | user | built, **not verified**: needs a real e-mail address, and GAM invites it |
| `audiences` | audience segment, entity signals mapping | audience segments (rule-based) verified on production; entity signals mappings **not verified**: missing on test networks |
| `video` | CDN config, DAI authentication key, DAI encoding profile, content bundle, video ad rule, ad spot, break template, live stream, slate, CMS metadata key and value | built, **not verified**: missing on test networks |
| `deals` | private auction, private auction deal | built, **not verified**: missing on test networks; a deal reaches a real buyer |
| `forecasting` | forecast adjustment, traffic forecast segment | built, **not verified**: missing on test networks |
| `proposals` | proposal, proposal line item, ad product | built, **not verified**: missing on test networks (ad products: permission denied); a proposal reaches a real buyer |
| `mcm` | child publisher | built, **not verified**: missing on test networks; an invitation e-mails a real publisher |
| `ad_review` | ad review center ad | built, **not verified**: the test network answers 500 (it serves no ads to review) |
| `extras` | creative wrapper, suggested ad unit, partner | built, **not verified**: wrappers and suggestions are missing on test networks; partners cannot be created through the API, and the test network has none |

Every write method in the REST API (rev 20261215) is covered. Most objects outside `campaign`, `key_values`, `creatives`, `deals` and `ad_review`, and native styles and creative sets, are generated from the discovery document: create, patch and every batch action the resource offers, with the inverse each action has. A one-way action (`enable_target_cpm`) is undone by setting back the fields it changed.

## Limits found

| What | Answer | Where |
|---|---|---|
| Activating / deactivating a creative | `FEATURE_ERROR_MISSING_FEATURE` (REST and SOAP; network feature `ACTIVATE_AND_DEACTIVATE_CREATIVES`) | test network **and production**. Undoing a creative create renames it; deactivate its attachments instead |
| Creating teams | `FEATURE_ERROR_MISSING_FEATURE` | test network (works on production) |
| Private auctions, deals, ad products | `PERMISSION_DENIED`, reads too | test network |
| Audience segments, entity signals mappings, DAI keys and encoding profiles, CDN configs | missing feature / permission | test network |
| Sites: deactivate, submit for approval | 404 on the batch action | test network; a site cannot be removed through the API |
| Native styles: archive | the archive works, but an archived native style then reads 404, so it cannot be verified | test network **and production**; not offered, removal deactivates instead |
| Ad units directly under the root, "special" (explicitly targeted) ad units | `AD_UNIT_HIERARCHY_ERROR_INVALID_PARENT`, `EXPLICIT_TARGETING_NOT_ALLOWED` | test network |
| Users | `AUTHENTICATION_ERROR_INVALID_EMAIL` for a reserved address | needs a real address |
| Proposals, forecast adjustments and segments, creative wrappers, suggested ad units, child publishers, ad rules, ad spots, break templates, slates, live streams, CMS metadata keys | `FEATURE_ERROR_MISSING_FEATURE`, reads and writes | test network |
| Ad products | `PERMISSION_DENIED` | test network |
| Ad review center search | `500 INTERNAL` | test network |
| Partners | no create in the API; a company cannot have type `PARTNER` | everywhere |
| Targeting presets: "deactivate" | removes the preset for good; it still reads for a moment, so the check waits for the 404 | test network and production |

Release, then reserve, leaves a line item `PAUSED` rather than its earlier status: GAM's state machine. `resume` brings it back.

## Audit trail

Off by default, so nothing grows on the user's machine. The write log above records what the tool planned and what it read back; the audit trail records the raw API traffic, as it happens:

- every write call (`POST` create or batch action, `PATCH`) gives two entries: `request` (method, path, body) **before** it is sent, and `response` (GAM's answer, or its error) after. Reads are not audited. Asset bytes are replaced by their size.
- if the `request` entry cannot be written, the call is not sent: nothing reaches GAM unaudited.
- entries carry the `planId` they belong to, and are hash-chained: each holds the previous entry's `hash`, so an edited, removed or inserted line breaks the chain. `gam_write_log` with `verify_audit: true` checks a file and names the first broken line.

Where it goes:

| `GAM_WRITE_AUDIT` | |
|---|---|
| `file:/var/log/gam-audit.jsonl` | a local JSONL file; the chain continues across restarts |
| `https://…` | each entry POSTed as JSON (5 s timeout; a non-2xx answer counts as failed). Any endpoint works: a serverless function, a database's HTTP API, a log service. The receiver can check the chain itself: `hash` = SHA-256 of the entry without `hash`, keys sorted |
| both, comma-separated | the same entries, the same chain |

The independent record stays GAM's own change history (`gam_change_history`): Google keeps it, and nothing on this side can alter it.

## Production

Production needs `GAM_WRITE_NETWORKS` to list it, `GAM_WRITE_ALLOW_PRODUCTION=true`, and a sandbox the server enforces (`src/write/scope.ts`):

- `GAM_WRITE_SCOPE_PREFIX`: objects created must be named with it; only objects named with it may change, and not be renamed out of it.
- `GAM_WRITE_SCOPE_ADVERTISER`: the one advertiser objects may belong to; line items must sit in a sandbox order; attachments need a sandbox line item and creative.
- `GAM_WRITE_SCOPE_AD_UNIT`: targeting, placements and new ad units may only reference this ad unit or ad units named with the prefix. Targeting with no ad units (the whole network) is refused, so a floor or yield group named for the sandbox can never apply network-wide. Without it, nothing with targeting can be written.

Setting it up: create the sandbox ad unit once, prefix-named and in no tag (so it gets no traffic), with `GAM_WRITE_SCOPE_AD_UNIT` set to its parent for that one create only; then set it to the new unit.

## Known limitations

Listed in the [changelog](../CHANGELOG.md) under 1.0.0 (the place lookup was fixed in 1.2.0). What is planned: [roadmap](../ROADMAP.md).

## Testing

What was run against these tools before release, and what it found: [testing.md](testing.md).
