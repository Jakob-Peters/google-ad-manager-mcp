<div align="center">

<img src="assets/banner.svg" alt="Open Source · Google Ad Manager MCP" width="100%">

<br>

**An open-source MCP server that gives Claude (or any MCP client) access to a Google Ad Manager network: reads, and opt-in writes you confirm.**

[![Version](https://img.shields.io/badge/version-1.2.1-4f8cff?style=flat-square)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-34c38f?style=flat-square)](LICENSE)
[![Mode](https://img.shields.io/badge/mode-read%20%2B%20opt--in%20write-0b1220?style=flat-square)](#safety)
[![Tools](https://img.shields.io/badge/tools-55%20read%20%2B%205%20write-4f8cff?style=flat-square)](#tools)
[![MCP](https://img.shields.io/badge/MCP-compatible-7c5cff?style=flat-square)](https://modelcontextprotocol.io)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)

[**Quick start**](#quick-start) ·
[**What's new**](#whats-new-in-v121) ·
[**Skills**](#skills) ·
[**Tools**](#tools) ·
[**Why REST + SOAP**](#why-rest-and-soap) ·
[**Deploy**](#remote-vercel) ·
[**Roadmap**](#roadmap) ·
[**Changelog**](CHANGELOG.md)

</div>

---

https://github.com/user-attachments/assets/f40376e3-e728-44a3-88ce-36e22bf7286e

<sub>The advertisers and numbers in the video are made up.</sub>

Reports, forecasts, pacing, delivery diagnosis, inventory, targeting, creatives, deals and change history, in plain language. **55 read-only tools**: none of them creates, changes or deletes anything in your network. **5 write tools**, off unless you switch them on, make changes the safe way: you see and confirm every one.

## What's new in v1.2.1

**Security fix: update if you use the write tools.** Since 1.0.0, a creative attachment planned on one network could name a line item of another, production included, and the request went there. Plans and the client now refuse that. Also fixed: a booking GAM did not answer is no longer logged as failed. See the [changelog](CHANGELOG.md).

## What's new in v1.2.0

Tested on a live network and against real insertion orders. Reports can be sorted and are read in full, line items show every delivery setting and their sizes, sponsorships can be forecast by share of voice, places are looked up live worldwide, and a misspelled parameter is refused instead of ignored. The booking skill handles split budgets, house sizes and video. **Some output fields moved or were renamed**: see the [changelog](CHANGELOG.md).

## What's new in v1.1.0

Write tools you can tune: confirm each write in a dialog or in the chat (`GAM_WRITE_CONFIRM`), choose how much the report shows (`GAM_WRITE_REPORT`), keep the write log on disk or in memory (`GAM_WRITE_LOG`); `gam-setup` asks about them. It also fixes a safety bug in 1.0.x: a confirmation answered after the client had stopped waiting could still apply the write. See the [changelog](CHANGELOG.md).

## What's new in v1.0.0

<table>
<tr>
<td width="50%" valign="top">

**Write tools, off by default**<br>
Book campaigns, change line items, upload creatives, manage inventory, key-values, floors and more through the full REST API. Every write is plan → you confirm → apply → read back, shows every field that changed, and can be undone. Writes go to a test network unless you switch production on. See [docs/write-tools.md](docs/write-tools.md).

</td>
<td width="50%" valign="top">

**Checks before you confirm**<br>
Plans refuse what GAM would refuse at apply (wrong image size, bad click-through, unknown fields, impossible prices) and warn about what is legal but unlikely: a forecast short of the goal, a free guaranteed line item, a likely duplicate creative. Batches and booking dry runs keep it to one confirmation.

</td>
</tr>
<tr>
<td valign="top">

**Booking skills**<br>
`gam-booking`, `gam-campaign-changes` and `gam-write-change` turn an IO into a booking the safe way: read the IO for contradictions, ask before guessing, book as a draft, report every change, approve only when asked.

</td>
<td valign="top">

**Tested on real IOs**<br>
172 agent runs on real and deliberately broken insertion orders, 685 writes on a test network, graded against 1,267 checks. What was run and what it found: [docs/testing.md](docs/testing.md). Known limitations are in the [changelog](CHANGELOG.md).

</td>
</tr>
</table>

Earlier: v0.3.0 added Agent Skills, a network profile (`gam-setup`) and shared analysis rules; see the [changelog](CHANGELOG.md).

Earlier releases: see the [changelog](CHANGELOG.md).

## Quick start

```sh
git clone https://github.com/Jakob-Peters/google-ad-manager-mcp.git
cd google-ad-manager-mcp
npm install
cp .env.example .env   # fill in the three GOOGLE_* values (see Setup)
claude mcp add gam -- npx tsx "$PWD/src/server.ts"
```

Then ask Claude things like:

> *"Why isn't line item 1234567 delivering?"*<br>
> *"How did our ad units perform yesterday?"*<br>
> *"Can we sell 2M 970x250 impressions in Germany next month?"*<br>
> *"Which pricing rules apply to this ad unit, and what are the floors?"*<br>
> *"Who changed this order last week?"*

## Setup

You need a Google Cloud service account with a JSON key, added in GAM under **Admin → Global settings → API access**. Enable API access, then add the service account as a user with a role that can read what you need. Note your network code from the same page.

| Variable | Value |
|---|---|
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` | The service account's email |
| `GOOGLE_PRIVATE_KEY` | The private key from the JSON key file, `\n`-escaped on one line |
| `GOOGLE_AD_MANAGER_NETWORK_CODE` | Your network code |

The server reads `.env` from its own directory. It starts and lists tools without credentials; tools return an actionable error until `.env` is filled in. See [`.env.example`](.env.example) for the optional settings, including the write switches (`GAM_WRITE_*`); writes need a service account role that can edit what you want to change.

### Local (stdio)

<details open>
<summary><b>Claude Code</b></summary>

Inside this repo, `.mcp.json` registers the server as `gam` automatically. From anywhere else:

```sh
claude mcp add gam -- npx tsx /path/to/google-ad-manager-mcp/src/server.ts
```

</details>

<details>
<summary><b>Claude Desktop</b></summary>

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "gam": {
      "command": "npx",
      "args": ["tsx", "/path/to/google-ad-manager-mcp/src/server.ts"]
    }
  }
}
```

</details>

### Remote (Vercel)

`vercel deploy --prod` serves the same read tools at `https://<your-deployment>/mcp` over stateless Streamable HTTP, with an unauthenticated `/health`. Set the three `GOOGLE_*` variables on the project, plus one auth mode:

<details>
<summary><b>Shared token</b>: the simplest option</summary>

Set `MCP_BEARER_TOKEN` and send it as `Authorization: Bearer <token>`:

```sh
claude mcp add --transport http gam https://<your-deployment>/mcp --header "Authorization: Bearer <token>"
```

</details>

<details>
<summary><b>Your own OAuth server</b>: for Claude Desktop custom connectors</summary>

Set `JWT_SECRET` (HS256), optionally `GAM_JWT_ISSUER` / `GAM_JWT_AUDIENCE`, and `OAUTH_AUTHORIZATION_SERVER`. The server then publishes RFC 9728 metadata at `/.well-known/oauth-protected-resource`, so clients such as Claude Desktop's custom connectors can sign in.

</details>

With neither set, the endpoint refuses every request.

<details>
<summary>Deployment notes</summary>

- Leave Vercel Authentication off: MCP clients cannot pass Vercel's SSO. The bearer check above is the access control.
- `catalog/**` must stay bundled (`includeFiles` in `vercel.json`), or `gam_report_metadata` fails in the function.
- The rate-limit queue and token cache are per process, so concurrent functions multiply them. Report jobs poll for up to 180 s inside a 300 s function limit.

</details>

## Why REST and SOAP

```mermaid
flowchart LR
    C["Claude / any MCP client"] -->|MCP| S["google-ad-manager-mcp<br/>55 read tools + 5 opt-in write tools"]
    S -->|"most reads, all writes"| R["GAM REST API<br/>rev 20261210"]
    S -->|"only the gaps"| P["GAM SOAP API<br/>v202608"]
    R --> G[("Your GAM network")]
    P --> G
```

Google's [Ad Manager REST API](https://developers.google.com/ad-manager/api/reference/rest) (`admanager.googleapis.com/v1`) is generally available since December 2026, but does not cover everything yet. As of discovery revision 20261210 it handles forecasting, creatives, proposals, users and yield groups, but a few things are still SOAP-only:

- PQL, which also powers `gam_change_history`
- ads.txt diagnostics
- team memberships
- forecasts and traffic data that target device categories: REST accepts the targeting but ignores it and returns run-of-network numbers

So this server is a hybrid. REST is used wherever it covers the job, pinned to a discovery revision, and SOAP (`v202608`) fills the gaps.

Google has [deprecated SOAP](https://developers.google.com/ad-manager/api/soap/deprecation): API clients new to it are blocked from 1 February 2027, and it shuts down on 1 March 2028. Until the items above move to REST, a setup that cannot use SOAP has everything except those.

> [!IMPORTANT]
> **The goal is REST-only.** As Google moves each remaining service to REST, the matching tool moves over and its SOAP code is deleted. A canary test (`GAM_INTEGRATION=1 npm run test:integration`) starts failing the day REST honours device categories, which is the signal to drop that fallback too.

## Tools

Tool names describe the job; descriptions carry the GAM UI's wording ("Key-values", "Traffic explorer", "Pricing rules", "Ad review center") so the model can map UI language to the right tool.

<details open>
<summary><b>Reporting</b> (3)</summary>

| Tool | What it does |
|---|---|
| `gam_run_report` | Interactive Reports: presets, computed totals, `where`/`having` filters |
| `gam_saved_reports` | List and run saved UI reports, incl. ad speed |
| `gam_report_metadata` | Dimensions, metrics and date ranges per report type |

</details>

<details>
<summary><b>Forecasting</b> (5)</summary>

| Tool | What it does |
|---|---|
| `gam_traffic_data` | Traffic explorer: historical and forecast traffic, and what's already sold |
| `gam_forecast_availability` | Availability for a prospective booking |
| `gam_forecast_existing_line_item` | Availability for an existing line item |
| `gam_forecast_delivery` | Predicted delivery for existing line items |
| `gam_forecast_adjustments` | Traffic forecast segments and manual adjustments |

</details>

<details>
<summary><b>Delivery & troubleshooting</b> (9)</summary>

| Tool | What it does |
|---|---|
| `gam_find_line_items` / `gam_get_line_item` | Search and read line items |
| `gam_find_orders` / `gam_get_order` | Search and read orders |
| `gam_check_pacing` | Pacing verdicts for a line item or a whole order |
| `gam_diagnose_line_item` / `gam_diagnose_order` | One-call "why isn't this delivering?" |
| `gam_change_history` | Who changed what, and when |
| `gam_line_item_templates` | Line item templates |

</details>

<details>
<summary><b>Creatives</b> (4)</summary>

| Tool | What it does |
|---|---|
| `gam_line_item_creatives` | Creatives on a line item, with per-creative delivery and preview on page |
| `gam_find_creatives` | Search creatives |
| `gam_creative_templates` | Standard and custom creative templates |
| `gam_creative_config` | Native styles, creative wrappers and creative sets |

</details>

<details>
<summary><b>Inventory & targeting</b> (11)</summary>

| Tool | What it does |
|---|---|
| `gam_ad_unit_tree` / `gam_get_ad_unit` | Browse and read ad units |
| `gam_ad_unit_sizes` / `gam_find_placements` | Sizes and placements |
| `gam_targeting_keys` / `gam_targeting_values` | Key-values and their reportability |
| `gam_audience_segments` | Audience segments and their categories |
| `gam_geo_lookup` | Location name → geo criteria id |
| `gam_labels` / `gam_technology_targets` | Labels; device, browser and OS catalogs |
| `gam_suggested_ad_units` | Ad unit suggestions from unregistered tags |

</details>

<details>
<summary><b>Video</b> (4)</summary>

| Tool | What it does |
|---|---|
| `gam_video_content` / `gam_cms_metadata` | Video content, bundles and CMS metadata |
| `gam_ad_rules` | Ad rules, ad spots and break templates |
| `gam_taxonomy_categories` | Content taxonomy and Google ad categories |

</details>

<details>
<summary><b>Deals & programmatic</b> (6)</summary>

| Tool | What it does |
|---|---|
| `gam_find_proposals` / `gam_get_proposal` | Proposals and their line items |
| `gam_private_auctions` | Private auctions and their deals |
| `gam_pricing_rules` | Floors and targets per pricing rule |
| `gam_yield_groups` | Yield groups and yield partners |
| `gam_programmatic_buyers` | Buyers, bidders, exchange advertisers and brands |

</details>

<details>
<summary><b>Network & admin</b> (10)</summary>

| Tool | What it does |
|---|---|
| `gam_network_info` | Network settings, currency and time zone |
| `gam_teams` / `gam_users` | Teams and users |
| `gam_companies` | Advertisers, agencies and partners |
| `gam_sites` / `gam_child_publishers` / `gam_mobile_apps` | Sites, MCM child publishers, apps |
| `gam_ads_txt_diagnostics` | ads.txt status per domain |
| `gam_admin_config` | Roles, custom fields, signal mappings and more |
| `gam_ad_review_center` | Ads that ran and their review state |

</details>

<details>
<summary><b>Other</b> (3)</summary>

| Tool | What it does |
|---|---|
| `gam_find_advertiser` | Brand name → advertisers and all their orders, tolerant of spelling variants |
| `gam_pql_query` | PQL `SELECT`, bind variables only |
| `gam_submit_feedback` | Lets the model report friction with the tools (stderr + optional JSONL log; never touches GAM) |

</details>

<details>
<summary><b>Write</b> (5, off unless <code>GAM_WRITE_ENABLED=true</code>)</summary>

| Tool | What it does |
|---|---|
| `gam_write_plan` | Plans a change, a booking (order + line items) or a batch: sends nothing, returns the full diff, warnings and checks |
| `gam_write_apply` | Applies a plan after the user confirms it (in the client's dialog, or in the chat with `GAM_WRITE_CONFIRM=none`), reads the result back and reports the changed fields (`GAM_WRITE_REPORT`) |
| `gam_write_revert` | Plans the undo of an applied change from the logged snapshot |
| `gam_write_log` | The local write log (plans and changes, before/after) and the audit trail check |
| `gam_write_assets` | The creative files plans may use: real type and pixel size of each |

How the write flow works, the switches and the production sandbox: [docs/write-tools.md](docs/write-tools.md).

</details>

The server also ships MCP prompts (set up a profile, diagnose delivery, yesterday's performance, availability, traffic and sell-through, recent changes, ad speed) and server instructions that route questions to the right tools and carry the shared analysis rules.

<details>
<summary>More details: geo data, access groups, what's not covered</summary>

- `gam_geo_lookup` looks places up live, worldwide. Names are English and without accents; accents in a search are handled, translation is not.
- Every tool carries MCP `annotations` (`readOnlyHint` and friends) and `_meta["gam/group"]`: `read`, `reporting` (`gam_run_report`, `gam_saved_reports`, `gam_report_metadata`) or `write` (the five `gam_write_*` tools, registered only when writes are switched on). A proxy in front of the server can use them to gate tools per user. The map lives in `src/tools/groups.ts`.
- Large parts of the GAM UI have no API (billing, payments, optimization, protections, inventory rules), so they are not here.

</details>

## Skills

[Agent Skills](https://docs.claude.com/en/docs/agents-and-tools/agent-skills/overview) are packaged workflows the model loads when a request matches. The first eight use only the read tools and never change anything in GAM. The last three work with the [write tools](docs/write-tools.md), which are off unless you switch them on. How they were tested before release (172 agent runs on real and deliberately broken insertion orders, 685 writes on a test network) is in [docs/testing.md](docs/testing.md).

| Skill | Use it for |
|---|---|
| `gam-setup` | Build or update your profile: detects the network, asks only what GAM cannot tell, saves `gam-profile.md` |
| `gam-status-report` | Daily, weekly or monthly status: KPIs vs the previous period, movers split into traffic, fill and price, demand split, campaigns behind pace |
| `gam-breakage-check` | Broken tags, sites or units going dark, channel collapses (daily), and slow drift over 8 weeks (weekly) |
| `gam-domain-audit` | One site end to end, from a quick triage to a full audit with a ranked backlog |
| `gam-ad-unit-review` | Sizes configured vs delivered, fill by unit class, zero-demand units, dead units, placement gaps |
| `gam-pricing-and-demand-review` | Demand mix, floors and pricing rules, deals, and whether anything is sold below its reference price |
| `gam-delivery-troubleshooting` | Why a campaign is not delivering, and which campaigns are behind |
| `gam-availability-forecast` | Can we sell it, how much is already sold, will campaigns starve each other |
| `gam-write-change` | Any change, the safe way: plan, full diff, confirm, apply, every change and the final state shown; undo and audit |
| `gam-booking` | Book a campaign from an IO: order, line items, creatives uploaded and attached, validated by GAM before anything exists, checked against the forecast |
| `gam-campaign-changes` | Edits to running campaigns: dates, goal, targeting, frequency caps, pause and resume, reservations, approvals, creative swaps and reuse |

**Install in Claude Code** (all skills for your user):

```sh
mkdir -p ~/.claude/skills
cp -r skills/gam-* ~/.claude/skills/
```

Or copy them into a project's `.claude/skills/` to share them with a team through the repo.

**Install in claude.ai**: zip one skill folder (for example `cd skills && zip -r gam-setup.zip gam-setup -x '*/evals/*'`) and upload it under *Settings → Capabilities → Skills*. Repeat per skill.

**Start with `gam-setup`.** Ask "set up my GAM profile". In Claude Code it saves `gam-profile.md` (project folder or `~/.claude/`); in claude.ai it prints a profile block to paste into your Project instructions, which every chat in that project then applies. Without a profile the skills still work and judge against the network's own history. Clients without skills can use the `setup` prompt instead.

See [`examples/`](examples) for what each skill returns, on a made-up network.

Each skill has an `evals/` folder with test cases in the format `claude plugin eval` reads; the prompts are generic ("our largest site") so they run on any network. The write evals need a test network and their placeholders filled in; `book-io` prices in DKK.

## Safety

- **Read-only by default.** The 55 read tools never create, update or delete line items, orders, creatives, ad units, targeting or any other network setting. The only things they create are report and forecast jobs: reports are hidden, API-only definitions reused across identical runs, and forecasts are computed without saving anything. For reads, the service account needs no edit permissions, only view access and permission to run reports.
- **Writes only when switched on.** The write tools are not even registered unless `GAM_WRITE_ENABLED=true`. Then every write is planned first (nothing sent), shown whole, confirmed by the user (in the client's dialog by default; `GAM_WRITE_CONFIRM=none` lets the agent ask in the chat instead, never on production), checked for drift, applied, read back and logged for undo. A confirmation that comes back after the client stopped waiting is refused. They write to the test network unless production is switched on separately, and production writes stay inside a sandbox the server enforces. See [docs/write-tools.md](docs/write-tools.md).
- **One network.** Tools only address `GOOGLE_AD_MANAGER_NETWORK_CODE` (and `GAM_TEST_NETWORK_CODE` when set).
- **Rate-limited.** Every call goes through a queue, because GAM quotas are shared across the network and with the UI.

## Response conventions

| | |
|---|---|
| **Money** | Always `{amount, currency}`, converted exactly once (REST units+nanos, SOAP and report micros) |
| **Rates** | Fractions (0.5961 = 59.61%) |
| **Dates** | ISO strings; SOAP datetimes carry the network time zone (`2026-08-24T14:58:03 Europe/Berlin`) |
| **Lists** | Report `truncated` honestly and return a continuation token; caps and client-side filters surface a `note` |
| **Assumptions** | Anything assumed or repaired is flagged (`defaults_applied`, `selfHealed`, `valueNotes`, `checks_skipped`). Silence means nothing was touched |
| **Verdicts** | `gam_diagnose_*` and `gam_check_pacing` ship the delivery figures they rest on, and `contradictions` when a failed check meets an item that is still serving |

## Development

| Command | What |
|---|---|
| `npm test` | Unit tests, no network |
| `npm run typecheck` | TypeScript check |
| `npm run dev` / `npm start` | Run the stdio server (tsx / built) |
| `npx tsx scripts/smoke.ts <tool> '<json>'` | Call one tool against your live network |
| `npm run sweep [-- --network <code>]` | Call every tool and `kind` against your network (read-only: 1 to 3 report jobs, 4 forecasts); fails on any unexpected error |
| `GAM_INTEGRATION=1 npm run test:integration` | Live REST canary (2 forecasts) |
| `npm run pin-discovery` | Re-pin the REST discovery revision and regenerate the report catalog in `catalog/` |
| `npm run extract-wsdl -- <Service>` | Write a WSDL type digest for a SOAP service to `catalog/wsdl/` |

Every `Rest*` interface is checked against the pinned discovery schema in `npm test`, so a field that does not exist in the API fails the build.

## Roadmap

- **Several GAM networks from one server.** Today it is one network per instance, plus an optional test network; until then, add the server once per network.
- **AdCP and AAMP**: translation layers so buyers' agents can book direct campaigns, with the publisher approving.
- **REST only**, before Google shuts SOAP down on 1 March 2028.

Details and the rest: [ROADMAP.md](ROADMAP.md). Wishes are welcome as [issues](https://github.com/Jakob-Peters/google-ad-manager-mcp/issues).

## Author

<table>
<tr>
<td>

**Jakob Peters**<br>
Ad tech, programmatic and AI tooling. Also built [opensincera-mcp](https://github.com/Jakob-Peters/opensincera-mcp).

[![LinkedIn](https://img.shields.io/badge/LinkedIn-Jakob%20Peters-0a66c2?style=flat-square&logo=linkedin&logoColor=white)](https://www.linkedin.com/in/jakob-peters-70429419b/)
[![GitHub](https://img.shields.io/badge/GitHub-Jakob--Peters-181717?style=flat-square&logo=github&logoColor=white)](https://github.com/Jakob-Peters)

</td>
</tr>
</table>

Found a bug or a tool that fights you? [Open an issue](https://github.com/Jakob-Peters/google-ad-manager-mcp/issues).

## License

[MIT](LICENSE) © Jakob Peters

Not affiliated with Google. Built against Google's official REST and SOAP APIs.
