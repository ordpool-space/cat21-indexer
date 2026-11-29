import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Observable, of, Subject, throwError } from 'rxjs';
import { Cat21Service, FEE_TIER_LABELS, RecommendedFees } from 'ordpool-sdk';

import { FeesPicker } from './fees-picker';

/**
 * `Cat21Service.recommendedFees$` can error: a transient fee-endpoint hiccup,
 * or an environment with no `/fees/recommended` (regtest). A bare `toSignal`
 * RE-THROWS the source error when the signal is read, and this component reads
 * `fees()` in its template, in `activeTier`, and in an effect. Without a catch,
 * that throw lands in change detection and blanks the ENTIRE embedding money
 * screen (mint / make-offer / transfer), price and action included, not just
 * the fee buttons. The component must treat an errored stream as "no fees"
 * (undefined) and keep rendering its manual input.
 */
const FEES: RecommendedFees = { fastestFee: 8, halfHourFee: 5, hourFee: 3, economyFee: 1, minimumFee: 1 };

function create(recommendedFees$: Observable<RecommendedFees>): ComponentFixture<FeesPicker> {
  TestBed.configureTestingModule({
    imports: [FeesPicker],
    providers: [{ provide: Cat21Service, useValue: { recommendedFees$ } as Partial<Cat21Service> }],
  });
  return TestBed.createComponent(FeesPicker);
}

describe('FeesPicker', () => {
  // SEAM TEST, load-bearing: the strip's segments are the SDK's FEE_TIER_LABELS,
  // in their order, each showing the rate under its own key.
  it('renders the SDK\'s FEE_TIER_LABELS in order, each with the rate of its key', () => {
    const fixture = create(of(FEES));
    fixture.detectChanges();
    const segs = [...(fixture.nativeElement as HTMLElement).querySelectorAll('.fee-segment')];
    expect(segs.map((s) => s.querySelector('.fee-segment-label')?.textContent?.trim())).toEqual(FEE_TIER_LABELS.map((t) => t.label));
    expect(segs.map((s) => s.querySelector('.fee-segment-rate')?.textContent?.trim())).toEqual(FEE_TIER_LABELS.map((t) => String(FEES[t.key])));
  });

  it('renders the tier presets when the fee stream emits', () => {
    const fixture = create(of(FEES));
    fixture.detectChanges();
    const high = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="fees-picker-tier-fastest"]');
    // The fastest preset, from the emitted fees.
    expect(high?.querySelector('.fee-segment-label')?.textContent?.trim()).toBe('High');
    expect(high?.querySelector('.fee-segment-rate')?.textContent?.trim()).toBe('8');
  });

  it('does NOT throw and keeps rendering when the fee stream errors', () => {
    let fixture!: ComponentFixture<FeesPicker>;
    // The guard: a bare toSignal re-throws here (on construction or first CD read).
    // With the catchError, the errored stream becomes undefined and nothing throws.
    expect(() => {
      fixture = create(throwError(() => new Error('no /fees/recommended')));
      fixture.detectChanges();
    }).not.toThrow();

    // The errored fee stream degrades to "no fees", not a blank screen.
    expect(fixture.componentInstance.fees()).toBeUndefined();
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('[data-testid="fees-picker"]')).not.toBeNull();
    // The manual sat/vB input stays available as the degraded entry path.
    expect(host.querySelector('[data-testid="fees-picker-manual-input"]')).not.toBeNull();
  });

  // Regression: regtest run 46286144023 typed "100" while the first fees
  // arrived; the seed put "5" under the caret and the field read "5100".
  it('the first-fees seed waits while the person is in the fee rate field, and follows when they leave it empty', () => {
    const fees$ = new Subject<RecommendedFees>();
    const fixture = create(fees$);
    fixture.detectChanges();
    const emitted: number[] = [];
    fixture.componentInstance.feeRateChange.subscribe((r) => emitted.push(r));
    const field = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="fees-picker-manual-input"]') as HTMLInputElement;

    field.dispatchEvent(new Event('focus'));
    fees$.next(FEES);
    fixture.detectChanges();
    expect(emitted).toEqual([]);

    field.dispatchEvent(new Event('blur'));
    fixture.detectChanges();
    expect(emitted).toEqual([FEES.fastestFee]);
  });

  it('passes a decimal rate down to the minimum relay fee and refuses one below it', () => {
    const fixture = create(of(FEES));
    fixture.detectChanges();
    const emitted: number[] = [];
    fixture.componentInstance.feeRateChange.subscribe((r) => emitted.push(r));
    fixture.componentInstance.onManualInputChange(2.5);
    fixture.componentInstance.onManualInputChange(0.1);
    fixture.componentInstance.onManualInputChange(0.05);
    expect(emitted).toEqual([2.5, 0.1]);
  });

  it('of two segments with the same rate, the clicked one is active', () => {
    // An empty mempool: No priority (economyFee) and Low (hourFee) both at 1.
    const tied = create(of({ ...FEES, hourFee: 1 }));
    tied.componentInstance.feeRateChange.subscribe((r) => tied.componentRef.setInput('feeRate', r));
    tied.detectChanges();
    tied.componentInstance.pickTier(tied.componentInstance.tiers.find((t) => t.key === 'hour')!); // why: the list is a const of four
    tied.detectChanges();
    expect(tied.componentInstance.activeTier()).toBe('hour');
    tied.componentInstance.pickTier(tied.componentInstance.tiers.find((t) => t.key === 'economy')!); // why: the list is a const of four
    tied.detectChanges();
    expect(tied.componentInstance.activeTier()).toBe('economy');
  });
});
