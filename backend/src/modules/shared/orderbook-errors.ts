import { BadRequestException, Logger } from '@nestjs/common';

import type { OrdClientService } from '../sync/ord-client.service';

/**
 * Shared 400 responses for the pre-sign on-chain checks that bids and
 * asks both run against ord. One source keeps the error `code`
 * values, which the frontend branches on, identical across both
 * endpoints; the human-facing `detail` is passed in because each
 * endpoint phrases the next step for its own flow.
 */
export function throwOrdLookupFailed(): never {
  throw new BadRequestException({
    code: 'ord-lookup-failed',
    detail: 'On-chain cats-bundle check could not complete. Try again in a moment.',
  });
}

export function throwCatNotFound(detail: string): never {
  throw new BadRequestException({ code: 'cat-not-found', detail });
}

/**
 * The cats ord sees on `txid:vout` right now, for the bundle check both
 * endpoints run before they store a signed ask or bid. A failed ord read is
 * `ord-lookup-failed` (try again); an outpoint without cats is
 * `cat-not-found`, with `nextStep` telling the caller what to do in its flow.
 */
export async function readLiveCatsOrThrow(
  ordClient: Pick<OrdClientService, 'getCatsAtOutput'>,
  logger: Logger,
  txid: string,
  vout: number,
  nextStep: string,
): Promise<number[]> {
  let liveCats: number[] | null;
  try {
    liveCats = await ordClient.getCatsAtOutput(txid, vout);
  } catch (err) {
    logger.warn(`ord /output lookup failed for ${txid}:${vout}: ${err instanceof Error ? err.message : err}`);
    throwOrdLookupFailed();
  }
  if (liveCats === null || liveCats.length === 0) {
    throwCatNotFound(
      `UTXO ${txid}:${vout} carries no cats on ord (already spent, unknown, or never held a cat).` +
        (nextStep ? ` ${nextStep}` : ''),
    );
  }
  return liveCats;
}
