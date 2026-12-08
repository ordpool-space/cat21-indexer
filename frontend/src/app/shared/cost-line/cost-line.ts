import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { CandidateFeeRow, COST_LINE_LABELS, formatFiatAmount, formatSatAmount, formatSats, formatSatsWithUsd, LEDGER_LABELS, outpointKey } from 'ordpool-sdk';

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
  /**
   * A part of the row above it, shown indented, small and muted, and never
   * added to the total ("Leftover to the miners" under the fee that contains it).
   */
  sub?: true;
  /** What comes back to the person ("Change back to you", "Cat’s sats back to you"): not part of the total. */
  back?: true;
}

/**
 * What is left of the funding coin, split by where it goes in the ledger:
 * `leftover` is "Leftover to the miners" with the amount the SDK reports as
 * absorbed (what the fee pays over the chosen rate), a sub-row placed directly
 * under the fee row that already contains it (FORM-CONCEPT afbbcac); `change`
 * is "Change back to you" with the change, or nothing when the change is 0 (no
 * "Change back to you 0 sat"). The SDK's candidate fee row for the coin being
 * spent decides; nothing is derived here.
 */
export function ledgerRemainder(
  changeSats: number,
  fundingFee: Pick<CandidateFeeRow, 'absorbedSubDustSats'> | undefined,
): { leftover: CostRow[]; change: CostRow[] } {
  const absorbed = fundingFee?.absorbedSubDustSats ?? null;
  return {
    leftover: absorbed !== null && absorbed > 0 ? [{ label: LEDGER_LABELS.leftoverToMiners, sats: absorbed, sub: true }] : [],
    change: changeSats > 0 ? [{ label: LEDGER_LABELS.change, sats: changeSats, back: true }] : [],
  };
}

/**
 * The rows a single transaction adds to the ledger: its network fee with its
 * size, the leftover under it, then the change (ledgerRemainder), read from
 * the page's per-coin fee rows (the SDK's candidateFees) for the funding coin.
 * Shared by every form whose SDK simulation reports fee, size and change as
 * numbers (transfer, make-offer).
 */
export function transactionRows(
  sim: { feeSats: number; vsize: number; changeSats: number },
  feeByOutpoint: ReadonlyMap<string, Pick<CandidateFeeRow, 'absorbedSubDustSats'>>,
  funding: { txid: string; vout: number } | null,
): CostRow[] {
  const { leftover, change } = ledgerRemainder(sim.changeSats, funding ? feeByOutpoint.get(outpointKey(funding)) : undefined);
  return [{ label: LEDGER_LABELS.networkFee, sats: sim.feeSats, vsize: sim.vsize }, ...leftover, ...change];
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

  /**
   * Which way the money goes: `pay` on a spending form, `receive` when
   * accepting an offer. It picks the lead ("You pay" / "You receive") and the
   * toggle's accessible name ("Cost details" / "Proceeds details") together
   * from the SDK's COST_LINE_LABELS, so the two never disagree.
   */
  readonly direction = input<'pay' | 'receive'>('pay');

  /**
   * True while the amounts are not yet the person's own: before a wallet is
   * connected the spending forms quote the SDK's pre-connect estimate and
   * accept-offer the offer's unchecked claim. The lead and the note under the
   * line say so, in the SDK's words (`payEstimate` / `estimateNote`,
   * `receiveClaimed` / `claimedNote`), so every family site reads the same.
   */
  readonly estimate = input(false);

  protected readonly costLabels = COST_LINE_LABELS;
  readonly lead = computed(() => {
    const pay = this.direction() === 'pay';
    if (this.estimate()) return pay ? COST_LINE_LABELS.payEstimate : COST_LINE_LABELS.receiveClaimed;
    return pay ? COST_LINE_LABELS.pay : COST_LINE_LABELS.receive;
  });
  readonly estimateNote = computed(() => {
    if (!this.estimate()) return null;
    return this.direction() === 'pay' ? COST_LINE_LABELS.estimateNote : COST_LINE_LABELS.claimedNote;
  });
  readonly detailsAria = computed(() =>
    this.direction() === 'receive' ? COST_LINE_LABELS.receiveDetailsAria : COST_LINE_LABELS.payDetailsAria);

  readonly rows = input.required<readonly CostRow[]>();

  /** The funding coin, or null while none is resolved. */
  readonly paidFrom = input<{ txid: string; vout: number } | null>(null);

  /** "Change" was pressed: the page opens its coin list. */
  readonly change = output<void>();

  private readonly btcUsd = toSignal(this.price.getBtcUsd(), { initialValue: null });

  /**
   * The total in two units, so the line can break between them where the
   * column does not hold it ("You pay 1 311 sat" whole, "($0.79)" whole under
   * it; FORM-CONCEPT point 4). Together they read exactly formatSatsWithUsd.
   */
  readonly totalSatText = computed(() => formatSatAmount(this.totalSats()));
  readonly totalFiatText = computed(() => formatFiatAmount(this.totalSats(), this.btcUsd(), { currency: 'USD' }));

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

  /**
   * Whether the ledger has a vB column: only when a row is a transaction with
   * a size (the network fee). A sale's rows (price, the cat's sats) have none,
   * and an empty column's padding would stop the numbers short of the edge.
   */
  readonly showVb = computed(() => this.rows().some((r) => r.vsize != null));

  satText(sats: number): string {
    return formatSatAmount(sats);
  }

  /**
   * A ledger row's fiat amount at the live rate, "$0.78", exactly the SDK's
   * formatFiatAmount: no parentheses in the ledger, only in the cost line'"'"'s
   * inline "N sat ($x)" (FORM-CONCEPT after 795434a). Empty without a rate,
   * never a guessed figure.
   */
  fiatText(sats: number): string {
    return formatFiatAmount(sats, this.btcUsd(), { currency: 'USD' }) ?? '';
  }

  vbText(vsize: number): string {
    return `${formatSats(vsize)}\u00a0vB`;
  }
}
