# gam-availability-forecast

> **You:** Can we sell 2 million 300x250 impressions on our largest site in January?

**Claude:**

**Yes.** 2M 300x250 on harbourpost.example in January 2027 is comfortably available: GAM forecasts about 6.4M available and no shortfall.

"Largest site" here means highest revenue (harbourpost.example, €360k last 30 days). By traffic the largest is cityguide.example; say so if you meant that one.

| Jan 1–31, 2027 | Impressions |
|---|---|
| Requested | 2,000,000 |
| Matched (all 300x250 on the site) | ~7.1M |
| Available | ~6.4M |
| Already committed | ~0.7M (about 10%) |
| Viewable available (for a vCPM deal) | ~4.0M |

**Resolved targeting:** ad unit harbourpost.example (90001000) including its children · 300x250 · 2027-01-01 to 2027-01-31 (Europe/Amsterdam) · Standard, CPM, lifetime goal 2M.

**Caveats**
- The tool reported no `defaults_applied` or `selfHealed`: the forecast answers exactly this question.
- Two explicitly targeted units under the site (`read_desktop`, `interstitial`) are not included, because only line items that target them directly can serve there. They are not normal 300x250 positions.
- 14 line items compete for this inventory; the largest overlap is about 120k.

A forecast is an estimate, not a delivery promise. Availability shrinks as other January campaigns are booked.
