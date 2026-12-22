import { ExpertRequiredCause, FundingRecommendation, UtxoAssetDetail, expertRequiredCause } from 'ordpool-sdk';

/** What a page tells about a coin the SDK refuses to spend on its own. */
export interface RefusedCoin {
  /** Why the SDK blocks; null unless the recommendation is `expert-required`. */
  cause: ExpertRequiredCause | null;
  /**
   * What the warning names: the recommended coin's assets, where the scan
   * named them, each by name (`named-assets`) or counted with the full list
   * behind the count (`many-assets`). Null for every other cause.
   */
  assets: UtxoAssetDetail | null;
}

/** Reads the cause and the assets off the SDK's recommendation, for mint, transfer and place bid alike. */
export function refusedCoin(rec: Pick<FundingRecommendation, 'status' | 'recommended'> | null): RefusedCoin {
  const cause = rec?.status === 'expert-required' ? expertRequiredCause(rec) : null;
  const named = cause === 'named-assets' || cause === 'many-assets';
  return { cause, assets: named ? rec?.recommended?.assets ?? null : null };
}
