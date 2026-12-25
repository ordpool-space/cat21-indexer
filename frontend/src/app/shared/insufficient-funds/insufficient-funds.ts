import { ChangeDetectionStrategy, Component, computed, DestroyRef, inject, input, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { InsufficientFunds, sentenceWithFiat } from 'ordpool-sdk';

import { AmountText } from '../amount-text/amount-text';
import { PriceService } from '../price.service';

/**
 * No coin of the wallet pays for the action: the SDK's sentence
 * (`insufficientFunds.userMessageParts`), word for word and with nothing of
 * our own beside it, which says how much to send, in dollars too while there
 * is a rate, and where. The payment address
 * in it stands out and can be copied, by the button or by one click on it. A
 * sentence that names no address (wait for the block) has no button.
 */
@Component({
  selector: 'app-insufficient-funds',
  imports: [AmountText],
  template: `
    <p class="c21-reason" data-testid="insufficient-funds-message"><app-amount-text [text]="parts().before" />@if (parts().address; as address) {<code class="c21-address insufficient-funds-address">{{ address }}</code>}<app-amount-text [text]="parts().after" /></p>
    @if (parts().address) {
      <button type="button" class="c21-link" (click)="copy()" data-testid="insufficient-funds-copy">{{ copied() ? '✓ Copied' : 'Copy address' }}</button>
    }
  `,
  styles: `
    :host { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.25rem; justify-items: start; }
    .insufficient-funds-address { user-select: all; }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InsufficientFundsMessage {
  readonly shortfall = input.required<InsufficientFunds>();

  private readonly btcUsd = toSignal(inject(PriceService).getBtcUsd(), { initialValue: null });

  /** The sentence around the address, so the three pieces joined are the SDK's sentence. */
  readonly parts = computed(() => {
    const { userMessageParts, paymentAddress } = this.shortfall();
    const rate = this.btcUsd();
    const sentence = sentenceWithFiat(userMessageParts, rate === null ? null : { rate, currency: 'USD' });
    const at = sentence.indexOf(paymentAddress);
    if (!paymentAddress || at < 0) return { before: sentence, address: null, after: '' };
    return { before: sentence.slice(0, at), address: paymentAddress, after: sentence.slice(at + paymentAddress.length) };
  });

  readonly copied = signal(false);
  private resetTimer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    inject(DestroyRef).onDestroy(() => clearTimeout(this.resetTimer));
  }

  copy(): void {
    navigator.clipboard?.writeText(this.shortfall().paymentAddress).then(
      () => {
        this.copied.set(true);
        clearTimeout(this.resetTimer);
        this.resetTimer = setTimeout(() => this.copied.set(false), 2_000);
      },
      () => undefined,
    );
  }
}
