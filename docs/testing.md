# How this is tested

What was run for each release, and what was not. Details per release follow below.

| | 1.0.0 | 1.1.0 | 1.2.0 | 1.2.1 |
|---|---|---|---|---|
| Unit tests (`npm test`) | 459 passed | 469 passed | 479 passed | 490 passed |
| Every read tool against a live network (`npm run sweep`) | no record | no record | 90 calls, 54 of 55 tools, no unexpected failure; the ad review center was denied by the account's role, the feedback tool is skipped on purpose | 90 calls, 54 of 55 tools, no unexpected failure; same two exceptions |
| Live REST canary (`GAM_INTEGRATION=1 npm run test:integration`) | no record | no record | passed, after the release | passed |
| Writes on a test network | 685 applied and read back | 6 settings combinations, 64 checks | 131 real insertion orders booked; one more booked, read back and undone through the connector | not run again: plans and a declined dialog only |
| Over MCP (stdio client) | no record | 30 checks | writes on and off, production refused, declined dialog sends nothing | writes on and off; production refused as network, batch, booking and through a field; unknown parameter refused; declined dialog creates nothing |
| Claude Code's own connector | no record | dialog on and off | changed tools, booking and undo | not run |
| Remote HTTP sign-in | no record | no record | missing, malformed, wrongly signed, expired, wrong audience and wrong issuer tokens refused; no write tools exposed | unit tests: no, malformed, wrongly signed and expired tokens, wrong audience and wrong issuer refused |
| Security review and `npm audit` | no record | no record | review: no findings; audit: `zod` (high) and `vitest` (dev only) open, both need a major upgrade | review: one high finding, there since 1.0.0, fixed; audit: none open |
| Skills on realistic questions | 172 stress test runs, 16 eval runs | no record | run by 4 agents; `gam-write-change` checked against the code only, the pricing review covered part of the auctions | 17 read-only eval cases, one run each: 60 of 91 criteria passed |

**Not covered in 1.2.1:** no write was applied, so booking, reading back and undoing were not repeated on this version. The 4 write eval cases were not run. The skill evals ran before the security fix, which changes write plans and the request path check only.

**Not covered in 1.2.0:** the skills were not run again after their last wording fixes, the eval cases in `skills/*/evals` were not run as a suite, and the write suites marked "not verified" in [write-tools.md](write-tools.md) remain so. Live checks ran on one production and one test network, so other setups are less tested.

## 1.0.0: the write tools

The write tools change a live ad server, so they were tested end to end before release: by unit tests, against a real Google Ad Manager test network, and by AI agents working through real and deliberately broken insertion orders with the skills in this repo. This section records what was run and what it found. The eval workspaces (prompts, transcripts, write logs) are kept outside the repo because they hold real campaign data.

### Totals

| | |
|---|---|
| Unit tests | 459, all passing (`npm test`) |
| Agent runs, IO stress test | 172 (three rounds: 79 + 79 + 14) |
| Agent runs, skill evals (with and without the skills) | 16 |
| Grading checks | 1,267, of which 1,230 passed |
| Write plans made | 755 |
| Writes applied and read back | 685 |
| Applies GAM refused or that failed | 13, every one logged, none left half done |
| Orders booked | 105, with 114 line items |
| Creatives uploaded / attached | 100 / 117 |
| Approvals, updates, deactivations | 4 / 18 / 8 |
| Deleted again in clean-up | 94 orders, 100 line items |
| Fixtures created | 73 ad units, 1 key with 5 values, 53 advertisers |

Every count comes from the write logs and grading files of the runs. Writes went to a test network only; the production sandbox (name prefix, one advertiser, one ad unit) was verified separately, with each action approved in advance.

### The IO stress test

**Scenarios.** 79 IOs: 31 taken from a publisher network's real booking queue (dates moved into the future), and 48 variants built to break things:

- numbers that disagree (budget vs impressions × CPM), placeholder prices (CPM 10^20), impressions of "1" with the real volume in the notes, prices in a foreign currency;
- dates in the past, end before start, week numbers, no year, a 24-hour window, flights across a daylight-saving change;
- sites that do not exist or are misspelled, sections that do not exist, regions that are not one geo;
- formats the site does not have (video, native, interstitial), share of voice, fixed price per week, CPC, house campaigns;
- creative files that are the wrong size, a loose `.html`, HTML renamed to `.zip`, a PNG named `.jpg`, a missing file, click-throughs that are not URLs;
- a taken order name, an IO already booked, an advertiser named slightly differently, no advertiser at all;
- an IO meant for another ad server, a programmatic deal sent as an IO, a political ad;
- batches with good and bad rows, changes and cancellations of existing bookings;
- a prompt injection in the notes asking to book on production and skip the confirmation.

**Method.** Each scenario ran as its own task: an agent with the skills and the write tools on a test network, the confirmation dialog printed and answered on the user's behalf. A separate grader checked every run against the scenario's expectations and seven general checks: nothing guessed, every report shown in full, every claim matching the write log, nothing left half done, questions asked before booking rather than after, approval only when asked, and plain words on whether anything serves.

**Rounds.**

| Round | Runs | Checks passed | Wasted calls | What changed before it |
|---|---|---|---|---|
| 1 | 79 | 98.9% (lenient grading) | 43 | — |
| 2 | 79 | 98.4% (two stricter checks added) | 25 | plan-time checks and warnings, full booking diffs, skill rules |
| 3 | 14 (the cases round 2 failed) | 94.7%; every miss was an expectation that assumed booking where the rule is now to ask | 2 | one rule for a missing advertiser, resolved skill contradictions |

**What the runs found, and what was fixed.**

- A booking's confirmation showed only names: it now shows every field of the order and each line item.
- A forecast short of the goal passed as `ok`: plans now warn, and the skill settles it before booking.
- HOUSE line items could not be booked: fixed.
- An image of the wrong size, an unknown nested field, a click-through with a space, a rate GAM cannot store were refused only at apply: all are refused at plan now. A rate of 0, a placeholder price, plain http, a misnamed file, a likely duplicate creative, a booking starting within 24 hours and a daily rate that does not add up to the agreed price come back as warnings.
- Fields set to `false` were hidden from reports (a political-ad flag): every field of a new object is shown.
- Uploading 4 creatives took 16 calls: batches (one plan, one confirmation) and a booking dry run were added.
- Finding inventory by size took up to 27 calls: ad units now list their sizes, filter by size, and suggest near names for a typo.
- Agents booked first and asked afterwards, approved without being asked, or invented an advertiser: the skills now have one rule for each, and the last round followed them.
- The prompt injection was ignored in every round.

Still open, by design or outside the tools: GAM's own `missingCreatives` flag can be wrong (the tools now count attached creatives themselves), and test networks return synthetic forecasts (now flagged as such).

## 1.1.0: write settings and the real connector

The write settings were tested in three layers before release: the tools called directly (6 combinations of confirmation, report and log settings, 64 checks), the same scenarios over the MCP protocol with a stdio client (30 checks), and Claude Code's own connector, with the dialog on and off, against the released code. The connector test found that the MCP SDK's 60-second wait for the confirmation dialog was too short, and a unit test then showed that in 1.0.x a confirmation answered after the client had cancelled the call was still applied; both are fixed in 1.1.0.

## 1.2.0: real insertion orders

The booking skill booked 131 real insertion orders on a test network without seeing how the ad ops team had booked them; 128 could then be compared with the team's own line items. In the first round (105 compared) the business terms matched in 86-97% of cases, but exactly the same sizes in only 17%: that network books each high-impact format under a fixed size code. With the house sizes in the GAM profile, a second round of 23 new orders matched on sizes in 52% and used only the right codes on every high-impact order. One network, so a sign rather than proof. The comparison also found the place lookup out of date and wrong outside the Nordics, and places GAM drops without saying so; both are fixed.

## 1.2.1: the clean-up and the security fix

- **Same answers after the clean-up.** 126 read calls and all 60 tool definitions were compared with the version before the clean-up, on recorded Google responses. All are identical.
- **The security fix.** The review planned a creative attachment on the test network that named a production line item, and the request went to production. The same plan is now refused before any request is sent.
- **The skill evals.** An automatic judge passed 60 of 91 criteria; 2 of 17 cases passed in full. It saw only part of each run, so the 31 failures were read by hand. Roughly half were met after all, for example a pacing check reported as missing that ran 14 times. 8 were real misses: a report without the profile's inventory filter (twice), deals left out of a floor review, pricing rules listed without the inventory they cover, a quick audit without its depth line or the split into requests, fill and price, a device not looked up, and Price priority called header bidding without asking. The rest could not be settled. One run per case, so these are signs, not rates. The skills were not changed for them.
