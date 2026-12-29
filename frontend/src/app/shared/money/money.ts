import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { formatFiatAmount, formatSatAmount, formatSatsWithUsd } from 'ordpool-sdk';

import { PriceService } from '../price.service';

/**
 * A price as the family shows money: sats, from 0.01 BTC on bitcoin, and the
 * dollars in parentheses. `stacked` puts the dollars on a second, quiet line
 * without the parentheses, for a table cell. Without a rate the amount stands
 * alone.
 */
@Component({
  selector: 'app-money',
  template: `@if (stacked()) {{{ satText() }}@if (usd(); as text) {<span class="money-usd">{{ text }}</span>}} @else {{{ inline() }}}`,
  styles: `
    .money-usd {
      display: block;
      font-size: var(--fs-sm);
      color: var(--c21-muted);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Money {
  readonly sats = input.required<number>();
  readonly stacked = input(false);

  private readonly btcUsd = toSignal(inject(PriceService).getBtcUsd(), { initialValue: null });

  protected readonly inline = computed(() => formatSatsWithUsd(this.sats(), this.btcUsd()));
  protected readonly satText = computed(() => formatSatAmount(this.sats()));
  protected readonly usd = computed(() => formatFiatAmount(this.sats(), this.btcUsd(), { currency: 'USD' }));
}
