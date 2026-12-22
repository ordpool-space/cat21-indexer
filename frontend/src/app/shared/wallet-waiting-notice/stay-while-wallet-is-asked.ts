import { Signal } from '@angular/core';
import { CanDeactivateFn } from '@angular/router';

/** A page that asks a wallet to sign. */
export interface AsksWallet {
  /** True from the request to the wallet until its answer is processed. */
  readonly askingWallet: Signal<boolean>;
}

/**
 * Keeps the person on the page while the wallet is asked. Leaving would not
 * cancel anything: the request stays open in the wallet, and a signature given
 * later would still send the transaction, with no page left to say so. Only
 * the wallet can cancel, so the sentence that says this is brought into view.
 */
export const stayWhileWalletIsAsked: CanDeactivateFn<AsksWallet> = (page) => {
  if (!page.askingWallet()) return true;
  document.querySelector('[data-testid="wallet-asked"]')?.scrollIntoView({ block: 'center' });
  return false;
};
