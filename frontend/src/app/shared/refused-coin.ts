import { ExpertRequiredCause, FundingNoticePick, FundingRecommendation, expertRequiredCause } from 'ordpool-sdk';

/** What a page tells about a coin the SDK refuses to spend on its own. */
export interface RefusedCoin {
  /** Why the SDK blocks; null unless the recommendation is `expert-required`. */
  cause: ExpertRequiredCause | null;
  /**
   * The coin the notice describes, with its scan answer: assets named one by
   * one or counted, assets the scan could not name, or content it could not
   * check. Null exactly when `cause` is.
   */
  coin: FundingNoticePick | null;
}

/** Reads the cause and the coin off the SDK's recommendation, for mint, transfer and place bid alike. */
export function refusedCoin(rec: Pick<FundingRecommendation, 'status' | 'recommended'> | null): RefusedCoin {
  const coin = rec?.status === 'expert-required' ? rec.recommended : null;
  const cause = coin ? expertRequiredCause({ recommended: coin }) : null;
  if (!coin || cause === null) return { cause: null, coin: null };
  return { cause, coin: { bucket: coin.bucket, ...(coin.assets ? { assets: coin.assets } : {}) } };
}
