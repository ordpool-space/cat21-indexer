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
