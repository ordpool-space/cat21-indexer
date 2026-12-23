import { inject, InjectionToken } from '@angular/core';
import { esploraTxStatus, TxChainStatus } from 'ordpool-sdk';

import { esploraApiBase } from './esplora-base';
import { cat21Config } from './sdk-tokens';

export type TxStatusPort = (txid: string) => Promise<TxChainStatus>;

/**
 * Asks our node where a transaction is. It rejects when the node gives no
 * answer, so "could not ask" is never read as "not there".
 */
export function txStatusVia(config: { mempoolApiUrl: string }): TxStatusPort {
  return (txid) => esploraTxStatus([esploraApiBase(config)])(txid);
}

export const txStatus = new InjectionToken<TxStatusPort>('txStatus', {
  providedIn: 'root',
  factory: () => txStatusVia(inject(cat21Config)),
});
