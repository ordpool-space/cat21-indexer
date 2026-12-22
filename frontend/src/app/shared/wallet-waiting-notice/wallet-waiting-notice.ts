import { afterRenderEffect, ChangeDetectionStrategy, Component, effect, ElementRef, inject, input, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { walletWaiting$ } from 'ordpool-sdk';

import { WalletAsk } from './wallet-ask';

/**
 * What a page says while a wallet is asked to sign, directly above the button
 * that asked: mint, transfer, place-bid (sign and post), accept-bid and the
 * sell dialog.
 *
 * - While the wallet has not answered (`asking`): only the wallet can cancel,
 *   because closing the view stops nothing. Once it has signed, the result is
 *   being sent and nothing can cancel it.
 * - A try to leave brings the line into view and announces it again: the `@for`
 *   tracks the attempt, so each one renders a new `role="alert"` element, which
 *   a screen reader reads out.
 * - Once a wallet has not answered for a minute: the SDK's sentence
 *   (`walletWaiting$`), word for word. It is no time limit: a late answer goes
 *   through, and the sentence leaves with it.
 */
@Component({
  selector: 'app-wallet-waiting-notice',
  template: `
    @if (asking()) {
      @for (attempt of [ask.leaveAttempts()]; track attempt) {
        <p class="c21-reason" [attr.role]="attempt > 0 ? 'alert' : 'status'" data-testid="wallet-asked">
          @if (ask.sending()) {Signed. Sending now, please wait.} @else {Waiting for your wallet. To cancel, reject the request in your wallet.}
        </p>
      }
    }
    @if (waiting(); as w) {<p class="c21-reason" role="status" data-testid="wallet-waiting">{{ w.text }}</p>}
  `,
  // No box of its own: an empty notice leaves no gap in the form's grid.
  styles: `:host { display: contents; }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WalletWaitingNotice {
  readonly asking = input.required<boolean>();
  protected readonly ask = inject(WalletAsk);
  readonly waiting = toSignal(walletWaiting$, { initialValue: null });

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    afterRenderEffect(() => {
      if (this.ask.leaveAttempts() > 0 && untracked(this.asking)) {
        host.querySelector('[data-testid="wallet-asked"]')?.scrollIntoView({ block: 'center' });
      }
    });
    // The next request starts without the attempts of this one.
    effect(() => { if (!this.asking()) this.ask.leaveAttempts.set(0); });
  }
}
