import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { catchError, of } from 'rxjs';
import {
  BITCOIN_MIN_RELAY_FEE_SAT_PER_VBYTE,
  Cat21Service,
  FEE_TIER_LABELS,
  feeRateInputError,
  feeTierMarkerPosition,
  formatFeeRateInput,
  matchFeeTiers,
  parseFeeRateInput,
  RecommendedFees,
} from 'ordpool-sdk';

type Tier = 'fastest' | 'halfHour' | 'hour' | 'economy';

interface TierOption {
  key: Tier;
  label: string;
  payloadKey: keyof Pick<RecommendedFees, 'fastestFee' | 'halfHourFee' | 'hourFee' | 'economyFee'>;
}

/** The segment's short key, used in its test id (`fees-picker-tier-<key>`). */
const TIER_KEY: Record<TierOption['payloadKey'], Tier> = {
  economyFee: 'economy',
  hourFee: 'hour',
  halfHourFee: 'halfHour',
  fastestFee: 'fastest',
};

// The mempool's recommended rates, slowest to fastest, with the family's
// labels from the SDK (HQ FORM-CONCEPT.md "Fee rate").
const TIERS: readonly TierOption[] = FEE_TIER_LABELS.map((t) => ({ key: TIER_KEY[t.key], label: t.label, payloadKey: t.key }));

/**
 * The fee rate: one field "Fee rate [n] sat/vB" and beside it the mempool's
 * recommended rates as one clickable bar (HQ FORM-CONCEPT.md "Fee rate"). A
 * click on a segment fills the field; typing in the field is a custom rate,
 * down to the minimum relay fee. On a phone the bar sits above the field.
 * The values come from `Cat21Service`'s polled `recommendedFees$`. Either way
 * the component emits `feeRateChange`, which the parent forwards into its
 * orchestrator's `setFeeRate`: the orchestrator is the source of truth for the
 * active rate, this component is a thin binding.
 */
@Component({
  selector: 'app-fees-picker',
  templateUrl: './fees-picker.html',
  styleUrl: './fees-picker.scss',
  imports: [FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FeesPicker {
  private cat21 = inject(Cat21Service);

  /**
   * Minimum sat/vB the manual input will accept. Defaults to the SDK's
   * sourced `BITCOIN_MIN_RELAY_FEE_SAT_PER_VBYTE` (Bitcoin Core's
   * `-minrelaytxfee` floor; the constant's own JSDoc carries the version
   * sourcing, so there is no drift-prone number or attribution here). Set
   * higher via [minFeeRate]="N" on the caller if a page wants a harder
   * floor; anything below it won't relay on a default-config node.
   */
  readonly minFeeRate = input<number>(BITCOIN_MIN_RELAY_FEE_SAT_PER_VBYTE);

  /**
   * Current fee rate from the parent's orchestrator. The picker
   * highlights the matching tier + shows this in the manual input
   * field. Parent forwards `(feeRateChange)` back into its own
   * orchestrator's `setFeeRate`, that keeps the picker
   * orchestrator-agnostic (it's used from mint, transfer, make-offer,
   * accept-offer, all with different orchestrators).
   *
   * `recommendedFees$` (the polled tier values) is sourced from
   * `Cat21Service` because those values are network-global, not
   * per-cat-operation, one poller, everyone reads.
   */
  readonly feeRate = input<number | null>(null);

  /** Fires every time the active fee rate changes (tier click, manual edit, or auto-seed on first-fees). */
  readonly feeRateChange = output<number>();

  /**
   * Whether the field holds a usable rate. False while the SDK's message shows
   * under the field: the page then disables its action, as every family page
   * does, so nobody signs at a rate other than the one they see typed.
   */
  readonly feeRateValidChange = output<boolean>();

  /**
   * Polled tier values from the SDK. `undefined` until the first emission, and
   * `undefined` again if the fee stream errors (a fee-endpoint hiccup, or an
   * environment like regtest with no `/fees/precise`). The `catchError` is
   * load-bearing: a bare `toSignal` RE-THROWS the source error when the signal
   * is read, and `fees()` is read in the template, in `selectedTiers`, and in an
   * effect, so without it one failed fee lookup throws during change detection
   * and blanks the ENTIRE embedding screen (mint / make-offer / transfer),
   * price and action included, not just the tier buttons. On error the picker
   * degrades to its manual input; the surrounding screen keeps rendering.
   */
  readonly fees = toSignal(this.cat21.recommendedFees$.pipe(catchError(() => of(undefined))));

  readonly tiers = TIERS;

  /**
   * The segments the field's text selects (as cubes does, the family's
   * reference): every tier whose rate, as the segment shows it, equals the
   * rate typed in the field. Two
   * tiers with the same rate are selected together; a typed rate that equals
   * a tier selects it; a rate that equals none selects none. Decided by the
   * SDK (`matchFeeTiers`, HQ FORM-CONCEPT.md "Fee rate"), never here.
   */
  readonly selectedTiers = computed<ReadonlySet<TierOption['payloadKey']>>(
    () => new Set(matchFeeTiers(parseFeeRateInput(this.manualText()), this.fees())),
  );

  /**
   * Where the marker on the strip under the segments sits for the field's text, 0 (left
   * edge) to 1 (right edge), between the segments too; null hides it (no
   * recommendation yet, or a rate the SDK cannot place). `feeTierMarkerPosition`.
   */
  readonly markerPosition = computed(() => feeTierMarkerPosition(parseFeeRateInput(this.manualText()), this.fees()));

  isSelected(t: TierOption): boolean {
    return this.selectedTiers().has(t.payloadKey);
  }

  /**
   * The fee rate field's text. A text field with `inputmode="decimal"`, as on
   * every family page: `<input type="number">` renders in the operating
   * system's locale ("1,51" beside a fee bar reading "1.51"). It keeps the
   * keystrokes while the person types and shows `formatFeeRateInput` of the
   * active rate otherwise.
   */
  readonly manualText = signal('');

  /** The SDK's message for what is in the field, or null while it is a usable rate. */
  readonly inputError = signal<string | null>(null);

  /**
   * Whether the person is in the fee rate field. The first-fees seed waits
   * while they are: a value set under their caret joins what they type ("5"
   * and a typed "100" became "5100" in a regtest lane, run 46286144023).
   */
  private readonly editing = signal(false);

  constructor() {
    // Keep the input's displayed value aligned with the parent's
    // canonical fee rate whenever it changes (e.g. tier click).
    // Runs when feeRate changes, and only then rewrites the field: the field's
    // own text is read untracked, and a run that sees the same rate as the
    // last one leaves the text alone. Otherwise an unusable rate the person
    // typed would snap back to the active one and take the SDK's message with it.
    let lastRate: number | null = null;
    effect(() => {
      const current = this.feeRate();
      if (current === null || current === lastRate) return;
      lastRate = current;
      if (parseFeeRateInput(untracked(this.manualText)) !== current) {
        this.manualText.set(formatFeeRateInput(current));
        if (this.inputError() !== null) {
          this.inputError.set(null);
          this.feeRateValidChange.emit(true);
        }
      }
    });

    // Auto-seed the "fastest" tier as soon as recommendedFees$ first
    // emits, but only if the parent's fee rate is still null. Every
    // orchestrator downstream gates its simulation on feeRate, so
    // without this seed a freshly-connected wallet would render "no
    // viable UTXOs" until the user manually clicked a tier, even when
    // their UTXOs are fine. Never while the person is in the field; if
    // they leave it without a rate, the seed follows.
    effect(() => {
      const fees = this.fees();
      if (fees && !this.editing() && this.feeRate() === null && fees.fastestFee > 0) {
        this.feeRateChange.emit(fees.fastestFee);
      }
    });
  }

  /** A tier's rate as the fee bar shows it, the same text the field shows for that rate (`formatFeeRateInput`). */
  formatRate(rate: number): string {
    return formatFeeRateInput(rate);
  }

  pickTier(t: TierOption): void {
    const fees = this.fees();
    if (!fees) return;
    const rate = fees[t.payloadKey];
    if (rate > 0) {
      // The field shows the clicked rate even when it is already the active
      // one (feeRate unchanged, so the sync effect does not run).
      this.manualText.set(formatFeeRateInput(rate));
      if (this.inputError() !== null) {
        this.inputError.set(null);
        this.feeRateValidChange.emit(true);
      }
      this.feeRateChange.emit(rate);
    }
  }

  onManualInputFocus(): void {
    this.editing.set(true);
  }

  onManualInputBlur(): void {
    this.editing.set(false);
  }

  /**
   * The field's text changed. The rate goes out once it is usable; otherwise
   * the SDK's message shows under the field and the active rate stays.
   */
  onManualInputChange(raw: string): void {
    this.manualText.set(raw);
    const rate = parseFeeRateInput(raw);
    const error = rate !== null && rate < this.minFeeRate() && rate >= BITCOIN_MIN_RELAY_FEE_SAT_PER_VBYTE
      ? `Enter at least ${formatFeeRateInput(this.minFeeRate())} sat/vB.`
      : feeRateInputError(rate);
    this.inputError.set(error);
    this.feeRateValidChange.emit(error === null);
    if (error === null && rate !== null) this.feeRateChange.emit(rate);
  }
}
