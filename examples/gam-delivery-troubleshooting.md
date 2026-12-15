# gam-delivery-troubleshooting

> **You:** Which of our direct campaigns are behind right now?

**Claude:**

**Verdict: 12 direct line items in 10 orders are behind as of 3 Dec. Of these, 6 will finish short; the other 6 should catch up.** Pacing flagged below 85% of expected (profile).

How I checked: listed all 214 delivering Standard line items, screened delivered ÷ goal against the share of flight elapsed, confirmed the 12 flagged with GAM's pacing check, then ran a delivery forecast on them (projected final = delivered + forecast remaining).

### Will finish short

| Line item | Ends | Delivered vs expected | Projected / goal | Likely cause | Owner |
|---|---|---|---|---|---|
| Riverside Dental – Display Plus (70000412) | 6 Dec | 31% vs 52% | 38% of 120k | Targets one ad unit; only 9k matching impressions left | Trafficker: widen targeting |
| Coastal Bank – December ROS (70000377) | 31 Dec | 18% vs 26% | 71% of 400k (−116k) | Gets all matching inventory; goal too big for the targeting. November also ended at 69% | Sales: tell the client now |
| Holiday Market topscroll (70000588) | 13 Dec | 29% vs 71% | 64% of 150k | Shares the topscroll slots with the row below | Sales: pick a priority |
| City Gallery topscroll (70000591) | 13 Dec | 28% vs 69% | 63% of 150k | Same slots as Holiday Market | same |
| **North Hearing – Always On (70000203)** | 31 Dec | 74% vs 81%, **0 delivered since 30 Nov** | – | **All 4 creatives have end dates that already passed** (30 Sep, 30 Nov) | Trafficker: today |

### Not forecast
- **Lakeside Funeral Home (70000455):** GAM refused the forecast because the line item targets ad unit `rectangle_1` *and* its parent `lakesidetimes.example`. A targeting error to clean up.

### Should catch up (watch only)
Sunrise Bakery, Metro Pharmacy, Harbour Ferries, North Coast Tourism, Elmwood School, Valley Insurance.

**Skipped:** the 58 sponsorships (daily share-of-voice goals, no impression goal); 7-day delivery series (GAM does not return them for Standard line items).
