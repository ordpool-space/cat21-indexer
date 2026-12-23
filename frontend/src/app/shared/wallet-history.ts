import { inject, InjectionToken } from '@angular/core';
import { browserInscribeHistory, WalletHistoryStores } from 'ordpool-sdk';

import { bitcoinNetwork } from './sdk-tokens';

/**
 * Where this browser keeps the signed mints until a block has them, one list
 * per network. The SDK writes every mint into it before it is sent, and keeps
 * several tabs apart. `earlier` is the list of an inscribe page; cat21.space
 * has none.
 */
export const walletHistory = new InjectionToken<WalletHistoryStores>('walletHistory', {
  providedIn: 'root',
  factory: () => ({
    storage: browserInscribeHistory(() => localStorage, `cat21-wallet-history-${inject(bitcoinNetwork)}`),
    earlier: null,
  }),
});
