import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { formatSatsWithUsd } from 'ordpool-sdk';

import { PriceService } from '../price.service';
import { ShortenString } from '../shorten-string';

/** One line of the breakdown under "Details". */
export interface CostRow {
  label: string;
  sats: number;
  /** A short note after the amount, e.g. why change is zero. */
  note?: string;
}

/**
 * The cost of a spending form in one line (HQ FORM-CONCEPT.md "Cost line"):
 * "You pay N sat (~$x)", and one "Details" disclosure with the breakdown and
 * the coin it is paid from, whose "Change" opens the coin list. The amounts
 * come from the page's simulation; this component only lays them out.
 */
@Component({
  selector: 'app-cost-line',
  templateUrl: './cost-line.html',
  styleUrl: './cost-line.scss',
  imports: [ShortenString],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CostLine {
  private price = inject(PriceService);

  /** What leaves the payment address: fees plus every output the person funds. */
  readonly totalSats = input.required<number>();

  /** The line's lead: "You pay" on a spending form, "You receive" when accepting an offer. */
  readonly lead = input<string>('You pay');

  readonly rows = input.required<readonly CostRow[]>();

  /** The funding coin, or null while none is resolved. */
  readonly paidFrom = input<{ txid: string; vout: number } | null>(null);

  /** "Change" was pressed: the page opens its coin list. */
  readonly change = output<void>();

  private readonly btcUsd = toSignal(this.price.getBtcUsd(), { initialValue: null });

  readonly totalText = computed(() => formatSatsWithUsd(this.totalSats(), this.btcUsd()));

  money(sats: number): string {
    return formatSatsWithUsd(sats, this.btcUsd());
  }
}
