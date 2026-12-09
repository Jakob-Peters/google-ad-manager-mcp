# Audit output

## Evidence tags
Every finding carries one:
- **Measured**: read directly from one GAM report or config.
- **Corroborated**: two independent GAM views agree (config + report, report + change history, two report types).
- **Inferred**: a plausible mechanism not yet confirmed.

Anything with a money estimate, or going to a publisher, must be Corroborated. The top 3 findings each carry a "what would falsify this" line. Absence of data is not evidence of absence: write "not measurable", never "not delivering". Offer the deliberate-policy reading where one exists ("this may be intentional if ...").

## Changes before faults
| Movement + | Reading |
|---|---|
| a logged change on that date (`gam_change_history`) | expected consequence of the change; name it |
| nothing logged | a finding; say "nothing logged on this date" |

## Patterns need the peer set
A structural pattern is only a finding if the domain differs from the peer median. If it sits at the median, there is no finding. State the peer set and its size.

## Money at stake
- At-stake = (reference - current) x affected volume, where the reference is a sibling unit, a peer median or the profile target. Never an aspirational number.
- Give conservative and optimistic columns; headline totals use conservative only. Do not double-count overlapping levers.
- Never value filler volume at auction prices. More density has a price: state the eCPM cost next to the volume gain. A floor change has two sides: impressions that find no bid earn nothing.
- An arithmetic difference is not an at-stake number unless the mechanism is verified.

## Pricing wording (neutral)
Rates and floors are guidelines, not locks; the aim is that nothing is sold cheap by accident. Three bands: at or above reference; below reference but above floor; well below floor. Never write "wrong", "violation" or "too cheap"; always allow that it may have been intentional. Split by creative size before comparing: a blended order across sizes cannot be compared to one rate.

## Report structure
1. **Header**: domain, depth, window, mode (internal / publisher-facing), peer set, revenue lens, profile applied or not, currency.
2. **KPI table**: requests, impressions, fill, eCPM, revenue, viewability; domain vs peer median vs previous period. Ratios recomputed from parts.
3. **Verdict**: two or three sentences. If it is fine, say it is fine.
4. **Findings**, ranked by money at stake: finding, evidence tag, mechanism, owner (ad ops, ad tech, sales, editorial, publisher), falsifier for the top 3.
5. **Anomalies**: anomaly, evidence, plausible causes, who checks.
6. **Backlog**: `# | Finding | Value / week | Effort S/M/L | Confidence H/M/L | Evidence | Owner | Type (quick win / structural / coverage / strategic)`, quick wins first.
7. **Measurement plan**: for each backlog item, the before/after check: 7 complete days each side, decomposed requests x fill x eCPM, against the trailing 4-week baseline.

Holding the cap: rank, then cut. Name what was cut ("4 smaller findings omitted, ask for the rest"). Cut charts first, prose second, findings last; never cut evidence from a finding you keep.

## Publisher-facing mode
- The mechanism stays internal, the outcome goes out. Classify each finding while analysing: shareable, shareable after rewording, internal only (omitted, not softened).
- Peers appear only as one anonymous aggregate of at least 3.
- Money is conservative, rounded and framed as upside.
- Only Corroborated findings. Say uncertainty plainly.
- Never produce internal and publisher-facing versions in one response.
- Structure: scorecard, trend and events, traffic health, demand mix, opportunities (each with its cost), agreed actions.
