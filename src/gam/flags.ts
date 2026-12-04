/**
 * GAM flags whose meaning depends on the entity type carrying them.
 *
 * Reading one of these without consulting this registry is how a healthy
 * PREFERRED_DEAL serving hundreds of thousands of impressions got reported BROKEN:
 * `missingCreatives` is set by GAM on essentially every programmatic line
 * item, because the creative arrives from the buyer at auction instead of
 * being trafficked up front. On those types the flag is normal steady
 * state, not a defect — and a human reading the GAM UI discounts it
 * instantly, because the delivery column sits right next to it.
 *
 * Any code that branches on one of these flags MUST route through this
 * module. `tests/unit/flag-applicability.test.ts` asserts that every
 * consumer does.
 */

/**
 * Line item types where GAM's `missingCreatives` flag carries no signal.
 *
 * - buyer-supplied at auction: the creative is never associated up front
 * - CLICK_TRACKING: carries no creative by design
 *
 * LineItemType enum values per the pinned discovery doc / SOAP WSDL.
 */
const CREATIVE_FLAG_NOT_MEANINGFUL: Record<string, string> = {
  AD_EXCHANGE: "Ad Exchange backfill — creatives come from the buyer at auction",
  ADSENSE: "AdSense backfill — creatives come from the buyer at auction",
  ADMOB: "AdMob backfill — creatives come from the buyer at auction",
  PREFERRED_DEAL: "preferred deal — the buyer supplies the creative at auction",
  PROGRAMMATIC_GUARANTEED: "programmatic guaranteed — the buyer supplies the creative at auction",
  CLICK_TRACKING: "click-tracking line items carry no creative by design",
};

export interface FlagMeaning {
  /** false → the flag is normal steady state for this type and must not drive a verdict. */
  meaningful: boolean;
  /** Why the flag is uninformative here — surfaced verbatim to the caller. */
  reason?: string;
}

/**
 * Is GAM's `missingCreatives` flag evidence of a problem on this line item type?
 *
 * An unknown/absent type is treated as meaningful: a new GAM enum value should
 * surface a check we can then triage, not silently suppress one.
 */
export function creativeFlagMeaning(lineItemType: string | undefined): FlagMeaning {
  const reason = lineItemType ? CREATIVE_FLAG_NOT_MEANINGFUL[lineItemType] : undefined;
  return reason ? { meaningful: false, reason } : { meaningful: true };
}

/** Types on which `missingCreatives` is uninformative — for filters and counts. */
export const CREATIVE_FLAG_EXEMPT_TYPES = Object.freeze(Object.keys(CREATIVE_FLAG_NOT_MEANINGFUL));
