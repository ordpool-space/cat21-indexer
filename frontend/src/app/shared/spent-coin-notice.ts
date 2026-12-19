import { AnnotatedFundingUtxo, FundingNoticePick } from 'ordpool-sdk';

/**
 * What the funding notice above the button names: the coin the action SPENDS
 * (the snapshot's `resolvedFundingUtxo`, the person's pick while it covers,
 * else the SDK's choice), with the bucket and assets the SDK annotated it with.
 * Null for no coin or a clean coin.
 *
 * Bound to the spent coin's DATA, never to the recommendation or its status
 * (HQ "A gate and its justification are two tests": a warning binds to the
 * data it describes). That covers every way an asset coin gets spent: the
 * SDK's asset-notice choice, a deliberate pick while a clean coin covers, and
 * a deliberate pick on expert-required, where the recommended coin is a
 * different one. A coin whose content is unscanned or failed is named too:
 * fail closed, an unknown coin is not a clean coin.
 *
 * The SDK's `landingCovered` rides along unchanged: what the coin's landing
 * sat carries that stays the wallet's own is told by the info line
 * (`landingInfo`), and `fundingNoticeView` leaves it out of the notice, so no
 * asset is named in both.
 */
export function spentCoinNotice(coin: (AnnotatedFundingUtxo & Pick<FundingNoticePick, 'landingCovered'>) | null | undefined): FundingNoticePick | null {
  if (!coin || coin.bucket === 'clean') return null;
  const { bucket, assets, landingCovered } = coin;
  return {
    bucket,
    ...(assets ? { assets } : {}),
    ...(landingCovered ? { landingCovered } : {}),
  };
}
