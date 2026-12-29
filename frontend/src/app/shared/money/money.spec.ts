/**
 * @test-kind unit
 * Real:   Money and TypedSatsUsd with their templates, the SDK's formats
 * Faked:  PriceService (the rate)
 * Proves: the dollars stand beside or under the sats, follow the rate and the
 *         typing, and are simply absent without a rate
 */
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from '@jest/globals';
import { BehaviorSubject } from 'rxjs';

import { PriceService } from '../price.service';
import { Money } from './money';
import { TypedSatsUsd } from './typed-sats-usd';

function render(component: typeof Money | typeof TypedSatsUsd, inputs: Record<string, unknown>, btcUsd: number | null) {
  const rate = new BehaviorSubject(btcUsd);
  TestBed.configureTestingModule({ providers: [{ provide: PriceService, useValue: { getBtcUsd: () => rate } }] });
  const fixture = TestBed.createComponent<Money | TypedSatsUsd>(component);
  const set = (now: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(now)) fixture.componentRef.setInput(k, v);
    fixture.detectChanges();
  };
  set(inputs);
  const el = fixture.nativeElement as HTMLElement;
  return { rate, set, el, text: () => { fixture.detectChanges(); return el.textContent!.replace(/\u00a0/g, ' ').trim(); } };
}

describe('app-money', () => {
  it('sats with the dollars behind them, following the rate; the sats alone without one', () => {
    const m = render(Money, { sats: 21_000 }, 100_000);
    expect(m.text()).toBe('21 000 sats ($21.00)');
    m.rate.next(200_000);
    expect(m.text()).toBe('21 000 sats ($42.00)');
    m.rate.next(null);
    expect(m.text()).toBe('21 000 sats');
  });

  it('stacked: the dollars on a line of their own, which is gone without a rate', () => {
    const m = render(Money, { sats: 21_000, stacked: true }, 100_000);
    expect(m.el.querySelector('.money-usd')?.textContent).toBe('$21.00');
    expect(m.text()).toBe('21 000 sats$21.00');
    m.rate.next(null);
    expect(m.text()).toBe('21 000 sats');
    expect(m.el.querySelector('.money-usd')).toBeNull();
  });
});

describe('app-money at the switch from sats to bitcoin', () => {
  it.each([
    [999_999, '999 999 sats', '$1,000.00'],
    [1_000_000, '0.01000000 BTC', '$1,000.00'],
    [2_100_000_000, '21.00000000 BTC', '$2,100,000.00'],
  ])('%s sats', (sats, amount, usd) => {
    const inline = render(Money, { sats }, 100_000);
    expect(inline.text()).toBe(`${amount} (${usd})`);
    inline.set({ stacked: true });
    expect(inline.text()).toBe(`${amount}${usd}`);
    inline.rate.next(null);
    expect(inline.text()).toBe(amount);
  });
});

describe('app-typed-sats-usd', () => {
  it('follows the typing, so one zero too many shows', () => {
    const m = render(TypedSatsUsd, { text: '21000' }, 100_000);
    expect(m.text()).toBe('$21.00');
    m.set({ text: '210 000' });
    expect(m.text()).toBe('$210.00');
  });

  it.each(['', '0', '21,000', 'abc', '9'.repeat(30)])('says nothing for "%s"', (text) => {
    expect(render(TypedSatsUsd, { text }, 100_000).el.children).toHaveLength(0);
  });

  it('says nothing without a rate', () => {
    expect(render(TypedSatsUsd, { text: '21000' }, null).el.children).toHaveLength(0);
  });
});
