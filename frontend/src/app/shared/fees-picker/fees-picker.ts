import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { catchError, of } from 'rxjs';
import { BITCOIN_MIN_RELAY_FEE_SAT_PER_VBYTE, Cat21Service, RecommendedFees, FEE_TIER_LABELS } from 'ordpool-sdk';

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
   * Polled tier values from the SDK. `undefined` until the first emission, and
   * `undefined` again if the fee stream errors (a fee-endpoint hiccup, or an
   * environment like regtest with no `/fees/recommended`). The `catchError` is
   * load-bearing: a bare `toSignal` RE-THROWS the source error when the signal
   * is read, and `fees()` is read in the template, in `activeTier`, and in an
   * effect, so without it one failed fee lookup throws during change detection
   * and blanks the ENTIRE embedding screen (mint / make-offer / transfer),
   * price and action included, not just the tier buttons. On error the picker
   * degrades to its manual input; the surrounding screen keeps rendering.
   */
  readonly fees = toSignal(this.cat21.recommendedFees$.pipe(catchError(() => of(undefined))));

  readonly tiers = TIERS;

  /** Which tier (if any) is currently picked, i.e. whose payloadKey-fee equals the active feeRate. */
  readonly activeTier = computed<Tier | null>(() => {
    const fees = this.fees();
    const current = this.feeRate();
    if (!fees || current === null) return null;
    // Two segments can carry the same rate (an empty mempool gives No priority
    // and Low the same value); the one the person clicked stays the active one.
    const clicked = this.clickedTier();
    if (clicked && fees[clicked.payloadKey] === current) return clicked.key;
    for (const t of TIERS) {
      if (fees[t.payloadKey] === current) return t.key;
    }
    return null;
  });

  /** The segment last clicked, so a tie between two equal rates marks that one. */
  private readonly clickedTier = signal<TierOption | null>(null);

  /** Local mirror of the manual-input field, syncs from feeRate input. */
  readonly manualInput = signal<number | null>(null);

  /**
   * Whether the person is in the fee rate field. The first-fees seed waits
   * while they are: a value set under their caret joins what they type ("5"
   * and a typed "100" became "5100" in a regtest lane, run 46286144023).
   */
  private readonly editing = signal(false);

  constructor() {
    // Keep the input's displayed value aligned with the parent's
    // canonical fee rate whenever it changes (e.g. tier click).
    effect(() => {
      const current = this.feeRate();
      if (current !== this.manualInput()) {
        this.manualInput.set(current);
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

  /**
   * A tier's rate as a display string, formatted in the BROWSER locale (the
   * default `toLocaleString` locale), the same one the native
   * `<input type="number">` beside it renders with. This keeps the presets
   * and the manual field from showing one fee rate under two decimal
   * conventions (a preset "2.5" next to an input "2,5" on a German browser).
   * Caps at two fraction digits, matching the manual field's min-relay 0.1
   * sat/vB precision.
   */
  formatRate(rate: number): string {
    return rate.toLocaleString(undefined, { maximumFractionDigits: 2 });
  }

  pickTier(t: TierOption): void {
    const fees = this.fees();
    if (!fees) return;
    const rate = fees[t.payloadKey];
    if (rate > 0) {
      this.clickedTier.set(t);
      this.feeRateChange.emit(rate);
    }
  }

  onManualInputFocus(): void {
    this.editing.set(true);
  }

  onManualInputBlur(): void {
    this.editing.set(false);
  }

  onManualInputChange(value: number | null): void {
    if (value === null) return;
    if (!Number.isFinite(value) || value < this.minFeeRate()) return;
    this.feeRateChange.emit(value);
  }
}
