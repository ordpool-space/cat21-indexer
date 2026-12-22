import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { walletWaiting$ } from 'ordpool-sdk';

/**
 * What a page says while a wallet is asked to sign, directly above the button
 * that asked: mint, transfer, place-bid (sign and post), accept-bid and the
 * sell dialog.
 *
 * - While the page's own request is open (`asking`): only the wallet can
 *   cancel it, because closing the view stops nothing.
 * - Once a wallet has not answered for a minute: the SDK's sentence
 *   (`walletWaiting$`), word for word. It is no time limit: a late answer goes
 *   through, and the sentence leaves with it.
 */
@Component({
  selector: 'app-wallet-waiting-notice',
  template: `
    @if (asking()) {<p class="c21-reason" role="status" data-testid="wallet-asked">Waiting for your wallet. To cancel, reject the request in your wallet.</p>}
    @if (waiting(); as w) {<p class="c21-reason" role="status" data-testid="wallet-waiting">{{ w.text }}</p>}
  `,
  // No box of its own: an empty notice leaves no gap in the form's grid.
  styles: `:host { display: contents; }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WalletWaitingNotice {
  readonly asking = input.required<boolean>();
  readonly waiting = toSignal(walletWaiting$, { initialValue: null });
}
