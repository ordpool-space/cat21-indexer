import { hex } from '@scure/base';
import * as btc from '@scure/btc-signer';
import type { BidPrevouts } from 'ordpool-sdk/cat21-validation';

import { ElectrsClientService } from '../sync/electrs-client.service';

/** The coin input `i` of a bid spends, or null when the PSBT names none. */
export function inputOutpoint(tx: btc.Transaction, i: number): { txid: string; vout: number } | null {
  const inp = tx.getInput(i);
  if (!inp.txid) return null;
  return { txid: hex.encode(inp.txid), vout: inp.index ?? 0 };
}

/**
 * Script and value of every coin a bid spends, as the chain has them. Ends at the first coin the chain does not know (`not-found`) or
 * that could not be read just now (`unknown`).
 */
export async function readBidPrevouts(
  chain: Pick<ElectrsClientService, 'getPrevout'>,
  tx: btc.Transaction,
): Promise<{ prevouts: BidPrevouts } | { missing: 'not-found' | 'unknown'; input: number; outpoint: string }> {
  const prevouts: BidPrevouts = new Map();
  for (let input = 0; input < tx.inputsLength; input++) {
    const coin = inputOutpoint(tx, input);
    if (!coin) continue;
    const outpoint = `${coin.txid}:${coin.vout}`;
    const prevout = await chain.getPrevout(coin.txid, coin.vout);
    if (typeof prevout === 'string') return { missing: prevout, input, outpoint };
    prevouts.set(outpoint, prevout);
  }
  return { prevouts };
}
