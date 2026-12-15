# gam-domain-audit

> **You:** Is our biggest site broken? Quick triage, last 7 days.

**Claude:**

Audit: harbourpost.example (largest by revenue) · Triage · 24–30 Nov vs the 2 prior weeks · internal · profile applied

| | This week | 2 weeks ago | Peer median change |
|---|---|---|---|
| Ad requests | 33.1M | 41.0M (−19%) | −3% |
| Impressions | 25.8M | 28.7M (−10%) | −3% |
| Fill | 77.9% | 70.0% | flat |
| eCPM | €3.41 | €3.18 (+7%) | +2% |
| Revenue | €88.0k | €91.3k (−4%) | −2% |
| Viewability | 61.2% | 62.0% | 67.5% |

**Verdict: not broken.** Revenue is close to its peers. Two things changed on this site only.

**Findings**
1. **Requests down 19% while fill rose 8 pp** (*Corroborated*: daily trend + unit report; no GAM change logged). The requests that disappeared were mostly unfilled ones, which fits a lazy-load or refresh change on the page. Real traffic loss would not raise fill. **What would prove this wrong:** pageviews down by the same ~19%. **Owner:** ad tech.
2. **Viewability 61%, just above the 60% target, 6 pp under peers** (*Measured*). Almost all of the drag is `rectangle_front` at 23% on 2.1M impressions; without it the site is at 66%. That slot is fetched before it is on screen. A price opportunity: fetch it later. **Owner:** publisher developers.
3. **Requests for undefined codes** `rectangle_11`–`rectangle_13` (*Measured*, low value): about 900 a week. Impressions roll up to the parent unit, so this is an attribution gap, not lost revenue. **Owner:** ad ops.

Not covered in a triage: demand mix, floors, sizes, ads.txt. Ask for a Standard audit to include them.
