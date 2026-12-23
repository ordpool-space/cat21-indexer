import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { formatFiatAmount } from 'ordpool-sdk';

import { PriceService } from '../price.service';
import { typedPrice } from '../typed-sats';

/**
 * The dollar value under a field for sats, following the typing, so a price
 * with one zero too many shows. Nothing without a rate or a number.
 */
@Component({
  selector: 'app-typed-sats-usd',
  template: `@if (usd(); as text) {<p class="c21-hint" data-testid="typed-sats-usd">{{ text }}</p>}`,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TypedSatsUsd {
  readonly text = input.required<string>();

  private readonly btcUsd = toSignal(inject(PriceService).getBtcUsd(), { initialValue: null });

  protected readonly usd = computed(() => {
    const sats = typedPrice(this.text());
    return sats === null ? null : formatFiatAmount(sats, this.btcUsd(), { currency: 'USD' });
  });
}
