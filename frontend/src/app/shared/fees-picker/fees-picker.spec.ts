import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NEVER, Observable, of, Subject, throwError } from 'rxjs';
import { Cat21Service, FEE_TIER_LABELS, feeTierMarkerPosition, RecommendedFees } from 'ordpool-sdk';

import { FeesPicker } from './fees-picker';

/**
 * `Cat21Service.recommendedFees$` can error: a transient fee-endpoint hiccup,
 * or an environment with no `/fees/precise` (regtest). A bare `toSignal`
 * RE-THROWS the source error when the signal is read, and this component reads
 * `fees()` in its template, in `activeTier`, and in an effect. Without a catch,
 * that throw lands in change detection and blanks the ENTIRE embedding money
 * screen (mint / make-offer / transfer), price and action included, not just
 * the fee buttons. The component must treat an errored stream as "no fees"
 * (undefined) and keep rendering its manual input.
 */
const FEES: RecommendedFees = { fastestFee: 8, halfHourFee: 5, hourFee: 3, economyFee: 1, minimumFee: 1 };

/** The keys of the segments shown as selected (aria-pressed), slowest first. */
function pressed(fixture: ComponentFixture<FeesPicker>): string[] {
  return [...(fixture.nativeElement as HTMLElement).querySelectorAll('[aria-pressed="true"]')]
    .map((b) => (b.getAttribute('data-testid') ?? '').replace('fees-picker-tier-', ''));
}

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

  it('shows fractional tiers as ordpool.space does: two decimals, decimal point', () => {
    // SDK preciseFeesFixture rounded: api.ordpool.space /api/v1/fees/precise, 2026-12-08T14:13:21Z
    const fixture = create(of({ fastestFee: 3.01, halfHourFee: 1.81, hourFee: 0.86, economyFee: 0.2, minimumFee: 0.1 }));
    fixture.detectChanges();
    const rates = [...(fixture.nativeElement as HTMLElement).querySelectorAll('.fee-segment-rate')].map((e) => e.textContent?.trim());
    expect(rates).toEqual(['0.2', '0.86', '1.81', '3.01']);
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
      fixture = create(throwError(() => new Error('no /fees/precise')));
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
    fixture.componentInstance.onManualInputChange('2.5');
    fixture.componentInstance.onManualInputChange('0.1');
    fixture.componentInstance.onManualInputChange('0.05');
    expect(emitted).toEqual([2.5, 0.1]);
  });

  it('reads a comma as the decimal point, as ordpool.space does', () => {
    const fixture = create(of(FEES));
    fixture.detectChanges();
    const emitted: number[] = [];
    fixture.componentInstance.feeRateChange.subscribe((r) => emitted.push(r));
    fixture.componentInstance.onManualInputChange('1,5');
    expect(emitted).toEqual([1.5]);
  });

  it('is a text field showing the active rate with a decimal point, never an OS-locale number field', () => {
    const fixture = create(of(FEES));
    fixture.componentRef.setInput('feeRate', 1.511);
    fixture.detectChanges();
    const field = (fixture.nativeElement as HTMLElement).querySelector('[data-testid="fees-picker-manual-input"]') as HTMLInputElement;
    expect(field.type).toBe('text');
    expect(field.getAttribute('inputmode')).toBe('decimal');
    expect(fixture.componentInstance.manualText()).toBe('1.51');
  });

  // The gate and its justification are two tests: this one pins the words
  // under the field, the next one the validity the page gates its action on.
  it('shows the SDK message under the field for a rate below the min relay fee, and removes it for a usable one', () => {
    const fixture = create(of(FEES));
    // An active rate, as on a real page: the message must survive it.
    fixture.componentRef.setInput('feeRate', FEES.fastestFee);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    fixture.componentInstance.onManualInputChange('0.05');
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="fees-picker-error"]')?.textContent?.trim()).toBe('Enter at least 0.1 sat/vB; lower rates do not relay.');
    fixture.componentInstance.onManualInputChange('');
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="fees-picker-error"]')?.textContent?.trim()).toBe('Enter a fee rate.');
    fixture.componentInstance.onManualInputChange('2');
    fixture.detectChanges();
    expect(host.querySelector('[data-testid="fees-picker-error"]')).toBeNull();
  });

  it('reports the field invalid while the message shows, so the page holds its action', () => {
    const fixture = create(of(FEES));
    fixture.detectChanges();
    const validity: boolean[] = [];
    fixture.componentInstance.feeRateValidChange.subscribe((v) => validity.push(v));
    fixture.componentInstance.onManualInputChange('2000');
    fixture.componentInstance.onManualInputChange('2');
    expect(validity).toEqual([false, true]);
  });

  it('a click on the active tier after an unusable entry puts that rate back and clears the message', () => {
    const fixture = create(of(FEES));
    fixture.componentRef.setInput('feeRate', FEES.fastestFee);
    fixture.detectChanges();
    const validity: boolean[] = [];
    fixture.componentInstance.feeRateValidChange.subscribe((v) => validity.push(v));
    fixture.componentInstance.onManualInputChange('0');
    fixture.componentInstance.pickTier(fixture.componentInstance.tiers.find((t) => t.key === 'fastest')!); // why: the list is a const of four
    fixture.detectChanges();
    expect(fixture.componentInstance.manualText()).toBe(String(FEES.fastestFee));
    expect((fixture.nativeElement as HTMLElement).querySelector('[data-testid="fees-picker-error"]')).toBeNull();
    expect(validity).toEqual([false, true]);
  });

  it('of two segments with the same rate, both are selected, whichever was clicked (HQ FORM-CONCEPT "Fee rate")', () => {
    // An empty mempool: No priority (economyFee) and Low (hourFee) both at 1.
    const tied = create(of({ ...FEES, hourFee: 1 }));
    tied.componentInstance.feeRateChange.subscribe((r) => tied.componentRef.setInput('feeRate', r));
    tied.detectChanges();
    tied.componentInstance.pickTier(tied.componentInstance.tiers.find((t) => t.key === 'hour')!); // why: the list is a const of four
    tied.detectChanges();
    expect(pressed(tied)).toEqual(['economy', 'hour']);
  });

  it('the selection and the marker follow the field text as the person types it (parseFeeRateInput, as cubes)', () => {
    const fixture = create(of(FEES));
    fixture.componentRef.setInput('feeRate', FEES.fastestFee);
    fixture.detectChanges();
    fixture.componentInstance.onManualInputChange(String(FEES.hourFee));
    fixture.detectChanges();
    expect(pressed(fixture)).toEqual(['hour']);
    fixture.componentInstance.onManualInputChange('4');
    fixture.detectChanges();
    expect(pressed(fixture)).toEqual([]);
    const marker = (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('[data-testid="fees-picker-marker"]');
    expect(Number(marker?.style.getPropertyValue('--marker-at'))).toBe(0.5);
  });

  it('a typed rate equal to a tier selects it; one equal to none selects none', () => {
    const fixture = create(of(FEES));
    fixture.componentRef.setInput('feeRate', FEES.halfHourFee);
    fixture.detectChanges();
    expect(pressed(fixture)).toEqual(['halfHour']);
    fixture.componentRef.setInput('feeRate', 4);
    fixture.detectChanges();
    expect(pressed(fixture)).toEqual([]);
  });

  it('the marker sits where the SDK places the field rate, between the segments too', () => {
    const fixture = create(of(FEES));
    const marker = () => (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('[data-testid="fees-picker-marker"]');
    const at = () => Number(marker()?.style.getPropertyValue('--marker-at'));
    fixture.componentRef.setInput('feeRate', FEES.fastestFee);
    fixture.detectChanges();
    // High is the fourth of four equal segments: its middle is at 0.875.
    expect(at()).toBe(0.875);
    fixture.componentRef.setInput('feeRate', 4);
    fixture.detectChanges();
    expect(at()).toBe(feeTierMarkerPosition(4, FEES)); // 4 lies between Low and Medium, where the SDK places it
    expect(at()).toBe(0.5);
  });

  it('without a recommendation there is no marker', () => {
    const empty = create(NEVER);
    empty.componentRef.setInput('feeRate', 4);
    empty.detectChanges();
    expect((empty.nativeElement as HTMLElement).querySelector('[data-testid="fees-picker-marker"]')).toBeNull();
  });
});
});
