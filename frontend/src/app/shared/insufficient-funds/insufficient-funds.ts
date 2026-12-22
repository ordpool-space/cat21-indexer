import { ChangeDetectionStrategy, Component, computed, DestroyRef, inject, input, signal } from '@angular/core';
import { InsufficientFunds } from 'ordpool-sdk';

/**
 * No coin of the wallet pays for the action: the SDK's sentence
 * (`insufficientFunds.userMessage`), word for word and with nothing of our
 * own beside it, which says how much to send and where. The payment address
 * in it stands out and can be copied, by the button or by one click on it.
 */
@Component({
  selector: 'app-insufficient-funds',
  template: `
    <p class="c21-reason" data-testid="insufficient-funds-message">{{ parts().before }}@if (parts().address; as address) {<code class="c21-address insufficient-funds-address">{{ address }}</code>}{{ parts().after }}</p>
    <button type="button" class="c21-link" (click)="copy()" data-testid="insufficient-funds-copy">{{ copied() ? '✓ Copied' : 'Copy address' }}</button>
  `,
  styles: `
    :host { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.25rem; justify-items: start; }
    .insufficient-funds-address { user-select: all; }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InsufficientFundsMessage {
  readonly shortfall = input.required<InsufficientFunds>();

  /** The sentence around the address, so the three pieces joined are the SDK's sentence. */
  readonly parts = computed(() => {
    const { userMessage, paymentAddress } = this.shortfall();
    const at = userMessage.indexOf(paymentAddress);
    if (!paymentAddress || at < 0) return { before: userMessage, address: null, after: '' };
    return { before: userMessage.slice(0, at), address: paymentAddress, after: userMessage.slice(at + paymentAddress.length) };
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
