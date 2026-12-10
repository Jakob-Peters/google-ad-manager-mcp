# gam-ad-unit-review

> **You:** Our anchor ads on harbourpost get almost no fill. Why?

**Claude:**

Ad unit review: harbourpost.example anchor units · web display · 2 Nov – 29 Nov (28 days) · profile applied

**Short answer:** the page calls `anchor`, which is set to *explicitly targeted*, so only line items that name it directly can serve there, and almost none do. The replacement units `anchor_1`–`anchor_3` exist but get no requests: the page tag still asks for the old code.

| Unit | Class | Sizes configured / delivering | Special | Requests | Fill (anchor median 24%) | eCPM | Viewability |
|---|---|---|---|---|---|---|---|
| harbourpost › anchor (90001204) | anchor | 320x50, 320x100, 728x90 / 320x100 only | **yes** | 8,420,000 | **0.01%** | n/m (840 imps) | 88% |
| harbourpost › anchor_1..3 (90001310–12) | anchor | 320x50, 320x100, 728x90, 970x90 / none | no | **0** | no traffic | – | – |
| peer: cityguide › anchor_1 | anchor | same set | no | 6,100,000 | 26% | €1.42 | 91% |

**Findings**
1. **`anchor` is explicitly targeted and no programmatic line item names it** (*Measured*). Its sibling `sticky_1` gets Prebid, Ad Exchange and Open Bidding; `anchor` gets nothing. Not a recent change: the unit was last edited in April. **Fix:** switch the tag to `anchor_1..3` (the cityguide pattern), or untick "explicitly targeted" after checking nothing was meant to reserve it. **Owner:** ad ops with the site's tag owner.
2. **Size of the gap** (*Inferred*, from peers): at the anchor median of 24% fill and cityguide's €1.42 eCPM, about 2.0M impressions and €2.9k per 28 days.
3. **Placement hygiene** (*Measured*): `anchor` sits in the "RON – Standard display" placement, so placement-targeted campaigns count it as available but cannot serve on it.

**Intended low fill, not findings:** none. **Not checked:** pricing rules covering the unit; explicit targeting already explains the missing fill before any floor applies.
