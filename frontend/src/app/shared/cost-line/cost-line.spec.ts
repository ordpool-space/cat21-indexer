import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { COST_LINE_LABELS, formatFiatAmount, formatSatAmount, formatSatsWithUsd, LEDGER_LABELS } from 'ordpool-sdk';

import { PriceService } from '../price.service';
import { CostLine, CostRow, ledgerRemainder, transactionRows } from './cost-line';

/**
 * SEAM TEST, load-bearing: the ledger under "Details" (HQ FORM-CONCEPT.md
 * "Cost line") is one table, label, sat, fiat and vB; the fiat column is the
 * SDK's formatFiatAmount at the live rate in parentheses, empty without a
 * rate, no column at all without one (an empty cell keeps its padding and
 * pushes the numbers off the right edge), never guessed; vB only on the transaction's row. The SDK proves the
 * formatter; only this consumer proves the column renders it.
 */
describe('CostLine: the ledger table', () => {
  const ROWS: CostRow[] = [
    { label: 'Network fee', sats: 765, vsize: 153 },
    { label: 'Your new cat', sats: 546 },
  ];

  function render(btcUsd: number | null): HTMLElement {
    TestBed.configureTestingModule({ providers: [{ provide: PriceService, useValue: { getBtcUsd: () => of(btcUsd) } }] });
    const fixture = TestBed.createComponent(CostLine);
    fixture.componentRef.setInput('totalSats', 1_311);
    fixture.componentRef.setInput('vsize', 153);
    fixture.componentRef.setInput('rows', ROWS);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const cells = (el: HTMLElement, testid: string) =>
    [...el.querySelectorAll(`[data-testid="${testid}"]`)].map((n) => (n.textContent ?? '').trim());

  it('with a live rate: sat, fiat and vB per row, the fiat cell exactly the SDK formatter, no parentheses', () => {
    const el = render(65_000);
    expect(cells(el, 'cost-ledger-sat')).toEqual(ROWS.map((r) => formatSatAmount(r.sats)));
    expect(cells(el, 'cost-ledger-fiat')).toEqual(ROWS.map((r) => formatFiatAmount(r.sats, 65_000, { currency: 'USD' })));
    // 765 sat at $65 000 per BTC is $0.497, shown to the cent; parentheses only in the cost line.
    expect(cells(el, 'cost-ledger-fiat')[0]).toBe('$0.50');
    expect(cells(el, 'cost-ledger-vb')).toEqual(['153\u00a0vB', '']);
    expect(el.querySelectorAll('.cost-row > th').length).toBe(2);
  });

  it('with a live rate: each sat cell also carries its fiat amount, the line a phone shows under the sat amount', () => {
    const el = render(65_000);
    expect(cells(el, 'cost-ledger-fiat-under')).toEqual(cells(el, 'cost-ledger-fiat'));
    expect([...el.querySelectorAll('.cost-sat')].map((td) => td.querySelector('[data-testid="cost-ledger-fiat-under"]') !== null)).toEqual([true, true]);
  });

  it('without a rate: no fiat column at all, each row is label, sat and vB', () => {
    const el = render(null);
    const columns = [...el.querySelectorAll('.cost-row')].map((row) => [...row.children].map((c) => c.className));
    expect(columns).toEqual([['', 'cost-sat', 'cost-vb'], ['', 'cost-sat', 'cost-vb']]);
    expect(cells(el, 'cost-ledger-sat')).toEqual(['765\u00a0sats', '546\u00a0sats']);
    expect(el.querySelectorAll('[data-testid="cost-ledger-fiat-under"]').length).toBe(0);
  });

  it('a sub-row renders indented under its row: class cost-row-sub, label one small gap further in', () => {
    TestBed.configureTestingModule({ providers: [{ provide: PriceService, useValue: { getBtcUsd: () => of(null) } }] });
    const fixture = TestBed.createComponent(CostLine);
    fixture.componentRef.setInput('totalSats', 852);
    fixture.componentRef.setInput('rows', [
      { label: LEDGER_LABELS.networkFee, sats: 306, vsize: 122 },
      { label: LEDGER_LABELS.leftoverToMiners, sats: 61, sub: true },
      { label: LEDGER_LABELS.newAsset('cat'), sats: 546 },
    ]);
    fixture.detectChanges();
    const rows = [...(fixture.nativeElement as HTMLElement).querySelectorAll('.cost-row')];
    expect(rows.map((r) => r.classList.contains('cost-row-sub'))).toEqual([false, true, false]);
    expect(rows[1].querySelector('th')?.textContent?.trim()).toBe(LEDGER_LABELS.leftoverToMiners);
  });

  it('rows without a transaction size (a sale): no vB column at all', () => {
    TestBed.configureTestingModule({ providers: [{ provide: PriceService, useValue: { getBtcUsd: () => of(null) } }] });
    const fixture = TestBed.createComponent(CostLine);
    fixture.componentRef.setInput('totalSats', 21_000);
    fixture.componentRef.setInput('rows', [{ label: 'Price', sats: 21_000 }, { label: 'Cat’s sats back to you', sats: 546 }]);
    fixture.detectChanges();
    const columns = [...(fixture.nativeElement as HTMLElement).querySelectorAll('.cost-row')].map((row) => [...row.children].map((c) => c.className));
    expect(columns).toEqual([['', 'cost-sat'], ['', 'cost-sat']]);
  });

  // SEAM TEST, load-bearing: the total is built from two units so it can
  // break between them; together they must read exactly the SDK's
  // formatSatsWithUsd, with a rate and without one.
  it('the total in its two units reads exactly formatSatsWithUsd, with and without a rate', () => {
    for (const rate of [65_000, 6_000_000, null]) {
      TestBed.resetTestingModule();
      const el = render(rate);
      const total = el.querySelector('[data-testid="cost-total"]');
      expect(total?.textContent?.trim()).toBe(formatSatsWithUsd(1_311, rate));
      expect([...(total?.querySelectorAll('.cost-keep') ?? [])].length).toBe(rate === null ? 1 : 2);
    }
  });

  it('the lead and the toggle by direction: "You pay" with "Cost details", "You receive" with "Proceeds details", "Details" on screen', () => {
    const read = (direction: 'pay' | 'receive' | null) => {
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({ providers: [{ provide: PriceService, useValue: { getBtcUsd: () => of(null) } }] });
      const fixture = TestBed.createComponent(CostLine);
      fixture.componentRef.setInput('totalSats', 1_311);
      fixture.componentRef.setInput('rows', ROWS);
      if (direction) fixture.componentRef.setInput('direction', direction);
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      const toggle = el.querySelector('[data-testid="cost-details-toggle"]');
      return {
        lead: (el.querySelector('.cost-summary .cost-keep')?.textContent ?? '').trim(),
        shown: (toggle?.querySelector('[aria-hidden="true"]')?.textContent ?? '').trim(),
        spoken: (toggle?.querySelector('.visually-hidden')?.textContent ?? '').trim(),
      };
    };
    // Literal words on purpose: the SDK's COST_LINE_LABELS is the source, this pins what a person reads.
    expect(read(null)).toEqual({ lead: 'You pay', shown: 'Details', spoken: 'Cost details' });
    expect(read('pay')).toEqual({ lead: 'You pay', shown: 'Details', spoken: 'Cost details' });
    expect(read('receive')).toEqual({ lead: 'You receive', shown: 'Details', spoken: 'Proceeds details' });
  });

  it('from 0.01 BTC on a row and the total read in bitcoin, a small row beside them in sats', () => {
    TestBed.configureTestingModule({ providers: [{ provide: PriceService, useValue: { getBtcUsd: () => of(100_000) } }] });
    const fixture = TestBed.createComponent(CostLine);
    fixture.componentRef.setInput('totalSats', 1_000_545);
    fixture.componentRef.setInput('rows', [{ label: LEDGER_LABELS.price, sats: 999_999 }, { label: LEDGER_LABELS.networkFee, sats: 546, vsize: 153 }, { label: LEDGER_LABELS.change, sats: 1_000_000, back: true }]);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(cells(el, 'cost-ledger-sat')).toEqual(['999\u00a0999\u00a0sats', '546\u00a0sats', '0.01000000\u00a0BTC']);
    expect(cells(el, 'cost-ledger-fiat')).toEqual(['$1,000.00', '$0.55', '$1,000.00']);
    expect(el.querySelector('[data-testid="cost-total"]')?.textContent?.trim()).toBe('0.01000545\u00a0BTC ($1,000.55)');
  });

  it('the total line reads "You pay N sats ($x)" with the size beside it', () => {
    const el = render(65_000);
    expect(el.querySelector('[data-testid="cost-total"]')?.textContent?.trim()).toBe('1\u00a0311\u00a0sats ($0.85)');
    expect(el.querySelector('[data-testid="cost-vsize"]')?.textContent?.trim()).toBe('153\u00a0vB');
  });
});

describe('ledgerRemainder: the leftover under the fee, the change back, or nothing', () => {
  it('a positive absorbedSubDustSats is "Leftover to the miners", a sub-row, and no change', () => {
    expect(ledgerRemainder(0, { absorbedSubDustSats: 154 })).toEqual({ leftover: [{ label: LEDGER_LABELS.leftoverToMiners, sats: 154, sub: true }], change: [] });
  });
  it('change without absorbed sats is "Change back to you", which comes back and is not paid', () => {
    expect(ledgerRemainder(198_689, { absorbedSubDustSats: 0 })).toEqual({ leftover: [], change: [{ label: LEDGER_LABELS.change, sats: 198_689, back: true }] });
    expect(ledgerRemainder(5_000, undefined)).toEqual({ leftover: [], change: [{ label: LEDGER_LABELS.change, sats: 5_000, back: true }] });
  });
  it('change of 0 with nothing absorbed (or the fold unknown) is no row at all', () => {
    expect(ledgerRemainder(0, { absorbedSubDustSats: 0 })).toEqual({ leftover: [], change: [] });
    expect(ledgerRemainder(0, { absorbedSubDustSats: null })).toEqual({ leftover: [], change: [] });
  });
});

describe('transactionRows: a transaction\'s fee with its size, then what is left of its coin', () => {
  const coin = { txid: 'ab'.repeat(32), vout: 1 };
  const fees = new Map([[`${coin.txid}:${coin.vout}`, { absorbedSubDustSats: 61 }]]);
  it('reads the funding coin\'s fee row: fee and size, then the leftover', () => {
    expect(transactionRows({ feeSats: 306, vsize: 122, changeSats: 0 }, fees, coin)).toEqual([
      { label: LEDGER_LABELS.networkFee, sats: 306, vsize: 122 },
      { label: LEDGER_LABELS.leftoverToMiners, sats: 61, sub: true },
    ]);
  });
  it('without a funding coin: fee and size, then the change', () => {
    expect(transactionRows({ feeSats: 765, vsize: 153, changeSats: 5_000 }, fees, null)).toEqual([
      { label: LEDGER_LABELS.networkFee, sats: 765, vsize: 153 },
      { label: LEDGER_LABELS.change, sats: 5_000, back: true },
    ]);
  });
});


describe('CostLine: an estimate says it is one, in the SDK\'s words', () => {
  function render(estimate: boolean, direction: 'pay' | 'receive'): HTMLElement {
    TestBed.configureTestingModule({ providers: [{ provide: PriceService, useValue: { getBtcUsd: () => of(null) } }] });
    const fixture = TestBed.createComponent(CostLine);
    fixture.componentRef.setInput('totalSats', 1_311);
    fixture.componentRef.setInput('rows', [{ label: LEDGER_LABELS.networkFee, sats: 1_311 }]);
    fixture.componentRef.setInput('direction', direction);
    fixture.componentRef.setInput('estimate', estimate);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }
  const lead = (el: HTMLElement) => el.querySelector('.cost-summary .cost-keep')?.textContent?.trim();
  const note = (el: HTMLElement) => el.querySelector('[data-testid="cost-estimate-note"]')?.textContent?.trim() ?? null;

  it('a spending estimate leads with "You pay about" and carries the estimate note', () => {
    const el = render(true, 'pay');
    expect(lead(el)).toBe(COST_LINE_LABELS.payEstimate);
    expect(note(el)).toBe(COST_LINE_LABELS.estimateNote);
  });

  it('a bid\'s unchecked claim leads with "The bid pays" and carries the claimed note', () => {
    const el = render(true, 'receive');
    expect(lead(el)).toBe(COST_LINE_LABELS.receiveClaimed);
    expect(note(el)).toBe(COST_LINE_LABELS.claimedNote);
  });

  // Lead and total can be wider than the 288 px column of a 320 px phone
  // ("You receive 21 000 sats", "You pay 0.10000000 BTC"), so the line may
  // break between them, and the browser does so only where they do not fit.
  // The lead and the amount themselves never break.
  it.each([[true, 'pay'], [true, 'receive'], [false, 'pay'], [false, 'receive']] as const)('the line may break between its lead and the total, never inside either (estimate %s, %s)', (estimate, direction) => {
    const el = render(estimate, direction);
    const unit = el.querySelector('.cost-unit') as HTMLElement;
    const [leadPart, amount] = [...unit.querySelectorAll('.cost-keep')].map((part) => part.textContent!);
    expect(unit.textContent!.slice(leadPart.length).startsWith(` ${amount}`)).toBe(true);
    expect(amount).toBe('1\u00a0311\u00a0sats');
  });

  it('an exact line keeps its lead and has no note', () => {
    expect(lead(render(false, 'pay'))).toBe(COST_LINE_LABELS.pay);
    TestBed.resetTestingModule();
    const el = render(false, 'receive');
    expect(lead(el)).toBe(COST_LINE_LABELS.receive);
    expect(note(el)).toBeNull();
  });
});
