import { inject, Signal } from '@angular/core';
import { CanDeactivateFn } from '@angular/router';

import { WalletAsk } from './wallet-ask';

/** A page that asks a wallet to sign. */
export interface AsksWallet {
  /** True from the request to the wallet until the outcome, sending included. */
  readonly askingWallet: Signal<boolean>;
}

/**
 * Keeps the person on the page while the wallet is asked. Leaving would not
 * cancel anything: the request stays open in the wallet, and a signature given
 * later would still send the transaction, with no page left to say so. The
 * notice beside the button then comes into view and says why (`WalletAsk`).
 */
export const stayWhileWalletIsAsked: CanDeactivateFn<AsksWallet> = (page) => {
  if (!page.askingWallet()) return true;
  inject(WalletAsk).leaveAttempts.update((n) => n + 1);
  return false;
};
