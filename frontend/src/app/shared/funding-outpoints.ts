import { outpointKey } from 'ordpool-sdk';

/**
 * The SDK's best-fit coin while it refuses to spend it (`expert-required`):
 * the coin list marks it "Best fit, not picked" (HQ FORM-CONCEPT.md "The coin
 * list"), a hint for the deliberate choice that does not make it. Null in
 * every other state, where the recommendation is either spent (Recommended)
 * or absent. Shared by mint, transfer and make-offer.
 */
export function bestFitOutpointOf(
  rec: { status: string; recommended?: { txid: string; vout: number } | null } | null | undefined,
): string | null {
  if (rec?.status !== 'expert-required') return null;
  return rec.recommended ? outpointKey(rec.recommended) : null;
}

/**
 * The size in vbytes of the transaction that spends `spent`, read from the
 * SDK's own per-coin simulation (`candidateFees`, keyed by `outpointKey`).
 * Transfer and make-offer use it because their simulation views do not carry
 * a vsize yet; once the SDK adds `TransferSimulationView.vsize` and
 * `CreateOfferSimulationView.vsize`, those pages read it from there and this
 * goes. Null while no coin is spent or the SDK has no size for it.
 */
export function spentCoinVsize(
  feeByOutpoint: ReadonlyMap<string, { vsize: number | null }>,
  spent: { txid: string; vout: number } | null | undefined,
): number | null {
  return spent ? (feeByOutpoint.get(outpointKey(spent))?.vsize ?? null) : null;
}
