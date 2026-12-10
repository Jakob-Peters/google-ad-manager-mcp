# gam-breakage-check

> **You:** Did anything break yesterday?

**Claude:**

Break check · Tue 1 Dec vs Tue 24 Nov and the 7-day average · web display · profile applied (outage line −50%)

**One break found.** Everything else is within normal range.

### 1. harbourpost.example: anchor and interstitial stopped serving on 1 Dec
- **Detectors fired:** 2 (unit requests −99%; site active-unit count −40%).
- **Footprint:** `anchor` went from 310k requests a day to 420; `interstitial` from 46k to 3. Every other unit on the site kept its volume (in-page units −2%). A sharp, uneven footprint like this is a tag or page change, not lost traffic.
- **Since:** 1 Dec, all day. No change to these ad units, placements or the network is logged in GAM, so the page stopped requesting them.
- **Loss:** about €1.9k a day (median of the last 7 healthy days), unless the formats were removed on purpose.
- **Who checks:** ad tech and the publisher's developers. First confirm whether removing anchor and interstitial was intended (a UX or Core Web Vitals decision would make this a known trade-off, not a fault).

### Checked, no issue
- No site lost 50% of its requests.
- No demand channel collapsed: Ad Exchange −6% vs last Tuesday, +2% vs the 7-day average.
- No viewability jump.
- Revenue holding while requests hold, on every site.

### Not alerted
- Bulk filler volume −30% on northwindauto.example: filler rises and falls with auction depth, so on its own it is not a signal.
