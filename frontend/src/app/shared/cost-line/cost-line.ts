import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { formatFiatAmount, formatSatAmount, formatSats, formatSatsWithUsd, LEDGER_LABELS } from 'ordpool-sdk';

import { PriceService } from '../price.service';
import { ShortenString } from '../shorten-string';

/** One line of the breakdown under "Details". */
export interface CostRow {
  label: string;
  sats: number;
  /** Why the amount is what it is (e.g. why change is zero), the label's title: every row stays one line. */
  note?: string;
  /** The transaction's size in vbytes, on the row that is the transaction (the network fee). */
  vsize?: number;
}

/**
 * The cost of a spending form in one line (HQ FORM-CONCEPT.md "Cost line"):
 * "You pay N sat ($x)", and one "Details" disclosure with the breakdown and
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

  /** The family's ledger row labels, from the SDK. */
  protected readonly labels = LEDGER_LABELS;

  /** What leaves the payment address: fees plus every output the person funds. */
  readonly totalSats = input.required<number>();

  /**
   * The transaction's size in vbytes, from the SDK's simulation, shown muted
   * beside the total ("You pay N sat ($x), M vB"). Null when the simulation
   * does not report it.
   */
  readonly vsize = input<number | null>(null);

  /** The line's lead: "You pay" on a spending form, "You receive" when accepting an offer. */
  readonly lead = input<string>('You pay');

  readonly rows = input.required<readonly CostRow[]>();

  /** The funding coin, or null while none is resolved. */
  readonly paidFrom = input<{ txid: string; vout: number } | null>(null);

  /** "Change" was pressed: the page opens its coin list. */
  readonly change = output<void>();

  private readonly btcUsd = toSignal(this.price.getBtcUsd(), { initialValue: null });

  readonly totalText = computed(() => formatSatsWithUsd(this.totalSats(), this.btcUsd()));

  readonly vsizeText = computed(() => {
    const v = this.vsize();
    return v === null ? null : `${formatSats(v)}\u00a0vB`;
  });

  /**
   * Whether the ledger has a fiat column: only while a live rate prices the
   * rows. Without one the column is left out, not left empty, because an
   * empty cell keeps its padding and the numbers before it stop short of the
   * column's right edge.
   */
  readonly showFiat = computed(() => this.rows().some((r) => this.fiatText(r.sats) !== ''));

  satText(sats: number): string {
    return formatSatAmount(sats);
  }

  /** "($0.78)" at the live rate; empty without one, never a guessed figure. */
  fiatText(sats: number): string {
    const fiat = formatFiatAmount(sats, this.btcUsd(), { currency: 'USD' });
    return fiat === null ? '' : `(${fiat})`;
  }

  vbText(vsize: number): string {
    return `${formatSats(vsize)}\u00a0vB`;
  }
}
