import { afterRenderEffect, ChangeDetectionStrategy, Component, ElementRef, inject, input, output, untracked } from '@angular/core';

import { WalletAsk } from './wallet-ask';

/**
 * What a page says when the wallet it asked to sign was disconnected or
 * switched before it answered. The page still waits: the wallet may show the
 * request, and only the person can reject it there.
 *
 * - `leftOpen`: the SDK's sentence while the answer is open (`requestLeftOpen`),
 *   with the button that gives up. A signature that arrives later is thrown
 *   away by the SDK.
 * - `ended`: the SDK's sentence once the request is over and nothing went out,
 *   for a view whose own error line is not on the page without a wallet.
 *
 * A try to leave the page brings the notice into view and announces it again,
 * as `WalletWaitingNotice` does.
 */
@Component({
  selector: 'app-request-left-open',
  template: `
    @if (leftOpen(); as sentence) {
      @for (attempt of [ask.leaveAttempts()]; track attempt) {
        <div class="c21-notice" role="alert" data-testid="request-left-open">
          <p>{{ sentence }}</p>
          <p><button type="button" class="c21-link" (click)="abandon.emit()" data-testid="request-left-open-stop">Stop waiting</button></p>
        </div>
      }
    } @else if (ended(); as sentence) {
      <p class="c21-error" role="alert" data-testid="wallet-left">{{ sentence }}</p>
    }
  `,
  styles: `:host { display: contents; }`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RequestLeftOpen {
  readonly leftOpen = input.required<string | null>();
  readonly ended = input.required<string | null>();
  readonly abandon = output<void>();
  protected readonly ask = inject(WalletAsk);

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    afterRenderEffect(() => {
      if (this.ask.leaveAttempts() > 0 && untracked(this.leftOpen)) {
        host.querySelector('[data-testid="request-left-open"]')?.scrollIntoView({ block: 'center' });
      }
    });
  }
}
